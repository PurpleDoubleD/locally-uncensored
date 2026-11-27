//! The Windows half of browser/cdp.rs: the DevTools protocol of this WebView2
//! (`ICoreWebView2::CallDevToolsProtocolMethod`, no port is opened).
//!
//! Kept apart from browser.rs so it can be type-checked for
//! x86_64-pc-windows-msvc on its own, without the C parts of the app.

use super::cdp;
use webview2_com::CallDevToolsProtocolMethodCompletedHandler;
use webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2;
use windows::core::HSTRING;

#[derive(Clone)]
pub(super) struct WebView2Cdp(pub(super) ICoreWebView2);

impl cdp::Cdp for WebView2Cdp {
    fn call(&self, method: &'static str, params: String, done: Box<dyn FnOnce(Result<String, String>)>) {
        // WebView2 calls the handler once, or not at all when the call itself
        // fails; the slot makes sure `done` runs exactly once either way.
        let slot = std::rc::Rc::new(std::cell::RefCell::new(Some(done)));
        let in_handler = slot.clone();
        let handler = CallDevToolsProtocolMethodCompletedHandler::create(Box::new(move |res, json: String| {
            if let Some(done) = in_handler.borrow_mut().take() {
                // A failed call carries the protocol's error as JSON: keep it,
                // it says whether the world went away.
                done(match res {
                    Ok(()) => Ok(json),
                    Err(e) if json.trim().is_empty() => Err(e.to_string()),
                    Err(_) => Err(json),
                });
            }
            Ok(())
        }));
        // SAFETY: the WebView2 of the LU browser, alive while `with_webview` runs;
        // the handler owns everything it needs.
        if let Err(e) = unsafe { self.0.CallDevToolsProtocolMethod(&HSTRING::from(method), &HSTRING::from(params), &handler) } {
            if let Some(done) = slot.borrow_mut().take() {
                done(Err(e.to_string()));
            }
        }
    }
}

/// Run `expr` in LU's own world of the current page load (see cdp.rs).
pub(super) fn eval_isolated(core: ICoreWebView2, starts: u64, expr: String, done: Box<dyn Fn(Result<String, String>) + Send + 'static>) {
    cdp::isolated_eval(WebView2Cdp(core), cdp::WORLD.clone(), starts, expr, Box::new(done));
}
