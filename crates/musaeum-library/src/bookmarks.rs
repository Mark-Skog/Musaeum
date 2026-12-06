//! Persistent per-document bookmarks for fixed-layout pages and flowing locators.
//!
//! Each bookmark belongs to a [`DocumentId`] (with an optional [`RevisionId`] where it was placed)
//! and carries a `UUIDv7` external handle alongside its integer primary key. Fixed-layout bookmarks
//! key uniqueness by `(document_id, page_index)`, and flowing bookmarks key uniqueness by
//! `(document_id, canonical_cfi)`, so toggling or re-adding a bookmark at the same spot is
//! idempotent and document/work merges never silently drop distinct bookmarks.

use musaeum_i18n::tr;
use rusqlite::{Connection, OptionalExtension, Row, Transaction, params};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::error::{Error, Result};
use crate::library::Library;
use crate::model::{DocumentId, RevisionId, WorkId};
use crate::sql::now_ms;

/// Primary key of a row in `bookmark`.
pub type BookmarkId = i64;

/// Maximum UTF-8 byte length of a bookmark label.
pub const MAX_BOOKMARK_LABEL_BYTES: usize = 1024;
/// Maximum UTF-8 byte length of a serialized Readium locator JSON stored on a bookmark.
pub const MAX_BOOKMARK_LOCATOR_BYTES: usize = 64 * 1024;

/// How a bookmark names its position inside a document.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BookmarkLocationKind {
    /// Zero-based page index in a fixed-layout document.
    Page,
    /// Canonical Readium Locator JSON in a flowing book.
    Locator,
}

impl BookmarkLocationKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Page => "page",
            Self::Locator => "locator",
        }
    }

    fn parse(text: &str) -> rusqlite::Result<Self> {
        match text {
            "page" => Ok(Self::Page),
            "locator" => Ok(Self::Locator),
            other => Err(rusqlite::Error::FromSqlConversionFailure(
                0,
                rusqlite::types::Type::Text,
                format!("unknown bookmark location_kind {other:?}").into(),
            )),
        }
    }
}

/// Target position when creating or toggling a bookmark.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum BookmarkTarget {
    Page {
        page_index: u32,
        progression: Option<f64>,
    },
    Locator {
        locator_json: String,
    },
}

/// Parameters for adding or toggling a bookmark on a document.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NewBookmark {
    pub document_id: DocumentId,
    pub revision_id: Option<RevisionId>,
    pub target: BookmarkTarget,
    pub label: String,
}

/// A persisted (or session) bookmark returned to callers.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Bookmark {
    pub id: BookmarkId,
    pub uuid: String,
    pub document_id: DocumentId,
    pub revision_id: Option<RevisionId>,
    pub location_kind: BookmarkLocationKind,
    pub page_index: Option<u32>,
    pub locator_json: Option<String>,
    pub progression: Option<f64>,
    pub label: String,
    pub created_at: i64,
    pub updated_at: i64,
}

/// Result of toggling a bookmark at a page or locator.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "action", rename_all = "snake_case")]
pub enum BookmarkToggleOutcome {
    Added { bookmark: Bookmark },
    Removed { uuid: String },
}

/// Validated, normalized bookmark location and resolved label.
#[derive(Clone, Debug, PartialEq)]
pub struct ValidatedBookmarkTarget {
    pub kind: BookmarkLocationKind,
    pub page_index: Option<u32>,
    pub locator_json: Option<String>,
    pub location_key: String,
    pub progression: Option<f64>,
    pub default_label: String,
    pub resolved_label: String,
}

fn validate_progression(progression: Option<f64>) -> Result<Option<f64>> {
    if let Some(p) = progression
        && (!p.is_finite() || !(0.0..=1.0).contains(&p))
    {
        return Err(Error::Refused(
            "bookmark progression must lie between 0 and 1".to_owned(),
        ));
    }
    Ok(progression)
}

/// Computes the canonical key and fallback label for a [`BookmarkTarget`].
pub fn default_bookmark_label(target: &BookmarkTarget) -> Result<String> {
    Ok(validate_target(target)?.default_label)
}

/// Validates `target` and `label`, returning canonical location fields and the resolved label.
pub fn validate_bookmark_target(
    target: &BookmarkTarget,
    label: &str,
) -> Result<ValidatedBookmarkTarget> {
    let validated = validate_target(target)?;
    let resolved_label = normalize_label(label, &validated.default_label)?;
    Ok(ValidatedBookmarkTarget {
        kind: validated.kind,
        page_index: validated.page_index,
        locator_json: validated.locator_json,
        location_key: validated.location_key,
        progression: validated.progression,
        default_label: validated.default_label,
        resolved_label,
    })
}

struct ValidatedTarget {
    kind: BookmarkLocationKind,
    page_index: Option<u32>,
    locator_json: Option<String>,
    location_key: String,
    progression: Option<f64>,
    default_label: String,
}

fn validate_target(target: &BookmarkTarget) -> Result<ValidatedTarget> {
    match target {
        BookmarkTarget::Page {
            page_index,
            progression,
        } => {
            let progression = validate_progression(*progression)?;
            Ok(ValidatedTarget {
                kind: BookmarkLocationKind::Page,
                page_index: Some(*page_index),
                locator_json: None,
                location_key: format!("p:{page_index}"),
                progression,
                default_label: tr!(BookmarkDefaultPage, page = u64::from(*page_index) + 1),
            })
        }
        BookmarkTarget::Locator { locator_json } => {
            if locator_json.is_empty() || locator_json.len() > MAX_BOOKMARK_LOCATOR_BYTES {
                return Err(Error::Refused(
                    "bookmark locator JSON is empty or too large".to_owned(),
                ));
            }
            let parsed: serde_json::Value = serde_json::from_str(locator_json)
                .map_err(|_| Error::Refused("bookmark locator must be valid JSON".to_owned()))?;
            let obj = parsed.as_object().ok_or_else(|| {
                Error::Refused("bookmark locator must be a JSON object".to_owned())
            })?;
            let locations = obj.get("locations").and_then(serde_json::Value::as_object);
            let cfi = locations
                .and_then(|loc| loc.get("cfi"))
                .and_then(serde_json::Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let href = obj
                .get("href")
                .and_then(serde_json::Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let location_key = match (cfi, href) {
                (Some(cfi), _) => format!("c:{cfi}"),
                (None, Some(href)) => format!("h:{href}"),
                (None, None) => {
                    return Err(Error::Refused(
                        "bookmark locator requires locations.cfi or href".to_owned(),
                    ));
                }
            };
            let progression = locations
                .and_then(|loc| {
                    loc.get("totalProgression")
                        .or_else(|| loc.get("progression"))
                })
                .and_then(serde_json::Value::as_f64)
                .filter(|p| p.is_finite())
                .map(|p| p.clamp(0.0, 1.0));
            let title = obj
                .get("title")
                .and_then(serde_json::Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let highlight = obj
                .get("text")
                .and_then(serde_json::Value::as_object)
                .and_then(|txt| txt.get("highlight"))
                .and_then(serde_json::Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let default_label = if let Some(title) = title {
                truncate_chars(title, 120)
            } else if let Some(snippet) = highlight {
                truncate_chars(snippet, 80)
            } else {
                tr!(BookmarkDefaultLocation)
            };
            Ok(ValidatedTarget {
                kind: BookmarkLocationKind::Locator,
                page_index: None,
                locator_json: Some(locator_json.clone()),
                location_key,
                progression,
                default_label,
            })
        }
    }
}

fn truncate_chars(text: &str, max_chars: usize) -> String {
    let collapsed = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if collapsed.chars().count() <= max_chars {
        collapsed
    } else {
        let mut head: String = collapsed
            .chars()
            .take(max_chars.saturating_sub(1))
            .collect();
        head.push('…');
        head
    }
}

fn normalize_label(label: &str, fallback: &str) -> Result<String> {
    let trimmed = label.trim();
    if trimmed.len() > MAX_BOOKMARK_LABEL_BYTES {
        return Err(Error::Refused(tr!(BookmarkLabelTooLong)));
    }
    if trimmed.is_empty() {
        Ok(fallback.to_owned())
    } else {
        Ok(trimmed.to_owned())
    }
}

fn parse_uuid(uuid: &str) -> Result<[u8; 16]> {
    let parsed = Uuid::parse_str(uuid.trim()).map_err(|_| Error::NotFound(tr!(NoBookmark)))?;
    Ok(*parsed.as_bytes())
}

fn check_document_and_revision(
    connection: &Connection,
    document: DocumentId,
    revision: Option<RevisionId>,
) -> Result<()> {
    if document <= 0 {
        return Err(Error::NotFound(tr!(NoDocument, id = document)));
    }
    let exists: Option<()> = connection
        .prepare_cached("SELECT 1 FROM document WHERE id = ?1")?
        .query_row([document], |_| Ok(()))
        .optional()?;
    if exists.is_none() {
        return Err(Error::NotFound(tr!(NoDocument, id = document)));
    }
    if let Some(rev) = revision {
        let belongs: Option<()> = connection
            .prepare_cached("SELECT 1 FROM revision WHERE id = ?1 AND document_id = ?2")?
            .query_row(params![rev, document], |_| Ok(()))
            .optional()?;
        if belongs.is_none() {
            return Err(Error::Refused(format!(
                "revision {rev} does not belong to document {document}"
            )));
        }
    }
    Ok(())
}

fn read_bookmark_row(row: &Row<'_>) -> rusqlite::Result<Bookmark> {
    let uuid_bytes: Vec<u8> = row.get(1)?;
    let arr: [u8; 16] = uuid_bytes.try_into().map_err(|_| {
        rusqlite::Error::FromSqlConversionFailure(
            1,
            rusqlite::types::Type::Blob,
            "bookmark uuid is not 16 bytes".into(),
        )
    })?;
    let page_i64: Option<i64> = row.get(5)?;
    let page_index = match page_i64 {
        Some(p) => Some(u32::try_from(p).map_err(|error| {
            rusqlite::Error::FromSqlConversionFailure(
                5,
                rusqlite::types::Type::Integer,
                Box::new(error),
            )
        })?),
        None => None,
    };
    Ok(Bookmark {
        id: row.get(0)?,
        uuid: Uuid::from_bytes(arr).to_string(),
        document_id: row.get(2)?,
        revision_id: row.get(3)?,
        location_kind: BookmarkLocationKind::parse(&row.get::<_, String>(4)?)?,
        page_index,
        locator_json: row.get(6)?,
        progression: row.get(7)?,
        label: row.get(8)?,
        created_at: row.get(9)?,
        updated_at: row.get(10)?,
    })
}

const SELECT_BOOKMARK_COLUMNS: &str = "id, uuid, document_id, revision_id, location_kind, page_index, locator_json, progression, label, created_at, updated_at";

fn bookmark_by_id(connection: &Connection, id: BookmarkId) -> Result<Bookmark> {
    connection
        .prepare_cached(&format!(
            "SELECT {SELECT_BOOKMARK_COLUMNS} FROM bookmark WHERE id = ?1"
        ))?
        .query_row([id], read_bookmark_row)
        .map_err(Into::into)
}

fn existing_at_location(
    connection: &Connection,
    document: DocumentId,
    location_key: &str,
) -> Result<Option<Bookmark>> {
    Ok(connection
        .prepare_cached(&format!(
            "SELECT {SELECT_BOOKMARK_COLUMNS} FROM bookmark WHERE document_id = ?1 AND location_key = ?2"
        ))?
        .query_row(params![document, location_key], read_bookmark_row)
        .optional()?)
}

fn insert_bookmark(
    transaction: &Transaction<'_>,
    document: DocumentId,
    revision: Option<RevisionId>,
    validated: &ValidatedTarget,
    label: &str,
    now: i64,
) -> Result<Bookmark> {
    let uuid = Uuid::now_v7();
    transaction
        .prepare_cached(
            "INSERT INTO bookmark (
                 uuid, document_id, revision_id, location_kind, page_index, locator_json,
                 location_key, progression, label, created_at, updated_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?10)",
        )?
        .execute(params![
            uuid.as_bytes().as_slice(),
            document,
            revision,
            validated.kind.as_str(),
            validated.page_index.map(i64::from),
            validated.locator_json,
            validated.location_key,
            validated.progression,
            label,
            now,
        ])?;
    bookmark_by_id(transaction, transaction.last_insert_rowid())
}

impl Library {
    /// Lists all bookmarks on `document` in reading order (page index, then progression, then creation time).
    pub fn bookmarks(&self, document: DocumentId) -> Result<Vec<Bookmark>> {
        self.database().read(|connection| {
            check_document_and_revision(connection, document, None)?;
            let mut statement = connection.prepare_cached(&format!(
                "SELECT {SELECT_BOOKMARK_COLUMNS}
                 FROM bookmark
                 WHERE document_id = ?1
                 ORDER BY page_index IS NULL, page_index, progression IS NULL, progression, created_at, id"
            ))?;
            let rows = statement.query_map([document], read_bookmark_row)?;
            rows.collect::<rusqlite::Result<Vec<_>>>()
                .map_err(Into::into)
        })
    }

    /// Lists all bookmarks across every document of `work`, ordered by document and reading order.
    pub fn bookmarks_of_work(&self, work: WorkId) -> Result<Vec<Bookmark>> {
        self.database().read(|connection| {
            let exists: Option<()> = connection
                .prepare_cached("SELECT 1 FROM work WHERE id = ?1")?
                .query_row([work], |_| Ok(()))
                .optional()?;
            if exists.is_none() {
                return Err(Error::NotFound(tr!(NoWork, id = work)));
            }
            let mut statement = connection.prepare_cached(
                "SELECT b.id, b.uuid, b.document_id, b.revision_id, b.location_kind, b.page_index,
                        b.locator_json, b.progression, b.label, b.created_at, b.updated_at
                 FROM bookmark b
                 JOIN document d ON d.id = b.document_id
                 WHERE d.work_id = ?1
                 ORDER BY b.document_id, b.page_index IS NULL, b.page_index,
                          b.progression IS NULL, b.progression, b.created_at, b.id",
            )?;
            let rows = statement.query_map([work], read_bookmark_row)?;
            rows.collect::<rusqlite::Result<Vec<_>>>()
                .map_err(Into::into)
        })
    }

    /// Adds a bookmark idempotently: if a bookmark already exists at the same page or canonical CFI
    /// on `new.document_id`, returns it (updating its label only when `new.label` is non-empty).
    pub fn add_bookmark(&self, new: NewBookmark) -> Result<Bookmark> {
        let validated = validate_target(&new.target)?;
        let explicit_label = new.label.trim().to_owned();
        let resolved_label = normalize_label(&new.label, &validated.default_label)?;
        self.database().write(move |transaction| {
            check_document_and_revision(transaction, new.document_id, new.revision_id)?;
            let now = now_ms();
            if let Some(existing) =
                existing_at_location(transaction, new.document_id, &validated.location_key)?
            {
                if !explicit_label.is_empty() && explicit_label != existing.label {
                    transaction
                        .prepare_cached(
                            "UPDATE bookmark SET label = ?2, updated_at = ?3 WHERE id = ?1",
                        )?
                        .execute(params![existing.id, explicit_label, now])?;
                    return bookmark_by_id(transaction, existing.id);
                }
                return Ok(existing);
            }
            insert_bookmark(
                transaction,
                new.document_id,
                new.revision_id,
                &validated,
                &resolved_label,
                now,
            )
        })
    }

    /// Toggles a bookmark at `new.target` on `new.document_id`: removes it if present, or creates
    /// it (auto-defaulting an empty label to page/chapter title) if absent.
    pub fn toggle_bookmark(&self, new: NewBookmark) -> Result<BookmarkToggleOutcome> {
        let validated = validate_target(&new.target)?;
        let resolved_label = normalize_label(&new.label, &validated.default_label)?;
        self.database().write(move |transaction| {
            check_document_and_revision(transaction, new.document_id, new.revision_id)?;
            let now = now_ms();
            if let Some(existing) =
                existing_at_location(transaction, new.document_id, &validated.location_key)?
            {
                transaction
                    .prepare_cached("DELETE FROM bookmark WHERE id = ?1")?
                    .execute([existing.id])?;
                return Ok(BookmarkToggleOutcome::Removed {
                    uuid: existing.uuid,
                });
            }
            let bookmark = insert_bookmark(
                transaction,
                new.document_id,
                new.revision_id,
                &validated,
                &resolved_label,
                now,
            )?;
            Ok(BookmarkToggleOutcome::Added { bookmark })
        })
    }

    /// Updates the user-editable label of an existing bookmark. Clearing `label` to empty restores
    /// the location's default page or chapter label.
    pub fn update_bookmark_label(&self, uuid: &str, label: &str) -> Result<Bookmark> {
        let uuid_bytes = parse_uuid(uuid)?;
        let trimmed = label.trim();
        if trimmed.len() > MAX_BOOKMARK_LABEL_BYTES {
            return Err(Error::Refused(tr!(BookmarkLabelTooLong)));
        }
        let requested = trimmed.to_owned();
        self.database().write(move |transaction| {
            let existing: Option<Bookmark> = transaction
                .prepare_cached(&format!(
                    "SELECT {SELECT_BOOKMARK_COLUMNS} FROM bookmark WHERE uuid = ?1"
                ))?
                .query_row([uuid_bytes.as_slice()], read_bookmark_row)
                .optional()?;
            let Some(existing) = existing else {
                return Err(Error::NotFound(tr!(NoBookmark)));
            };
            let next_label = if requested.is_empty() {
                match (
                    existing.location_kind,
                    existing.page_index,
                    &existing.locator_json,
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
                requested
            };
            let now = now_ms();
            transaction
                .prepare_cached("UPDATE bookmark SET label = ?2, updated_at = ?3 WHERE id = ?1")?
                .execute(params![existing.id, next_label, now])?;
            bookmark_by_id(transaction, existing.id)
        })
    }

    /// Removes a bookmark by its UUID, rejecting unknown or malformed UUIDs with `Error::NotFound`.
    pub fn remove_bookmark(&self, uuid: &str) -> Result<()> {
        let uuid_bytes = parse_uuid(uuid)?;
        self.database().write(move |transaction| {
            let deleted = transaction
                .prepare_cached("DELETE FROM bookmark WHERE uuid = ?1")?
                .execute([uuid_bytes.as_slice()])?;
            if deleted == 0 {
                return Err(Error::NotFound(tr!(NoBookmark)));
            }
            Ok(())
        })
    }
}
