//! A file dropped on LU never takes LU's place (issue #498).
//!
//! A web view opens a dropped file itself when the page does not take the
//! drop: the window then shows the picture and LU is gone until a restart.
//! The page refuses such drops (src/lib/file-drop.ts), but it cannot always:
//! WebKitGTK does not tell it that a file is being dragged, only an address
//! that may as well be a link, and while the page is still loading nobody is
//! there to refuse. So LU's own windows never go to a `file:` address. LU
//! itself never sends them to one.

use tauri::{Runtime, Url};

/// LU's browser (commands/browser.rs) shows other pages, with rules of its own.
fn may_go(window: &str, to: &Url) -> bool {
    window == crate::commands::browser::LABEL || to.scheme() != "file"
}

pub fn plugin<R: Runtime>() -> tauri::plugin::TauriPlugin<R> {
    tauri::plugin::Builder::new("lu-stay").on_navigation(|webview, url| may_go(webview.label(), url)).build()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lu_never_gives_way_to_a_dropped_file() {
        let to = |s: &str| Url::parse(s).unwrap();
        assert!(!may_go("main", &to("file:///home/u/face.png")));
        assert!(!may_go("onboarding", &to("file:///C:/Users/u/clip.mp4")));
        assert!(may_go("main", &to("tauri://localhost/")));
        assert!(may_go("main", &to("http://tauri.localhost/")));
        assert!(may_go(crate::commands::browser::LABEL, &to("file:///home/u/page.html")));
    }

    #[test]
    fn the_app_has_the_rule() {
        assert!(include_str!("lib.rs").contains("builder.plugin(stay_in_lu::plugin())"));
    }
}
