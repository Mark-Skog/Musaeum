//! Single-instance CLI forwarding on Windows (`WM_COPYDATA` over a `HWND_MESSAGE` receiver).
//!
//! When a user double-clicks a book file or selects "Open with Musaeum" while Musaeum is already
//! running for the same library location, the new process forwards its positional book paths to the
//! running primary instance and exits cleanly instead of colliding on `library.lock`.
//!
//! Security:
//! - Never uses TCP/UDP sockets.
//! - Kernel UIPI blocks Low-Integrity / AppContainer sandboxed processes from sending `WM_COPYDATA`
//!   to the Medium-Integrity desktop process.
//! - Disabled under `--e2e` and `--bench` so automated test runs stay completely isolated.

use std::path::{Path, PathBuf};

/// Computes a deterministic 16-hex-char instance tag scoped to the library/app data directory.
pub fn instance_tag(named_library: Option<&Path>) -> String {
    let key_path = match named_library {
        Some(dir) => std::fs::canonicalize(dir).unwrap_or_else(|_| dir.to_path_buf()),
        None => std::env::var_os("LOCALAPPDATA")
            .map(|base| PathBuf::from(base).join("Musaeum"))
            .unwrap_or_else(|| PathBuf::from("Musaeum-Default")),
    };
    let lowered = key_path.to_string_lossy().to_lowercase();
    let digest = blake3::hash(lowered.as_bytes());
    let hex = digest.to_hex();
    format!("MusaeumSingleInstance_{}", &hex[..16])
}

/// Resolves relative CLI file arguments against the launching process's working directory before
/// forwarding them to an existing instance (whose working directory may differ).
pub fn resolve_cli_paths(paths: &[PathBuf]) -> Vec<PathBuf> {
    let cwd = std::env::current_dir().ok();
    paths
        .iter()
        .map(|p| {
            if p.is_relative()
                && let Some(base) = &cwd
            {
                base.join(p)
            } else {
                p.clone()
            }
        })
        .collect()
}

#[cfg(windows)]
mod imp {
    use std::path::PathBuf;
    use std::sync::OnceLock;

    use tauri::{AppHandle, Manager};
    use windows::Win32::Foundation::{HWND, LPARAM, LRESULT, WPARAM};
    use windows::Win32::System::DataExchange::COPYDATASTRUCT;
    use windows::Win32::UI::WindowsAndMessaging::{
        CreateWindowExW, DefWindowProcW, DispatchMessageW, FindWindowExW, GetMessageW,
        HWND_MESSAGE, MSG, RegisterClassW, SMTO_ABORTIFHUNG, SendMessageTimeoutW, TranslateMessage,
        WINDOW_EX_STYLE, WINDOW_STYLE, WM_COPYDATA, WNDCLASSW,
    };
    use windows::core::{HSTRING, w};

    use crate::ephemeral;

    const COPYDATA_MAGIC: usize = 0x4D55_534F; // "MUSO"
    const MAX_PAYLOAD_BYTES: usize = 256 * 1024;

    static APP_HANDLE: OnceLock<AppHandle> = OnceLock::new();

    /// Attempts to forward `paths` to an already-running primary instance with `tag`.
    /// Returns `true` if the running instance accepted the paths so this process can exit `0`.
    pub fn try_forward(tag: &str, paths: &[PathBuf]) -> bool {
        if paths.is_empty() {
            return false;
        }
        let target_title = HSTRING::from(tag);
        // SAFETY: `FindWindowExW` safely queries message-only windows with a valid `HSTRING`.
        let receiver = unsafe {
            FindWindowExW(
                Some(HWND_MESSAGE),
                None,
                w!("MusaeumInstanceMsg"),
                &target_title,
            )
        };
        let Ok(hwnd) = receiver else {
            return false;
        };
        if hwnd.0.is_null() {
            return false;
        }
        let string_paths: Vec<String> = paths
            .iter()
            .map(|p| p.to_string_lossy().into_owned())
            .collect();
        let Ok(json) = serde_json::to_vec(&string_paths) else {
            return false;
        };
        if json.is_empty() || json.len() > MAX_PAYLOAD_BYTES {
            return false;
        }
        let cds = COPYDATASTRUCT {
            dwData: COPYDATA_MAGIC,
            cbData: json.len() as u32,
            lpData: json.as_ptr() as *mut core::ffi::c_void,
        };
        let mut ack: usize = 0;
        // SAFETY: `cds` and `json` remain alive and pinned on this stack frame for the synchronous
        // duration of `SendMessageTimeoutW`.
        let sent = unsafe {
            SendMessageTimeoutW(
                hwnd,
                WM_COPYDATA,
                WPARAM(0),
                LPARAM((&raw const cds) as isize),
                SMTO_ABORTIFHUNG,
                3000,
                Some(&mut ack),
            )
        };
        sent.0 != 0 && ack == 1
    }

    /// Starts the background message-only window listener for this primary instance.
    pub fn start_listener(app: AppHandle, tag: String) {
        let _ = APP_HANDLE.set(app);
        let _ = std::thread::Builder::new()
            .name("musaeum-single-instance".to_owned())
            .spawn(move || {
                let class_name = w!("MusaeumInstanceMsg");
                let wc = WNDCLASSW {
                    lpfnWndProc: Some(wnd_proc),
                    lpszClassName: class_name,
                    ..Default::default()
                };
                // SAFETY: `wc` points to a static UTF-16 class name and valid `extern "system"` proc.
                unsafe {
                    let _ = RegisterClassW(&wc);
                }
                let title = HSTRING::from(tag.as_str());
                // SAFETY: creates a hidden `HWND_MESSAGE` window owned by this dedicated thread.
                let created = unsafe {
                    CreateWindowExW(
                        WINDOW_EX_STYLE(0),
                        class_name,
                        &title,
                        WINDOW_STYLE(0),
                        0,
                        0,
                        0,
                        0,
                        Some(HWND_MESSAGE),
                        None,
                        None,
                        None,
                    )
                };
                let Ok(hwnd) = created else {
                    return;
                };
                if hwnd.0.is_null() {
                    return;
                }
                let mut msg = MSG::default();
                // SAFETY: standard Win32 message loop for a window created on this thread.
                unsafe {
                    while GetMessageW(&mut msg, None, 0, 0).as_bool() {
                        let _ = TranslateMessage(&msg);
                        DispatchMessageW(&msg);
                    }
                }
            });
    }

    unsafe extern "system" fn wnd_proc(
        hwnd: HWND,
        msg: u32,
        wparam: WPARAM,
        lparam: LPARAM,
    ) -> LRESULT {
        if msg == WM_COPYDATA && lparam.0 != 0 {
            // SAFETY: OS marshals `COPYDATASTRUCT` into our address space for the duration of `WM_COPYDATA`.
            let cds = unsafe { &*(lparam.0 as *const COPYDATASTRUCT) };
            if cds.dwData == COPYDATA_MAGIC
                && cds.cbData > 0
                && (cds.cbData as usize) <= MAX_PAYLOAD_BYTES
                && !cds.lpData.is_null()
            {
                // SAFETY: `lpData` points to `cbData` readable bytes marshaled by Win32 `WM_COPYDATA`.
                let slice = unsafe {
                    std::slice::from_raw_parts(cds.lpData.cast::<u8>(), cds.cbData as usize)
                };
                if let Ok(raw_paths) = serde_json::from_slice::<Vec<String>>(slice)
                    && let Some(app) = APP_HANDLE.get()
                {
                    let paths: Vec<PathBuf> = raw_paths.into_iter().map(PathBuf::from).collect();
                    ephemeral::open_paths_from_host(app, &paths);
                    if let Some(window) = app.get_webview_window("main") {
                        let _ = window.unminimize();
                        let _ = window.set_focus();
                    }
                    return LRESULT(1);
                }
            }
            return LRESULT(0);
        }
        // SAFETY: delegates all other messages to default window procedure.
        unsafe { DefWindowProcW(hwnd, msg, wparam, lparam) }
    }
}

#[cfg(windows)]
pub use imp::{start_listener, try_forward};

#[cfg(not(windows))]
pub fn try_forward(_tag: &str, _paths: &[PathBuf]) -> bool {
    false
}

#[cfg(not(windows))]
pub fn start_listener(_app: tauri::AppHandle, _tag: String) {}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn instance_tag_is_deterministic_and_scoped_by_library_dir() {
        let a1 = instance_tag(Some(Path::new(r"C:\Temp\LibA")));
        let a2 = instance_tag(Some(Path::new(r"c:\temp\liba")));
        let b = instance_tag(Some(Path::new(r"C:\Temp\LibB")));
        assert_eq!(a1, a2);
        assert_ne!(a1, b);
        assert!(a1.starts_with("MusaeumSingleInstance_"));
    }
}
