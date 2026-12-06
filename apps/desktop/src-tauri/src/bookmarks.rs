//! Tauri IPC commands for per-document bookmarks (persistent in `library.db` for library books,
//! session-scoped in-memory in [`crate::ephemeral::EphemeralRegistry`] for standalone tabs).

use std::sync::Arc;

use musaeum_flow::locator::Locator;
use musaeum_i18n::tr;
use musaeum_library::{
    Bookmark, BookmarkLocationKind, BookmarkTarget, BookmarkToggleOutcome, Library, NewBookmark,
};
use serde::{Deserialize, Serialize};
use tauri::State;

use crate::book::{self, BookState};
use crate::flow::on_large_stack;
use crate::session::AppState;

/// A bookmark returned over IPC, enriched with `reader_cfi` when its flowing book is open.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BookmarkView {
    #[serde(flatten)]
    pub bookmark: Bookmark,
    pub reader_cfi: Option<String>,
}

/// Outcome of toggling a bookmark over IPC.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(tag = "action", rename_all = "snake_case")]
pub enum BookmarkToggleResult {
    Added { bookmark: BookmarkView },
    Removed { uuid: String },
}

/// Location payload accepted from the reader UI when adding or toggling a bookmark.
#[derive(Clone, Debug, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum BookmarkLocationArgs {
    #[serde(rename_all = "camelCase")]
    Page {
        page_index: u32,
        #[serde(default)]
        progression: Option<f64>,
    },
    #[serde(rename_all = "camelCase")]
    Flow { reader_cfi: String },
    #[serde(rename_all = "camelCase")]
    Locator { locator_json: String },
}

/// Arguments for `bookmark_toggle` and `bookmark_add`.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BookmarkMutationArgs {
    #[serde(default)]
    pub document_id: Option<i64>,
    #[serde(default)]
    pub ephemeral_id: Option<String>,
    pub target: BookmarkLocationArgs,
    #[serde(default)]
    pub label: String,
}

enum ResolvedOwner {
    Library {
        library: Arc<Library>,
        document_id: i64,
        revision_id: Option<i64>,
    },
    Ephemeral {
        ephemeral_id: String,
        synthetic_doc_id: i64,
    },
}

impl ResolvedOwner {
    fn open_doc_id(&self) -> i64 {
        match self {
            Self::Library { document_id, .. } => *document_id,
            Self::Ephemeral {
                synthetic_doc_id, ..
            } => *synthetic_doc_id,
        }
    }
}

fn resolve_owner(
    state: &AppState,
    books: &BookState,
    document_id: Option<i64>,
    ephemeral_id: Option<String>,
) -> Result<ResolvedOwner, String> {
    match (document_id, ephemeral_id) {
        (Some(_), Some(_)) | (None, None) => {
            Err("specify either documentId or ephemeralId".to_owned())
        }
        (Some(doc_id), None) => {
            if doc_id <= 0 {
                return Err(tr!(NoDocument, id = doc_id));
            }
            let library = state.library().ok_or_else(|| tr!(NoLibraryOpen))?;
            if !library.document_exists(doc_id).map_err(|e| e.to_string())? {
                return Err(tr!(NoDocument, id = doc_id));
            }
            let revision_id = state
                .current_session()
                .and_then(|s| s.document)
                .filter(|(d, _)| *d == doc_id)
                .map(|(_, rev)| rev)
                .or_else(|| book::open_flow_book(books, doc_id).and_then(|flow| flow.revision_id))
                .or_else(|| {
                    library
                        .book_file(doc_id)
                        .ok()
                        .flatten()
                        .map(|f| f.revision_id)
                });
            Ok(ResolvedOwner::Library {
                library,
                document_id: doc_id,
                revision_id,
            })
        }
        (None, Some(eph_id)) => {
            let entry = state
                .ephemeral
                .get(&eph_id)
                .ok_or_else(|| tr!(NoEphemeralBook))?;
            Ok(ResolvedOwner::Ephemeral {
                ephemeral_id: entry.ephemeral_id,
                synthetic_doc_id: entry.synthetic_doc_id,
            })
        }
    }
}

fn resolve_target(
    books: &BookState,
    open_doc_id: i64,
    location: BookmarkLocationArgs,
) -> Result<BookmarkTarget, String> {
    match location {
        BookmarkLocationArgs::Page {
            page_index,
            progression,
        } => Ok(BookmarkTarget::Page {
            page_index,
            progression,
        }),
        BookmarkLocationArgs::Locator { locator_json } => {
            Ok(BookmarkTarget::Locator { locator_json })
        }
        BookmarkLocationArgs::Flow { reader_cfi } => {
            if reader_cfi.is_empty() || reader_cfi.len() > 4096 {
                return Err("that position is empty or too long".to_owned());
            }
            let flow = book::open_flow_book(books, open_doc_id)
                .ok_or_else(|| format!("document {open_doc_id} is not the one open"))?;
            let located = on_large_stack(move || flow.locate(&reader_cfi))?;
            let locator_json = serde_json::to_string(&located).map_err(|e| e.to_string())?;
            Ok(BookmarkTarget::Locator { locator_json })
        }
    }
}

fn enrich_bookmarks(
    books: &BookState,
    open_doc_id: i64,
    bookmarks: Vec<Bookmark>,
) -> Vec<BookmarkView> {
    if bookmarks.is_empty() {
        return Vec::new();
    }
    let has_locators = bookmarks
        .iter()
        .any(|b| b.location_kind == BookmarkLocationKind::Locator);
    let flow = if has_locators {
        book::open_flow_book(books, open_doc_id)
    } else {
        None
    };
    let Some(flow) = flow else {
        return bookmarks
            .into_iter()
            .map(|bookmark| BookmarkView {
                bookmark,
                reader_cfi: None,
            })
            .collect();
    };
    on_large_stack(move || {
        Ok(bookmarks
            .into_iter()
            .map(|bookmark| {
                let reader_cfi = bookmark
                    .locator_json
                    .as_deref()
                    .and_then(|raw| serde_json::from_str::<Locator>(raw).ok())
                    .and_then(|loc| flow.resolve(&loc).ok())
                    .map(|(cfi, _)| cfi);
                BookmarkView {
                    bookmark,
                    reader_cfi,
                }
            })
            .collect())
    })
    .unwrap_or_default()
}

fn enrich_single(books: &BookState, open_doc_id: i64, bookmark: Bookmark) -> BookmarkView {
    enrich_bookmarks(books, open_doc_id, vec![bookmark])
        .into_iter()
        .next()
        .expect("single bookmark")
}

/// Lists all bookmarks for `document_id` (library book) or `ephemeral_id` (standalone tab).
#[tauri::command(async)]
pub fn bookmarks_list(
    state: State<'_, AppState>,
    books: State<'_, BookState>,
    document_id: Option<i64>,
    ephemeral_id: Option<String>,
) -> Result<Vec<BookmarkView>, String> {
    let owner = resolve_owner(&state, &books, document_id, ephemeral_id)?;
    let open_doc_id = owner.open_doc_id();
    let list = match owner {
        ResolvedOwner::Library {
            library,
            document_id,
            ..
        } => library.bookmarks(document_id).map_err(|e| e.to_string())?,
        ResolvedOwner::Ephemeral { ephemeral_id, .. } => {
            state.ephemeral.bookmarks(&ephemeral_id)?
        }
    };
    Ok(enrich_bookmarks(&books, open_doc_id, list))
}

/// Toggles a bookmark at `args.target` (removing if present, adding with auto-defaulted label if absent).
#[tauri::command(async)]
pub fn bookmark_toggle(
    state: State<'_, AppState>,
    books: State<'_, BookState>,
    args: BookmarkMutationArgs,
) -> Result<BookmarkToggleResult, String> {
    let owner = resolve_owner(&state, &books, args.document_id, args.ephemeral_id)?;
    let open_doc_id = owner.open_doc_id();
    let target = resolve_target(&books, open_doc_id, args.target)?;
    let outcome = match owner {
        ResolvedOwner::Library {
            library,
            document_id,
            revision_id,
        } => library
            .toggle_bookmark(NewBookmark {
                document_id,
                revision_id,
                target,
                label: args.label,
            })
            .map_err(|e| e.to_string())?,
        ResolvedOwner::Ephemeral { ephemeral_id, .. } => {
            state
                .ephemeral
                .toggle_bookmark(&ephemeral_id, &target, &args.label)?
        }
    };
    Ok(match outcome {
        BookmarkToggleOutcome::Added { bookmark } => BookmarkToggleResult::Added {
            bookmark: enrich_single(&books, open_doc_id, bookmark),
        },
        BookmarkToggleOutcome::Removed { uuid } => BookmarkToggleResult::Removed { uuid },
    })
}

/// Adds a bookmark idempotently at `args.target`.
#[tauri::command(async)]
pub fn bookmark_add(
    state: State<'_, AppState>,
    books: State<'_, BookState>,
    args: BookmarkMutationArgs,
) -> Result<BookmarkView, String> {
    let owner = resolve_owner(&state, &books, args.document_id, args.ephemeral_id)?;
    let open_doc_id = owner.open_doc_id();
    let target = resolve_target(&books, open_doc_id, args.target)?;
    let bookmark = match owner {
        ResolvedOwner::Library {
            library,
            document_id,
            revision_id,
        } => library
            .add_bookmark(NewBookmark {
                document_id,
                revision_id,
                target,
                label: args.label,
            })
            .map_err(|e| e.to_string())?,
        ResolvedOwner::Ephemeral { ephemeral_id, .. } => {
            state
                .ephemeral
                .add_bookmark(&ephemeral_id, &target, &args.label)?
        }
    };
    Ok(enrich_single(&books, open_doc_id, bookmark))
}

/// Updates the label of an existing bookmark (clearing to empty restores default page/chapter title).
#[tauri::command(async)]
pub fn bookmark_update_label(
    state: State<'_, AppState>,
    books: State<'_, BookState>,
    uuid: String,
    label: String,
    ephemeral_id: Option<String>,
) -> Result<BookmarkView, String> {
    let bookmark = match ephemeral_id {
        Some(eph_id) => state
            .ephemeral
            .update_bookmark_label(&eph_id, &uuid, &label)?,
        None => {
            let library = state.library().ok_or_else(|| tr!(NoLibraryOpen))?;
            library
                .update_bookmark_label(&uuid, &label)
                .map_err(|e| e.to_string())?
        }
    };
    let doc_id = bookmark.document_id;
    Ok(enrich_single(&books, doc_id, bookmark))
}

/// Removes a bookmark by its UUID.
#[tauri::command(async)]
pub fn bookmark_remove(
    state: State<'_, AppState>,
    uuid: String,
    ephemeral_id: Option<String>,
) -> Result<(), String> {
    match ephemeral_id {
        Some(eph_id) => state.ephemeral.remove_bookmark(&eph_id, &uuid),
        None => {
            let library = state.library().ok_or_else(|| tr!(NoLibraryOpen))?;
            library.remove_bookmark(&uuid).map_err(|e| e.to_string())
        }
    }
}
