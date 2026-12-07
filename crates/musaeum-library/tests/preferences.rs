//! The person's preferences: their defaults, what is kept, and what is refused.

mod common;

use common::TempDir;
use musaeum_i18n::{Locale, set_locale};
use musaeum_library::{
    COVER_DEFAULT_WIDTH, COVER_MAX_WIDTH, COVER_MIN_WIDTH, Error, Motion, PAGE_CONTRAST_DEFAULT,
    PAGE_CONTRAST_MAX, PAGE_CONTRAST_MIN, PageColorFilter, PageTurnStyle, PreferencesPatch,
    PreferencesStore, SCAN_GAMMA_DEFAULT, SCAN_GAMMA_MAX, SCAN_GAMMA_MIN, SIDEBAR_DEFAULT_WIDTH,
    SIDEBAR_MAX_WIDTH, SIDEBAR_MIN_WIDTH, Theme, clamp_cover_width, clamp_page_contrast,
    clamp_scan_gamma, clamp_sidebar_width,
};

fn patch() -> PreferencesPatch {
    PreferencesPatch::default()
}

#[test]
fn nothing_chosen_is_every_default_and_writes_nothing() {
    let dir = TempDir::new();
    let path = dir.0.join("preferences.db");
    let store = PreferencesStore::open(&path).unwrap();
    let preferences = store.load().unwrap();
    assert_eq!(preferences.language, "pt-BR");
    assert_eq!(preferences.theme, Theme::System);
    assert_eq!(preferences.motion, Motion::System);
    assert_eq!(preferences.page_turn_style, PageTurnStyle::Curl);
    assert_eq!(preferences.page_color_filter, PageColorFilter::None);
    assert_eq!(preferences.page_contrast, PAGE_CONTRAST_DEFAULT);
    assert_eq!(preferences.scan_gamma, SCAN_GAMMA_DEFAULT);
    assert!(!preferences.auto_crop);
    assert_eq!(preferences.annotation_author, "");
    assert_eq!(preferences.ocr_languages, ["por", "eng"]);
    assert_eq!(preferences.sidebar_width, SIDEBAR_DEFAULT_WIDTH);
    assert!(!preferences.sidebar_collapsed);
    assert!(!preferences.show_empty_sidebar_sections);
    assert_eq!(preferences.cover_width, COVER_DEFAULT_WIDTH);
    assert!(!preferences.show_sidebar_counts);
    assert!(!path.exists(), "reading wrote nothing");
}

#[test]
fn what_is_chosen_is_kept_and_read_again_after_reopening() {
    let dir = TempDir::new();
    let path = dir.0.join("sub").join("preferences.db");
    let store = PreferencesStore::open(&path).unwrap();
    let after = store
        .update(&PreferencesPatch {
            language: Some("en".to_owned()),
            theme: Some("dark".to_owned()),
            motion: Some("reduce".to_owned()),
            page_turn_style: Some("slide".to_owned()),
            page_color_filter: Some("sepia".to_owned()),
            page_contrast: Some(1.25),
            scan_gamma: Some(1.15),
            auto_crop: Some(true),
            annotation_author: Some("  Ana Leitora  ".to_owned()),
            ocr_languages: Some(vec!["eng".to_owned(), "por".to_owned(), "eng".to_owned()]),
            sidebar_width: Some(312),
            sidebar_collapsed: Some(true),
            show_empty_sidebar_sections: Some(true),
            cover_width: Some(216),
            show_sidebar_counts: Some(true),
        })
        .unwrap();
    assert_eq!(after.language, "en");
    assert_eq!(after.locale(), Locale::English);
    assert_eq!(after.page_turn_style, PageTurnStyle::Slide);
    assert_eq!(after.page_color_filter, PageColorFilter::Sepia);
    assert_eq!(after.page_contrast, 1.25);
    assert_eq!(after.scan_gamma, 1.15);
    assert!(after.auto_crop);
    assert_eq!(after.annotation_author, "Ana Leitora", "trimmed");
    assert_eq!(after.ocr_languages, ["eng", "por"], "each once, in order");
    assert_eq!(after.sidebar_width, 312);
    assert!(after.sidebar_collapsed);
    assert!(after.show_empty_sidebar_sections);
    drop(store);

    let again = PreferencesStore::open(&path).unwrap().load().unwrap();
    assert_eq!(again, after);
    assert!(
        again.theme == Theme::Dark
            && again.motion == Motion::Reduce
            && again.page_turn_style == PageTurnStyle::Slide
    );

    // One preference changes; the others stay.
    let store = PreferencesStore::open(&path).unwrap();
    let changed = store
        .update(&PreferencesPatch {
            theme: Some("light".to_owned()),
            ..patch()
        })
        .unwrap();
    assert_eq!(changed.theme, Theme::Light);
    assert_eq!(changed.annotation_author, "Ana Leitora");
    assert!(store.chosen_at("theme").unwrap().is_some());
    assert!(store.chosen_at("nothing").unwrap().is_none());
}

#[test]
fn a_bad_value_is_refused_and_nothing_of_its_patch_is_kept() {
    let dir = TempDir::new();
    let path = dir.0.join("preferences.db");
    let store = PreferencesStore::open(&path).unwrap();
    store
        .update(&PreferencesPatch {
            annotation_author: Some("Ana".to_owned()),
            ..patch()
        })
        .unwrap();
    let bad = [
        PreferencesPatch {
            language: Some("es".to_owned()),
            ..patch()
        },
        PreferencesPatch {
            theme: Some("sepia".to_owned()),
            ..patch()
        },
        PreferencesPatch {
            motion: Some("fast".to_owned()),
            ..patch()
        },
        PreferencesPatch {
            annotation_author: Some("a\u{7}b".to_owned()),
            ..patch()
        },
        PreferencesPatch {
            annotation_author: Some("x".repeat(129)),
            ..patch()
        },
        PreferencesPatch {
            ocr_languages: Some(Vec::new()),
            ..patch()
        },
        PreferencesPatch {
            ocr_languages: Some(vec!["POR".to_owned()]),
            ..patch()
        },
        PreferencesPatch {
            ocr_languages: Some(vec!["../x".to_owned()]),
            ..patch()
        },
        PreferencesPatch {
            ocr_languages: Some(
                ["por", "eng", "spa", "fra", "deu"]
                    .map(str::to_owned)
                    .to_vec(),
            ),
            ..patch()
        },
        // A good value beside a bad one: neither is kept.
        PreferencesPatch {
            theme: Some("dark".to_owned()),
            language: Some("xx".to_owned()),
            ..patch()
        },
    ];
    for refused in bad {
        assert!(
            matches!(store.update(&refused), Err(Error::Refused(_))),
            "{refused:?}"
        );
    }
    let now = store.load().unwrap();
    assert_eq!(now.theme, Theme::System);
    assert_eq!(now.annotation_author, "Ana");
}

#[test]
fn a_refusal_is_written_in_the_language_of_the_interface() {
    let dir = TempDir::new();
    let store = PreferencesStore::open(&dir.0.join("preferences.db")).unwrap();
    let refused = |store: &PreferencesStore| match store.update(&PreferencesPatch {
        theme: Some("sepia".to_owned()),
        ..patch()
    }) {
        Err(Error::Refused(reason)) => reason,
        other => panic!("{other:?}"),
    };
    set_locale(Locale::English);
    let english = refused(&store);
    set_locale(Locale::PtBr);
    let portuguese = refused(&store);
    assert_eq!(english, "sepia is not a theme");
    assert_eq!(portuguese, "sepia não é um tema");
}

#[test]
fn what_cannot_be_read_falls_back_and_what_is_unknown_is_left_alone() {
    let dir = TempDir::new();
    let path = dir.0.join("preferences.db");
    let store = PreferencesStore::open(&path).unwrap();
    store
        .update(&PreferencesPatch {
            language: Some("en".to_owned()),
            annotation_author: Some("Ana".to_owned()),
            ..patch()
        })
        .unwrap();
    drop(store);
    {
        let connection = rusqlite::Connection::open(&path).unwrap();
        connection
            .execute_batch(
                r#"UPDATE preference SET value = '"klingon"' WHERE key = 'language';
                   INSERT INTO preference VALUES ('ocrLanguages', '[]', 0);
                   INSERT INTO preference VALUES ('fromTheFuture', '{"a": 1}', 0);"#,
            )
            .unwrap();
    }
    let store = PreferencesStore::open(&path).unwrap();
    let read = store.load().unwrap();
    assert_eq!(read.language, "pt-BR", "unreadable: the default");
    assert_eq!(
        read.ocr_languages,
        ["por", "eng"],
        "out of bounds: the default"
    );
    assert_eq!(read.annotation_author, "Ana", "the rest as kept");
    store
        .update(&PreferencesPatch {
            theme: Some("dark".to_owned()),
            ..patch()
        })
        .unwrap();
    drop(store);
    let connection = rusqlite::Connection::open(&path).unwrap();
    let future: String = connection
        .query_row(
            "SELECT value FROM preference WHERE key = 'fromTheFuture'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(future, r#"{"a": 1}"#);
}

#[test]
fn a_file_that_is_not_ours_is_refused_untouched() {
    let dir = TempDir::new();
    let path = dir.0.join("preferences.db");
    {
        let connection = rusqlite::Connection::open(&path).unwrap();
        connection
            .execute_batch("CREATE TABLE theirs (x);")
            .unwrap();
    }
    assert!(matches!(
        PreferencesStore::open(&path),
        Err(Error::NotOurDatabase(_))
    ));
    let connection = rusqlite::Connection::open(&path).unwrap();
    let tables: i64 = connection
        .query_row("SELECT count(*) FROM sqlite_schema", [], |row| row.get(0))
        .unwrap();
    assert_eq!(tables, 1);
}

#[test]
fn sidebar_width_is_clamped_and_corrupted_values_fall_back() {
    assert_eq!(clamp_sidebar_width(50), SIDEBAR_MIN_WIDTH);
    assert_eq!(clamp_sidebar_width(900), SIDEBAR_MAX_WIDTH);
    assert_eq!(clamp_sidebar_width(240), SIDEBAR_DEFAULT_WIDTH);

    let dir = TempDir::new();
    let path = dir.0.join("preferences.db");
    let store = PreferencesStore::open(&path).unwrap();
    let low = store
        .update(&PreferencesPatch {
            sidebar_width: Some(50),
            ..patch()
        })
        .unwrap();
    assert_eq!(low.sidebar_width, SIDEBAR_MIN_WIDTH);
    let high = store
        .update(&PreferencesPatch {
            sidebar_width: Some(900),
            ..patch()
        })
        .unwrap();
    assert_eq!(high.sidebar_width, SIDEBAR_MAX_WIDTH);
    drop(store);

    {
        let connection = rusqlite::Connection::open(&path).unwrap();
        connection
            .execute_batch(
                r#"UPDATE preference SET value = '50' WHERE key = 'sidebarWidth';
                   INSERT INTO preference VALUES ('sidebarCollapsed', '"bad"', 0);
                   INSERT INTO preference VALUES ('showEmptySidebarSections', '123', 0);"#,
            )
            .unwrap();
    }
    let clamped = PreferencesStore::open(&path).unwrap().load().unwrap();
    assert_eq!(clamped.sidebar_width, SIDEBAR_MIN_WIDTH);
    assert!(!clamped.sidebar_collapsed);
    assert!(!clamped.show_empty_sidebar_sections);

    {
        let connection = rusqlite::Connection::open(&path).unwrap();
        connection
            .execute_batch(r#"UPDATE preference SET value = '"bad"' WHERE key = 'sidebarWidth';"#)
            .unwrap();
    }
    let fallback = PreferencesStore::open(&path).unwrap().load().unwrap();
    assert_eq!(fallback.sidebar_width, SIDEBAR_DEFAULT_WIDTH);
}

#[test]
fn cover_width_and_sidebar_counts_clamp_and_fallback() {
    assert_eq!(clamp_cover_width(40), COVER_MIN_WIDTH);
    assert_eq!(clamp_cover_width(999), COVER_MAX_WIDTH);
    assert_eq!(clamp_cover_width(168), COVER_DEFAULT_WIDTH);

    let dir = TempDir::new();
    let path = dir.0.join("preferences.db");
    let store = PreferencesStore::open(&path).unwrap();

    let saved = store
        .update(&PreferencesPatch {
            cover_width: Some(40),
            show_sidebar_counts: Some(true),
            ..patch()
        })
        .unwrap();
    assert_eq!(saved.cover_width, COVER_MIN_WIDTH);
    assert!(saved.show_sidebar_counts);

    let saved_high = store
        .update(&PreferencesPatch {
            cover_width: Some(500),
            ..patch()
        })
        .unwrap();
    assert_eq!(saved_high.cover_width, COVER_MAX_WIDTH);
    drop(store);

    {
        let connection = rusqlite::Connection::open(&path).unwrap();
        connection
            .execute_batch(
                r#"UPDATE preference SET value = '"bad"' WHERE key = 'coverWidth';
                   UPDATE preference SET value = '123' WHERE key = 'showSidebarCounts';"#,
            )
            .unwrap();
    }

    let fallback = PreferencesStore::open(&path).unwrap().load().unwrap();
    assert_eq!(fallback.cover_width, COVER_DEFAULT_WIDTH);
    assert!(!fallback.show_sidebar_counts);
}

#[test]
fn page_turn_style_persists_validates_and_migrates_legacy_databases_defaulting_to_curl() {
    let dir = TempDir::new();
    let legacy_path = dir.0.join("legacy-v1-preferences.db");
    // Simulate a v1.0.0–v1.2.0 preferences.db that predates `pageTurnStyle`.
    {
        let connection = rusqlite::Connection::open(&legacy_path).unwrap();
        connection
            .execute_batch(
                r#"PRAGMA application_id = 0x4D555350;
                   PRAGMA user_version = 1;
                   CREATE TABLE preference (
                       key TEXT PRIMARY KEY CHECK (length(key) BETWEEN 1 AND 64),
                       value TEXT NOT NULL CHECK (json_valid(value) AND length(value) <= 4096),
                       updated_at INTEGER NOT NULL
                   ) STRICT, WITHOUT ROWID;
                   INSERT INTO preference VALUES ('language', '"en"', 1700000000000);
                   INSERT INTO preference VALUES ('theme', '"dark"', 1700000000000);"#,
            )
            .unwrap();
    }

    let store = PreferencesStore::open(&legacy_path).unwrap();
    let migrated = store.load().unwrap();
    assert_eq!(migrated.language, "en");
    assert_eq!(migrated.theme, Theme::Dark);
    assert_eq!(migrated.page_turn_style, PageTurnStyle::Curl);
    assert!(store.chosen_at("pageTurnStyle").unwrap().is_none());

    // Round-trip all three modes.
    for (raw, expected) in [
        ("slide", PageTurnStyle::Slide),
        ("none", PageTurnStyle::None),
        ("curl", PageTurnStyle::Curl),
    ] {
        let updated = store
            .update(&PreferencesPatch {
                page_turn_style: Some(raw.to_owned()),
                ..patch()
            })
            .unwrap();
        assert_eq!(updated.page_turn_style, expected);
        let serialized = serde_json::to_value(&updated).unwrap();
        assert_eq!(serialized["pageTurnStyle"], raw);
    }

    // Reject invalid values in both locales without altering saved preferences.
    for invalid in ["flip", "CURL", "", "3d"] {
        set_locale(Locale::English);
        let err_en = store
            .update(&PreferencesPatch {
                page_turn_style: Some(invalid.to_owned()),
                ..patch()
            })
            .unwrap_err();
        assert!(
            matches!(err_en, Error::Refused(ref msg) if msg.contains("is not a page-turn style"))
        );

        set_locale(Locale::PtBr);
        let err_pt = store
            .update(&PreferencesPatch {
                page_turn_style: Some(invalid.to_owned()),
                ..patch()
            })
            .unwrap_err();
        assert!(
            matches!(err_pt, Error::Refused(ref msg) if msg.contains("não é um modo de virada de página"))
        );
    }
    assert_eq!(store.load().unwrap().page_turn_style, PageTurnStyle::Curl);
    drop(store);

    // Corrupted JSON value on disk safely falls back to `Curl`.
    {
        let connection = rusqlite::Connection::open(&legacy_path).unwrap();
        connection
            .execute_batch(
                r#"UPDATE preference SET value = '"origami"' WHERE key = 'pageTurnStyle';"#,
            )
            .unwrap();
    }
    let fallback = PreferencesStore::open(&legacy_path)
        .unwrap()
        .load()
        .unwrap();
    assert_eq!(fallback.page_turn_style, PageTurnStyle::Curl);
}

#[test]
fn reading_color_filters_persist_clamp_reject_avoid_noop_writes_and_migrate_v1_3_databases() {
    assert_eq!(clamp_page_contrast(0.1), PAGE_CONTRAST_MIN);
    assert_eq!(clamp_page_contrast(9.5), PAGE_CONTRAST_MAX);
    assert_eq!(clamp_page_contrast(1.3), 1.3);
    assert_eq!(clamp_page_contrast(f64::NAN), PAGE_CONTRAST_DEFAULT);
    assert_eq!(clamp_scan_gamma(0.1), SCAN_GAMMA_MIN);
    assert_eq!(clamp_scan_gamma(4.0), SCAN_GAMMA_MAX);
    assert_eq!(clamp_scan_gamma(1.2), 1.2);
    assert_eq!(clamp_scan_gamma(f64::INFINITY), SCAN_GAMMA_DEFAULT);

    let dir = TempDir::new();

    // 1. No-op patches on an untouched store never create `preferences.db`.
    let untouched_path = dir.0.join("untouched-preferences.db");
    let untouched = PreferencesStore::open(&untouched_path).unwrap();
    assert_eq!(
        untouched.update(&patch()).unwrap().page_color_filter,
        PageColorFilter::None
    );
    assert!(!untouched_path.exists());
    let unchanged_defaults = untouched
        .update(&PreferencesPatch {
            page_color_filter: Some("none".to_owned()),
            page_contrast: Some(1.0),
            scan_gamma: Some(1.0),
            ..patch()
        })
        .unwrap();
    assert_eq!(unchanged_defaults.page_color_filter, PageColorFilter::None);
    assert_eq!(unchanged_defaults.page_contrast, 1.0);
    assert_eq!(unchanged_defaults.scan_gamma, 1.0);
    assert!(
        !untouched_path.exists(),
        "default values do not create preferences.db"
    );

    // 2. Simulate a legacy v1.3.0 preferences.db (has `pageTurnStyle`, `coverWidth`, `showSidebarCounts`,
    //    but predates `pageColorFilter`, `pageContrast`, and `scanGamma`).
    let v1_3_path = dir.0.join("legacy-v1.3-preferences.db");
    {
        let connection = rusqlite::Connection::open(&v1_3_path).unwrap();
        connection
            .execute_batch(
                r#"PRAGMA application_id = 0x4D555350;
                   PRAGMA user_version = 1;
                   CREATE TABLE preference (
                       key TEXT PRIMARY KEY CHECK (length(key) BETWEEN 1 AND 64),
                       value TEXT NOT NULL CHECK (json_valid(value) AND length(value) <= 4096),
                       updated_at INTEGER NOT NULL
                   ) STRICT, WITHOUT ROWID;
                   INSERT INTO preference VALUES ('language', '"en"', 1700000000000);
                   INSERT INTO preference VALUES ('theme', '"dark"', 1700000000000);
                   INSERT INTO preference VALUES ('pageTurnStyle', '"curl"', 1700000000000);
                   INSERT INTO preference VALUES ('coverWidth', '184', 1700000000000);
                   INSERT INTO preference VALUES ('showSidebarCounts', 'true', 1700000000000);"#,
            )
            .unwrap();
    }

    let store = PreferencesStore::open(&v1_3_path).unwrap();
    let migrated = store.load().unwrap();
    assert_eq!(migrated.language, "en");
    assert_eq!(migrated.theme, Theme::Dark);
    assert_eq!(migrated.page_turn_style, PageTurnStyle::Curl);
    assert_eq!(migrated.cover_width, 184);
    assert!(migrated.show_sidebar_counts);
    assert_eq!(migrated.page_color_filter, PageColorFilter::None);
    assert_eq!(migrated.page_contrast, 1.0);
    assert_eq!(migrated.scan_gamma, 1.0);
    assert!(store.chosen_at("pageColorFilter").unwrap().is_none());
    assert!(store.chosen_at("pageContrast").unwrap().is_none());
    assert!(store.chosen_at("scanGamma").unwrap().is_none());

    // Saving unchanged defaults against legacy DB writes nothing.
    store
        .update(&PreferencesPatch {
            page_color_filter: Some("none".to_owned()),
            page_contrast: Some(1.0),
            scan_gamma: Some(1.0),
            ..patch()
        })
        .unwrap();
    assert!(store.chosen_at("pageColorFilter").unwrap().is_none());
    assert!(store.chosen_at("pageContrast").unwrap().is_none());
    assert!(store.chosen_at("scanGamma").unwrap().is_none());

    // 3. Round-trip all three color filters and verify JSON camelCase serialization.
    for (raw, expected) in [
        ("dark", PageColorFilter::Dark),
        ("sepia", PageColorFilter::Sepia),
        ("none", PageColorFilter::None),
    ] {
        let updated = store
            .update(&PreferencesPatch {
                page_color_filter: Some(raw.to_owned()),
                ..patch()
            })
            .unwrap();
        assert_eq!(updated.page_color_filter, expected);
        let serialized = serde_json::to_value(&updated).unwrap();
        assert_eq!(serialized["pageColorFilter"], raw);
    }

    // 4. Out-of-range finite contrast and gamma clamp cleanly and persist across reopen.
    let clamped_low = store
        .update(&PreferencesPatch {
            page_color_filter: Some("dark".to_owned()),
            page_contrast: Some(0.25),
            scan_gamma: Some(0.15),
            ..patch()
        })
        .unwrap();
    assert_eq!(clamped_low.page_color_filter, PageColorFilter::Dark);
    assert_eq!(clamped_low.page_contrast, PAGE_CONTRAST_MIN);
    assert_eq!(clamped_low.scan_gamma, SCAN_GAMMA_MIN);

    let clamped_high = store
        .update(&PreferencesPatch {
            page_contrast: Some(2.75),
            scan_gamma: Some(3.2),
            ..patch()
        })
        .unwrap();
    assert_eq!(clamped_high.page_contrast, PAGE_CONTRAST_MAX);
    assert_eq!(clamped_high.scan_gamma, SCAN_GAMMA_MAX);
    drop(store);

    let reopened = PreferencesStore::open(&v1_3_path).unwrap();
    let reloaded = reopened.load().unwrap();
    assert_eq!(reloaded.page_color_filter, PageColorFilter::Dark);
    assert_eq!(reloaded.page_contrast, PAGE_CONTRAST_MAX);
    assert_eq!(reloaded.scan_gamma, SCAN_GAMMA_MAX);

    // Repeating an identical clamped value does not rewrite `updated_at`.
    let chosen_before = reopened.chosen_at("pageContrast").unwrap().unwrap();
    std::thread::sleep(std::time::Duration::from_millis(5));
    reopened
        .update(&PreferencesPatch {
            page_contrast: Some(9.9), // Clamps to `PAGE_CONTRAST_MAX` already kept
            ..patch()
        })
        .unwrap();
    assert_eq!(
        reopened.chosen_at("pageContrast").unwrap().unwrap(),
        chosen_before
    );

    // 5. Reject invalid `pageColorFilter` and non-finite `pageContrast` / `scanGamma` in both locales.
    for invalid in ["invert", "DARK", "", "night", "solarized"] {
        set_locale(Locale::English);
        let err_en = reopened
            .update(&PreferencesPatch {
                page_color_filter: Some(invalid.to_owned()),
                ..patch()
            })
            .unwrap_err();
        assert!(
            matches!(err_en, Error::Refused(ref msg) if msg.contains("is not a page color filter"))
        );

        set_locale(Locale::PtBr);
        let err_pt = reopened
            .update(&PreferencesPatch {
                page_color_filter: Some(invalid.to_owned()),
                ..patch()
            })
            .unwrap_err();
        assert!(
            matches!(err_pt, Error::Refused(ref msg) if msg.contains("não é um filtro de cor de página"))
        );
    }
    for non_finite in [
        PreferencesPatch {
            page_contrast: Some(f64::NAN),
            ..patch()
        },
        PreferencesPatch {
            page_contrast: Some(f64::INFINITY),
            ..patch()
        },
        PreferencesPatch {
            scan_gamma: Some(f64::NEG_INFINITY),
            ..patch()
        },
    ] {
        assert!(matches!(
            reopened.update(&non_finite),
            Err(Error::Refused(_))
        ));
    }
    assert_eq!(
        reopened.load().unwrap().page_color_filter,
        PageColorFilter::Dark
    );
    drop(reopened);

    // 6. Corrupted / out-of-range JSON values on disk safely clamp or fall back to defaults.
    {
        let connection = rusqlite::Connection::open(&v1_3_path).unwrap();
        connection
            .execute_batch(
                r#"UPDATE preference SET value = '"cyberpunk"' WHERE key = 'pageColorFilter';
                   UPDATE preference SET value = '0.05' WHERE key = 'pageContrast';
                   UPDATE preference SET value = '99.0' WHERE key = 'scanGamma';"#,
            )
            .unwrap();
    }
    let disk_clamped = PreferencesStore::open(&v1_3_path).unwrap().load().unwrap();
    assert_eq!(disk_clamped.page_color_filter, PageColorFilter::None);
    assert_eq!(disk_clamped.page_contrast, PAGE_CONTRAST_MIN);
    assert_eq!(disk_clamped.scan_gamma, SCAN_GAMMA_MAX);

    {
        let connection = rusqlite::Connection::open(&v1_3_path).unwrap();
        connection
            .execute_batch(
                r#"UPDATE preference SET value = '"not-a-number"' WHERE key = 'pageContrast';
                   UPDATE preference SET value = 'false' WHERE key = 'scanGamma';"#,
            )
            .unwrap();
    }
    let disk_fallback = PreferencesStore::open(&v1_3_path).unwrap().load().unwrap();
    assert_eq!(disk_fallback.page_contrast, PAGE_CONTRAST_DEFAULT);
    assert_eq!(disk_fallback.scan_gamma, SCAN_GAMMA_DEFAULT);
}

#[test]
fn auto_crop_preference_persists_avoids_noop_writes_and_migrates_legacy_databases() {
    let dir = TempDir::new();

    // 1. Default `autoCrop` is false, and saving `false` on an untouched store writes nothing.
    let untouched_path = dir.0.join("untouched-auto-crop.db");
    let untouched = PreferencesStore::open(&untouched_path).unwrap();
    assert!(!untouched.load().unwrap().auto_crop);
    let unchanged = untouched
        .update(&PreferencesPatch {
            auto_crop: Some(false),
            ..patch()
        })
        .unwrap();
    assert!(!unchanged.auto_crop);
    assert!(
        !untouched_path.exists(),
        "default autoCrop=false must not create preferences.db"
    );

    // 2. Simulate a Block 4B-1 preferences.db (has `pageColorFilter`, `pageContrast`, `scanGamma`,
    //    but predates `autoCrop`).
    let legacy_path = dir.0.join("legacy-4b1-preferences.db");
    {
        let connection = rusqlite::Connection::open(&legacy_path).unwrap();
        connection
            .execute_batch(
                r#"PRAGMA application_id = 0x4D555350;
                   PRAGMA user_version = 1;
                   CREATE TABLE preference (
                       key TEXT PRIMARY KEY CHECK (length(key) BETWEEN 1 AND 64),
                       value TEXT NOT NULL CHECK (json_valid(value) AND length(value) <= 4096),
                       updated_at INTEGER NOT NULL
                   ) STRICT, WITHOUT ROWID;
                   INSERT INTO preference VALUES ('pageColorFilter', '"sepia"', 1700000000000);
                   INSERT INTO preference VALUES ('pageContrast', '1.2', 1700000000000);"#,
            )
            .unwrap();
    }

    let store = PreferencesStore::open(&legacy_path).unwrap();
    let migrated = store.load().unwrap();
    assert_eq!(migrated.page_color_filter, PageColorFilter::Sepia);
    assert_eq!(migrated.page_contrast, 1.2);
    assert!(!migrated.auto_crop);
    assert!(store.chosen_at("autoCrop").unwrap().is_none());

    // Saving `false` against legacy DB writes nothing.
    store
        .update(&PreferencesPatch {
            auto_crop: Some(false),
            ..patch()
        })
        .unwrap();
    assert!(store.chosen_at("autoCrop").unwrap().is_none());

    // 3. Enabling `autoCrop` persists across reopen and serializes as camelCase `"autoCrop"`.
    let enabled = store
        .update(&PreferencesPatch {
            auto_crop: Some(true),
            ..patch()
        })
        .unwrap();
    assert!(enabled.auto_crop);
    let json = serde_json::to_value(&enabled).unwrap();
    assert_eq!(json["autoCrop"], true);
    let chosen_at = store.chosen_at("autoCrop").unwrap().unwrap();

    // Repeating `true` does not rewrite `updated_at`.
    std::thread::sleep(std::time::Duration::from_millis(5));
    store
        .update(&PreferencesPatch {
            auto_crop: Some(true),
            ..patch()
        })
        .unwrap();
    assert_eq!(store.chosen_at("autoCrop").unwrap().unwrap(), chosen_at);
    drop(store);

    let reopened = PreferencesStore::open(&legacy_path).unwrap();
    assert!(reopened.load().unwrap().auto_crop);
    drop(reopened);

    // 4. Corrupted non-boolean JSON value on disk falls back safely to `false`.
    {
        let connection = rusqlite::Connection::open(&legacy_path).unwrap();
        connection
            .execute_batch("UPDATE preference SET value = '\"invalid\"' WHERE key = 'autoCrop';")
            .unwrap();
    }
    let fallback = PreferencesStore::open(&legacy_path)
        .unwrap()
        .load()
        .unwrap();
    assert!(!fallback.auto_crop);
}
