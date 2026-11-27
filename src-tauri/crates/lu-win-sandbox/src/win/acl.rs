//! The two changes a fence makes to a folder, and how each is taken back.
//!
//! Only `fence` calls these, and only for folders `policy::may_change_acl`
//! allowed. `SetNamedSecurityInfoW` carries an inheritable change down to the
//! files and folders below (and takes it away again the same way), which can
//! take a while in a big workspace (node_modules).

use std::io;
use std::path::Path;

use windows_sys::Win32::Security::Authorization::{
    ConvertSecurityDescriptorToStringSecurityDescriptorW, ConvertStringSecurityDescriptorToSecurityDescriptorW, GetNamedSecurityInfoW,
    SetEntriesInAclW, SetNamedSecurityInfoW, ACCESS_MODE, EXPLICIT_ACCESS_W, GRANT_ACCESS, NO_MULTIPLE_TRUSTEE, REVOKE_ACCESS, SDDL_REVISION_1,
    SE_FILE_OBJECT, TRUSTEE_IS_SID, TRUSTEE_IS_UNKNOWN, TRUSTEE_W,
};
use windows_sys::Win32::Security::{
    GetSecurityDescriptorSacl, InitializeAcl, ACL, ACL_REVISION, DACL_SECURITY_INFORMATION, LABEL_SECURITY_INFORMATION,
    NO_INHERITANCE, OBJECT_SECURITY_INFORMATION, PSECURITY_DESCRIPTOR, SUB_CONTAINERS_AND_OBJECTS_INHERIT,
};
use windows_sys::Win32::Storage::FileSystem::{GetVolumeInformationW, GetVolumePathNameW};
use windows_sys::Win32::System::SystemServices::FILE_PERSISTENT_ACLS;

use super::handle::{check, from_wide_ptr, wide, wide_os, win32, Local, Sid};
use crate::sddl::{explicit_label, LOW_LABEL_SDDL, MODIFY_MASK};

/// The SDDL of `path` for the parts in `info` (DACL, label or both).
pub fn sddl_of(path: &Path, info: OBJECT_SECURITY_INFORMATION) -> io::Result<String> {
    let p = wide_os(path.as_os_str())?;
    let mut sd: PSECURITY_DESCRIPTOR = std::ptr::null_mut();
    // SAFETY: p is NUL terminated; sd receives a LocalAlloc'd descriptor.
    win32(unsafe {
        GetNamedSecurityInfoW(p.as_ptr(), SE_FILE_OBJECT, info, std::ptr::null_mut(), std::ptr::null_mut(), std::ptr::null_mut(), std::ptr::null_mut(), &mut sd)
    })?;
    let sd = Local(sd);
    let mut s: *mut u16 = std::ptr::null_mut();
    // SAFETY: sd is a valid descriptor; s receives a LocalAlloc'd string.
    check(unsafe { ConvertSecurityDescriptorToStringSecurityDescriptorW(sd.0, SDDL_REVISION_1, info, &mut s, std::ptr::null_mut()) })?;
    let s = Local(s as *mut _);
    // SAFETY: a NUL terminated string from the call above.
    Ok(unsafe { from_wide_ptr(s.0 as *const u16) })
}

/// DACL and label together: what the probe compares before and after.
pub fn dacl_and_label(path: &Path) -> io::Result<String> {
    sddl_of(path, DACL_SECURITY_INFORMATION | LABEL_SECURITY_INFORMATION)
}

pub fn label(path: &Path) -> io::Result<String> {
    sddl_of(path, LABEL_SECURITY_INFORMATION)
}

fn change_entry(path: &Path, sid: &Sid, mode: ACCESS_MODE) -> io::Result<()> {
    let p = wide_os(path.as_os_str())?;
    let mut dacl: *mut ACL = std::ptr::null_mut();
    let mut sd: PSECURITY_DESCRIPTOR = std::ptr::null_mut();
    // SAFETY: dacl points into sd, which the guard frees after its last use.
    win32(unsafe {
        GetNamedSecurityInfoW(p.as_ptr(), SE_FILE_OBJECT, DACL_SECURITY_INFORMATION, std::ptr::null_mut(), std::ptr::null_mut(), &mut dacl, std::ptr::null_mut(), &mut sd)
    })?;
    let _sd = Local(sd);
    let grant = mode == GRANT_ACCESS;
    let ea = EXPLICIT_ACCESS_W {
        grfAccessPermissions: if grant { MODIFY_MASK } else { 0 },
        grfAccessMode: mode,
        grfInheritance: if grant { SUB_CONTAINERS_AND_OBJECTS_INHERIT } else { NO_INHERITANCE },
        Trustee: TRUSTEE_W {
            pMultipleTrustee: std::ptr::null_mut(),
            MultipleTrusteeOperation: NO_MULTIPLE_TRUSTEE,
            TrusteeForm: TRUSTEE_IS_SID,
            TrusteeType: TRUSTEE_IS_UNKNOWN,
            ptstrName: sid.as_psid() as *mut u16,
        },
    };
    let mut new_acl: *mut ACL = std::ptr::null_mut();
    // SAFETY: ea and the SID live across the call; new_acl is LocalAlloc'd.
    win32(unsafe { SetEntriesInAclW(1, &ea, dacl, &mut new_acl) })?;
    let new_acl = Local(new_acl as *mut _);
    // SAFETY: p and new_acl are valid for the call. No PROTECTED flag: the
    // folder keeps inheriting from its parent as before.
    win32(unsafe {
        SetNamedSecurityInfoW(p.as_ptr(), SE_FILE_OBJECT, DACL_SECURITY_INFORMATION, std::ptr::null_mut(), std::ptr::null_mut(), new_acl.0 as *const ACL, std::ptr::null())
    })
}

/// Open `path` (and, by inheritance, everything below) to `sid` with the
/// Modify right.
pub fn grant(path: &Path, sid: &Sid) -> io::Result<()> {
    change_entry(path, sid, GRANT_ACCESS)
}

/// Remove every entry `path` holds for `sid` explicitly; the inherited copies
/// below go with it.
pub fn revoke(path: &Path, sid: &Sid) -> io::Result<()> {
    change_entry(path, sid, REVOKE_ACCESS)
}

fn set_label_sddl(path: &Path, sddl: &str) -> io::Result<()> {
    let p = wide_os(path.as_os_str())?;
    let s = wide(sddl);
    let mut sd: PSECURITY_DESCRIPTOR = std::ptr::null_mut();
    // SAFETY: s is NUL terminated; sd is LocalAlloc'd.
    check(unsafe { ConvertStringSecurityDescriptorToSecurityDescriptorW(s.as_ptr(), SDDL_REVISION_1, &mut sd, std::ptr::null_mut()) })?;
    let sd = Local(sd);
    let (mut present, mut defaulted) = (0, 0);
    let mut sacl: *mut ACL = std::ptr::null_mut();
    // SAFETY: sacl points into sd, alive until the end of this function.
    check(unsafe { GetSecurityDescriptorSacl(sd.0, &mut present, &mut sacl, &mut defaulted) })?;
    if present == 0 || sacl.is_null() {
        return Err(io::Error::new(io::ErrorKind::InvalidInput, format!("no label in {sddl}")));
    }
    // SAFETY: p and sacl are valid for the call.
    win32(unsafe { SetNamedSecurityInfoW(p.as_ptr(), SE_FILE_OBJECT, LABEL_SECURITY_INFORMATION, std::ptr::null_mut(), std::ptr::null_mut(), std::ptr::null(), sacl) })
}

/// Label `path` low, inherited by everything below.
pub fn set_low_label(path: &Path) -> io::Result<()> {
    set_label_sddl(path, LOW_LABEL_SDDL)
}

/// Put back the label `path` had: its own explicit label, or none (an
/// empty label list), after which an inherited one, if any, applies again.
pub fn restore_label(path: &Path, before: &str) -> io::Result<()> {
    if let Some(own) = explicit_label(before) {
        return set_label_sddl(path, &own);
    }
    let p = wide_os(path.as_os_str())?;
    // An ACL header with no entries; u32 elements keep it aligned.
    let mut buf = [0u32; 4];
    let acl = buf.as_mut_ptr() as *mut ACL;
    // SAFETY: buf holds 16 bytes, more than an empty ACL (8 bytes) needs.
    check(unsafe { InitializeAcl(acl, std::mem::size_of_val(&buf) as u32, ACL_REVISION) })?;
    // SAFETY: p and acl are valid for the call.
    win32(unsafe { SetNamedSecurityInfoW(p.as_ptr(), SE_FILE_OBJECT, LABEL_SECURITY_INFORMATION, std::ptr::null_mut(), std::ptr::null_mut(), std::ptr::null(), acl) })
}

/// Whether the volume of `path` keeps access lists (NTFS, ReFS; not FAT).
pub fn keeps_acls(path: &Path) -> io::Result<bool> {
    let p = wide_os(path.as_os_str())?;
    let mut root = vec![0u16; 1024];
    // SAFETY: root has the length we pass.
    check(unsafe { GetVolumePathNameW(p.as_ptr(), root.as_mut_ptr(), root.len() as u32) })?;
    let mut flags = 0u32;
    // SAFETY: root is NUL terminated by the call above; we want the flags only.
    check(unsafe {
        GetVolumeInformationW(root.as_ptr(), std::ptr::null_mut(), 0, std::ptr::null_mut(), std::ptr::null_mut(), &mut flags, std::ptr::null_mut(), 0)
    })?;
    Ok(flags & FILE_PERSISTENT_ACLS != 0)
}

/// The attributes of `path` itself (a junction is not followed).
pub fn attributes(path: &Path) -> io::Result<u32> {
    use std::os::windows::fs::MetadataExt;
    Ok(std::fs::symlink_metadata(path)?.file_attributes())
}
