//! A59 (Discord, 21.11. and 24.11.2026): "Paste" in LU's right-click menu
//! did nothing, Ctrl+V worked. The menu read the clipboard through
//! `navigator.clipboard.readText()`, which the web view refuses: Tauri leaves
//! the page's clipboard access off on Windows (WebView2 denies the read) and
//! Linux (WebKitGTK), and WKWebView on a Mac asks with a callout of its own
//! that the menu click does not answer. The menu now asks the system here,
//! only when someone picks "Paste".
//!
//! macOS: NSPasteboard. Windows: the Win32 clipboard. Linux: the GTK
//! clipboard, on the main thread where GTK lives. A phone answers "nothing",
//! the phone app has its own paste (lu-native).

/// Plain text on the system clipboard, or None when it holds none.
#[tauri::command]
pub async fn read_clipboard_text(app: tauri::AppHandle) -> Result<Option<String>, String> {
    read_system(app).await
}

#[cfg(target_os = "macos")]
async fn read_system(_app: tauri::AppHandle) -> Result<Option<String>, String> {
    use objc2_app_kit::{NSPasteboard, NSPasteboardTypeString};
    // SAFETY: a constant AppKit exports, set before any code of ours runs.
    let kind = unsafe { NSPasteboardTypeString };
    Ok(NSPasteboard::generalPasteboard().stringForType(kind).map(|s| s.to_string()))
}

#[cfg(target_os = "windows")]
async fn read_system(_app: tauri::AppHandle) -> Result<Option<String>, String> {
    tauri::async_runtime::spawn_blocking(windows_text).await.map_err(|e| e.to_string())?
}

#[cfg(target_os = "windows")]
fn windows_text() -> Result<Option<String>, String> {
    use windows_sys::Win32::System::DataExchange::{
        CloseClipboard, GetClipboardData, IsClipboardFormatAvailable, OpenClipboard,
    };
    use windows_sys::Win32::System::Memory::{GlobalLock, GlobalUnlock};
    use windows_sys::Win32::System::Ole::CF_UNICODETEXT;

    // SAFETY: the clipboard is opened, read through a locked handle and
    // closed again on every path; the text is copied before the unlock.
    unsafe {
        if IsClipboardFormatAvailable(CF_UNICODETEXT as u32) == 0 {
            return Ok(None);
        }
        // Another program can hold the clipboard for a moment.
        let mut opened = false;
        for _ in 0..10 {
            if OpenClipboard(std::ptr::null_mut()) != 0 {
                opened = true;
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        if !opened {
            return Err("The clipboard is in use by another program.".to_string());
        }
        let handle = GetClipboardData(CF_UNICODETEXT as u32);
        let text = if handle.is_null() {
            None
        } else {
            let ptr = GlobalLock(handle) as *const u16;
            if ptr.is_null() {
                None
            } else {
                let mut len = 0usize;
                while *ptr.add(len) != 0 {
                    len += 1;
                }
                let text = String::from_utf16_lossy(std::slice::from_raw_parts(ptr, len));
                GlobalUnlock(handle);
                Some(text)
            }
        };
        CloseClipboard();
        Ok(text)
    }
}

#[cfg(target_os = "linux")]
async fn read_system(app: tauri::AppHandle) -> Result<Option<String>, String> {
    let (tx, rx) = std::sync::mpsc::channel();
    app.run_on_main_thread(move || {
        let clipboard = gtk::Clipboard::get(&gtk::gdk::SELECTION_CLIPBOARD);
        let _ = tx.send(clipboard.wait_for_text().map(|s| s.to_string()));
    })
    .map_err(|e| e.to_string())?;
    tauri::async_runtime::spawn_blocking(move || rx.recv_timeout(std::time::Duration::from_secs(3)))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|_| "The clipboard did not answer.".to_string())
}

#[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux")))]
async fn read_system(_app: tauri::AppHandle) -> Result<Option<String>, String> {
    Ok(None)
}
