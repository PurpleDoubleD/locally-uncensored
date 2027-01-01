//! Linux: the files of a drop, from GTK (issue #498, A62).
//!
//! The page keeps its own drag and drop, this only listens in: both handlers
//! let the web view's own ones run. The files go to
//! commands/dropped_files.rs, which hands them to the page after the drop.

use crate::commands::dropped_files::{note_drop, note_files, note_gone};
use gtk::glib;
use gtk::prelude::*;
use webkit2gtk::WebView;

/// A drag that began in LU itself (a gallery picture) names no files here: a
/// page must not be able to have a file read by letting the user drag a link.
fn from_outside(ctx: &gtk::gdk::DragContext) -> bool {
    ctx.drag_get_source_widget().is_none()
}

pub fn listen(view: &WebView) {
    view.connect_drag_data_received(|_, ctx, _, _, data, _, _| {
        let uris = data.uris();
        if uris.is_empty() {
            return;
        }
        let outside = from_outside(ctx);
        // Only files of this computer: glib turns down any other address.
        note_files(uris.iter().filter(|_| outside).filter_map(|u| glib::filename_from_uri(u).ok()).filter(|(_, host)| host.is_none()).map(|(path, _)| path).collect());
    });
    // GTK says "left" before every drop too. The drop follows at once, so what
    // is left when the loop is idle again left for good.
    view.connect_drag_leave(|_, _, _| {
        glib::idle_add_local_once(note_gone);
    });
    view.connect_drag_drop(|_, ctx, _, _, _| {
        if from_outside(ctx) {
            note_drop();
        }
        false
    });
}
