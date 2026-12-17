// GH #342: the Mac menu bar. Tauri's default menu has no "Settings…" under
// the app name, so Cmd+, reached the page only while the web view had the
// keys, and the menu, where every Mac app keeps its settings, had nothing.
// This is the same default menu with "Settings…" (Cmd+,) after "About", as
// macOS lays it out. A click shows the window and asks the page to open its
// settings view (`lu-open-settings`, src/hooks/useAppMenu.ts). With the item
// in the menu, AppKit takes Cmd+, before the page, so it opens once.
//
// Windows and Linux have no app menu bar here, a phone has none at all; the
// page's own Ctrl+, stays theirs.

/// The id of the item, to find its click among all menu events.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub(crate) const SETTINGS_ID: &str = "lu-app-settings";
/// What the page listens for.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub(crate) const OPEN_SETTINGS_EVENT: &str = "lu-open-settings";
/// The words and the key macOS uses for it since Ventura.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub(crate) const SETTINGS_LABEL: &str = "Settings…";
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub(crate) const SETTINGS_ACCELERATOR: &str = "CmdOrCtrl+,";
/// Its place in the app menu: after "About LU" and the line under it.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub(crate) const SETTINGS_POSITION: usize = 2;

/// Tauri's default menu with "Settings…" in the app menu.
#[cfg(target_os = "macos")]
pub(crate) fn build<R: tauri::Runtime>(app: &tauri::AppHandle<R>) -> tauri::Result<tauri::menu::Menu<R>> {
    use tauri::menu::{Menu, MenuItem, MenuItemKind, PredefinedMenuItem};
    let menu = Menu::default(app)?;
    // The first submenu is the one named after the app.
    if let Some(MenuItemKind::Submenu(app_menu)) = menu.items()?.into_iter().next() {
        let settings = MenuItem::with_id(app, SETTINGS_ID, SETTINGS_LABEL, true, Some(SETTINGS_ACCELERATOR))?;
        let line = PredefinedMenuItem::separator(app)?;
        app_menu.insert_items(&[&settings, &line], SETTINGS_POSITION)?;
    }
    Ok(menu)
}

/// A click on "Settings…": the window to the front, the page to its settings.
/// Every other menu event (the tray has its own handler) passes by.
#[cfg(target_os = "macos")]
pub(crate) fn on_event(app: &tauri::AppHandle, id: &str) {
    use tauri::Emitter;
    if id != SETTINGS_ID {
        return;
    }
    crate::onboarding_window::bring_to_front(app);
    let _ = app.emit(OPEN_SETTINGS_EVENT, ());
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_item_reads_and_opens_like_on_every_mac() {
        assert_eq!(SETTINGS_LABEL, "Settings…");
        assert_eq!(SETTINGS_ACCELERATOR, "CmdOrCtrl+,");
        // About, its line, then Settings.
        assert_eq!(SETTINGS_POSITION, 2);
    }

    #[test]
    fn the_page_listens_for_the_same_event() {
        let page = include_str!("../../src/hooks/useAppMenu.ts");
        assert!(page.contains(&format!("'{OPEN_SETTINGS_EVENT}'")), "useAppMenu.ts must listen for {OPEN_SETTINGS_EVENT}");
    }

    #[test]
    fn the_menu_is_set_and_its_clicks_are_heard_on_a_mac() {
        let lib = include_str!("lib.rs");
        assert!(lib.contains(".menu(app_menu::build)"));
        assert!(lib.contains("app_menu::on_event(app, event.id().as_ref())"));
    }
}
