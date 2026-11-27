//! The app container way: one profile per LU (fixed name, reused), no
//! capabilities but `internetClient` when the network is allowed.
//!
//! An app container reads what is open to ALL APPLICATION PACKAGES
//! (System32, Program Files) and what was opened to its own SID. The user's
//! profile is closed to it: keys and tokens, and also tools installed per user
//! (Python under `%LOCALAPPDATA%\Programs`, rustup and cargo under the
//! profile, npm's global folder in `%APPDATA%`). Whether git, npm, pip, cargo
//! and node still work is what the probe measures.

use std::io;

use windows_sys::Win32::Foundation::ERROR_ALREADY_EXISTS;
use windows_sys::Win32::Security::Isolation::{CreateAppContainerProfile, DeleteAppContainerProfile, DeriveAppContainerSidFromAppContainerName};
use windows_sys::Win32::Security::{PSID, SID_AND_ATTRIBUTES};
use windows_sys::Win32::System::SystemServices::SE_GROUP_ENABLED;

use super::handle::{hresult, wide, Sid};
use crate::sddl::INTERNET_CLIENT_SID;

const ALREADY_EXISTS: i32 = (0x8007_0000u32 | ERROR_ALREADY_EXISTS) as i32;

/// The SID of profile `name`, made on first use and found again later.
pub fn ensure_profile(name: &str) -> io::Result<Sid> {
    let n = wide(name);
    let display = wide("LU agent sandbox");
    let about = wide("Runs commands of LU's agent in a sandbox.");
    let mut sid: PSID = std::ptr::null_mut();
    // SAFETY: all strings are NUL terminated; no capabilities; sid receives a
    // SID to free with FreeSid.
    let hr = unsafe { CreateAppContainerProfile(n.as_ptr(), display.as_ptr(), about.as_ptr(), std::ptr::null(), 0, &mut sid) };
    if hr == ALREADY_EXISTS {
        // SAFETY: as above.
        hresult(unsafe { DeriveAppContainerSidFromAppContainerName(n.as_ptr(), &mut sid) })?;
    } else {
        hresult(hr)?;
    }
    if sid.is_null() {
        return Err(io::Error::other("the app container profile gave no SID"));
    }
    // SAFETY: both calls document FreeSid for this SID.
    Ok(unsafe { Sid::from_free_sid(sid) })
}

/// Remove profile `name` (its folder under `%LOCALAPPDATA%\Packages` and its
/// registry key). Access entries made for its SID stay where they are; take
/// them back first (`fence`).
pub fn delete_profile(name: &str) -> io::Result<()> {
    let n = wide(name);
    // SAFETY: n is NUL terminated.
    hresult(unsafe { DeleteAppContainerProfile(n.as_ptr()) })
}

/// The capability SIDs for a run. They must outlive the process creation.
pub fn capabilities(network: bool) -> io::Result<Vec<Sid>> {
    if network {
        Ok(vec![Sid::from_text(INTERNET_CLIENT_SID)?])
    } else {
        Ok(Vec::new())
    }
}

/// The SID_AND_ATTRIBUTES list `SECURITY_CAPABILITIES` points to.
pub fn capability_list(caps: &[Sid]) -> Vec<SID_AND_ATTRIBUTES> {
    caps.iter().map(|c| SID_AND_ATTRIBUTES { Sid: c.as_psid(), Attributes: SE_GROUP_ENABLED as u32 }).collect()
}
