//! Standalone ("Open with Musaeum") book files opened in ephemeral reader tabs.
//!
//! Security boundary: the frontend can NEVER supply a filesystem path to open, read, reveal, or
//! follow a standalone file. Every standalone path enters exclusively through trusted host-side
//! channels — the native Win32 Open File dialog (`open_standalone_file`), CLI / file-association
//! startup arguments (and single-instance forwarding), or native OS window file-drop events — and
//! is represented to the WebView solely by an unguessable 128-bit `ephemeral_id` token.
//!
//! If a chosen file's canonical path or BLAKE3 digest already matches a present book in the user's
//! watched library, the host returns that `LibraryBook` so the frontend focuses or opens the real
//! library tab instead of creating a duplicate ephemeral tab.

use std::collections::HashMap;
use std::fs::File;
use std::hash::{BuildHasher, Hasher, RandomState};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, PoisonError};
use std::time::{SystemTime, UNIX_EPOCH};

use musaeum_core::FixedFormat;
use musaeum_i18n::{T, tr};
use musaeum_ingest::protocol::Format;
use musaeum_library::{
    BookRow, Bookmark, BookmarkLocationKind, BookmarkTarget, BookmarkToggleOutcome, Hash, Library,
    MAX_BOOKMARK_LABEL_BYTES, default_bookmark_label, validate_bookmark_target,
};
use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, State, WebviewWindow};
use uuid::Uuid;

use crate::annotations::CharCache;
use crate::book::{self, BookState};
use crate::picker::{FileKind, pick_file};
use crate::session::AppState;
use crate::shelf::{AddRootsResult, owner_of};
use crate::shell_ops::{
    CopyFilesResult, copy_paths_to_clipboard, reveal_path_in_explorer, strip_verbatim_prefix,
};

/// Event emitted when CLI forwarding or native OS file-drop enqueues standalone files on the host.
pub const STANDALONE_FILES_READY: &str = "standalone-files-ready";
/// Event emitted during native OS drag-enter/leave over the window when book files are dragged.
pub const STANDALONE_DRAG_STATE: &str = "standalone-drag-state";

/// Supported standalone book extensions for native dialog filtering and OS file drops.
pub const SUPPORTED_BOOK_EXTENSIONS: &[&str] = &[
    "pdf", "epub", "mobi", "azw", "azw3", "fb2", "cbz", "cbr", "djvu", "djv", "txt", "md",
    "markdown",
];

const BOOK_PICKER_KIND: FileKind = FileKind {
    name: T::FileKindBook,
    pattern: "*.pdf;*.epub;*.mobi;*.azw;*.azw3;*.fb2;*.cbz;*.cbr;*.djvu;*.djv;*.txt;*.md;*.markdown",
};

/// Metadata exposed to the frontend for an ephemeral standalone book tab (no full disk path).
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EphemeralBookInfo {
    pub ephemeral_id: String,
    /// Negative synthetic document identifier (`< 0`), disjoint from all library `DocumentId`s.
    pub document_id: i64,
    pub title: String,
    pub creators: Option<String>,
    pub file_name: String,
    /// `"fixed"` or `"flow"`.
    pub layout: String,
    pub format: String,
    pub size: u64,
    pub has_parent_folder: bool,
}

/// Outcome of opening a standalone file on the host.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum StandaloneOpenOutcome {
    /// File already belongs to the watched library (by canonical path or BLAKE3 digest).
    LibraryBook { book: BookRow },
    /// Standalone file registered in the host's ephemeral table.
    Ephemeral { book: EphemeralBookInfo },
}

/// Batch of standalone open outcomes and per-file error messages drained by the frontend.
#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StandaloneOpenBatch {
    pub items: Vec<StandaloneOpenOutcome>,
    pub errors: Vec<String>,
}

/// Host-internal snapshot of an active ephemeral book entry.
#[derive(Clone, Debug)]
pub struct EphemeralSnapshot {
    pub ephemeral_id: String,
    pub synthetic_doc_id: i64,
    pub path: PathBuf,
    pub blake3: Hash,
    pub format: String,
    pub title: String,
    pub flow_cache_dir: Option<PathBuf>,
}

#[derive(Clone, Debug)]
struct SessionBookmark {
    bookmark: Bookmark,
    location_key: String,
}

struct EphemeralEntry {
    ephemeral_id: String,
    synthetic_doc_id: i64,
    path: PathBuf,
    canonical_key: String,
    blake3: Hash,
    title: String,
    creators: Option<String>,
    file_name: String,
    layout: &'static str,
    format: String,
    size: u64,
    has_parent_folder: bool,
    flow_cache_dir: Option<PathBuf>,
    bookmarks: Vec<SessionBookmark>,
}

impl EphemeralEntry {
    fn info(&self) -> EphemeralBookInfo {
        EphemeralBookInfo {
            ephemeral_id: self.ephemeral_id.clone(),
            document_id: self.synthetic_doc_id,
            title: self.title.clone(),
            creators: self.creators.clone(),
            file_name: self.file_name.clone(),
            layout: self.layout.to_owned(),
            format: self.format.clone(),
            size: self.size,
            has_parent_folder: self.has_parent_folder,
        }
    }

    fn snapshot(&self) -> EphemeralSnapshot {
        EphemeralSnapshot {
            ephemeral_id: self.ephemeral_id.clone(),
            synthetic_doc_id: self.synthetic_doc_id,
            path: self.path.clone(),
            blake3: self.blake3,
            format: self.format.clone(),
            title: self.title.clone(),
            flow_cache_dir: self.flow_cache_dir.clone(),
        }
    }
}

struct RegistryInner {
    entries: HashMap<String, EphemeralEntry>,
    startup_paths: Vec<PathBuf>,
    pending_batches: Vec<StandaloneOpenBatch>,
    next_doc_id: i64,
    next_bookmark_id: i64,
}

/// Host-side registry of opened ephemeral standalone book files.
pub struct EphemeralRegistry {
    cache_root: PathBuf,
    inner: Mutex<RegistryInner>,
}

impl EphemeralRegistry {
    pub fn new(named_library: Option<&Path>, startup_paths: Vec<PathBuf>) -> Self {
        let cache_root = ephemeral_cache_root(named_library);
        // Clean up any stale normalized ephemeral packages from an earlier abnormal termination.
        let _ = std::fs::remove_dir_all(&cache_root);
        let cwd = std::env::current_dir().ok();
        let anchored_startup = startup_paths
            .into_iter()
            .map(|p| anchor_path(&p, cwd.as_deref()))
            .collect();
        Self {
            cache_root,
            inner: Mutex::new(RegistryInner {
                entries: HashMap::new(),
                startup_paths: anchored_startup,
                pending_batches: Vec::new(),
                next_doc_id: -1,
                next_bookmark_id: 1,
            }),
        }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, RegistryInner> {
        self.inner.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Returns the dedicated directory inside Musaeum's app/library data folder where normalized
    /// files for `ephemeral_id` are stored until the tab closes.
    pub fn cache_dir_for(&self, ephemeral_id: &str) -> Result<PathBuf, String> {
        if !is_valid_ephemeral_id(ephemeral_id) {
            return Err(tr!(NoEphemeralBook));
        }
        Ok(self.cache_root.join(ephemeral_id))
    }

    /// Validates, hashes, and registers a standalone file path from a trusted host source,
    /// deduplicating against the user's watched library first and open ephemeral tabs second.
    pub fn register_or_dedup(
        &self,
        library: Option<&Library>,
        raw_path: &Path,
    ) -> Result<StandaloneOpenOutcome, String> {
        let (clean_path, canonical_key, size) = canonical_clean_path(raw_path)?;
        let (layout, format) = classify_standalone_path(&clean_path)?;
        let blake3 = hash_file(&clean_path)?;

        if let Some(lib) = library
            && let Ok(Some(book)) = lib.find_book_by_path_or_hash(&clean_path, &blake3)
        {
            return Ok(StandaloneOpenOutcome::LibraryBook { book });
        }

        let mut inner = self.lock();
        if let Some(existing) = inner
            .entries
            .values()
            .find(|e| (e.canonical_key == canonical_key || e.blake3 == blake3) && e.path.is_file())
        {
            return Ok(StandaloneOpenOutcome::Ephemeral {
                book: existing.info(),
            });
        }

        let mut ephemeral_id = mint_ephemeral_id();
        while inner.entries.contains_key(&ephemeral_id) {
            ephemeral_id = mint_ephemeral_id();
        }
        let synthetic_doc_id = inner.next_doc_id;
        inner.next_doc_id -= 1;

        let file_name = clean_path
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_else(|| tr!(Untitled));
        let title = clean_path
            .file_stem()
            .map(|s| s.to_string_lossy().trim().to_owned())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| file_name.clone());
        let has_parent_folder = clean_path.parent().is_some_and(Path::is_dir);

        let entry = EphemeralEntry {
            ephemeral_id: ephemeral_id.clone(),
            synthetic_doc_id,
            path: clean_path,
            canonical_key,
            blake3,
            title,
            creators: None,
            file_name,
            layout,
            format,
            size,
            has_parent_folder,
            flow_cache_dir: None,
            bookmarks: Vec::new(),
        };
        let info = entry.info();
        inner.entries.insert(ephemeral_id, entry);
        Ok(StandaloneOpenOutcome::Ephemeral { book: info })
    }

    /// Processes host-supplied paths (from OS file drop or single-instance forwarding) and queues
    /// the resulting outcomes for the frontend to drain atomically.
    pub fn enqueue_host_paths(
        &self,
        library: Option<&Library>,
        paths: &[PathBuf],
    ) -> StandaloneOpenBatch {
        let mut batch = StandaloneOpenBatch::default();
        for path in paths {
            match self.register_or_dedup(library, path) {
                Ok(item) => batch.items.push(item),
                Err(error) => batch.errors.push(error),
            }
        }
        if !batch.items.is_empty() || !batch.errors.is_empty() {
            self.lock().pending_batches.push(batch.clone());
        }
        batch
    }

    /// Drains startup CLI paths (if not yet processed) together with any queued host batches.
    pub fn drain_pending(&self, library: Option<&Library>) -> StandaloneOpenBatch {
        let startup = {
            let mut inner = self.lock();
            std::mem::take(&mut inner.startup_paths)
        };
        let mut out = StandaloneOpenBatch::default();
        for path in startup {
            match self.register_or_dedup(library, &path) {
                Ok(item) => out.items.push(item),
                Err(error) => out.errors.push(error),
            }
        }
        let queued = {
            let mut inner = self.lock();
            std::mem::take(&mut inner.pending_batches)
        };
        for batch in queued {
            out.items.extend(batch.items);
            out.errors.extend(batch.errors);
        }
        out
    }

    /// Looks up a registered ephemeral entry by its opaque `ephemeral_id`.
    pub fn get(&self, ephemeral_id: &str) -> Option<EphemeralSnapshot> {
        if !is_valid_ephemeral_id(ephemeral_id) {
            return None;
        }
        self.lock()
            .entries
            .get(ephemeral_id)
            .map(EphemeralEntry::snapshot)
    }

    /// Records the normalized package directory and extracted metadata for a flowing ephemeral book.
    pub fn set_flow_normalized(
        &self,
        ephemeral_id: &str,
        dir: PathBuf,
        title: Option<&str>,
        creators: Option<String>,
    ) {
        let mut inner = self.lock();
        if let Some(entry) = inner.entries.get_mut(ephemeral_id) {
            entry.flow_cache_dir = Some(dir);
            if let Some(title) = title.map(str::trim).filter(|t| !t.is_empty()) {
                entry.title = title.to_owned();
            }
            if creators.is_some() {
                entry.creators = creators;
            }
        }
    }

    /// Removes an ephemeral entry and deletes any normalized package directory it held on disk.
    pub fn remove(&self, ephemeral_id: &str) -> Option<EphemeralSnapshot> {
        if !is_valid_ephemeral_id(ephemeral_id) {
            return None;
        }
        let removed = self.lock().entries.remove(ephemeral_id)?;
        let snapshot = removed.snapshot();
        if let Some(dir) = &removed.flow_cache_dir {
            let _ = std::fs::remove_dir_all(dir);
        }
        let candidate = self.cache_root.join(ephemeral_id);
        let _ = std::fs::remove_dir_all(candidate);
        Some(snapshot)
    }

    /// Clears all ephemeral entries and removes the ephemeral cache directory on shutdown.
    pub fn clear_all(&self) {
        let dirs: Vec<PathBuf> = {
            let mut inner = self.lock();
            inner
                .entries
                .drain()
                .filter_map(|(_, entry)| entry.flow_cache_dir)
                .collect()
        };
        for dir in dirs {
            let _ = std::fs::remove_dir_all(dir);
        }
        let _ = std::fs::remove_dir_all(&self.cache_root);
    }

    #[cfg(test)]
    pub fn len(&self) -> usize {
        self.lock().entries.len()
    }

    // --- Session-scoped in-memory bookmarks for ephemeral tabs ---

    pub fn bookmarks(&self, ephemeral_id: &str) -> Result<Vec<Bookmark>, String> {
        if !is_valid_ephemeral_id(ephemeral_id) {
            return Err(tr!(NoEphemeralBook));
        }
        let inner = self.lock();
        let entry = inner
            .entries
            .get(ephemeral_id)
            .ok_or_else(|| tr!(NoEphemeralBook))?;
        let mut list: Vec<Bookmark> = entry.bookmarks.iter().map(|b| b.bookmark.clone()).collect();
        sort_bookmarks(&mut list);
        Ok(list)
    }

    pub fn add_bookmark(
        &self,
        ephemeral_id: &str,
        target: &BookmarkTarget,
        label: &str,
    ) -> Result<Bookmark, String> {
        if !is_valid_ephemeral_id(ephemeral_id) {
            return Err(tr!(NoEphemeralBook));
        }
        let validated = validate_bookmark_target(target, label).map_err(|e| e.to_string())?;
        let explicit = label.trim();
        let now = now_ms();
        let mut inner = self.lock();
        let next_id = inner.next_bookmark_id;
        let entry = inner
            .entries
            .get_mut(ephemeral_id)
            .ok_or_else(|| tr!(NoEphemeralBook))?;
        if let Some(existing) = entry
            .bookmarks
            .iter_mut()
            .find(|b| b.location_key == validated.location_key)
        {
            if !explicit.is_empty() && explicit != existing.bookmark.label {
                existing.bookmark.label = explicit.to_owned();
                existing.bookmark.updated_at = now;
            }
            return Ok(existing.bookmark.clone());
        }
        let bookmark = Bookmark {
            id: next_id,
            uuid: Uuid::now_v7().to_string(),
            document_id: entry.synthetic_doc_id,
            revision_id: None,
            location_kind: validated.kind,
            page_index: validated.page_index,
            locator_json: validated.locator_json,
            progression: validated.progression,
            label: validated.resolved_label,
            created_at: now,
            updated_at: now,
        };
        entry.bookmarks.push(SessionBookmark {
            bookmark: bookmark.clone(),
            location_key: validated.location_key,
        });
        inner.next_bookmark_id = next_id + 1;
        Ok(bookmark)
    }

    pub fn toggle_bookmark(
        &self,
        ephemeral_id: &str,
        target: &BookmarkTarget,
        label: &str,
    ) -> Result<BookmarkToggleOutcome, String> {
        if !is_valid_ephemeral_id(ephemeral_id) {
            return Err(tr!(NoEphemeralBook));
        }
        let validated = validate_bookmark_target(target, label).map_err(|e| e.to_string())?;
        let now = now_ms();
        let mut inner = self.lock();
        let next_id = inner.next_bookmark_id;
        let entry = inner
            .entries
            .get_mut(ephemeral_id)
            .ok_or_else(|| tr!(NoEphemeralBook))?;
        if let Some(idx) = entry
            .bookmarks
            .iter()
            .position(|b| b.location_key == validated.location_key)
        {
            let removed = entry.bookmarks.remove(idx);
            return Ok(BookmarkToggleOutcome::Removed {
                uuid: removed.bookmark.uuid,
            });
        }
        let bookmark = Bookmark {
            id: next_id,
            uuid: Uuid::now_v7().to_string(),
            document_id: entry.synthetic_doc_id,
            revision_id: None,
            location_kind: validated.kind,
            page_index: validated.page_index,
            locator_json: validated.locator_json,
            progression: validated.progression,
            label: validated.resolved_label,
            created_at: now,
            updated_at: now,
        };
        entry.bookmarks.push(SessionBookmark {
            bookmark: bookmark.clone(),
            location_key: validated.location_key,
        });
        inner.next_bookmark_id = next_id + 1;
        Ok(BookmarkToggleOutcome::Added { bookmark })
    }

    pub fn update_bookmark_label(
        &self,
        ephemeral_id: &str,
        uuid: &str,
        label: &str,
    ) -> Result<Bookmark, String> {
        if !is_valid_ephemeral_id(ephemeral_id) {
            return Err(tr!(NoEphemeralBook));
        }
        let trimmed = label.trim();
        if trimmed.len() > MAX_BOOKMARK_LABEL_BYTES {
            return Err(tr!(BookmarkLabelTooLong));
        }
        let parsed_uuid = Uuid::parse_str(uuid.trim()).map_err(|_| tr!(NoBookmark))?;
        let canonical_uuid = parsed_uuid.to_string();
        let now = now_ms();
        let mut inner = self.lock();
        let entry = inner
            .entries
            .get_mut(ephemeral_id)
            .ok_or_else(|| tr!(NoEphemeralBook))?;
        let target = entry
            .bookmarks
            .iter_mut()
            .find(|b| b.bookmark.uuid == canonical_uuid)
            .ok_or_else(|| tr!(NoBookmark))?;
        let next_label = if trimmed.is_empty() {
            match (
                target.bookmark.location_kind,
                target.bookmark.page_index,
                &target.bookmark.locator_json,
            ) {
                (BookmarkLocationKind::Page, Some(p), _) => {
                    tr!(BookmarkDefaultPage, page = u64::from(p) + 1)
                }
                (BookmarkLocationKind::Locator, _, Some(loc)) => {
                    default_bookmark_label(&BookmarkTarget::Locator {
                        locator_json: loc.clone(),
                    })
                    .unwrap_or_else(|_| tr!(BookmarkDefaultLocation))
                }
                _ => tr!(BookmarkDefaultLocation),
            }
        } else {
            trimmed.to_owned()
        };
        target.bookmark.label = next_label;
        target.bookmark.updated_at = now;
        Ok(target.bookmark.clone())
    }

    pub fn remove_bookmark(&self, ephemeral_id: &str, uuid: &str) -> Result<(), String> {
        if !is_valid_ephemeral_id(ephemeral_id) {
            return Err(tr!(NoEphemeralBook));
        }
        let parsed_uuid = Uuid::parse_str(uuid.trim()).map_err(|_| tr!(NoBookmark))?;
        let canonical_uuid = parsed_uuid.to_string();
        let mut inner = self.lock();
        let entry = inner
            .entries
            .get_mut(ephemeral_id)
            .ok_or_else(|| tr!(NoEphemeralBook))?;
        let Some(idx) = entry
            .bookmarks
            .iter()
            .position(|b| b.bookmark.uuid == canonical_uuid)
        else {
            return Err(tr!(NoBookmark));
        };
        entry.bookmarks.remove(idx);
        Ok(())
    }
}

fn sort_bookmarks(bookmarks: &mut [Bookmark]) {
    bookmarks.sort_by(|a, b| {
        a.page_index
            .is_none()
            .cmp(&b.page_index.is_none())
            .then_with(|| a.page_index.cmp(&b.page_index))
            .then_with(|| a.progression.is_none().cmp(&b.progression.is_none()))
            .then_with(|| {
                a.progression
                    .unwrap_or(0.0)
                    .total_cmp(&b.progression.unwrap_or(0.0))
            })
            .then_with(|| a.created_at.cmp(&b.created_at))
            .then_with(|| a.id.cmp(&b.id))
    });
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as i64)
}

/// Generates an opaque `"eph_<32 hex>"` token with 128 unpredictable bits.
fn mint_ephemeral_id() -> String {
    let mut out = String::with_capacity(36);
    out.push_str("eph_");
    for _ in 0..2 {
        let hasher = RandomState::new().build_hasher();
        out.push_str(&format!("{:016x}", hasher.finish()));
    }
    out
}

pub fn is_valid_ephemeral_id(token: &str) -> bool {
    let Some(hex) = token.strip_prefix("eph_") else {
        return false;
    };
    hex.len() == 32
        && hex
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

/// Checks purely by filename extension whether `path` has a supported standalone book extension.
pub fn is_supported_book_extension(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .map(str::to_ascii_lowercase)
        .is_some_and(|ext| SUPPORTED_BOOK_EXTENSIONS.contains(&ext.as_str()))
}

/// Validates that `path` has a supported book extension and (for fixed formats) valid magic bytes.
pub fn classify_standalone_path(path: &Path) -> Result<(&'static str, String), String> {
    let display_name = path
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| path.display().to_string());
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(str::to_ascii_lowercase)
        .filter(|ext| SUPPORTED_BOOK_EXTENSIONS.contains(&ext.as_str()))
        .ok_or_else(|| tr!(UnsupportedBookFormat, name = display_name.as_str()))?;

    match ext.as_str() {
        "pdf" | "cbz" | "cbr" | "djvu" | "djv" => {
            let detected = FixedFormat::of_file(path).map_err(|error| {
                if error.kind() == std::io::ErrorKind::NotFound {
                    tr!(BookFileGone)
                } else {
                    tr!(BookNotRead, error = error)
                }
            })?;
            if detected.is_none() {
                return Err(tr!(UnsupportedBookFormat, name = display_name.as_str()));
            }
            Ok(("fixed", ext))
        }
        _ => {
            if Format::from_extension(&ext)
                .and_then(Format::flow)
                .is_none()
            {
                return Err(tr!(UnsupportedBookFormat, name = display_name.as_str()));
            }
            Ok(("flow", ext))
        }
    }
}

fn anchor_path(path: &Path, cwd: Option<&Path>) -> PathBuf {
    if path.is_relative()
        && let Some(base) = cwd
    {
        return base.join(path);
    }
    path.to_path_buf()
}

fn canonical_clean_path(raw: &Path) -> Result<(PathBuf, String, u64), String> {
    let anchored = if raw.is_relative() {
        match std::env::current_dir() {
            Ok(cwd) => cwd.join(raw),
            Err(_) => raw.to_path_buf(),
        }
    } else {
        raw.to_path_buf()
    };
    let meta = std::fs::metadata(&anchored).map_err(|error| {
        if error.kind() == std::io::ErrorKind::NotFound {
            tr!(BookFileGone)
        } else {
            tr!(BookNotRead, error = error)
        }
    })?;
    if !meta.is_file() {
        let name = anchored
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_else(|| anchored.display().to_string());
        return Err(tr!(UnsupportedBookFormat, name = name.as_str()));
    }
    let resolved = std::fs::canonicalize(&anchored).unwrap_or(anchored);
    let clean_str = strip_verbatim_prefix(&resolved);
    let canonical_key = clean_str.to_lowercase();
    Ok((PathBuf::from(clean_str), canonical_key, meta.len()))
}

fn hash_file(path: &Path) -> Result<Hash, String> {
    let mut file = File::open(path).map_err(|error| {
        if error.kind() == std::io::ErrorKind::NotFound {
            tr!(BookFileGone)
        } else {
            tr!(BookNotRead, error = error)
        }
    })?;
    let mut hasher = blake3::Hasher::new();
    let mut buffer = vec![0u8; 1 << 20];
    loop {
        let read = file
            .read(&mut buffer)
            .map_err(|error| tr!(BookNotRead, error = error))?;
        if read == 0 {
            break;
        }
        hasher.update(&buffer[..read]);
    }
    Ok(*hasher.finalize().as_bytes())
}

pub fn ephemeral_cache_root(named_library: Option<&Path>) -> PathBuf {
    match named_library {
        Some(dir) => dir.join("ephemeral-flow"),
        None => std::env::var_os("LOCALAPPDATA")
            .map(|base| PathBuf::from(base).join("Musaeum").join("ephemeral-flow"))
            .unwrap_or_else(|| {
                std::env::temp_dir().join(format!("Musaeum-ephemeral-{}", std::process::id()))
            }),
    }
}

/// Handles host-originated standalone paths (from OS drag-drop or single-instance CLI forwarding)
/// and notifies the main window to drain the resulting batch.
pub fn open_paths_from_host(app: &AppHandle, paths: &[PathBuf]) {
    if paths.is_empty() {
        return;
    }
    let state = app.state::<AppState>();
    let library = state.library();
    let batch = state
        .ephemeral
        .enqueue_host_paths(library.as_deref(), paths);
    if !batch.items.is_empty() || !batch.errors.is_empty() {
        let _ = app.emit(STANDALONE_FILES_READY, ());
    }
}

fn reject_any_raw_path(
    command: &str,
    path: &Option<serde_json::Value>,
    source: &Option<serde_json::Value>,
    document: &Option<serde_json::Value>,
) -> Result<(), String> {
    if path.is_some() || source.is_some() || document.is_some() {
        return Err(format!("{command} takes no path from the page"));
    }
    Ok(())
}

/// Opens the native Windows file picker filtered to supported book formats and registers the
/// chosen file in the host's ephemeral table (or matches an existing library book).
/// Takes NO path parameter from JS; any supplied `path`/`source`/`document` is strictly refused.
#[tauri::command(async)]
pub fn open_standalone_file(
    window: WebviewWindow,
    state: State<'_, AppState>,
    path: Option<serde_json::Value>,
    source: Option<serde_json::Value>,
    document: Option<serde_json::Value>,
) -> Result<Option<StandaloneOpenOutcome>, String> {
    reject_any_raw_path("open_standalone_file", &path, &source, &document)?;
    let Some(chosen) = pick_file(
        owner_of(&window),
        &tr!(PickStandaloneBook),
        BOOK_PICKER_KIND,
        None,
    )?
    else {
        return Ok(None);
    };
    let library = state.library();
    state
        .ephemeral
        .register_or_dedup(library.as_deref(), &chosen)
        .map(Some)
}

/// Drains startup CLI standalone files and any host-queued OS drop / forwarded files.
#[tauri::command(async)]
pub fn drain_pending_standalone_files(
    state: State<'_, AppState>,
    path: Option<serde_json::Value>,
) -> Result<StandaloneOpenBatch, String> {
    reject_any_raw_path("drain_pending_standalone_files", &path, &None, &None)?;
    let library = state.library();
    Ok(state.ephemeral.drain_pending(library.as_deref()))
}

/// Releases an ephemeral file's host handle, session bookmarks, normalized cache directory, and
/// any active render/flow session when its ephemeral tab closes.
#[tauri::command(async)]
pub fn close_ephemeral(
    window: WebviewWindow,
    state: State<'_, AppState>,
    books: State<'_, BookState>,
    cache: State<'_, CharCache>,
    ephemeral_id: String,
    path: Option<serde_json::Value>,
) -> Result<(), String> {
    reject_any_raw_path("close_ephemeral", &path, &None, &None)?;
    let removed = state
        .ephemeral
        .remove(&ephemeral_id)
        .ok_or_else(|| tr!(NoEphemeralBook))?;

    if let Some(current_fixed) = state.current_session()
        && current_fixed.document.is_none()
        && current_fixed.path == removed.path
    {
        state.stop_session_by_id(&window, &cache, &books, current_fixed.id);
    }
    if book::close_document(&books, removed.synthetic_doc_id) {
        state.release_flow_client();
        if state.current_session().is_none() {
            state.shelf.set_reading(false);
        }
    }
    Ok(())
}

/// Reveals an ephemeral standalone file in File Explorer using its host-verified handle.
#[tauri::command(async)]
pub fn reveal_ephemeral_in_explorer(
    state: State<'_, AppState>,
    ephemeral_id: String,
    path: Option<serde_json::Value>,
) -> Result<(), String> {
    reject_any_raw_path("reveal_ephemeral_in_explorer", &path, &None, &None)?;
    let entry = state
        .ephemeral
        .get(&ephemeral_id)
        .ok_or_else(|| tr!(NoEphemeralBook))?;
    if !entry.path.is_file() {
        return Err(tr!(BookFileGone));
    }
    let clean = strip_verbatim_prefix(&entry.path);
    reveal_path_in_explorer(&clean)
}

/// Copies an ephemeral standalone file to the system clipboard as `CF_HDROP` (`DROPEFFECT_COPY`).
#[tauri::command(async)]
pub fn copy_ephemeral_to_clipboard(
    window: WebviewWindow,
    state: State<'_, AppState>,
    ephemeral_id: String,
    path: Option<serde_json::Value>,
) -> Result<CopyFilesResult, String> {
    reject_any_raw_path("copy_ephemeral_to_clipboard", &path, &None, &None)?;
    let entry = state
        .ephemeral
        .get(&ephemeral_id)
        .ok_or_else(|| tr!(NoEphemeralBook))?;
    if !entry.path.is_file() {
        return Err(tr!(BookFileGone));
    }
    let owner_hwnd = owner_of(&window);
    copy_paths_to_clipboard(owner_hwnd, std::slice::from_ref(&entry.path))?;
    Ok(CopyFilesResult {
        copied: 1,
        missing: 0,
    })
}

/// Adds the parent folder of an open ephemeral standalone file to the user's watched library.
#[tauri::command(async)]
pub fn add_ephemeral_folder_to_library(
    state: State<'_, AppState>,
    ephemeral_id: String,
    path: Option<serde_json::Value>,
) -> Result<AddRootsResult, String> {
    reject_any_raw_path("add_ephemeral_folder_to_library", &path, &None, &None)?;
    let entry = state
        .ephemeral
        .get(&ephemeral_id)
        .ok_or_else(|| tr!(NoEphemeralBook))?;
    let parent = entry
        .path
        .parent()
        .filter(|dir| dir.is_dir())
        .ok_or_else(|| tr!(TargetHasNoFolder))?
        .to_path_buf();
    state.shelf.add_roots(&[parent])
}

/// Test-only helper (`--e2e` strictly required) to register a standalone file without blocking on
/// the native Win32 modal file picker. Refused in normal production runs (`tools/e2e-ipc.mjs`).
#[tauri::command(async)]
pub fn e2e_open_standalone_file(
    state: State<'_, AppState>,
    path: String,
) -> Result<StandaloneOpenOutcome, String> {
    if !state.is_e2e() {
        return Err("standalone files are only given by path under a test".to_owned());
    }
    let library = state.library();
    state
        .ephemeral
        .register_or_dedup(library.as_deref(), Path::new(&path))
}

#[cfg(test)]
mod tests {
    use super::*;
    use musaeum_library::{Indexer, IndexerConfig, LibraryOptions, LibraryPaths};
    use std::sync::atomic::{AtomicU64, Ordering};

    struct TempDir(PathBuf);

    impl TempDir {
        fn new() -> Self {
            static NEXT: AtomicU64 = AtomicU64::new(0);
            let id = NEXT.fetch_add(1, Ordering::Relaxed);
            let path = std::env::temp_dir().join(format!(
                "musaeum-ephemeral-test-{}-{id}",
                std::process::id()
            ));
            std::fs::create_dir_all(&path).unwrap();
            Self(path)
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn minimal_pdf(marker: &str) -> Vec<u8> {
        format!(
            "%PDF-1.4\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n\
             2 0 obj << /Type /Pages /Kids [] /Count 0 >> endobj\n\
             % {marker}\n%%EOF\n"
        )
        .into_bytes()
    }

    #[test]
    fn registers_ephemeral_books_deduplicates_identical_files_and_cleans_up_on_close() {
        let temp = TempDir::new();
        let app_data = temp.0.join("appdata");
        let outside = temp.0.join("outside");
        std::fs::create_dir_all(&app_data).unwrap();
        std::fs::create_dir_all(&outside).unwrap();

        let md_a = outside.join("Notes on Antiquity.md");
        let md_copy = outside.join("Copy of Notes.md");
        let pdf_file = outside.join("Treatise.PDF");
        let exe_file = outside.join("not-a-book.exe");

        std::fs::write(&md_a, b"# Chapter 1\n\nBody text.\n").unwrap();
        std::fs::write(&md_copy, b"# Chapter 1\n\nBody text.\n").unwrap();
        std::fs::write(&pdf_file, minimal_pdf("alpha")).unwrap();
        std::fs::write(&exe_file, b"MZ...").unwrap();

        let registry = EphemeralRegistry::new(Some(&app_data), Vec::new());

        // Unsupported file extensions are strictly refused.
        assert!(registry.register_or_dedup(None, &exe_file).is_err());
        assert!(
            registry
                .register_or_dedup(None, &outside.join("missing.pdf"))
                .is_err()
        );

        // Standalone Markdown opens with an opaque `eph_<32 hex>` token and negative document_id.
        let StandaloneOpenOutcome::Ephemeral { book: info_md } =
            registry.register_or_dedup(None, &md_a).unwrap()
        else {
            panic!("expected ephemeral book");
        };
        assert!(is_valid_ephemeral_id(&info_md.ephemeral_id));
        assert!(info_md.document_id < 0);
        assert_eq!(info_md.title, "Notes on Antiquity");
        assert_eq!(info_md.layout, "flow");
        assert_eq!(info_md.format, "md");
        assert!(info_md.has_parent_folder);

        // Opening the exact same file OR another copy with identical BLAKE3 bytes reuses the ephemeral tab.
        let StandaloneOpenOutcome::Ephemeral { book: same_path } =
            registry.register_or_dedup(None, &md_a).unwrap()
        else {
            panic!("expected ephemeral book");
        };
        assert_eq!(same_path.ephemeral_id, info_md.ephemeral_id);

        let StandaloneOpenOutcome::Ephemeral { book: same_hash } =
            registry.register_or_dedup(None, &md_copy).unwrap()
        else {
            panic!("expected ephemeral book");
        };
        assert_eq!(same_hash.ephemeral_id, info_md.ephemeral_id);

        // Uppercase `.PDF` with valid magic bytes registers cleanly with a distinct negative document_id.
        let StandaloneOpenOutcome::Ephemeral { book: info_pdf } =
            registry.register_or_dedup(None, &pdf_file).unwrap()
        else {
            panic!("expected ephemeral pdf");
        };
        assert_ne!(info_pdf.ephemeral_id, info_md.ephemeral_id);
        assert!(info_pdf.document_id < 0 && info_pdf.document_id != info_md.document_id);
        assert_eq!(info_pdf.layout, "fixed");
        assert_eq!(info_pdf.format, "pdf");

        // Simulate normalized flow package stored inside app_data/ephemeral-flow/<token> (never in `outside`).
        let cache_dir = registry.cache_dir_for(&info_md.ephemeral_id).unwrap();
        std::fs::create_dir_all(&cache_dir).unwrap();
        std::fs::write(cache_dir.join("musaeum.json"), b"{}").unwrap();
        registry.set_flow_normalized(
            &info_md.ephemeral_id,
            cache_dir.clone(),
            Some("Extracted Title"),
            Some("Author Name".to_owned()),
        );
        assert!(cache_dir.exists());

        // Session-scoped bookmarks work in-memory and never touch `outside`.
        let BookmarkToggleOutcome::Added { bookmark } = registry
            .toggle_bookmark(
                &info_pdf.ephemeral_id,
                &BookmarkTarget::Page {
                    page_index: 3,
                    progression: Some(0.5),
                },
                "",
            )
            .unwrap()
        else {
            panic!("expected bookmark added");
        };
        assert_eq!(bookmark.page_index, Some(3));
        assert_eq!(registry.bookmarks(&info_pdf.ephemeral_id).unwrap().len(), 1);
        let renamed = registry
            .update_bookmark_label(&info_pdf.ephemeral_id, &bookmark.uuid, "Key Theorem")
            .unwrap();
        assert_eq!(renamed.label, "Key Theorem");

        // Forged ephemeral IDs are rejected everywhere.
        assert!(
            registry
                .get("eph_00000000000000000000000000000000")
                .is_none()
        );
        assert!(registry.get("../traversal").is_none());
        assert!(registry.bookmarks("forged").is_err());

        // Closing the ephemeral Markdown tab removes its cache directory on disk immediately.
        assert!(registry.remove(&info_md.ephemeral_id).is_some());
        assert!(!cache_dir.exists());
        assert_eq!(registry.len(), 1);

        registry.clear_all();
        assert_eq!(registry.len(), 0);
    }

    #[test]
    fn deduplicates_against_watched_library_by_canonical_path_and_blake3_hash() {
        let temp = TempDir::new();
        let lib_dir = temp.0.join("lib");
        let shelf_dir = temp.0.join("shelf");
        let downloads_dir = temp.0.join("downloads");
        for dir in [&lib_dir, &shelf_dir, &downloads_dir] {
            std::fs::create_dir_all(dir).unwrap();
        }

        let library_book = shelf_dir.join("canonical.txt");
        let duplicate_outside = downloads_dir.join("downloaded-copy.txt");
        let standalone_unique = downloads_dir.join("unique-draft.txt");

        std::fs::write(&library_book, b"Exact shared book content for BLAKE3 match").unwrap();
        std::fs::write(
            &duplicate_outside,
            b"Exact shared book content for BLAKE3 match",
        )
        .unwrap();
        std::fs::write(&standalone_unique, b"Completely distinct standalone draft").unwrap();

        let library = std::sync::Arc::new(
            Library::open(
                LibraryPaths::in_directory(&lib_dir),
                LibraryOptions::default(),
            )
            .unwrap(),
        );
        library.add_root(&shelf_dir, &[]).unwrap();
        let indexer = Indexer::start(
            std::sync::Arc::clone(&library),
            IndexerConfig::default(),
            None,
        )
        .unwrap();
        indexer.reconcile_now();
        assert!(indexer.wait_until_idle(std::time::Duration::from_secs(10)));
        drop(indexer);

        let registry = EphemeralRegistry::new(Some(&lib_dir), vec![standalone_unique.clone()]);

        // 1. Choosing the exact file inside the watched library returns `LibraryBook`, not `Ephemeral`.
        let by_path = registry
            .register_or_dedup(Some(&library), &library_book)
            .unwrap();
        let StandaloneOpenOutcome::LibraryBook { book: row_by_path } = by_path else {
            panic!("expected LibraryBook match by path");
        };
        assert!(row_by_path.document_id > 0);

        // 2. Choosing an outside copy with identical BLAKE3 bytes also resolves to the existing `LibraryBook`!
        let by_hash = registry
            .register_or_dedup(Some(&library), &duplicate_outside)
            .unwrap();
        let StandaloneOpenOutcome::LibraryBook { book: row_by_hash } = by_hash else {
            panic!("expected LibraryBook match by BLAKE3");
        };
        assert_eq!(row_by_hash.document_id, row_by_path.document_id);
        assert_eq!(registry.len(), 0, "no duplicate ephemeral entry created");

        // 3. Startup CLI path that is genuinely outside the library drains as `Ephemeral`.
        let batch = registry.drain_pending(Some(&library));
        assert_eq!(batch.errors.len(), 0);
        assert_eq!(batch.items.len(), 1);
        assert!(matches!(
            batch.items[0],
            StandaloneOpenOutcome::Ephemeral { .. }
        ));
        assert_eq!(registry.len(), 1);
    }
}
