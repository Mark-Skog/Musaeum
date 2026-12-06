//! OS shell integration for library books: revealing a book in File Explorer and copying book
//! files to the system clipboard as `CF_HDROP` (`DROPEFFECT_COPY`).
//!
//! Security boundary: neither command ever accepts a filesystem path from the frontend. Every
//! operation takes `document_id`(s) only and resolves paths exclusively through `state.library()`.

use std::collections::HashSet;
use std::path::{Path, PathBuf};

use musaeum_i18n::tr;
use musaeum_library::{Library, MAX_BATCH};
use serde::Serialize;
use tauri::{State, WebviewWindow};

use crate::session::AppState;

/// Byte size of Win32 `DROPFILES` (`DWORD pFiles`, `POINT pt`, `BOOL fNC`, `BOOL fWide`).
const DROPFILES_HEADER_BYTES: usize = 20;

/// Maximum number of deduplicated book IDs accepted in one clipboard operation.
const MAX_CLIPBOARD_BOOKS: usize = MAX_BATCH;

/// Standard Win32 `CF_HDROP` clipboard format identifier (`15`).
#[cfg(windows)]
const CF_HDROP_FORMAT: u32 = 15;

/// `DROPEFFECT_COPY` (`1u32`) for the `"Preferred DropEffect"` shell clipboard format.
#[cfg(windows)]
const DROPEFFECT_COPY: u32 = 1;

/// Summary returned to the UI after placing book files on the system clipboard.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CopyFilesResult {
    pub copied: usize,
    pub missing: usize,
}

/// Converts a Windows path into a clean Win32 shell path by normalizing `/` to `\`, converting
/// `\\?\UNC\server\share\...` to `\\server\share\...`, and stripping `\\?\` from drive paths.
pub fn strip_verbatim_prefix(path: &Path) -> String {
    let raw = path.to_string_lossy();
    let normalized = if raw.contains('/') {
        raw.replace('/', "\\")
    } else {
        raw.into_owned()
    };

    if normalized.len() >= 8 && normalized.as_bytes()[..8].eq_ignore_ascii_case(b"\\\\?\\UNC\\") {
        format!("\\\\{}", &normalized[8..])
    } else if let Some(rest) = normalized.strip_prefix(r"\\?\") {
        rest.to_owned()
    } else {
        normalized
    }
}

/// Builds a complete Win32 `CF_HDROP` memory image (`DROPFILES` 20-byte header with `fWide = 1`
/// followed by `\0`-terminated UTF-16LE clean paths and a final `\0` list terminator).
pub fn build_hdrop_payload(paths: &[PathBuf]) -> Vec<u8> {
    let cleaned: Vec<String> = paths.iter().map(|p| strip_verbatim_prefix(p)).collect();
    let utf16_units: usize = cleaned
        .iter()
        .map(|s| s.encode_utf16().filter(|&u| u != 0).count() + 1)
        .sum::<usize>()
        + 1;

    let mut bytes = Vec::with_capacity(DROPFILES_HEADER_BYTES + utf16_units * 2);
    // DROPFILES header:
    //   pFiles = 20 (u32 LE)
    //   pt.x   = 0  (i32 LE)
    //   pt.y   = 0  (i32 LE)
    //   fNC    = 0  (i32 LE)
    //   fWide  = 1  (i32 LE, UTF-16LE)
    bytes.extend_from_slice(&(DROPFILES_HEADER_BYTES as u32).to_le_bytes());
    bytes.extend_from_slice(&0_i32.to_le_bytes());
    bytes.extend_from_slice(&0_i32.to_le_bytes());
    bytes.extend_from_slice(&0_i32.to_le_bytes());
    bytes.extend_from_slice(&1_i32.to_le_bytes());

    for text in &cleaned {
        for unit in text.encode_utf16().filter(|&u| u != 0) {
            bytes.extend_from_slice(&unit.to_le_bytes());
        }
        bytes.extend_from_slice(&0_u16.to_le_bytes());
    }
    // Double-null terminator closing the UTF-16LE path list.
    bytes.extend_from_slice(&0_u16.to_le_bytes());
    bytes
}

/// Resolves a single `document_id` strictly against `library`, returning its on-disk path.
fn resolve_single_book_path(library: &Library, document_id: i64) -> Result<PathBuf, String> {
    if document_id <= 0 {
        return Err(tr!(NoDocument, id = document_id));
    }
    match library
        .book_file(document_id)
        .map_err(|error| error.to_string())?
    {
        Some(book) => {
            if book.path.is_file() {
                Ok(book.path)
            } else {
                Err(tr!(BookFileGone))
            }
        }
        None => {
            if library
                .document_exists(document_id)
                .map_err(|error| error.to_string())?
            {
                Err(tr!(BookFileGone))
            } else {
                Err(tr!(NoDocument, id = document_id))
            }
        }
    }
}

/// Validates and deduplicates `document_ids`, rejecting any nonexistent/invalid ID and partitioning
/// known library documents into existing on-disk paths and missing count.
fn resolve_clipboard_paths(
    library: &Library,
    document_ids: &[i64],
) -> Result<(Vec<PathBuf>, usize), String> {
    if document_ids.is_empty() {
        return Err(tr!(NothingSelected));
    }

    let mut seen = HashSet::with_capacity(document_ids.len().min(MAX_CLIPBOARD_BOOKS + 1));
    let mut unique_ids = Vec::with_capacity(document_ids.len().min(MAX_CLIPBOARD_BOOKS + 1));
    for &id in document_ids {
        if id <= 0 {
            return Err(tr!(NoDocument, id = id));
        }
        if seen.insert(id) {
            if unique_ids.len() >= MAX_CLIPBOARD_BOOKS {
                return Err(tr!(BatchTooMany, max = MAX_CLIPBOARD_BOOKS));
            }
            unique_ids.push(id);
        }
    }

    let mut existing = Vec::with_capacity(unique_ids.len());
    let mut missing = 0_usize;

    for id in unique_ids {
        match library.book_file(id).map_err(|error| error.to_string())? {
            Some(book) => {
                if book.path.is_file() {
                    existing.push(book.path);
                } else {
                    missing += 1;
                }
            }
            None => {
                if library
                    .document_exists(id)
                    .map_err(|error| error.to_string())?
                {
                    missing += 1;
                } else {
                    return Err(tr!(NoDocument, id = id));
                }
            }
        }
    }

    if existing.is_empty() {
        return Err(tr!(BookFileGone));
    }

    Ok((existing, missing))
}

/// Opens File Explorer with `document_id`'s book file pre-selected.
#[tauri::command(async)]
pub fn reveal_book_in_explorer(state: State<'_, AppState>, document_id: i64) -> Result<(), String> {
    let library = state.library().ok_or_else(|| tr!(NoLibraryOpen))?;
    let path = resolve_single_book_path(&library, document_id)?;
    let clean = strip_verbatim_prefix(&path);
    reveal_path_in_explorer(&clean)
}

/// Places the files of `document_ids` on the system clipboard as `CF_HDROP` (`DROPEFFECT_COPY`).
#[tauri::command(async)]
pub fn copy_books_to_clipboard(
    window: WebviewWindow,
    state: State<'_, AppState>,
    document_ids: Vec<i64>,
) -> Result<CopyFilesResult, String> {
    let library = state.library().ok_or_else(|| tr!(NoLibraryOpen))?;
    let (paths, missing) = resolve_clipboard_paths(&library, &document_ids)?;
    let owner_hwnd = window.hwnd().ok().map(|hwnd| hwnd.0 as isize);
    copy_paths_to_clipboard(owner_hwnd, &paths)?;
    Ok(CopyFilesResult {
        copied: paths.len(),
        missing,
    })
}

pub(crate) fn copy_paths_to_clipboard(
    owner_hwnd: Option<isize>,
    paths: &[PathBuf],
) -> Result<(), String> {
    let payload = build_hdrop_payload(paths);
    write_clipboard_hdrop(owner_hwnd, &payload)
}

#[cfg(windows)]
pub(crate) fn reveal_path_in_explorer(clean_path: &str) -> Result<(), String> {
    use windows::Win32::System::Com::{
        COINIT_APARTMENTTHREADED, COINIT_DISABLE_OLE1DDE, CoInitializeEx, CoUninitialize,
    };
    use windows::Win32::UI::Shell::Common::ITEMIDLIST;
    use windows::Win32::UI::Shell::{ILCreateFromPathW, ILFree, SHOpenFolderAndSelectItems};
    use windows::core::HSTRING;

    struct ComGuard {
        active: bool,
    }

    impl Drop for ComGuard {
        fn drop(&mut self) {
            if self.active {
                // SAFETY: balances a successful `CoInitializeEx` on this dedicated thread.
                unsafe { CoUninitialize() };
            }
        }
    }

    struct PidlGuard(*mut ITEMIDLIST);

    impl Drop for PidlGuard {
        fn drop(&mut self) {
            if !self.0.is_null() {
                // SAFETY: `self.0` was allocated by `ILCreateFromPathW` and has not been freed yet.
                unsafe { ILFree(Some(self.0.cast_const())) };
            }
        }
    }

    let wide = HSTRING::from(clean_path);
    std::thread::spawn(move || {
        // SAFETY: fresh worker thread initializes apartment-threaded COM once and uninitializes via `ComGuard`.
        let hr = unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE) };
        let _com = ComGuard { active: hr.is_ok() };

        // SAFETY: `wide` is a valid null-terminated UTF-16 path living across the call.
        let pidl = unsafe { ILCreateFromPathW(&wide) };
        if pidl.is_null() {
            return Err(tr!(ExplorerDidNotOpen, error = clean_path_error("PIDL")));
        }
        let _pidl = PidlGuard(pidl);

        // SAFETY: `pidl` is a valid full `ITEMIDLIST` for the target item; passing `None` (`cidl = 0`)
        // instructs Shell to open the item's parent folder and select that single item.
        unsafe { SHOpenFolderAndSelectItems(pidl.cast_const(), None, 0) }
            .map_err(|error| tr!(ExplorerDidNotOpen, error = error))
    })
    .join()
    .map_err(|_| tr!(ExplorerDidNotOpen, error = "thread panicked"))?
}

#[cfg(windows)]
fn clean_path_error(detail: &str) -> String {
    detail.to_owned()
}

#[cfg(not(windows))]
pub(crate) fn reveal_path_in_explorer(_clean_path: &str) -> Result<(), String> {
    Err(tr!(ExplorerDidNotOpen, error = "Windows only"))
}

#[cfg(windows)]
fn write_clipboard_hdrop(owner_hwnd: Option<isize>, hdrop_payload: &[u8]) -> Result<(), String> {
    use std::thread;
    use std::time::Duration;
    use windows::Win32::Foundation::{GlobalFree, HANDLE, HGLOBAL, HWND};
    use windows::Win32::System::DataExchange::{
        CloseClipboard, EmptyClipboard, OpenClipboard, RegisterClipboardFormatW, SetClipboardData,
    };
    use windows::Win32::System::Memory::{
        GMEM_MOVEABLE, GMEM_ZEROINIT, GlobalAlloc, GlobalLock, GlobalUnlock,
    };
    use windows::core::w;

    struct ClipboardGuard;

    impl Drop for ClipboardGuard {
        fn drop(&mut self) {
            // SAFETY: balances a successful `OpenClipboard` on the current thread.
            let _ = unsafe { CloseClipboard() };
        }
    }

    struct GlobalMemGuard(Option<HGLOBAL>);

    impl GlobalMemGuard {
        fn new(bytes: &[u8]) -> Result<Self, String> {
            // SAFETY: allocates moveable zero-initialized global heap memory of `bytes.len()` bytes.
            let hmem = unsafe { GlobalAlloc(GMEM_MOVEABLE | GMEM_ZEROINIT, bytes.len()) }
                .map_err(|error| tr!(ClipboardFailed, error = error))?;
            let guard = Self(Some(hmem));

            // SAFETY: `hmem` was just allocated by `GlobalAlloc` and is exclusively owned here.
            let ptr = unsafe { GlobalLock(hmem) };
            if ptr.is_null() {
                return Err(tr!(ClipboardFailed, error = "GlobalLock"));
            }
            // SAFETY: `ptr` points to at least `bytes.len()` writable bytes until `GlobalUnlock`.
            unsafe {
                std::ptr::copy_nonoverlapping(bytes.as_ptr(), ptr.cast::<u8>(), bytes.len());
                let _ = GlobalUnlock(hmem);
            }
            Ok(guard)
        }

        /// Transfers ownership of the `HGLOBAL` to the OS after `SetClipboardData` succeeds.
        /// Note: `SetClipboardData` takes the handle on call, so we extract the raw handle before
        /// calling `SetClipboardData` and only re-arm `GlobalFree` if `SetClipboardData` fails.
        fn into_raw(mut self) -> HGLOBAL {
            self.0.take().expect("HGLOBAL still owned")
        }
    }

    impl Drop for GlobalMemGuard {
        fn drop(&mut self) {
            if let Some(hmem) = self.0.take() {
                // SAFETY: `hmem` was not transferred to the clipboard, so this process still owns it.
                let _ = unsafe { GlobalFree(Some(hmem)) };
            }
        }
    }

    let owner = owner_hwnd.map(|raw| HWND(raw as *mut core::ffi::c_void));
    let mut opened = false;
    for attempt in 0..6 {
        // SAFETY: `owner` is either `None` or the main window's valid `HWND`.
        if unsafe { OpenClipboard(owner) }.is_ok() {
            opened = true;
            break;
        }
        if attempt < 5 {
            thread::sleep(Duration::from_millis(15));
        }
    }
    if !opened {
        return Err(tr!(ClipboardBusy));
    }
    let _clipboard = ClipboardGuard;

    // SAFETY: clipboard is open on this thread, so `EmptyClipboard` takes ownership for this window.
    unsafe { EmptyClipboard() }.map_err(|error| tr!(ClipboardFailed, error = error))?;

    let hdrop_mem = GlobalMemGuard::new(hdrop_payload)?;
    let raw_hdrop = hdrop_mem.into_raw();
    // SAFETY: clipboard is open and emptied; on success the OS owns `raw_hdrop` and we must NOT free it;
    // on failure we re-wrap `raw_hdrop` in `GlobalMemGuard` so `GlobalFree` runs cleanly.
    if let Err(error) = unsafe { SetClipboardData(CF_HDROP_FORMAT, Some(HANDLE(raw_hdrop.0))) } {
        drop(GlobalMemGuard(Some(raw_hdrop)));
        return Err(tr!(ClipboardFailed, error = error));
    }

    // Also advertise `Preferred DropEffect = DROPEFFECT_COPY` (`1u32`) so Explorer and desktop apps
    // know pasting should copy (never move) the library's files.
    // SAFETY: static wide string literal is valid and null-terminated.
    let drop_effect_format = unsafe { RegisterClipboardFormatW(w!("Preferred DropEffect")) };
    if drop_effect_format != 0
        && let Ok(effect_mem) = GlobalMemGuard::new(&DROPEFFECT_COPY.to_le_bytes())
    {
        let raw_effect = effect_mem.into_raw();
        // SAFETY: clipboard is open; on failure `GlobalMemGuard` frees `raw_effect`.
        if unsafe { SetClipboardData(drop_effect_format, Some(HANDLE(raw_effect.0))) }.is_err() {
            drop(GlobalMemGuard(Some(raw_effect)));
        }
    }

    Ok(())
}

#[cfg(not(windows))]
fn write_clipboard_hdrop(_owner_hwnd: Option<isize>, _hdrop_payload: &[u8]) -> Result<(), String> {
    Err(tr!(ClipboardFailed, error = "Windows only"))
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
            let path =
                std::env::temp_dir().join(format!("musaeum-shell-ops-{}-{id}", std::process::id()));
            std::fs::create_dir_all(&path).unwrap();
            Self(path)
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn decode_hdrop_paths(payload: &[u8]) -> Vec<String> {
        assert!(payload.len() >= DROPFILES_HEADER_BYTES + 2);
        let p_files = u32::from_le_bytes(payload[0..4].try_into().unwrap()) as usize;
        let pt_x = i32::from_le_bytes(payload[4..8].try_into().unwrap());
        let pt_y = i32::from_le_bytes(payload[8..12].try_into().unwrap());
        let f_nc = i32::from_le_bytes(payload[12..16].try_into().unwrap());
        let f_wide = i32::from_le_bytes(payload[16..20].try_into().unwrap());

        assert_eq!(p_files, DROPFILES_HEADER_BYTES);
        assert_eq!(pt_x, 0);
        assert_eq!(pt_y, 0);
        assert_eq!(f_nc, 0);
        assert_eq!(f_wide, 1);

        let body = &payload[p_files..];
        assert_eq!(body.len() % 2, 0);
        let units: Vec<u16> = body
            .as_chunks::<2>()
            .0
            .iter()
            .copied()
            .map(u16::from_le_bytes)
            .collect();
        // Must end with a trailing list-terminating NUL (and double-NUL when non-empty).
        assert_eq!(units.last().copied(), Some(0));
        if units.len() >= 2 {
            assert_eq!(units[units.len() - 2], 0);
        }

        let mut out = Vec::new();
        let mut current = Vec::new();
        for &unit in &units[..units.len() - 1] {
            if unit == 0 {
                out.push(String::from_utf16(&current).unwrap());
                current.clear();
            } else {
                current.push(unit);
            }
        }
        assert!(current.is_empty());
        out
    }

    #[test]
    fn strip_verbatim_prefix_normalizes_local_unc_and_unicode_paths() {
        assert_eq!(
            strip_verbatim_prefix(Path::new(r"\\?\C:\Livros\Memórias Póstumas.pdf")),
            r"C:\Livros\Memórias Póstumas.pdf"
        );
        assert_eq!(
            strip_verbatim_prefix(Path::new(
                r"\\?\UNC\servidor\acervo\Dom Casmurro (Ed. 2).epub"
            )),
            r"\\servidor\acervo\Dom Casmurro (Ed. 2).epub"
        );
        assert_eq!(
            strip_verbatim_prefix(Path::new(r"\\?\unc\nas\share\file.djvu")),
            r"\\nas\share\file.djvu"
        );
        assert_eq!(
            strip_verbatim_prefix(Path::new("D:/Books/Sub Folder/clean.pdf")),
            r"D:\Books\Sub Folder\clean.pdf"
        );
    }

    #[test]
    fn build_hdrop_payload_encodes_dropfiles_header_and_double_null_utf16_paths() {
        let paths = vec![
            PathBuf::from(r"\\?\C:\Biblioteca\Machado — Dom Casmurro.pdf"),
            PathBuf::from(r"\\?\UNC\fileserver\books\Guimarães Rosa.epub"),
        ];
        let payload = build_hdrop_payload(&paths);
        let decoded = decode_hdrop_paths(&payload);
        assert_eq!(
            decoded,
            vec![
                r"C:\Biblioteca\Machado — Dom Casmurro.pdf".to_owned(),
                r"\\fileserver\books\Guimarães Rosa.epub".to_owned(),
            ]
        );
        // Verify explicit trailing 4 zero bytes (UTF-16 double-null terminator).
        assert_eq!(&payload[payload.len() - 4..], &[0, 0, 0, 0]);
    }

    #[test]
    fn resolver_rejects_invalid_ids_deduplicates_and_counts_missing_files() {
        let temp = TempDir::new();
        let lib_dir = temp.0.join("lib");
        let books_dir = temp.0.join("books");
        std::fs::create_dir_all(&lib_dir).unwrap();
        std::fs::create_dir_all(&books_dir).unwrap();

        let book_a = books_dir.join("a.txt");
        let book_b = books_dir.join("b.txt");
        std::fs::write(&book_a, b"Alpha text content").unwrap();
        std::fs::write(&book_b, b"Beta text content").unwrap();

        let library = std::sync::Arc::new(
            Library::open(
                LibraryPaths::in_directory(&lib_dir),
                LibraryOptions::default(),
            )
            .unwrap(),
        );
        library.add_root(&books_dir, &[]).unwrap();
        let indexer = Indexer::start(
            std::sync::Arc::clone(&library),
            IndexerConfig::default(),
            None,
        )
        .unwrap();
        indexer.reconcile_now();
        assert!(indexer.wait_until_idle(std::time::Duration::from_secs(10)));
        drop(indexer);

        let page = library
            .browse(&musaeum_library::BrowseQuery {
                limit: 10,
                ..Default::default()
            })
            .unwrap();
        assert_eq!(page.rows.len(), 2);
        let doc_a = page.rows[0].document_id;
        let doc_b = page.rows[1].document_id;

        // Invalid / nonexistent document IDs are strictly refused.
        assert!(resolve_single_book_path(&library, 0).is_err());
        assert!(resolve_single_book_path(&library, -5).is_err());
        assert!(resolve_single_book_path(&library, 999_999).is_err());
        assert!(resolve_clipboard_paths(&library, &[]).is_err());
        assert!(resolve_clipboard_paths(&library, &[doc_a, 999_999]).is_err());

        // Deduplicates preserving order when both exist.
        let (paths, missing) = resolve_clipboard_paths(&library, &[doc_b, doc_a, doc_b]).unwrap();
        assert_eq!(paths.len(), 2);
        assert_eq!(missing, 0);
        assert!(paths[0].ends_with("b.txt"));
        assert!(paths[1].ends_with("a.txt"));

        // Removing one file on disk reports `missing = 1` and copies the surviving one;
        // removing all selected files returns an error.
        let path_b_on_disk = resolve_single_book_path(&library, doc_b).unwrap();
        std::fs::remove_file(&path_b_on_disk).unwrap();
        assert!(resolve_single_book_path(&library, doc_b).is_err());

        let (surviving, missing_after) =
            resolve_clipboard_paths(&library, &[doc_b, doc_a]).unwrap();
        assert_eq!(surviving.len(), 1);
        assert_eq!(missing_after, 1);

        let path_a_on_disk = resolve_single_book_path(&library, doc_a).unwrap();
        std::fs::remove_file(&path_a_on_disk).unwrap();
        assert!(resolve_clipboard_paths(&library, &[doc_b, doc_a]).is_err());
    }
}
