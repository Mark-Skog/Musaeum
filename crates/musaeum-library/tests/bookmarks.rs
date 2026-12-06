//! Persistent per-document bookmarks (`0009_bookmarks.sql`): upgrading from `v1.3.0` (`v8`),
//! fixed-page and flowing-locator CRUD, toggle idempotency, work/document merges, and strict
//! validation of untrusted inputs.

mod common;

use common::{Fixture, TempDir, epub, options, pdf};
use musaeum_library::{
    BookmarkLocationKind, BookmarkTarget, BookmarkToggleOutcome, Error, Library, LibraryPaths,
    MAX_BOOKMARK_LABEL_BYTES, MAX_BOOKMARK_LOCATOR_BYTES, NewBookmark,
};
use serde_json::json;

#[test]
fn v1_3_0_library_migrates_cleanly_to_v9_and_persists_bookmarks() {
    let dir = TempDir::new();
    let paths = LibraryPaths::in_directory(&dir.0.join("library"));
    std::fs::create_dir_all(&paths.data_dir).unwrap();

    {
        let connection = rusqlite::Connection::open(paths.library_db()).unwrap();
        for migration in [
            include_str!("../migrations/library/0001_initial.sql"),
            include_str!("../migrations/library/0002_reading.sql"),
            include_str!("../migrations/library/0003_flow_reading.sql"),
            include_str!("../migrations/library/0004_annotations.sql"),
            include_str!("../migrations/library/0005_page_region.sql"),
            include_str!("../migrations/library/0006_ocr_quote.sql"),
            include_str!("../migrations/library/0007_taxonomy.sql"),
            include_str!("../migrations/library/0008_beta.sql"),
        ] {
            connection.execute_batch(migration).unwrap();
        }
        connection
            .execute_batch(
                "PRAGMA user_version = 8;
                 PRAGMA application_id = 1297437516;
                 INSERT INTO work (id, title, created_at, updated_at)
                     VALUES (1, 'Memórias Póstumas de Brás Cubas', 100, 100);
                 INSERT INTO document (id, work_id, layout, format, created_at)
                     VALUES (1, 1, 'fixed', 'pdf', 100);
                 INSERT INTO revision (id, document_id, size, origin, created_at)
                     VALUES (1, 1, 4096, 'import', 100);
                 INSERT INTO reading_state (
                     document_id, revision_id, page, u, v, progress, mode,
                     page_turn_animation, zoom, spreads, updated_at
                 ) VALUES (1, 1, 4, 0.0, 0.0, 0.25, 'paginated', 1, 1.0, 'auto', 200);",
            )
            .unwrap();
    }

    let library = Library::open(paths.clone(), options()).unwrap();
    let backups = library.backups().unwrap();
    assert_eq!(backups.len(), 1);
    assert_eq!(backups[0].before_upgrade_from, Some(8));

    assert_eq!(library.reading_state(1).unwrap().unwrap().page, 4);
    assert!(library.bookmarks(1).unwrap().is_empty());

    let outcome = library
        .toggle_bookmark(NewBookmark {
            document_id: 1,
            revision_id: Some(1),
            target: BookmarkTarget::Page {
                page_index: 4,
                progression: Some(0.25),
            },
            label: String::new(),
        })
        .unwrap();
    let BookmarkToggleOutcome::Added { bookmark } = outcome else {
        panic!("expected bookmark to be added");
    };
    assert_eq!(bookmark.document_id, 1);
    assert_eq!(bookmark.revision_id, Some(1));
    assert_eq!(bookmark.location_kind, BookmarkLocationKind::Page);
    assert_eq!(bookmark.page_index, Some(4));
    assert_eq!(&bookmark.uuid[14..15], "7", "UUIDv7 version nibble");
    assert!(!bookmark.label.is_empty());

    drop(library);

    let connection = rusqlite::Connection::open(paths.library_db()).unwrap();
    let version: i64 = connection
        .query_row("PRAGMA user_version", [], |row| row.get(0))
        .unwrap();
    assert_eq!(version, 9);
    let fk_errors: i64 = connection
        .query_row("SELECT count(*) FROM pragma_foreign_key_check", [], |row| {
            row.get(0)
        })
        .unwrap();
    assert_eq!(fk_errors, 0);
}

#[test]
fn fixed_and_flow_bookmark_crud_auto_labels_and_toggle_idempotency() {
    let fixture = Fixture::new();
    let pdf_path = fixture.write("ensaio.pdf", &pdf(12));
    let epub_path = fixture.write(
        "romance.epub",
        &epub("Grande Sertão", &["Guimarães Rosa"], None, 10),
    );
    fixture.settle();

    let fixed_doc = fixture.identity(&pdf_path);
    let flow_doc = fixture.identity(&epub_path);
    let library = fixture.library();

    // Fixed-layout: add page 9 first, then page 2; list must return reading order (page 2, then 9).
    let added_9 = library
        .add_bookmark(NewBookmark {
            document_id: fixed_doc.document,
            revision_id: Some(fixed_doc.revision),
            target: BookmarkTarget::Page {
                page_index: 9,
                progression: Some(0.75),
            },
            label: String::new(),
        })
        .unwrap();
    assert!(
        added_9.label.contains("10"),
        "1-based default page label: {}",
        added_9.label
    );

    let added_2 = library
        .add_bookmark(NewBookmark {
            document_id: fixed_doc.document,
            revision_id: Some(fixed_doc.revision),
            target: BookmarkTarget::Page {
                page_index: 2,
                progression: Some(0.16),
            },
            label: "  Introdução crítica  ".to_owned(),
        })
        .unwrap();
    assert_eq!(added_2.label, "Introdução crítica");

    // Re-adding at the same page with an empty label is idempotent and keeps the user's label.
    let again_2 = library
        .add_bookmark(NewBookmark {
            document_id: fixed_doc.document,
            revision_id: Some(fixed_doc.revision),
            target: BookmarkTarget::Page {
                page_index: 2,
                progression: Some(0.16),
            },
            label: String::new(),
        })
        .unwrap();
    assert_eq!(again_2.id, added_2.id);
    assert_eq!(again_2.uuid, added_2.uuid);
    assert_eq!(again_2.label, "Introdução crítica");

    let listed = library.bookmarks(fixed_doc.document).unwrap();
    assert_eq!(
        listed.iter().map(|b| b.page_index).collect::<Vec<_>>(),
        vec![Some(2), Some(9)]
    );

    // Updating label, then clearing to empty restores default page label.
    let renamed = library
        .update_bookmark_label(&added_2.uuid, "Prefácio do autor")
        .unwrap();
    assert_eq!(renamed.label, "Prefácio do autor");

    let restored_default = library.update_bookmark_label(&added_2.uuid, "   ").unwrap();
    assert!(restored_default.label.contains('3'));

    // Toggling page 2 removes it; toggling again re-creates it.
    let toggled_off = library
        .toggle_bookmark(NewBookmark {
            document_id: fixed_doc.document,
            revision_id: Some(fixed_doc.revision),
            target: BookmarkTarget::Page {
                page_index: 2,
                progression: Some(0.16),
            },
            label: String::new(),
        })
        .unwrap();
    assert_eq!(
        toggled_off,
        BookmarkToggleOutcome::Removed {
            uuid: added_2.uuid.clone()
        }
    );
    assert_eq!(library.bookmarks(fixed_doc.document).unwrap().len(), 1);

    library.remove_bookmark(&added_9.uuid).unwrap();
    assert!(library.bookmarks(fixed_doc.document).unwrap().is_empty());

    // Flowing book: locator auto-defaults to `title` (chapter), then `text.highlight`, and keys on canonical CFI.
    let locator_ch1 = json!({
        "href": "text/0001.xhtml",
        "title": "Capítulo I — Travessia",
        "locations": {
            "cfi": "epubcfi(/6/4!/4/2/1:0)",
            "progression": 0.1,
            "totalProgression": 0.12
        },
        "text": {
            "highlight": "Nonada. Tiros que o senhor ouviu foram de briga de homem não."
        }
    })
    .to_string();

    let BookmarkToggleOutcome::Added { bookmark: flow_bm } = library
        .toggle_bookmark(NewBookmark {
            document_id: flow_doc.document,
            revision_id: Some(flow_doc.revision),
            target: BookmarkTarget::Locator {
                locator_json: locator_ch1,
            },
            label: String::new(),
        })
        .unwrap()
    else {
        panic!("expected flow bookmark to be added");
    };
    assert_eq!(flow_bm.location_kind, BookmarkLocationKind::Locator);
    assert_eq!(flow_bm.label, "Capítulo I — Travessia");
    assert_eq!(flow_bm.progression, Some(0.12));

    // Toggling with the exact same canonical CFI removes it idempotently even if snippet differs.
    let same_cfi_other_meta = json!({
        "href": "text/0001.xhtml",
        "locations": {
            "cfi": "epubcfi(/6/4!/4/2/1:0)",
            "totalProgression": 0.12
        }
    })
    .to_string();
    let removed_flow = library
        .toggle_bookmark(NewBookmark {
            document_id: flow_doc.document,
            revision_id: Some(flow_doc.revision),
            target: BookmarkTarget::Locator {
                locator_json: same_cfi_other_meta,
            },
            label: String::new(),
        })
        .unwrap();
    assert_eq!(
        removed_flow,
        BookmarkToggleOutcome::Removed { uuid: flow_bm.uuid }
    );
}

#[test]
fn merge_works_and_accept_suggestion_preserve_bookmarks_without_fk_errors() {
    let mut fixture = Fixture::new();
    let path_a = fixture.write("edicao-a.pdf", &pdf(8));
    let path_b = fixture.write("edicao-b.pdf", &pdf(10));
    fixture.settle();

    let id_a = fixture.identity(&path_a);
    let id_b = fixture.identity(&path_b);
    let work_a = fixture.instance(&path_a).work_id;
    let work_b = fixture.instance(&path_b).work_id;
    assert_ne!(work_a, work_b);

    let bm_a = fixture
        .library()
        .add_bookmark(NewBookmark {
            document_id: id_a.document,
            revision_id: Some(id_a.revision),
            target: BookmarkTarget::Page {
                page_index: 1,
                progression: Some(0.125),
            },
            label: "Nota na edição A".to_owned(),
        })
        .unwrap();
    let bm_b = fixture
        .library()
        .add_bookmark(NewBookmark {
            document_id: id_b.document,
            revision_id: Some(id_b.revision),
            target: BookmarkTarget::Page {
                page_index: 5,
                progression: Some(0.5),
            },
            label: "Nota na edição B".to_owned(),
        })
        .unwrap();

    let kept_work = fixture.library().merge_works(work_a, &[work_b]).unwrap();
    assert_eq!(kept_work, work_a);

    let merged_bookmarks = fixture.library().bookmarks_of_work(work_a).unwrap();
    assert_eq!(merged_bookmarks.len(), 2);
    assert!(
        merged_bookmarks
            .iter()
            .any(|b| b.uuid == bm_a.uuid && b.label == "Nota na edição A")
    );
    assert!(
        merged_bookmarks
            .iter()
            .any(|b| b.uuid == bm_b.uuid && b.label == "Nota na edição B")
    );

    // Also test document-level suggestion merge (`accept_suggestion`) with both distinct and colliding pages.
    let path_c = fixture.write("substituto.pdf", &pdf(6));
    fixture.settle();
    let id_c_before = fixture.identity(&path_c);
    fixture
        .library()
        .add_bookmark(NewBookmark {
            document_id: id_c_before.document,
            revision_id: Some(id_c_before.revision),
            target: BookmarkTarget::Page {
                page_index: 0,
                progression: Some(0.0),
            },
            label: "Capa original".to_owned(),
        })
        .unwrap();
    fixture
        .library()
        .add_bookmark(NewBookmark {
            document_id: id_c_before.document,
            revision_id: Some(id_c_before.revision),
            target: BookmarkTarget::Page {
                page_index: 2,
                progression: Some(0.4),
            },
            label: "Página compartilhada".to_owned(),
        })
        .unwrap();

    // Remove `substituto.pdf`, reconcile so it becomes absent, then write different PDF bytes at the same path
    // to generate a `SamePath` reconcile suggestion between the new document and the old document.
    std::fs::remove_file(&path_c).unwrap();
    fixture.settle();
    fixture.write("substituto.pdf", &pdf(9));
    fixture.settle();

    let id_c_after = fixture.identity(&path_c);
    assert_ne!(id_c_before.document, id_c_after.document);

    // Add one colliding bookmark (`page_index = 2`) and one distinct bookmark (`page_index = 7`) on the new doc.
    fixture
        .library()
        .add_bookmark(NewBookmark {
            document_id: id_c_after.document,
            revision_id: Some(id_c_after.revision),
            target: BookmarkTarget::Page {
                page_index: 2,
                progression: Some(0.25),
            },
            label: "Página compartilhada nova".to_owned(),
        })
        .unwrap();
    fixture
        .library()
        .add_bookmark(NewBookmark {
            document_id: id_c_after.document,
            revision_id: Some(id_c_after.revision),
            target: BookmarkTarget::Page {
                page_index: 7,
                progression: Some(0.8),
            },
            label: "Apêndice novo".to_owned(),
        })
        .unwrap();

    let suggestions = fixture.library().suggestions(true).unwrap();
    let suggestion = suggestions
        .iter()
        .find(|s| {
            (s.document_id == id_c_after.document
                && s.candidate_document_id == id_c_before.document)
                || (s.document_id == id_c_before.document
                    && s.candidate_document_id == id_c_after.document)
        })
        .expect("SamePath suggestion created");
    let surviving_doc = fixture.library().accept_suggestion(suggestion.id).unwrap();

    let surviving_bms = fixture.library().bookmarks(surviving_doc).unwrap();
    assert_eq!(
        surviving_bms
            .iter()
            .map(|b| b.page_index)
            .collect::<Vec<_>>(),
        vec![Some(0), Some(2), Some(7)]
    );

    fixture.close();
    let connection = rusqlite::Connection::open(fixture.paths.library_db()).unwrap();
    let fk_errors: i64 = connection
        .query_row("SELECT count(*) FROM pragma_foreign_key_check", [], |row| {
            row.get(0)
        })
        .unwrap();
    assert_eq!(fk_errors, 0);
}

#[test]
fn invalid_ids_and_malformed_inputs_are_refused() {
    let fixture = Fixture::new();
    let pdf_path = fixture.write("livro.pdf", &pdf(4));
    fixture.settle();
    let doc = fixture.identity(&pdf_path);
    let library = fixture.library();

    for bad_doc in [0, -1, -999, 999_999] {
        assert!(matches!(
            library.bookmarks(bad_doc),
            Err(Error::NotFound(_))
        ));
        assert!(matches!(
            library.toggle_bookmark(NewBookmark {
                document_id: bad_doc,
                revision_id: None,
                target: BookmarkTarget::Page {
                    page_index: 0,
                    progression: None,
                },
                label: String::new(),
            }),
            Err(Error::NotFound(_))
        ));
    }
    assert!(matches!(
        library.bookmarks_of_work(999_999),
        Err(Error::NotFound(_))
    ));

    // Revision not belonging to document is refused.
    assert!(matches!(
        library.add_bookmark(NewBookmark {
            document_id: doc.document,
            revision_id: Some(999_999),
            target: BookmarkTarget::Page {
                page_index: 0,
                progression: None,
            },
            label: String::new(),
        }),
        Err(Error::Refused(_))
    ));

    // Invalid progressions are refused.
    for bad_prog in [-0.01, 1.01, f64::NAN, f64::INFINITY] {
        assert!(matches!(
            library.add_bookmark(NewBookmark {
                document_id: doc.document,
                revision_id: None,
                target: BookmarkTarget::Page {
                    page_index: 0,
                    progression: Some(bad_prog),
                },
                label: String::new(),
            }),
            Err(Error::Refused(_))
        ));
    }

    // Invalid locator JSONs are refused.
    for bad_locator in [
        String::new(),
        "not json".to_owned(),
        "[]".to_owned(),
        "{}".to_owned(),
        r#"{"locations":{"cfi":"   "}}"#.to_owned(),
        "x".repeat(MAX_BOOKMARK_LOCATOR_BYTES + 1),
    ] {
        assert!(matches!(
            library.add_bookmark(NewBookmark {
                document_id: doc.document,
                revision_id: None,
                target: BookmarkTarget::Locator {
                    locator_json: bad_locator,
                },
                label: String::new(),
            }),
            Err(Error::Refused(_))
        ));
    }

    // Oversized label is refused.
    let too_long = "a".repeat(MAX_BOOKMARK_LABEL_BYTES + 1);
    assert!(matches!(
        library.add_bookmark(NewBookmark {
            document_id: doc.document,
            revision_id: None,
            target: BookmarkTarget::Page {
                page_index: 0,
                progression: None,
            },
            label: too_long.clone(),
        }),
        Err(Error::Refused(_))
    ));

    // Unknown or malformed UUIDs are refused with NotFound.
    for bad_uuid in ["", "not-a-uuid", "019a6f0e-8c00-7000-8000-000000009999"] {
        assert!(matches!(
            library.update_bookmark_label(bad_uuid, "x"),
            Err(Error::NotFound(_))
        ));
        assert!(matches!(
            library.remove_bookmark(bad_uuid),
            Err(Error::NotFound(_))
        ));
    }
}
