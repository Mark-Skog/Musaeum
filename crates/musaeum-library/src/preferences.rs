//! The person's preferences: the app's own, not a library's, in `preferences.db` beside the
//! libraries (never in a folder of books).
//!
//! Each preference is a row whose value is JSON. Reading never fails on what is there: a value this
//! version cannot read, or one out of bounds, gives the default, and a preference it does not know
//! (written by a newer version) stays untouched. Writing checks every value first and writes them
//! all in one transaction, or none.
//!
//! The file exists only once something was chosen: until then every preference is its default, and
//! nothing is written anywhere.

use std::path::{Path, PathBuf};
use std::sync::{Mutex, PoisonError};

use musaeum_i18n::{Locale, tr};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::db::migrate::{self, Migration};
use crate::error::{Error, Result, io_error};
use crate::sql::now_ms;

/// `application_id` of `preferences.db`: "MUSP".
const PREFERENCES_APPLICATION_ID: i32 = 0x4D55_5350;

const MIGRATIONS: &[Migration] = &[Migration {
    version: 1,
    sql: include_str!("../migrations/preferences/0001_initial.sql"),
}];

/// The longest name an annotation may be signed with, in characters.
pub const MAX_AUTHOR_CHARS: usize = 128;
/// The most languages the OCR reads at once: each one is a model it loads and tries.
pub const MAX_OCR_LANGUAGES: usize = 4;
/// What the OCR reads unless the person chose otherwise: the models shipped.
pub const DEFAULT_OCR_LANGUAGES: [&str; 2] = ["por", "eng"];
/// The library sidebar's narrowest width, in CSS pixels.
pub const SIDEBAR_MIN_WIDTH: u16 = 180;
/// The library sidebar's widest width, in CSS pixels.
pub const SIDEBAR_MAX_WIDTH: u16 = 420;
/// The library sidebar's initial width, in CSS pixels.
pub const SIDEBAR_DEFAULT_WIDTH: u16 = 240;

/// Minimum book cover width in the library grid, in CSS pixels.
pub const COVER_MIN_WIDTH: u16 = 120;

/// Maximum book cover width in the library grid, in CSS pixels.
pub const COVER_MAX_WIDTH: u16 = 260;

/// Default book cover width in the library grid, in CSS pixels.
pub const COVER_DEFAULT_WIDTH: u16 = 168;

/// Minimum reading-surface contrast multiplier.
pub const PAGE_CONTRAST_MIN: f64 = 0.8;

/// Maximum reading-surface contrast multiplier.
pub const PAGE_CONTRAST_MAX: f64 = 1.8;

/// Neutral reading-surface contrast multiplier.
pub const PAGE_CONTRAST_DEFAULT: f64 = 1.0;

/// Minimum scan luminance gamma exponent.
pub const SCAN_GAMMA_MIN: f64 = 0.6;

/// Maximum scan luminance gamma exponent.
pub const SCAN_GAMMA_MAX: f64 = 1.6;

/// Neutral scan luminance gamma exponent.
pub const SCAN_GAMMA_DEFAULT: f64 = 1.0;

/// Keeps the sidebar width within [`SIDEBAR_MIN_WIDTH`]..=[`SIDEBAR_MAX_WIDTH`].
pub fn clamp_sidebar_width(width: i64) -> u16 {
    width.clamp(i64::from(SIDEBAR_MIN_WIDTH), i64::from(SIDEBAR_MAX_WIDTH)) as u16
}

/// Keeps the cover width within [`COVER_MIN_WIDTH`]..=[`COVER_MAX_WIDTH`].
pub fn clamp_cover_width(width: i64) -> u16 {
    width.clamp(i64::from(COVER_MIN_WIDTH), i64::from(COVER_MAX_WIDTH)) as u16
}

/// Keeps reading-surface contrast within [`PAGE_CONTRAST_MIN`]..=[`PAGE_CONTRAST_MAX`], falling
/// back to [`PAGE_CONTRAST_DEFAULT`] on non-finite inputs.
pub fn clamp_page_contrast(value: f64) -> f64 {
    if !value.is_finite() {
        return PAGE_CONTRAST_DEFAULT;
    }
    value.clamp(PAGE_CONTRAST_MIN, PAGE_CONTRAST_MAX)
}

/// Keeps scan luminance gamma within [`SCAN_GAMMA_MIN`]..=[`SCAN_GAMMA_MAX`], falling back to
/// [`SCAN_GAMMA_DEFAULT`] on non-finite inputs.
pub fn clamp_scan_gamma(value: f64) -> f64 {
    if !value.is_finite() {
        return SCAN_GAMMA_DEFAULT;
    }
    value.clamp(SCAN_GAMMA_MIN, SCAN_GAMMA_MAX)
}

/// The interface's colors.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Theme {
    /// Light or dark as the system is.
    #[default]
    System,
    Light,
    Dark,
}

/// How much the interface moves.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Motion {
    /// As the system says (`prefers-reduced-motion`).
    #[default]
    System,
    /// Always as little as possible: no page-turn animation, no transitions.
    Reduce,
}

/// How paginated reading turns pages when motion is allowed.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PageTurnStyle {
    /// Physical sheet curl on fixed-layout books (smooth slide on flowing books).
    #[default]
    Curl,
    /// Smooth horizontal slide.
    Slide,
    /// Instant page swap without animation.
    None,
}

/// Perceptual color filter applied to reading surfaces (fixed-layout pages and flowing books).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PageColorFilter {
    /// Original page colors without remapping.
    #[default]
    None,
    /// Perceptual dark mode in OKLab (dark charcoal paper, warm off-white ink, preserved hues).
    Dark,
    /// Warm archival parchment mode reducing blue light.
    Sepia,
}

/// Every preference, each with a value.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Preferences {
    /// The interface's language, as a BCP 47 tag of one it speaks.
    pub language: String,
    pub theme: Theme,
    pub motion: Motion,
    /// How paginated reading turns pages when motion is not reduced.
    pub page_turn_style: PageTurnStyle,
    /// Perceptual color filter for reading surfaces.
    pub page_color_filter: PageColorFilter,
    /// Reading-surface contrast multiplier clamped to [`PAGE_CONTRAST_MIN`]..=[`PAGE_CONTRAST_MAX`].
    pub page_contrast: f64,
    /// Scan luminance gamma exponent clamped to [`SCAN_GAMMA_MIN`]..=[`SCAN_GAMMA_MAX`].
    pub scan_gamma: f64,
    /// Whether non-destructive Smart Auto-Crop trims outer page margins by default.
    pub auto_crop: bool,
    /// The name annotations are signed with in a PDF, an XFDF file or a report; empty for the
    /// system's user name.
    pub annotation_author: String,
    /// The OCR's languages, as Tesseract names them, in the order it tries them.
    pub ocr_languages: Vec<String>,
    /// The width of the library's sidebar, in CSS pixels.
    pub sidebar_width: u16,
    /// Whether the library's sidebar is collapsed.
    pub sidebar_collapsed: bool,
    /// Whether empty Categories, Tags, Collections and Smart collections sections are shown.
    pub show_empty_sidebar_sections: bool,
    /// Book cover width in the library grid, in CSS pixels.
    pub cover_width: u16,
    /// Whether book counts appear next to sidebar items.
    pub show_sidebar_counts: bool,
}

// `page_contrast` and `scan_gamma` are strictly finite positive numbers within `[0.6, 1.8]`.
impl Eq for Preferences {}

impl Default for Preferences {
    fn default() -> Self {
        Self {
            language: Locale::default().tag().to_owned(),
            theme: Theme::default(),
            motion: Motion::default(),
            page_turn_style: PageTurnStyle::default(),
            page_color_filter: PageColorFilter::default(),
            page_contrast: PAGE_CONTRAST_DEFAULT,
            scan_gamma: SCAN_GAMMA_DEFAULT,
            auto_crop: false,
            annotation_author: String::new(),
            ocr_languages: DEFAULT_OCR_LANGUAGES.map(str::to_owned).to_vec(),
            sidebar_width: SIDEBAR_DEFAULT_WIDTH,
            sidebar_collapsed: false,
            show_empty_sidebar_sections: false,
            cover_width: COVER_DEFAULT_WIDTH,
            show_sidebar_counts: false,
        }
    }
}

impl Preferences {
    /// The interface's language.
    pub fn locale(&self) -> Locale {
        Locale::from_tag(&self.language).unwrap_or_default()
    }
}

/// What to change: each preference given is checked and kept; the others stay as they are.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PreferencesPatch {
    pub language: Option<String>,
    pub theme: Option<String>,
    pub motion: Option<String>,
    pub page_turn_style: Option<String>,
    pub page_color_filter: Option<String>,
    pub page_contrast: Option<f64>,
    pub scan_gamma: Option<f64>,
    pub auto_crop: Option<bool>,
    pub annotation_author: Option<String>,
    pub ocr_languages: Option<Vec<String>>,
    pub sidebar_width: Option<i64>,
    pub sidebar_collapsed: Option<bool>,
    pub show_empty_sidebar_sections: Option<bool>,
    pub cover_width: Option<i64>,
    pub show_sidebar_counts: Option<bool>,
}

/// A preference's value as it is kept, checked.
fn checked(patch: &PreferencesPatch) -> Result<Vec<(&'static str, Value)>> {
    let mut rows = Vec::new();
    if let Some(language) = &patch.language {
        let locale = Locale::from_tag(language)
            .ok_or_else(|| Error::Refused(tr!(PreferenceLanguageUnknown, value = language)))?;
        rows.push(("language", Value::from(locale.tag())));
    }
    if let Some(theme) = &patch.theme {
        let theme: Theme = serde_json::from_value(Value::from(theme.as_str()))
            .map_err(|_| Error::Refused(tr!(PreferenceThemeUnknown, value = theme)))?;
        rows.push(("theme", serde_json::to_value(theme)?));
    }
    if let Some(motion) = &patch.motion {
        let motion: Motion = serde_json::from_value(Value::from(motion.as_str()))
            .map_err(|_| Error::Refused(tr!(PreferenceMotionUnknown, value = motion)))?;
        rows.push(("motion", serde_json::to_value(motion)?));
    }
    if let Some(style) = &patch.page_turn_style {
        let style: PageTurnStyle = serde_json::from_value(Value::from(style.as_str()))
            .map_err(|_| Error::Refused(tr!(PreferencePageTurnUnknown, value = style)))?;
        rows.push(("pageTurnStyle", serde_json::to_value(style)?));
    }
    if let Some(filter) = &patch.page_color_filter {
        let filter: PageColorFilter = serde_json::from_value(Value::from(filter.as_str()))
            .map_err(|_| Error::Refused(tr!(PreferencePageColorFilterUnknown, value = filter)))?;
        rows.push(("pageColorFilter", serde_json::to_value(filter)?));
    }
    if let Some(contrast) = patch.page_contrast {
        if !contrast.is_finite() {
            return Err(Error::Refused(tr!(PreferenceNumberNotFinite)));
        }
        rows.push((
            "pageContrast",
            serde_json::to_value(clamp_page_contrast(contrast))?,
        ));
    }
    if let Some(gamma) = patch.scan_gamma {
        if !gamma.is_finite() {
            return Err(Error::Refused(tr!(PreferenceNumberNotFinite)));
        }
        rows.push(("scanGamma", serde_json::to_value(clamp_scan_gamma(gamma))?));
    }
    if let Some(auto_crop) = patch.auto_crop {
        rows.push(("autoCrop", Value::from(auto_crop)));
    }
    if let Some(author) = &patch.annotation_author {
        rows.push(("annotationAuthor", Value::from(checked_author(author)?)));
    }
    if let Some(languages) = &patch.ocr_languages {
        rows.push((
            "ocrLanguages",
            Value::from(checked_ocr_languages(languages)?),
        ));
    }
    if let Some(width) = patch.sidebar_width {
        rows.push(("sidebarWidth", Value::from(clamp_sidebar_width(width))));
    }
    if let Some(collapsed) = patch.sidebar_collapsed {
        rows.push(("sidebarCollapsed", Value::from(collapsed)));
    }
    if let Some(show) = patch.show_empty_sidebar_sections {
        rows.push(("showEmptySidebarSections", Value::from(show)));
    }
    if let Some(width) = patch.cover_width {
        rows.push(("coverWidth", Value::from(clamp_cover_width(width))));
    }
    if let Some(show) = patch.show_sidebar_counts {
        rows.push(("showSidebarCounts", Value::from(show)));
    }
    Ok(rows)
}

/// An author's name, trimmed: at most [`MAX_AUTHOR_CHARS`], no control characters.
pub fn checked_author(author: &str) -> Result<String> {
    let author = author.trim();
    if author.chars().count() > MAX_AUTHOR_CHARS {
        return Err(Error::Refused(tr!(
            PreferenceAuthorTooLong,
            max = MAX_AUTHOR_CHARS
        )));
    }
    if author.chars().any(char::is_control) {
        return Err(Error::Refused(tr!(PreferenceAuthorControl)));
    }
    Ok(author.to_owned())
}

/// Whether `code` looks like a Tesseract model's name (`por`, `chi_sim`), which is all this crate
/// can tell: which models there are, and whether they are the ones verified, the host knows.
pub fn is_ocr_language_code(code: &str) -> bool {
    let mut parts = code.split('_');
    let first = parts.next().unwrap_or_default();
    (3..=8).contains(&first.len())
        && first.bytes().all(|byte| byte.is_ascii_lowercase())
        && parts.all(|part| {
            (1..=8).contains(&part.len()) && part.bytes().all(|byte| byte.is_ascii_lowercase())
        })
}

/// The OCR's languages: one to [`MAX_OCR_LANGUAGES`] model names, each once, in the order given.
pub fn checked_ocr_languages(languages: &[String]) -> Result<Vec<String>> {
    let mut kept: Vec<String> = Vec::new();
    for code in languages {
        if !is_ocr_language_code(code) {
            return Err(Error::Refused(tr!(PreferenceOcrUnknown, code = code)));
        }
        if !kept.contains(code) {
            kept.push(code.clone());
        }
    }
    if kept.is_empty() {
        return Err(Error::Refused(tr!(PreferenceOcrNone)));
    }
    if kept.len() > MAX_OCR_LANGUAGES {
        return Err(Error::Refused(tr!(
            PreferenceOcrTooMany,
            max = MAX_OCR_LANGUAGES
        )));
    }
    Ok(kept)
}

/// The preferences' file, read and written by one connection at a time.
pub struct PreferencesStore {
    path: PathBuf,
    connection: Mutex<Option<Connection>>,
}

impl std::fmt::Debug for PreferencesStore {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("PreferencesStore")
            .field("path", &self.path)
            .finish()
    }
}

impl PreferencesStore {
    /// The preferences at `path`. Nothing is created until something is chosen; a file there that
    /// is not ours, or is newer than this program, is refused untouched.
    pub fn open(path: &Path) -> Result<Self> {
        let connection = if path.exists() {
            Some(Self::connect(path)?)
        } else {
            None
        };
        Ok(Self {
            path: path.to_owned(),
            connection: Mutex::new(connection),
        })
    }

    fn connect(path: &Path) -> Result<Connection> {
        let mut connection = Connection::open(path)?;
        // A small file written seldom: the classic journal, flushed fully, and no log left beside it.
        connection.pragma_update(None, "journal_mode", "DELETE")?;
        connection.pragma_update(None, "synchronous", "FULL")?;
        connection.busy_timeout(std::time::Duration::from_secs(5))?;
        migrate::check_owner(&connection, PREFERENCES_APPLICATION_ID, path)?;
        migrate::apply(&mut connection, PREFERENCES_APPLICATION_ID, MIGRATIONS)?;
        Ok(connection)
    }

    /// Where the file is, or would be.
    pub fn path(&self) -> &Path {
        &self.path
    }

    /// Every preference: what was chosen, and the default for the rest.
    pub fn load(&self) -> Result<Preferences> {
        let guard = self
            .connection
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        let mut preferences = Preferences::default();
        let Some(connection) = guard.as_ref() else {
            return Ok(preferences);
        };
        let mut statement = connection.prepare("SELECT key, value FROM preference")?;
        let rows = statement.query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })?;
        for row in rows {
            let (key, value) = row?;
            let Ok(value) = serde_json::from_str::<Value>(&value) else {
                continue;
            };
            apply_kept(&mut preferences, &key, value);
        }
        Ok(preferences)
    }

    /// Checks every preference in `patch`, keeps any changed values in one transaction (performing
    /// zero writes if nothing changed), and returns every preference as it is now.
    pub fn update(&self, patch: &PreferencesPatch) -> Result<Preferences> {
        let rows = checked(patch)?;
        if rows.is_empty() {
            return self.load();
        }
        let defaults = serde_json::to_value(Preferences::default())?;
        {
            let mut guard = self
                .connection
                .lock()
                .unwrap_or_else(PoisonError::into_inner);
            if guard.is_none() {
                let to_write: Vec<&(&'static str, Value)> = rows
                    .iter()
                    .filter(|(key, value)| {
                        !defaults
                            .get(*key)
                            .is_some_and(|def| json_values_equal(def, value))
                    })
                    .collect();
                if to_write.is_empty() {
                    return Ok(Preferences::default());
                }
                if let Some(folder) = self.path.parent() {
                    std::fs::create_dir_all(folder)
                        .map_err(io_error(format!("creating {}", folder.display())))?;
                }
                *guard = Some(Self::connect(&self.path)?);
                let connection = guard.as_mut().ok_or(Error::WriterStopped)?;
                let transaction =
                    connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
                let now = now_ms();
                for (key, value) in to_write {
                    transaction.execute(
                        "INSERT INTO preference (key, value, updated_at) VALUES (?1, ?2, ?3)
                         ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
                        params![key, value.to_string(), now],
                    )?;
                }
                transaction.commit()?;
            } else {
                let connection = guard.as_mut().ok_or(Error::WriterStopped)?;
                let mut to_write = Vec::new();
                for (key, value) in &rows {
                    let stored: Option<String> = connection
                        .query_row(
                            "SELECT value FROM preference WHERE key = ?1",
                            [*key],
                            |row| row.get(0),
                        )
                        .optional()?;
                    let unchanged = match stored {
                        Some(raw) => serde_json::from_str::<Value>(&raw)
                            .ok()
                            .is_some_and(|existing| json_values_equal(&existing, value)),
                        None => defaults
                            .get(*key)
                            .is_some_and(|def| json_values_equal(def, value)),
                    };
                    if !unchanged {
                        to_write.push((*key, value));
                    }
                }
                if !to_write.is_empty() {
                    let transaction =
                        connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
                    let now = now_ms();
                    for (key, value) in to_write {
                        transaction.execute(
                            "INSERT INTO preference (key, value, updated_at) VALUES (?1, ?2, ?3)
                             ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
                            params![key, value.to_string(), now],
                        )?;
                    }
                    transaction.commit()?;
                }
            }
        }
        self.load()
    }

    /// When a preference was last chosen, if it was.
    pub fn chosen_at(&self, key: &str) -> Result<Option<i64>> {
        let guard = self
            .connection
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        let Some(connection) = guard.as_ref() else {
            return Ok(None);
        };
        Ok(connection
            .query_row(
                "SELECT updated_at FROM preference WHERE key = ?1",
                [key],
                |row| row.get(0),
            )
            .optional()?)
    }
}

/// Puts a kept value into `preferences`, if it is one this version can read and within bounds.
fn apply_kept(preferences: &mut Preferences, key: &str, value: Value) {
    match key {
        "language" => {
            if let Some(locale) = value.as_str().and_then(Locale::from_tag) {
                preferences.language = locale.tag().to_owned();
            }
        }
        "theme" => {
            if let Ok(theme) = serde_json::from_value(value) {
                preferences.theme = theme;
            }
        }
        "motion" => {
            if let Ok(motion) = serde_json::from_value(value) {
                preferences.motion = motion;
            }
        }
        "pageTurnStyle" => {
            if let Ok(style) = serde_json::from_value(value) {
                preferences.page_turn_style = style;
            }
        }
        "pageColorFilter" => {
            if let Ok(filter) = serde_json::from_value(value) {
                preferences.page_color_filter = filter;
            }
        }
        "pageContrast" => {
            if let Some(contrast) = value.as_f64().filter(|v| v.is_finite()) {
                preferences.page_contrast = clamp_page_contrast(contrast);
            }
        }
        "scanGamma" => {
            if let Some(gamma) = value.as_f64().filter(|v| v.is_finite()) {
                preferences.scan_gamma = clamp_scan_gamma(gamma);
            }
        }
        "autoCrop" => {
            if let Some(auto_crop) = value.as_bool() {
                preferences.auto_crop = auto_crop;
            }
        }
        "annotationAuthor" => {
            if let Some(author) = value
                .as_str()
                .and_then(|author| checked_author(author).ok())
            {
                preferences.annotation_author = author;
            }
        }
        "ocrLanguages" => {
            if let Ok(languages) = serde_json::from_value::<Vec<String>>(value)
                && let Ok(languages) = checked_ocr_languages(&languages)
            {
                preferences.ocr_languages = languages;
            }
        }
        "sidebarWidth" => {
            if let Some(width) = value.as_i64() {
                preferences.sidebar_width = clamp_sidebar_width(width);
            } else if let Some(width) = value.as_f64().filter(|w| w.is_finite()) {
                preferences.sidebar_width = clamp_sidebar_width(width.round() as i64);
            }
        }
        "sidebarCollapsed" => {
            if let Some(collapsed) = value.as_bool() {
                preferences.sidebar_collapsed = collapsed;
            }
        }
        "showEmptySidebarSections" => {
            if let Some(show) = value.as_bool() {
                preferences.show_empty_sidebar_sections = show;
            }
        }
        "coverWidth" => {
            if let Some(width) = value.as_i64() {
                preferences.cover_width = clamp_cover_width(width);
            }
        }
        "showSidebarCounts" => {
            if let Some(show) = value.as_bool() {
                preferences.show_sidebar_counts = show;
            }
        }
        // A newer version's: kept as it is, and not read.
        _ => {}
    }
}

fn json_values_equal(a: &Value, b: &Value) -> bool {
    match (a.as_f64(), b.as_f64()) {
        (Some(x), Some(y)) => (x - y).abs() <= 1e-12,
        _ => a == b,
    }
}
