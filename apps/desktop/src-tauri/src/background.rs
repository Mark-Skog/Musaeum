//! What the workers do while nobody is waiting for a tile: compute Smart Auto-Crop bounds,
//! classify every page, draw its thumbnail and, on a page that is a picture (scanned, or scanned
//! with OCR's text over it), find its lines of text. The pool schedules it at its lowest priority
//! (immediately preempted by visible tile demands); this keeps the results and streams incremental
//! crop updates to the active fixed-layout reader on a Windows background-mode thread.

use std::collections::HashSet;
use std::sync::Arc;
use std::sync::mpsc::{self, Receiver};
use std::thread;
use std::time::{Duration, Instant};

use musaeum_core::thumbnail::encode_jpeg;
use musaeum_core::{BackgroundResult, BackgroundTask, BackgroundWork, PoolHandle, RenderPool};
use musaeum_library::{
    Hash, Library, LineModelRecord, PageContentClass, PageContentRecord, PageCropRecord,
};
use musaeum_shm::ContentClass;
use musaeum_vision::{
    CROP_VERSION, CropBox, DetectOptions, Gray, LINES_VERSION, detect, detect_crop_box, dhash,
};
use serde::{Deserialize, Serialize};
use tauri::{Emitter, WebviewWindow};

/// Event emitted to the frontend as background Smart Auto-Crop boxes arrive for an open session.
pub const SESSION_CROPS_EVENT: &str = "session-crops";

/// Pages classified before they are written together, so the cache takes one transaction for many.
const BATCH: usize = 64;
/// Pages cropped before flushing a single SQLite `page_crop` batch write.
const CROP_DB_BATCH: usize = 32;
/// Maximum batch size / latency before emitting incremental crop boxes to the frontend.
const CROP_IPC_BATCH: usize = 12;
const CROP_IPC_INTERVAL: Duration = Duration::from_millis(45);
/// How long the keeper waits for a page's rotation, which comes with its characters.
const ROTATION_TIMEOUT: Duration = Duration::from_secs(10);

/// One page's normalized `[0.0, 1.0]` crop box sent to the frontend compositor.
#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionPageCrop {
    pub page: u32,
    pub left: f32,
    pub top: f32,
    pub right: f32,
    pub bottom: f32,
}

/// Incremental crop-box batch emitted via [`SESSION_CROPS_EVENT`].
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionCropsPayload {
    pub session: u32,
    pub crops: Vec<SessionPageCrop>,
}

/// What is left to do for a document, as found when it opened.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Pending {
    /// Pages without a cached Smart Auto-Crop box for the current detector version.
    pub to_crop: usize,
    /// Pages not classified by the current rules.
    pub to_classify: usize,
    /// Pages with no thumbnail on disk.
    pub to_draw: usize,
    /// Pages known to be pictures whose lines were not traced by the current detector. Pages
    /// classified as pictures in this session are traced too, and not counted here.
    pub to_trace: usize,
}

pub fn is_picture(class: PageContentClass) -> bool {
    matches!(class, PageContentClass::Scanned | PageContentClass::Hybrid)
}

pub struct BackgroundSessionInit {
    pub session_id: u32,
    pub anchor_page: u32,
    pub window: WebviewWindow,
    pub library: Option<Arc<Library>>,
    pub blake3: Option<Hash>,
    /// True for books belonging to the watched library (enables classification, thumbnails & lines).
    pub is_library_book: bool,
}

/// Loads cached crop boxes immediately (`0 ms` on reopen) and starts low-priority background work
/// for any missing crops, page classifications, thumbnails, and scanned line models.
pub fn start(pool: &RenderPool, init: BackgroundSessionInit) -> (Pending, Vec<SessionPageCrop>) {
    let page_count = pool.pages().len() as u32;
    let anchor = init.anchor_page.min(page_count.saturating_sub(1));

    let mut cached_crops = Vec::new();
    let mut known_crop_pages = HashSet::new();
    if let (Some(library), Some(hash)) = (&init.library, &init.blake3) {
        match library.page_crops(hash, CROP_VERSION) {
            Ok(records) => {
                for rec in records {
                    if rec.page < page_count {
                        known_crop_pages.insert(rec.page);
                        let crop = CropBox {
                            left: rec.left,
                            top: rec.top,
                            right: rec.right,
                            bottom: rec.bottom,
                        }
                        .sanitize();
                        if !crop.is_full() {
                            cached_crops.push(SessionPageCrop {
                                page: rec.page,
                                left: crop.left,
                                top: crop.top,
                                right: crop.right,
                                bottom: crop.bottom,
                            });
                        }
                    }
                }
            }
            Err(error) => eprintln!("could not read cached page crops: {error}"),
        }
    }

    let mut missing_crops: Vec<u32> = (0..page_count)
        .filter(|page| !known_crop_pages.contains(page))
        .collect();
    // Order radially outward from the reader's initial page (`anchor`, `+1`, `-1`, `+2`, `-2`...)
    // so the open spread is cropped within milliseconds.
    missing_crops.sort_by_key(|&page| (page.abs_diff(anchor), page < anchor));

    let (analyze, thumbnails, lines) = match (&init.library, &init.blake3, init.is_library_book) {
        (Some(library), Some(hash), true) => {
            let (analyze, pictures) = match library.page_content(hash) {
                Ok(Some(content)) => {
                    let pictures: Vec<u32> = (0..content.pages.len() as u32)
                        .filter(|&page| {
                            content.pages[page as usize]
                                .is_some_and(|record| is_picture(record.class))
                        })
                        .collect();
                    (content.unclassified(), pictures)
                }
                Ok(None) => (Vec::new(), Vec::new()),
                Err(error) => {
                    eprintln!("could not read the page classes: {error}");
                    (Vec::new(), Vec::new())
                }
            };
            let thumbnails = library
                .thumbnails()
                .missing(hash, page_count)
                .unwrap_or_else(|error| {
                    eprintln!("could not look for thumbnails: {error}");
                    Vec::new()
                });
            let lines = library
                .pages_without_line_model(hash, &pictures, LINES_VERSION)
                .unwrap_or_else(|error| {
                    eprintln!("could not look for line models: {error}");
                    Vec::new()
                });
            (analyze, thumbnails, lines)
        }
        _ => (Vec::new(), Vec::new(), Vec::new()),
    };

    let pending = Pending {
        to_crop: missing_crops.len(),
        to_classify: analyze.len(),
        to_draw: thumbnails.len(),
        to_trace: lines.len(),
    };

    // The keeper runs even with nothing left to do: a page the reader asks the lines or crop of
    // later goes through it too.
    let (sender, results) = mpsc::channel();
    let handle = pool.handle();
    let session_id = init.session_id;
    let window = init.window;
    let library = init.library;
    let blake3 = init.blake3;
    let is_library_book = init.is_library_book;
    let spawned = thread::Builder::new()
        .name("background-results".into())
        .spawn(move || {
            keep(
                &results,
                &handle,
                session_id,
                &window,
                library.as_deref(),
                blake3.as_ref(),
                is_library_book,
            );
        });
    if let Err(error) = spawned {
        eprintln!("could not start keeping background results: {error}");
        return (Pending::default(), cached_crops);
    }
    pool.start_background(
        BackgroundWork {
            crops: missing_crops,
            analyze,
            thumbnails,
            lines,
        },
        Box::new(move |result| {
            let _ = sender.send(result);
        }),
    );
    (pending, cached_crops)
}

fn class_of(class: ContentClass) -> PageContentClass {
    match class {
        ContentClass::Text => PageContentClass::Text,
        ContentClass::Scanned => PageContentClass::Scanned,
        ContentClass::Hybrid => PageContentClass::Hybrid,
    }
}

/// Finds the lines on a page's picture, as shown, and makes the record the cache keeps. The
/// rotation comes from the page's characters: the model is in fractions of the unrotated crop
/// box, as the characters are, so the two line up whatever the page's `/Rotate`.
fn trace(
    handle: &PoolHandle,
    page: u32,
    width: u32,
    height: u32,
    gray: Vec<u8>,
) -> Result<LineModelRecord, String> {
    let rotation = handle
        .request_chars(page)
        .recv_timeout(ROTATION_TIMEOUT)
        .map_err(|_| "the pool did not say how the page is turned".to_owned())?
        .map_err(|error| format!("the page's characters: {error}"))?
        .rotation;
    let picture = Gray {
        width,
        height,
        pixels: gray,
    };
    let found = detect(
        &picture,
        &DetectOptions {
            rotation,
            ..DetectOptions::default()
        },
    );
    let page_hash = dhash(&picture, 0, 0, i64::from(width), i64::from(height));
    Ok(LineModelRecord {
        page,
        version: LINES_VERSION,
        page_hash,
        model: found.model.encode(),
    })
}

/// Writes results until the pool is gone. Encoding a thumbnail, detecting crop bounds, finding a
/// page's lines and writing them take this thread's time, never the pool's.
fn keep(
    results: &Receiver<BackgroundResult>,
    handle: &PoolHandle,
    session_id: u32,
    window: &WebviewWindow,
    library: Option<&Library>,
    blake3: Option<&Hash>,
    is_library_book: bool,
) {
    let _background = musaeum_fs::enter_background();
    let store = library.map(Library::thumbnails);
    let mut classified = Vec::with_capacity(BATCH);
    let mut crop_records: Vec<PageCropRecord> = Vec::with_capacity(CROP_DB_BATCH);
    let mut crop_events: Vec<SessionPageCrop> = Vec::with_capacity(CROP_IPC_BATCH);
    let mut crops_emitted_total = 0usize;
    let mut last_crop_emit = Instant::now();

    let flush_crops_ipc =
        |events: &mut Vec<SessionPageCrop>, last_emit: &mut Instant, emitted_total: &mut usize| {
            if events.is_empty() {
                return;
            }
            *emitted_total += events.len();
            let payload = SessionCropsPayload {
                session: session_id,
                crops: std::mem::take(events),
            };
            let _ = window.emit(SESSION_CROPS_EVENT, payload);
            *last_emit = Instant::now();
        };

    let flush_crops_db = |records: &mut Vec<PageCropRecord>| {
        if records.is_empty() {
            return;
        }
        if let (Some(lib), Some(hash)) = (library, blake3)
            && let Err(error) = lib.store_page_crops(hash, records)
        {
            eprintln!("could not keep page crop boxes: {error}");
        }
        records.clear();
    };

    // Once a batch of classes is kept, the pages in it that are pictures are traced too.
    let flush_classified = |classified: &mut Vec<(u32, PageContentRecord)>| {
        if classified.is_empty() {
            return;
        }
        let (Some(lib), Some(hash)) = (library, blake3) else {
            classified.clear();
            return;
        };
        if !is_library_book {
            classified.clear();
            return;
        }
        if let Err(error) = lib.store_page_content(hash, classified) {
            eprintln!("could not keep the page classes: {error}");
            classified.clear();
            return;
        }
        let pictures: Vec<u32> = classified
            .iter()
            .filter(|(_, record)| is_picture(record.class))
            .map(|(page, _)| *page)
            .collect();
        classified.clear();
        match lib.pages_without_line_model(hash, &pictures, LINES_VERSION) {
            Ok(lines) if !lines.is_empty() => handle.add_background(BackgroundWork {
                lines,
                ..BackgroundWork::default()
            }),
            Ok(_) => {}
            Err(error) => eprintln!("could not look for line models: {error}"),
        }
    };

    while let Ok(result) = results.recv() {
        match result {
            BackgroundResult::Crop {
                page,
                width,
                height,
                gray,
            } => {
                let detected = detect_crop_box(&Gray {
                    width,
                    height,
                    pixels: gray,
                });
                crop_records.push(PageCropRecord {
                    page,
                    version: CROP_VERSION,
                    left: detected.left,
                    top: detected.top,
                    right: detected.right,
                    bottom: detected.bottom,
                });
                crop_events.push(SessionPageCrop {
                    page,
                    left: detected.left,
                    top: detected.top,
                    right: detected.right,
                    bottom: detected.bottom,
                });
                // Emit immediately for the initial visible spread (`< 4` pages), then in low-overhead batches.
                if crops_emitted_total < 4
                    || crop_events.len() >= CROP_IPC_BATCH
                    || last_crop_emit.elapsed() >= CROP_IPC_INTERVAL
                {
                    flush_crops_ipc(
                        &mut crop_events,
                        &mut last_crop_emit,
                        &mut crops_emitted_total,
                    );
                }
                if crop_records.len() >= CROP_DB_BATCH {
                    flush_crops_db(&mut crop_records);
                }
            }
            BackgroundResult::Content { page, content } => {
                classified.push((
                    page,
                    PageContentRecord {
                        class: class_of(content.class()),
                        text_chars: content.text_chars,
                        image_coverage: content.image_coverage,
                    },
                ));
                if classified.len() >= BATCH {
                    flush_classified(&mut classified);
                }
            }
            BackgroundResult::Thumbnail {
                page,
                width,
                height,
                pixels,
            } => {
                if let (Some(store), Some(hash), true) = (&store, blake3, is_library_book) {
                    let kept = encode_jpeg(width, height, &pixels).and_then(|jpeg| {
                        store
                            .put(hash, page, &jpeg)
                            .map_err(|error| error.to_string())
                    });
                    if let Err(error) = kept {
                        eprintln!("could not keep the thumbnail of page {page}: {error}");
                    }
                }
            }
            BackgroundResult::Lines {
                page,
                width,
                height,
                gray,
            } => {
                if let (Some(lib), Some(hash)) = (library, blake3) {
                    let kept = trace(handle, page, width, height, gray).and_then(|record| {
                        lib.store_line_models(hash, &[record])
                            .map_err(|error| error.to_string())
                    });
                    if let Err(error) = kept {
                        eprintln!("could not keep the lines of page {page}: {error}");
                    }
                }
            }
            BackgroundResult::Failed { page, task } => {
                let what = match task {
                    BackgroundTask::Crop => "analyzed for auto-crop",
                    BackgroundTask::Classify => "classified",
                    BackgroundTask::Thumbnail => "drawn",
                    BackgroundTask::Lines => "drawn for its lines",
                };
                eprintln!("page {page} could not be {what}");
            }
            BackgroundResult::Finished => {
                flush_crops_ipc(
                    &mut crop_events,
                    &mut last_crop_emit,
                    &mut crops_emitted_total,
                );
                flush_crops_db(&mut crop_records);
                flush_classified(&mut classified);
            }
        }
    }
    flush_crops_ipc(
        &mut crop_events,
        &mut last_crop_emit,
        &mut crops_emitted_total,
    );
    flush_crops_db(&mut crop_records);
    flush_classified(&mut classified);
}
