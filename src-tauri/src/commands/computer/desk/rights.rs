//! Does a window run with more rights than LU?
//!
//! Windows says of every process whether it is "elevated". On an ordinary
//! account that is the answer: the desktop runs without administrator rights,
//! and an elevated window was let through a consent prompt.
//!
//! On the built-in Administrator account, and with User Account Control
//! switched off, there is no such line. Everything the user starts is
//! elevated, the desktop itself included. Taken as it stands, the flag then
//! puts every window off limits and paints the whole screenshot black
//! (GH #401). So the flag counts for nothing exactly there, and nowhere else:
//! LU has to be elevated, the desktop has to be elevated too, and the window
//! must not stand above LU.
//!
//! LU started "as administrator" on an ordinary account changes nothing: the
//! desktop is not elevated there, and elevated windows stay off limits.

/// What the token of a process says.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Rights {
    pub elevated: bool,
    /// The integrity level: 0x2000 medium, 0x3000 high, 0x4000 system.
    pub integrity: u32,
}

/// Is this window off limits for its rights? `None` is a process whose token
/// could not be read, and what cannot be read is never taken as harmless.
pub fn above_lu(window: Option<Rights>, lu: Option<Rights>, desktop: Option<Rights>) -> bool {
    let Some(window) = window else { return true };
    if !window.elevated {
        return false;
    }
    match (lu, desktop) {
        (Some(lu), Some(desktop)) => !(lu.elevated && desktop.elevated && window.integrity <= lu.integrity),
        _ => true,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const PLAIN: Option<Rights> = Some(Rights { elevated: false, integrity: 0x2000 });
    const ADMIN: Option<Rights> = Some(Rights { elevated: true, integrity: 0x3000 });
    const SYSTEM: Option<Rights> = Some(Rights { elevated: true, integrity: 0x4000 });

    #[test]
    fn on_an_ordinary_account_an_elevated_window_is_off_limits() {
        assert!(!above_lu(PLAIN, PLAIN, PLAIN));
        assert!(above_lu(ADMIN, PLAIN, PLAIN));
        assert!(above_lu(SYSTEM, PLAIN, PLAIN));
    }

    #[test]
    fn lu_started_as_administrator_does_not_open_elevated_windows() {
        assert!(above_lu(ADMIN, ADMIN, PLAIN));
        assert!(!above_lu(PLAIN, ADMIN, PLAIN));
    }

    #[test]
    fn where_the_whole_desktop_is_elevated_the_flag_says_nothing() {
        // The built-in Administrator, or UAC switched off.
        assert!(!above_lu(ADMIN, ADMIN, ADMIN));
        assert!(!above_lu(PLAIN, ADMIN, ADMIN));
        // A window of the system itself still stands above LU.
        assert!(above_lu(SYSTEM, ADMIN, ADMIN));
        // And an LU without those rights gets nothing from an elevated desktop.
        assert!(above_lu(ADMIN, PLAIN, ADMIN));
    }

    #[test]
    fn what_cannot_be_read_is_off_limits() {
        assert!(above_lu(None, ADMIN, ADMIN));
        assert!(above_lu(ADMIN, None, ADMIN));
        assert!(above_lu(ADMIN, ADMIN, None));
    }
}
