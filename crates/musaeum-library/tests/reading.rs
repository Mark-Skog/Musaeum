//! What reading keeps in the library: the position in `library.db` and the pages in `cache.db`, and
//! the first upgrade of an existing library to hold them.

mod common;

use common::{Fixture, TempDir, anchored_highlight, options, pdf, pdf_with_id};
use musaeum_library::{
    DocumentGeometry, Error, Library, LibraryPaths, LineModelRecord, OcrLineRecord, OcrReading,
    PageContentClass, PageContentRecord, PageCropRecord, PageOrientation, PageRecord, ReadingMode,
    ReadingState, Spreads,
};

fn state(page: u32) -> ReadingState {
    ReadingState {
        revision_id: None,
        page,
        u: 0.25,
        v: 0.75,
        progress: 0.5,
        mode: ReadingMode::Continuous,
        page_turn_animation: false,
        zoom: 1.5,
        spreads: Spreads::Double,
        updated_at: 0,
    }
}

#[test]
fn a_position_is_kept_exactly_as_it_was_saved() {
    let mut fixture = Fixture::new();
    let path = fixture.write("book.pdf", &pdf(1));
    fixture.settle();
    let identity = fixture.identity(&path);
    assert_eq!(
        fixture.library().reading_state(identity.document).unwrap(),
        None
    );

    let saved = ReadingState {
        revision_id: Some(identity.revision),
        ..state(41)
    };
    fixture
        .library()
        .save_reading_state(identity.document, &saved)
        .unwrap();
    fixture.close();
    fixture.reopen();

    let loaded = fixture
        .library()
        .reading_state(identity.document)
        .unwrap()
        .unwrap();
    assert!(loaded.updated_at > 0, "the library dates it");
    assert_eq!(
        ReadingState {
            updated_at: 0,
            ..loaded
        },
        saved,
        "every field comes back, the position to the last bit"
    );

    let paginated = ReadingState {
        mode: ReadingMode::Paginated,
        page_turn_animation: true,
        ..saved
    };
    fixture
        .library()
        .save_reading_state(identity.document, &paginated)
        .unwrap();
    let loaded = fixture
        .library()
        .reading_state(identity.document)
        .unwrap()
        .unwrap();
    assert_eq!(loaded.mode, ReadingMode::Paginated);
    assert!(loaded.page_turn_animation);
    assert_eq!((loaded.page, loaded.u, loaded.v), (41, 0.25, 0.75));
}

#[test]
fn a_position_that_makes_no_sense_is_refused() {
    let fixture = Fixture::new();
    let book = fixture.write("book.pdf", &pdf(1));
    let other = fixture.write("other.pdf", &pdf(2));
    fixture.settle();
    let book = fixture.identity(&book);
    let other = fixture.identity(&other);

    let refused = |document, state: &ReadingState| {
        fixture
            .library()
            .save_reading_state(document, state)
            .unwrap_err()
    };
    assert!(matches!(
        refused(
            book.document,
            &ReadingState {
                u: 1.01,
                ..state(0)
            }
        ),
        Error::Refused(_)
    ));
    assert!(matches!(
        refused(
            book.document,
            &ReadingState {
                zoom: f64::NAN,
                ..state(0)
            }
        ),
        Error::Refused(_)
    ));
    assert!(matches!(
        refused(
            book.document,
            &ReadingState {
                revision_id: Some(other.revision),
                ..state(0)
            }
        ),
        Error::Refused(_)
    ));
    assert!(matches!(refused(9_999, &state(0)), Error::NotFound(_)));
    assert_eq!(
        fixture.library().reading_state(book.document).unwrap(),
        None
    );
}

#[test]
fn merging_two_documents_keeps_the_most_recent_position() {
    let fixture = Fixture::new();
    let id = "aabbccddeeff00112233445566778899";
    let original = fixture.write("original.pdf", &pdf_with_id(id, 1));
    fixture.settle();
    let edition = fixture.write("edition.pdf", &pdf_with_id(id, 2));
    fixture.settle();
    let original = fixture.identity(&original);
    let edition = fixture.identity(&edition);

    fixture
        .library()
        .save_reading_state(original.document, &state(3))
        .unwrap();
    std::thread::sleep(std::time::Duration::from_millis(5));
    fixture
        .library()
        .save_reading_state(edition.document, &state(7))
        .unwrap();

    let suggestion = fixture.library().suggestions(true).unwrap()[0].id;
    let merged = fixture.library().accept_suggestion(suggestion).unwrap();
    assert_eq!(merged, original.document);
    let kept = fixture.library().reading_state(merged).unwrap().unwrap();
    assert_eq!(kept.page, 7, "the edition was read last");
}

#[test]
fn the_pages_of_a_file_are_kept_by_its_bytes() {
    let fixture = Fixture::new();
    let hash = [7u8; 32];
    assert_eq!(fixture.library().page_geometry(&hash).unwrap(), None);

    let page = |width_pt, height_pt, orientation| PageRecord {
        width_pt,
        height_pt,
        orientation,
    };
    let geometry = DocumentGeometry {
        pages: vec![
            page(612.0, 792.0, PageOrientation::Portrait),
            page(1224.0, 792.0, PageOrientation::Landscape),
            page(500.0, 510.0, PageOrientation::Square),
        ],
        page_layout: Some("TwoPageRight".to_owned()),
        direction: Some("R2L".to_owned()),
    };
    assert_eq!(geometry.summary(), "mixed");
    fixture
        .library()
        .store_page_geometry(&hash, &geometry)
        .unwrap();
    assert_eq!(
        fixture.library().page_geometry(&hash).unwrap(),
        Some(geometry)
    );

    let shorter = DocumentGeometry {
        pages: vec![page(100.0, 200.0, PageOrientation::Portrait)],
        ..DocumentGeometry::default()
    };
    fixture
        .library()
        .store_page_geometry(&hash, &shorter)
        .unwrap();
    assert_eq!(
        fixture.library().page_geometry(&hash).unwrap(),
        Some(shorter),
        "measuring again replaces all of it"
    );
}

#[test]
fn what_pages_are_made_of_is_kept_a_page_at_a_time_and_summed_up_once_all_are_known() {
    let mut fixture = Fixture::new();
    let hash = [9u8; 32];
    assert_eq!(
        fixture.library().page_content(&hash).unwrap(),
        None,
        "nothing measured yet"
    );

    let page = PageRecord {
        width_pt: 612.0,
        height_pt: 792.0,
        orientation: PageOrientation::Portrait,
    };
    fixture
        .library()
        .store_page_geometry(
            &hash,
            &DocumentGeometry {
                pages: vec![page; 3],
                ..DocumentGeometry::default()
            },
        )
        .unwrap();
    let content = fixture.library().page_content(&hash).unwrap().unwrap();
    assert_eq!(content.unclassified(), vec![0, 1, 2]);
    assert_eq!(content.summary, None);
    assert_eq!(content.is_strictly_uniform, None);

    let record = |class, text_chars, image_coverage| PageContentRecord {
        class,
        text_chars,
        image_coverage,
    };
    fixture
        .library()
        .store_page_content(
            &hash,
            &[
                (0, record(PageContentClass::Scanned, 0, 1.0)),
                (2, record(PageContentClass::Hybrid, 1_200, 0.98)),
                // A page the geometry does not have is ignored.
                (9, record(PageContentClass::Text, 5, 0.0)),
            ],
        )
        .unwrap();
    let content = fixture.library().page_content(&hash).unwrap().unwrap();
    assert_eq!(content.unclassified(), vec![1]);
    assert_eq!(
        content.pages[2],
        Some(record(PageContentClass::Hybrid, 1_200, 0.98))
    );
    assert_eq!(content.summary, None, "not every page is known");
    assert_eq!(content.is_strictly_uniform, None);

    fixture
        .library()
        .store_page_content(&hash, &[(1, record(PageContentClass::Scanned, 3, 1.0))])
        .unwrap();
    fixture.close();
    fixture.reopen();
    let content = fixture.library().page_content(&hash).unwrap().unwrap();
    assert!(content.unclassified().is_empty());
    assert_eq!(content.summary.as_deref(), Some("mixed"));
    assert_eq!(content.is_strictly_uniform, Some(false));

    assert!(matches!(
        fixture
            .library()
            .store_page_content(&hash, &[(0, record(PageContentClass::Text, 0, 2.0))]),
        Err(Error::Refused(_))
    ));
}

/// The schema as Phase 1 shipped it, and what that phase's library would have written in it.
fn a_phase_1_library(paths: &LibraryPaths) {
    std::fs::create_dir_all(&paths.data_dir).unwrap();
    let connection = rusqlite::Connection::open(paths.library_db()).unwrap();
    connection
        .execute_batch(include_str!("../migrations/library/0001_initial.sql"))
        .unwrap();
    connection
        .execute_batch(
            "PRAGMA user_version = 1;
             PRAGMA application_id = 1297437516;
             INSERT INTO work (id, title, created_at, updated_at) VALUES (1, 'Dom Casmurro', 1, 1);
             INSERT INTO document (id, work_id, layout, format, created_at)
                 VALUES (1, 1, 'fixed', 'pdf', 1);
             INSERT INTO revision (id, document_id, size, origin, created_at)
                 VALUES (1, 1, 10, 'import', 1);",
        )
        .unwrap();
}

#[test]
fn a_phase_1_library_is_copied_and_then_upgraded() {
    let directory = TempDir::new();
    let paths = LibraryPaths::in_directory(&directory.0.join("library"));
    a_phase_1_library(&paths);

    let library = Library::open(paths.clone(), options()).unwrap();

    let backups = library.backups().unwrap();
    assert_eq!(backups.len(), 1);
    assert_eq!(backups[0].before_upgrade_from, Some(1));
    let copy = rusqlite::Connection::open(&backups[0].path).unwrap();
    let version: i64 = copy
        .query_row("PRAGMA user_version", [], |row| row.get(0))
        .unwrap();
    assert_eq!(version, 1, "the copy is the way back to the old schema");

    assert_eq!(library.document(1).unwrap().title, "Dom Casmurro");
    library
        .save_reading_state(
            1,
            &ReadingState {
                revision_id: Some(1),
                ..state(0)
            },
        )
        .unwrap();
    assert_eq!(
        library.reading_state(1).unwrap().unwrap().revision_id,
        Some(1)
    );
    drop(library);

    let reopened = Library::open(paths, options()).unwrap();
    assert_eq!(
        reopened.backups().unwrap().len(),
        1,
        "nothing to upgrade the second time"
    );
}

#[test]
fn the_lines_of_a_scanned_page_are_kept_by_version_and_only_for_pages_the_file_has() {
    let mut fixture = Fixture::new();
    let hash = [7u8; 32];
    let page = PageRecord {
        width_pt: 595.0,
        height_pt: 842.0,
        orientation: PageOrientation::Portrait,
    };
    fixture
        .library()
        .store_page_geometry(
            &hash,
            &DocumentGeometry {
                pages: vec![page; 3],
                ..DocumentGeometry::default()
            },
        )
        .unwrap();
    assert_eq!(
        fixture
            .library()
            .pages_without_line_model(&hash, &[2, 0, 1, 7], 1)
            .unwrap(),
        vec![2, 0, 1],
        "every page of the file is missing, in the order asked, and page 7 is not one"
    );

    let record = |page: u32, version: u32, page_hash: u64| LineModelRecord {
        page,
        version,
        page_hash,
        model: format!("MLIN page {page}").into_bytes(),
    };
    fixture
        .library()
        .store_line_models(
            &hash,
            &[
                // All 64 bits survive SQLite's signed integer.
                record(0, 1, 0xF0E1_D2C3_B4A5_9687),
                record(2, 1, 1),
                // A page the geometry does not have is skipped.
                record(9, 1, 2),
            ],
        )
        .unwrap();
    fixture.close();
    fixture.reopen();
    let library = fixture.library();
    assert_eq!(
        library.line_model(&hash, 0, 1).unwrap(),
        Some(record(0, 1, 0xF0E1_D2C3_B4A5_9687))
    );
    assert_eq!(library.line_model(&hash, 9, 1).unwrap(), None);
    assert_eq!(
        library.line_model(&hash, 0, 2).unwrap(),
        None,
        "another detector's model counts as none"
    );
    assert_eq!(
        library
            .pages_without_line_model(&hash, &[0, 1, 2], 1)
            .unwrap(),
        vec![1]
    );
    assert_eq!(
        library
            .pages_without_line_model(&hash, &[0, 1, 2], 2)
            .unwrap(),
        vec![0, 1, 2],
        "a new detector traces every page again"
    );

    // Tracing again replaces the page's model.
    library
        .store_line_models(&hash, &[record(2, 2, 3)])
        .unwrap();
    assert_eq!(library.line_model(&hash, 2, 1).unwrap(), None);
    assert_eq!(
        library.line_model(&hash, 2, 2).unwrap(),
        Some(record(2, 2, 3))
    );

    assert!(matches!(
        library.store_line_models(
            &hash,
            &[LineModelRecord {
                model: Vec::new(),
                ..record(1, 1, 0)
            }]
        ),
        Err(Error::Refused(_))
    ));
    assert!(matches!(
        library.store_line_models(&hash, &[record(1, 0, 0)]),
        Err(Error::Refused(_))
    ));
}

#[test]
fn what_the_ocr_read_is_kept_line_by_line_for_the_reading_that_read_it() {
    let mut fixture = Fixture::new();
    let hash = [9u8; 32];
    let reading = OcrReading {
        lines_version: 2,
        ocr_version: 1,
        languages: "por+eng",
    };
    let line = |line: u32, text: &str| OcrLineRecord {
        line,
        words: format!(
            r#"{{"words":[["{text}",0.0,1.0,96.0]],"confidence":96.0,"flipped":false}}"#
        ),
    };
    assert!(
        fixture
            .library()
            .ocr_lines(&hash, 3, reading, &[0, 1])
            .unwrap()
            .is_empty()
    );
    fixture
        .library()
        .store_ocr_lines(&hash, 3, reading, &[line(4, "Lisboa"), line(1, "Porto")])
        .unwrap();
    fixture.close();
    fixture.reopen();
    let library = fixture.library();
    assert_eq!(
        library.ocr_lines(&hash, 3, reading, &[1, 2, 4]).unwrap(),
        vec![line(1, "Porto"), line(4, "Lisboa")],
        "the lines asked for that were read, in the order asked"
    );
    assert!(
        library
            .ocr_lines(&hash, 2, reading, &[1])
            .unwrap()
            .is_empty(),
        "another page"
    );
    for other in [
        OcrReading {
            lines_version: 3,
            ..reading
        },
        OcrReading {
            ocr_version: 2,
            ..reading
        },
        OcrReading {
            languages: "eng",
            ..reading
        },
    ] {
        assert!(
            library
                .ocr_lines(&hash, 3, other, &[1, 4])
                .unwrap()
                .is_empty(),
            "read by another detector, OCR or languages counts as unread: {other:?}"
        );
    }

    // Read again by a newer OCR, a line is replaced.
    let newer = OcrReading {
        ocr_version: 2,
        ..reading
    };
    library
        .store_ocr_lines(&hash, 3, newer, &[line(1, "Braga")])
        .unwrap();
    assert!(
        library
            .ocr_lines(&hash, 3, reading, &[1])
            .unwrap()
            .is_empty()
    );
    assert_eq!(
        library.ocr_lines(&hash, 3, newer, &[1]).unwrap(),
        vec![line(1, "Braga")]
    );

    for (bad_reading, bad_line) in [
        (
            reading,
            OcrLineRecord {
                line: 0,
                words: "not json".to_owned(),
            },
        ),
        (
            reading,
            OcrLineRecord {
                line: 0,
                words: format!("\"{}\"", "a".repeat(musaeum_library::MAX_OCR_LINE_BYTES)),
            },
        ),
        (
            OcrReading {
                languages: "",
                ..reading
            },
            line(0, "Faro"),
        ),
        (
            OcrReading {
                ocr_version: 0,
                ..reading
            },
            line(0, "Faro"),
        ),
    ] {
        assert!(matches!(
            library.store_ocr_lines(&hash, 3, bad_reading, &[bad_line]),
            Err(Error::Refused(_))
        ));
    }
    assert!(
        library
            .ocr_lines(&hash, 3, reading, &[0])
            .unwrap()
            .is_empty()
    );
}

#[test]
fn what_the_ocr_read_is_a_scanned_page_s_text_for_the_full_text_index() {
    let fixture = Fixture::new();
    let library = fixture.library();
    let hash = [7u8; 32];
    let reading = OcrReading {
        lines_version: 2,
        ocr_version: 1,
        languages: "por+eng",
    };
    // As the reader writes a line (`encode_line`), the keys in serde_json's order.
    let line = |line: u32, words: &[&str]| OcrLineRecord {
        line,
        words: format!(
            r#"{{"confidence":91.5,"flipped":false,"words":[{}]}}"#,
            words
                .iter()
                .enumerate()
                .map(|(at, word)| format!(r#"["{word}",{}.0,{}.5,90.0]"#, at, at))
                .collect::<Vec<_>>()
                .join(",")
        ),
    };
    library
        .store_ocr_lines(
            &hash,
            2,
            reading,
            &[
                line(3, &["estantes", "de", "ferro"]),
                line(1, &["Um", "prédio", "novo,"]),
            ],
        )
        .unwrap();
    library
        .store_ocr_lines(&hash, 0, reading, &[line(0, &["Capítulo"]), line(2, &[])])
        .unwrap();
    let pages = library.ocr_page_texts(&hash).unwrap();
    assert_eq!(
        pages.into_iter().collect::<Vec<_>>(),
        vec![
            (0, "Capítulo".to_owned()),
            (2, "Um prédio novo,\nestantes de ferro".to_owned()),
        ],
        "each page's lines in the model's order, a line with no words left out"
    );
    assert!(library.ocr_page_texts(&[8u8; 32]).unwrap().is_empty());
}

#[test]
fn clearing_the_lines_and_the_ocr_forgets_them_and_keeps_every_annotation() {
    let fixture = Fixture::new();
    let path = fixture.write("escaneado.pdf", &pdf(31));
    fixture.settle();
    let book = fixture.identity(&path);
    let library = fixture.library();
    let hash = fixture.document_at(&path).revisions[0]
        .blake3
        .clone()
        .unwrap();
    let hash: [u8; 32] = (0..32)
        .map(|at| u8::from_str_radix(&hash[at * 2..at * 2 + 2], 16).unwrap())
        .collect::<Vec<_>>()
        .try_into()
        .unwrap();
    library
        .store_page_geometry(
            &hash,
            &DocumentGeometry {
                pages: vec![
                    PageRecord {
                        width_pt: 595.0,
                        height_pt: 842.0,
                        orientation: PageOrientation::Portrait,
                    };
                    2
                ],
                ..DocumentGeometry::default()
            },
        )
        .unwrap();
    library
        .store_line_models(
            &hash,
            &[LineModelRecord {
                page: 0,
                version: 2,
                page_hash: 7,
                model: vec![1; 300],
            }],
        )
        .unwrap();
    let reading = OcrReading {
        lines_version: 2,
        ocr_version: 1,
        languages: "por+eng",
    };
    library
        .store_ocr_lines(
            &hash,
            0,
            reading,
            &[OcrLineRecord {
                line: 0,
                words: r#"{"confidence":90.0,"flipped":false,"words":[["lido",0.0,1.0,90.0]]}"#
                    .to_owned(),
            }],
        )
        .unwrap();
    let mut marked = anchored_highlight(book.document, book.revision);
    marked.quote = Some("lido pelo OCR".to_owned());
    marked.quote_source = musaeum_library::QuoteSource::Ocr;
    let made = library.create_annotation(marked).unwrap();

    let before = library.cache_report().unwrap();
    assert_eq!((before.line_pages, before.ocr_lines), (1, 1));
    assert_eq!(before.line_bytes, 300);
    assert!(before.ocr_bytes > 0 && before.database_bytes > 0);
    assert!(before.total_bytes >= before.database_bytes);

    assert_eq!(library.clear_lines_and_ocr().unwrap(), (1, 1));
    let after = library.cache_report().unwrap();
    assert_eq!(
        (
            after.line_pages,
            after.line_bytes,
            after.ocr_lines,
            after.ocr_bytes
        ),
        (0, 0, 0, 0)
    );
    assert!(library.line_model(&hash, 0, 2).unwrap().is_none());
    assert!(
        library
            .ocr_lines(&hash, 0, reading, &[0])
            .unwrap()
            .is_empty()
    );

    // The annotation and its quote are the library's, untouched.
    let kept = library.annotations(book.document, true).unwrap();
    let again = kept
        .iter()
        .find(|annotation| annotation.uuid == made.uuid)
        .unwrap();
    assert_eq!(again.quote.as_deref(), Some("lido pelo OCR"));
    assert_eq!(again, &made);
    // Cleared again: nothing to forget.
    assert_eq!(library.clear_lines_and_ocr().unwrap(), (0, 0));
}

#[test]
fn page_crops_persist_by_blake3_and_version_and_upgrade_v7_cache_cleanly() {
    let directory = TempDir::new();
    let paths = LibraryPaths::in_directory(&directory.0.join("library"));
    std::fs::create_dir_all(&paths.cache_dir).unwrap();

    // Build a v7 `cache.db` (Block 4B-1 / v1.3.0) with existing `page_geometry` data.
    let hash = [0x42u8; 32];
    {
        let connection = rusqlite::Connection::open(paths.cache_db()).unwrap();
        connection
            .execute_batch(include_str!("../migrations/cache/0001_initial.sql"))
            .unwrap();
        connection
            .execute_batch(include_str!("../migrations/cache/0002_page_geometry.sql"))
            .unwrap();
        connection
            .execute_batch(include_str!("../migrations/cache/0003_page_content.sql"))
            .unwrap();
        connection
            .execute_batch(include_str!("../migrations/cache/0004_line_model.sql"))
            .unwrap();
        connection
            .execute_batch(include_str!("../migrations/cache/0005_ocr_line.sql"))
            .unwrap();
        connection
            .execute_batch(include_str!("../migrations/cache/0006_fulltext.sql"))
            .unwrap();
        connection
            .execute_batch(include_str!(
                "../migrations/cache/0007_fulltext_ocr_again.sql"
            ))
            .unwrap();
        connection
            .execute_batch(
                "PRAGMA application_id = 0x4D555343;
                 PRAGMA user_version = 7;",
            )
            .unwrap();
        connection
            .execute(
                "INSERT INTO document_geometry
                     (blake3, page_count, summary, portrait, landscape, square, created_at)
                 VALUES (?1, 3, 'portrait', 3, 0, 0, 100)",
                [hash.as_slice()],
            )
            .unwrap();
        for p in 0..3 {
            connection
                .execute(
                    "INSERT INTO page_geometry (blake3, page, width_pt, height_pt, orientation)
                     VALUES (?1, ?2, 600.0, 800.0, 'portrait')",
                    rusqlite::params![hash.as_slice(), p],
                )
                .unwrap();
        }
    }

    // Opening the library upgrades `cache.db` from v7 -> v8 without losing `page_geometry`.
    let library = Library::open(paths.clone(), options()).unwrap();
    assert_eq!(
        library.page_geometry(&hash).unwrap().unwrap().pages.len(),
        3
    );
    assert!(library.page_crops(&hash, 1).unwrap().is_empty());
    assert_eq!(
        library.pages_without_crop(&hash, 3, 1).unwrap(),
        vec![0, 1, 2]
    );

    // Store crops for pages 0 and 2 (including a full crop on page 2, e.g. blank page).
    let stored = [
        PageCropRecord {
            page: 0,
            version: 1,
            left: 0.125,
            top: 0.10,
            right: 0.875,
            bottom: 0.91,
        },
        PageCropRecord {
            page: 2,
            version: 1,
            left: 0.0,
            top: 0.0,
            right: 1.0,
            bottom: 1.0,
        },
    ];
    library.store_page_crops(&hash, &stored).unwrap();
    assert_eq!(library.pages_without_crop(&hash, 3, 1).unwrap(), vec![1]);
    // Asking for a newer detector version treats v1 records as missing.
    assert_eq!(
        library.pages_without_crop(&hash, 3, 2).unwrap(),
        vec![0, 1, 2]
    );

    // Invalid crop bounds are strictly refused.
    assert!(matches!(
        library.store_page_crops(
            &hash,
            &[PageCropRecord {
                page: 1,
                version: 1,
                left: 0.8,
                top: 0.1,
                right: 0.2,
                bottom: 0.9,
            }],
        ),
        Err(Error::Refused(_))
    ));

    drop(library);

    // Reopen returns cached crops immediately.
    let reopened = Library::open(paths, options()).unwrap();
    let loaded = reopened.page_crops(&hash, 1).unwrap();
    assert_eq!(loaded.len(), 2);
    assert_eq!(loaded[0].page, 0);
    assert!((loaded[0].left - 0.125).abs() < 1e-6);
    assert!((loaded[0].bottom - 0.91).abs() < 1e-6);
    assert_eq!(loaded[1].page, 2);
    assert_eq!((loaded[1].left, loaded[1].right), (0.0, 1.0));

    //Standalone / ephemeral file hash (with no `document` or `page_geometry` row) also works!
    let standalone_hash = [0x99u8; 32];
    reopened
        .store_page_crops(
            &standalone_hash,
            &[PageCropRecord {
                page: 0,
                version: 1,
                left: 0.15,
                top: 0.12,
                right: 0.85,
                bottom: 0.88,
            }],
        )
        .unwrap();
    assert_eq!(reopened.page_crops(&standalone_hash, 1).unwrap().len(), 1);
}
