//! Small RAII helpers around raw Windows values.

use std::ffi::{c_void, OsStr};
use std::io;
use std::os::windows::ffi::OsStrExt;
use std::os::windows::io::{FromRawHandle, OwnedHandle};

use windows_sys::Win32::Foundation::{LocalFree, BOOL, HANDLE, HLOCAL, INVALID_HANDLE_VALUE, WIN32_ERROR};
use windows_sys::Win32::Security::Authorization::{ConvertSidToStringSidW, ConvertStringSidToSidW};
use windows_sys::Win32::Security::{FreeSid, GetLengthSid, IsValidSid, PSID};

/// `s` as a NUL terminated UTF-16 string.
pub fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

/// An OS string (a path) as a NUL terminated UTF-16 string. A NUL inside
/// would cut the string short on the Windows side, so it is refused.
pub fn wide_os(s: &OsStr) -> io::Result<Vec<u16>> {
    let v: Vec<u16> = s.encode_wide().collect();
    if v.contains(&0) {
        return Err(io::Error::new(io::ErrorKind::InvalidInput, "a path contains a NUL character"));
    }
    Ok(v.into_iter().chain(std::iter::once(0)).collect())
}

/// A UTF-16 string up to its NUL.
///
/// # Safety
/// `p` must point to a NUL terminated UTF-16 string.
pub unsafe fn from_wide_ptr(p: *const u16) -> String {
    if p.is_null() {
        return String::new();
    }
    let mut n = 0usize;
    // SAFETY: the caller promises a terminator; we stop at it.
    while unsafe { *p.add(n) } != 0 {
        n += 1;
    }
    // SAFETY: n units before the terminator are readable.
    String::from_utf16_lossy(unsafe { std::slice::from_raw_parts(p, n) })
}

/// A BOOL result: nonzero is success, zero means GetLastError says why.
pub fn check(ok: BOOL) -> io::Result<()> {
    if ok != 0 {
        Ok(())
    } else {
        Err(io::Error::last_os_error())
    }
}

/// A WIN32_ERROR result (the security functions return the error itself).
pub fn win32(code: WIN32_ERROR) -> io::Result<()> {
    if code == 0 {
        Ok(())
    } else {
        Err(io::Error::from_raw_os_error(code as i32))
    }
}

/// An HRESULT. A wrapped Win32 error comes back as that error.
pub fn hresult(hr: i32) -> io::Result<()> {
    if hr >= 0 {
        return Ok(());
    }
    let u = hr as u32;
    if u & 0xFFFF_0000 == 0x8007_0000 {
        return Err(io::Error::from_raw_os_error((u & 0xFFFF) as i32));
    }
    Err(io::Error::other(format!("HRESULT 0x{u:08x}")))
}

/// Ownership of a handle a call returned; null and INVALID_HANDLE_VALUE are
/// errors with the last error.
///
/// # Safety
/// `h` must be null, INVALID_HANDLE_VALUE, or a handle the caller owns and
/// that nothing else closes.
pub unsafe fn owned(h: HANDLE) -> io::Result<OwnedHandle> {
    if h.is_null() || h == INVALID_HANDLE_VALUE {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: the caller hands over a fresh handle it owns.
    Ok(unsafe { OwnedHandle::from_raw_handle(h) })
}

/// Memory Windows allocated with LocalAlloc for us; freed on drop.
pub struct Local(pub *mut c_void);

impl Local {
    pub fn null() -> Self {
        Local(std::ptr::null_mut())
    }
}

impl Drop for Local {
    fn drop(&mut self) {
        if !self.0.is_null() {
            // SAFETY: the pointer came from a LocalAlloc family function and
            // is freed exactly once.
            unsafe { LocalFree(self.0 as HLOCAL) };
        }
    }
}

/// A SID, freed the way the call that made it wants.
pub struct Sid {
    ptr: PSID,
    free_sid: bool,
}

// SAFETY: a SID is plain immutable memory once made; nothing in it is tied to
// the thread that allocated it.
unsafe impl Send for Sid {}
unsafe impl Sync for Sid {}

impl Sid {
    /// A SID from `ConvertStringSidToSidW` (LocalFree).
    pub fn from_text(text: &str) -> io::Result<Sid> {
        if !crate::sddl::is_sid_text(text) {
            return Err(io::Error::new(io::ErrorKind::InvalidInput, format!("not a SID: {text}")));
        }
        let w = wide(text);
        let mut p: PSID = std::ptr::null_mut();
        // SAFETY: w is NUL terminated; p receives a LocalAlloc'd SID.
        check(unsafe { ConvertStringSidToSidW(w.as_ptr(), &mut p) })?;
        Ok(Sid { ptr: p, free_sid: false })
    }

    /// A SID that must go back through `FreeSid` (app container SIDs).
    ///
    /// # Safety
    /// `p` must be a valid SID that the caller owns and that FreeSid frees.
    pub unsafe fn from_free_sid(p: PSID) -> Sid {
        Sid { ptr: p, free_sid: true }
    }

    pub fn as_psid(&self) -> PSID {
        self.ptr
    }

    pub fn len(&self) -> u32 {
        // SAFETY: ptr is a valid SID for the life of self.
        unsafe { GetLengthSid(self.ptr) }
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    pub fn is_valid(&self) -> bool {
        // SAFETY: as above.
        unsafe { IsValidSid(self.ptr) != 0 }
    }

    /// `S-1-...`.
    pub fn to_text(&self) -> io::Result<String> {
        let mut s: *mut u16 = std::ptr::null_mut();
        // SAFETY: ptr is valid; s receives a LocalAlloc'd string.
        check(unsafe { ConvertSidToStringSidW(self.ptr, &mut s) })?;
        let guard = Local(s as *mut c_void);
        // SAFETY: a NUL terminated string from the call above.
        let text = unsafe { from_wide_ptr(guard.0 as *const u16) };
        Ok(text)
    }
}

impl Drop for Sid {
    fn drop(&mut self) {
        if self.ptr.is_null() {
            return;
        }
        // SAFETY: freed once, by the function that matches its allocation.
        unsafe {
            if self.free_sid {
                FreeSid(self.ptr);
            } else {
                LocalFree(self.ptr as HLOCAL);
            }
        }
    }
}
