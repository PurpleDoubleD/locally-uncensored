//! The low integrity way: LU's own token, every privilege but bypass-traverse
//! dropped, at low integrity.
//!
//! WHAT IT DOES NOT DO: close reading. A low integrity process reads every
//! file the user can read: `.ssh`, browser profiles, credential folders, LU's
//! stores. Mandatory integrity control only stops writing up (and reading
//! up where an object says `NR`, which user files never do). It also keeps
//! the network. The only way to close secrets for this way would be deny
//! entries on the user's own folders, a lasting change to their data, which
//! this package never makes.

use std::io;
use std::os::windows::io::{AsRawHandle, OwnedHandle};

use windows_sys::Win32::Foundation::HANDLE;
use windows_sys::Win32::Security::{
    CreateRestrictedToken, SetTokenInformation, TokenIntegrityLevel, DISABLE_MAX_PRIVILEGE,
    SID_AND_ATTRIBUTES, TOKEN_ADJUST_DEFAULT, TOKEN_ASSIGN_PRIMARY, TOKEN_DUPLICATE, TOKEN_MANDATORY_LABEL, TOKEN_QUERY,
};
use windows_sys::Win32::System::SystemServices::SE_GROUP_INTEGRITY;
use windows_sys::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};

use super::handle::{check, owned, Sid};
use crate::sddl::LOW_INTEGRITY_SID;

/// A primary token for `CreateProcessAsUserW`: a restricted copy of LU's own
/// token (so no SeAssignPrimaryTokenPrivilege is needed) at low integrity.
pub fn low_token() -> io::Result<OwnedHandle> {
    let mut own: HANDLE = std::ptr::null_mut();
    // SAFETY: the pseudo handle of this process needs no closing; own
    // receives a fresh token handle.
    check(unsafe {
        OpenProcessToken(GetCurrentProcess(), TOKEN_DUPLICATE | TOKEN_QUERY | TOKEN_ASSIGN_PRIMARY | TOKEN_ADJUST_DEFAULT, &mut own)
    })?;
    // SAFETY: a fresh handle from the call above, ours alone.
    let own = unsafe { owned(own) }?;
    let mut restricted: HANDLE = std::ptr::null_mut();
    // SAFETY: own is open; no SID lists; restricted receives a new token with
    // the same access as `own`.
    check(unsafe {
        CreateRestrictedToken(
            own.as_raw_handle(),
            DISABLE_MAX_PRIVILEGE,
            0,
            std::ptr::null(),
            0,
            std::ptr::null(),
            0,
            std::ptr::null(),
            &mut restricted,
        )
    })?;
    // SAFETY: as above.
    let restricted = unsafe { owned(restricted) }?;
    let low = Sid::from_text(LOW_INTEGRITY_SID)?;
    let label = TOKEN_MANDATORY_LABEL { Label: SID_AND_ATTRIBUTES { Sid: low.as_psid(), Attributes: SE_GROUP_INTEGRITY as u32 } };
    let size = std::mem::size_of::<TOKEN_MANDATORY_LABEL>() as u32 + low.len();
    // SAFETY: label and the SID it points to live across the call.
    check(unsafe { SetTokenInformation(restricted.as_raw_handle(), TokenIntegrityLevel, &label as *const _ as *const _, size) })?;
    Ok(restricted)
}
