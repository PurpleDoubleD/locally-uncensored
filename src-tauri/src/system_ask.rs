//! A yes or no in a window of the system, for everything a script in the
//! WebView must not be able to click: the approval guard, the agent sandbox,
//! folders and MCP servers outside it.
//!
//! Enter must not be the yes (4.0.0). The window comes up by itself, in the
//! middle of whatever the user is typing, and `rfd` gives Enter to the first
//! button: NSAlert on macOS makes it the default, the task dialog on Windows
//! takes the first one when none is named. So the no goes first there. (macOS
//! gives a button called "Cancel" Escape instead; Enter then presses nothing.)
//!
//! Linux keeps the old order, and Enter may still be the yes there: `rfd`
//! asks through zenity, where closing the window answers with the SECOND
//! button. With the no in front, closing the window would be the yes.

/// Whether the no is the first button, the one Enter presses.
const NO_FIRST: bool = cfg!(any(target_os = "macos", windows));

/// The two labels in the order `rfd` gets them.
fn in_order(yes: &str, no: &str, no_first: bool) -> (String, String) {
    if no_first { (no.into(), yes.into()) } else { (yes.into(), no.into()) }
}

/// Only the button that carries the yes is a yes. `Ok` alone is not: with the
/// no in front it would be the wrong button.
fn is_yes(answer: &rfd::MessageDialogResult, yes: &str) -> bool {
    matches!(answer, rfd::MessageDialogResult::Custom(label) if label == yes)
}

static ONE_AT_A_TIME: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// Ask, one window at a time. Closing it, or no window at all, is a no.
pub async fn system_yes(title: &str, body: &str, yes: &str, no: &str) -> bool {
    let _one = ONE_AT_A_TIME.lock().await;
    let (first, second) = in_order(yes, no, NO_FIRST);
    let answer = rfd::AsyncMessageDialog::new()
        .set_level(rfd::MessageLevel::Warning)
        .set_title(title)
        .set_description(body)
        .set_buttons(rfd::MessageButtons::OkCancelCustom(first, second))
        .show()
        .await;
    is_yes(&answer, yes)
}

#[cfg(test)]
mod tests {
    use super::*;
    use rfd::MessageDialogResult as R;

    #[test]
    fn enter_presses_the_no_where_closing_the_window_is_not_a_button() {
        assert_eq!(in_order("Run", "Don't run", true), ("Don't run".into(), "Run".into()));
        assert_eq!(in_order("Run", "Don't run", false), ("Run".into(), "Don't run".into()));
        assert_eq!(NO_FIRST, !cfg!(target_os = "linux"));
    }

    #[test]
    fn only_the_button_with_the_yes_is_a_yes() {
        assert!(is_yes(&R::Custom("Run".into()), "Run"));
        for no in [R::Custom("Don't run".into()), R::Cancel, R::Ok, R::Yes, R::No] {
            assert!(!is_yes(&no, "Run"), "{no:?}");
        }
    }

    /// Every question goes through here, so none gives Enter the yes again.
    #[test]
    fn no_other_file_asks_yes_or_no_by_itself() {
        let needle = ["OkCancel", "Custom("].concat();
        fn walk(dir: &std::path::Path, needle: &str, hits: &mut Vec<String>) {
            for e in std::fs::read_dir(dir).unwrap().flatten() {
                let p = e.path();
                if p.is_dir() {
                    walk(&p, needle, hits);
                } else if p.extension().is_some_and(|x| x == "rs")
                    && std::fs::read_to_string(&p).unwrap_or_default().contains(needle)
                {
                    hits.push(p.file_name().unwrap().to_string_lossy().into_owned());
                }
            }
        }
        let mut hits = Vec::new();
        walk(&std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src"), &needle, &mut hits);
        assert_eq!(hits, ["system_ask.rs"]);
    }
}
