//! How the pages reach the app's commands on Linux.
//!
//! Tauri has two ways in: a request to its `ipc:` protocol, and a message to
//! the web view's `ipc` script handler as a fallback. The app's ACL decides by
//! the address the call came from (app_acl.rs). On a request, WebKitGTK sets
//! that address itself, from the frame that made it (the `Origin` header). On
//! a message, wry hands Tauri the address of the window's top document, and
//! the handler is there in every frame of the page. So on Linux only the
//! protocol tells the ACL which frame is calling.
//!
//! This file therefore leaves the protocol as the only way in on Linux:
//!  * tauri.linux.conf.json allows `ipc:` in `connect-src`, so Tauri's own
//!    script uses the protocol (without it, the request is refused by the page
//!    policy and Tauri falls back to the message for good);
//!  * `plugin` removes the `ipc` script handler from every web view as it is
//!    made, so no frame of any page can send a message at all.
//!
//! macOS and Windows never compile this file and keep their way in: WebKit on
//! macOS names the calling frame with each message, and Windows already uses
//! the protocol (`http://ipc.localhost`, tauri.conf.json).

use tauri::Runtime;
use webkit2gtk::{UserContentManagerExt, WebView, WebViewExt};

/// The name wry registers its script handler under (wry, webkitgtk/mod.rs).
const HANDLER: &str = "ipc";

/// Removes the `ipc` script handler from `view`. Afterwards
/// `window.webkit.messageHandlers.ipc` is gone in every frame of it.
fn close_message_handler(view: &WebView) {
    match view.user_content_manager() {
        Some(manager) => manager.unregister_script_message_handler(HANDLER),
        None => eprintln!("[linux_ipc] web view without a content manager, handler left as is"),
    }
}

/// Runs `close_message_handler` on every web view the app makes, the main
/// window, the onboarding and any later one alike.
pub fn plugin<R: Runtime>() -> tauri::plugin::TauriPlugin<R> {
    tauri::plugin::Builder::new("lu-linux-ipc")
        .on_webview_ready(|webview| {
            let label = webview.label().to_string();
            if let Err(e) = webview.with_webview(|pw| close_message_handler(&pw.inner())) {
                eprintln!("[linux_ipc] {label}: could not reach the web view: {e}");
            }
        })
        .build()
}
