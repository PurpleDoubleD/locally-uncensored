//! Starting a command in its job and cage, and collecting what it printed.
//!
//! The order is the point: `CreateProcessW` (or `CreateProcessAsUserW` with the
//! low token) with `CREATE_SUSPENDED`, the process into the job, then the
//! first thread resumes. A process that never ran cannot have started a child
//! outside the job.
//!
//! Only the three pipe ends reach the child (`PROC_THREAD_ATTRIBUTE_HANDLE_LIST`),
//! not every inheritable handle LU happens to hold.

use std::ffi::c_void;
use std::io::{self, Read, Write};
use std::os::windows::io::{AsRawHandle, OwnedHandle};
use std::path::PathBuf;
use std::sync::mpsc;
use std::sync::Arc;
use std::time::Duration;

use windows_sys::Win32::Foundation::{SetHandleInformation, HANDLE, HANDLE_FLAG_INHERIT, WAIT_OBJECT_0};
use windows_sys::Win32::Security::{SECURITY_ATTRIBUTES, SECURITY_CAPABILITIES, SID_AND_ATTRIBUTES};
use windows_sys::Win32::System::Pipes::CreatePipe;
use windows_sys::Win32::System::Threading::{
    CreateProcessAsUserW, CreateProcessW, DeleteProcThreadAttributeList, GetExitCodeProcess, InitializeProcThreadAttributeList,
    ResumeThread, TerminateProcess, UpdateProcThreadAttribute, WaitForSingleObject, CREATE_NO_WINDOW, CREATE_SUSPENDED,
    CREATE_UNICODE_ENVIRONMENT, EXTENDED_STARTUPINFO_PRESENT, LPPROC_THREAD_ATTRIBUTE_LIST, PROCESS_INFORMATION,
    PROC_THREAD_ATTRIBUTE_HANDLE_LIST, PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES, STARTF_USESTDHANDLES, STARTUPINFOEXW,
    STARTUPINFOW,
};

use super::appcontainer::capability_list;
use super::handle::{check, owned, wide, wide_os, Sid};
use super::job::Job;
use crate::cmdline::{command_line, Arg};
use crate::envblock;

/// The cage of one run.
pub enum Cage<'a> {
    /// The job alone. The probe's baseline; never what the app runs with the
    /// setting on.
    None,
    AppContainer {
        sid: &'a Sid,
        /// `internetClient` on (true) or no capability at all (false).
        network: bool,
    },
    LowIntegrity,
}

pub struct Spec<'a> {
    /// Full path of an .exe or .com (`cmdline::resolve_program`).
    pub program: String,
    pub args: Vec<Arg>,
    pub cwd: PathBuf,
    /// The whole environment of the child (`envblock::merge`).
    pub env: Vec<(String, String)>,
    /// Bytes for stdin, then end of file. None: end of file at once.
    pub stdin: Option<Vec<u8>>,
    pub cage: Cage<'a>,
    pub kill_on_close: bool,
    pub ui_limits: bool,
    /// Bytes kept per stream; the rest is read and dropped so the child never
    /// blocks on a full pipe.
    pub output_cap: usize,
}

/// What a run left.
#[derive(Debug)]
pub struct Outcome {
    /// None when the process did not end even after the job was ended.
    pub exit_code: Option<u32>,
    pub timed_out: bool,
    pub stdout: Vec<u8>,
    pub stderr: Vec<u8>,
    /// Processes still alive in the job after it was ended (should be 0).
    pub left_running: u32,
}

/// Ends a run from another thread (the Stop button).
#[derive(Clone)]
pub struct Stopper(Arc<Job>);

impl Stopper {
    pub fn stop(&self) -> io::Result<()> {
        self.0.terminate()
    }
}

pub struct Running {
    job: Arc<Job>,
    process: OwnedHandle,
    pub pid: u32,
    out: mpsc::Receiver<Vec<u8>>,
    err: mpsc::Receiver<Vec<u8>>,
}

/// A pipe; both ends start non inheritable.
fn pipe() -> io::Result<(OwnedHandle, OwnedHandle)> {
    let sa = SECURITY_ATTRIBUTES { nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32, lpSecurityDescriptor: std::ptr::null_mut(), bInheritHandle: 0 };
    let (mut r, mut w): (HANDLE, HANDLE) = (std::ptr::null_mut(), std::ptr::null_mut());
    // SAFETY: r and w receive two fresh handles.
    check(unsafe { CreatePipe(&mut r, &mut w, &sa, 0) })?;
    // SAFETY: two fresh handles from the call above, ours alone.
    unsafe { Ok((owned(r)?, owned(w)?)) }
}

fn inheritable(h: &OwnedHandle, on: bool) -> io::Result<()> {
    // SAFETY: h is open.
    check(unsafe { SetHandleInformation(h.as_raw_handle(), HANDLE_FLAG_INHERIT, if on { HANDLE_FLAG_INHERIT } else { 0 }) })
}

/// A PROC_THREAD_ATTRIBUTE_LIST, deleted on drop. The values its entries point
/// to must outlive the process creation; the caller keeps them.
struct AttrList {
    _buf: Vec<usize>,
    ptr: LPPROC_THREAD_ATTRIBUTE_LIST,
}

impl AttrList {
    fn new(count: u32) -> io::Result<AttrList> {
        let mut size = 0usize;
        // SAFETY: a null list asks for the size; it fails with
        // ERROR_INSUFFICIENT_BUFFER by design.
        unsafe { InitializeProcThreadAttributeList(std::ptr::null_mut(), count, 0, &mut size) };
        if size == 0 {
            return Err(io::Error::last_os_error());
        }
        // usize elements keep the buffer pointer aligned.
        let mut buf = vec![0usize; size.div_ceil(std::mem::size_of::<usize>())];
        let ptr = buf.as_mut_ptr() as LPPROC_THREAD_ATTRIBUTE_LIST;
        // SAFETY: buf has at least `size` bytes.
        check(unsafe { InitializeProcThreadAttributeList(ptr, count, 0, &mut size) })?;
        Ok(AttrList { _buf: buf, ptr })
    }

    /// # Safety
    /// `value` must stay valid until the process is created.
    unsafe fn set(&mut self, attribute: u32, value: *const c_void, size: usize) -> io::Result<()> {
        // SAFETY: the list was initialised; the caller keeps value alive.
        check(unsafe { UpdateProcThreadAttribute(self.ptr, 0, attribute as usize, value, size, std::ptr::null_mut(), std::ptr::null()) })
    }
}

impl Drop for AttrList {
    fn drop(&mut self) {
        // SAFETY: initialised in new, deleted once.
        unsafe { DeleteProcThreadAttributeList(self.ptr) };
    }
}

fn drain(read: OwnedHandle, cap: usize) -> mpsc::Receiver<Vec<u8>> {
    let (tx, rx) = mpsc::channel();
    std::thread::spawn(move || {
        let mut f = std::fs::File::from(read);
        let mut kept = Vec::new();
        let mut buf = [0u8; 8192];
        loop {
            match f.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => {
                    let room = cap.saturating_sub(kept.len());
                    kept.extend_from_slice(&buf[..n.min(room)]);
                }
                // A broken pipe is the normal end once the child is gone.
                Err(_) => break,
            }
        }
        let _ = tx.send(kept);
    });
    rx
}

/// Start the command. On success it runs in its job; on any error nothing of
/// it is left running.
pub fn start(spec: Spec<'_>) -> io::Result<Running> {
    let line = command_line(&spec.program, &spec.args).map_err(|e| io::Error::new(io::ErrorKind::InvalidInput, e))?;
    let mut line_w = wide(&line);
    let program_w = wide(&spec.program);
    let cwd_w = wide_os(spec.cwd.as_os_str())?;
    let env_w = envblock::block(&spec.env).map_err(|e| io::Error::new(io::ErrorKind::InvalidInput, e))?;

    let job = Arc::new(Job::new(spec.kill_on_close, spec.ui_limits)?);

    let (in_r, in_w) = pipe()?;
    let (out_r, out_w) = pipe()?;
    let (err_r, err_w) = pipe()?;

    let token = match spec.cage {
        Cage::LowIntegrity => Some(super::lowil::low_token()?),
        _ => None,
    };
    let caps: Vec<Sid> = match spec.cage {
        Cage::AppContainer { network, .. } => super::appcontainer::capabilities(network)?,
        _ => Vec::new(),
    };
    let mut cap_list: Vec<SID_AND_ATTRIBUTES> = capability_list(&caps);
    let sec_caps: Option<Box<SECURITY_CAPABILITIES>> = match spec.cage {
        Cage::AppContainer { sid, .. } => Some(Box::new(SECURITY_CAPABILITIES {
            AppContainerSid: sid.as_psid(),
            Capabilities: if cap_list.is_empty() { std::ptr::null_mut() } else { cap_list.as_mut_ptr() },
            CapabilityCount: cap_list.len() as u32,
            Reserved: 0,
        })),
        _ => None,
    };
    let handles: Box<[HANDLE; 3]> = Box::new([in_r.as_raw_handle(), out_w.as_raw_handle(), err_w.as_raw_handle()]);

    let mut attrs = AttrList::new(if sec_caps.is_some() { 2 } else { 1 })?;
    // SAFETY: handles, sec_caps and cap_list live until after CreateProcess*.
    unsafe {
        attrs.set(PROC_THREAD_ATTRIBUTE_HANDLE_LIST, handles.as_ptr() as *const c_void, std::mem::size_of::<[HANDLE; 3]>())?;
        if let Some(sc) = &sec_caps {
            attrs.set(PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES, &**sc as *const SECURITY_CAPABILITIES as *const c_void, std::mem::size_of::<SECURITY_CAPABILITIES>())?;
        }
    }

    // SAFETY: zeroed is a valid value for this plain C struct.
    let mut si: STARTUPINFOEXW = unsafe { std::mem::zeroed() };
    si.StartupInfo.cb = std::mem::size_of::<STARTUPINFOEXW>() as u32;
    si.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
    si.StartupInfo.hStdInput = in_r.as_raw_handle();
    si.StartupInfo.hStdOutput = out_w.as_raw_handle();
    si.StartupInfo.hStdError = err_w.as_raw_handle();
    si.lpAttributeList = attrs.ptr;
    // SAFETY: zeroed is valid; filled by the call.
    let mut pi: PROCESS_INFORMATION = unsafe { std::mem::zeroed() };
    let flags = CREATE_SUSPENDED | EXTENDED_STARTUPINFO_PRESENT | CREATE_UNICODE_ENVIRONMENT | CREATE_NO_WINDOW;

    // The child ends are inheritable only around the call: a concurrent
    // std::process spawn elsewhere in LU (bInheritHandles = TRUE, no handle
    // list) could otherwise pick them up.
    for h in [&in_r, &out_w, &err_w] {
        inheritable(h, true)?;
    }
    let si_ptr = &si as *const STARTUPINFOEXW as *const STARTUPINFOW;
    // SAFETY: every pointer is valid for the call; the command line buffer is
    // writable as CreateProcessW requires.
    let ok = unsafe {
        match &token {
            Some(t) => CreateProcessAsUserW(
                t.as_raw_handle(),
                program_w.as_ptr(),
                line_w.as_mut_ptr(),
                std::ptr::null(),
                std::ptr::null(),
                1,
                flags,
                env_w.as_ptr() as *const c_void,
                cwd_w.as_ptr(),
                si_ptr,
                &mut pi,
            ),
            None => CreateProcessW(
                program_w.as_ptr(),
                line_w.as_mut_ptr(),
                std::ptr::null(),
                std::ptr::null(),
                1,
                flags,
                env_w.as_ptr() as *const c_void,
                cwd_w.as_ptr(),
                si_ptr,
                &mut pi,
            ),
        }
    };
    let created = check(ok);
    for h in [&in_r, &out_w, &err_w] {
        let _ = inheritable(h, false);
    }
    created?;
    // SAFETY: CreateProcess* hands both handles to the caller.
    let process = unsafe { owned(pi.hProcess) }?;
    // SAFETY: as above.
    let thread = unsafe { owned(pi.hThread) }?;
    drop(attrs);
    drop(sec_caps);
    drop(cap_list);
    drop(caps);

    // The child holds its own copies now. Dropping ours is what lets the
    // readers see the end of the output.
    drop(in_r);
    drop(out_w);
    drop(err_w);

    if let Err(e) = job.assign(&process) {
        // SAFETY: process is open; the suspended process never ran.
        unsafe { TerminateProcess(process.as_raw_handle(), 1) };
        return Err(e);
    }
    // SAFETY: thread is open.
    if unsafe { ResumeThread(thread.as_raw_handle()) } == u32::MAX {
        let e = io::Error::last_os_error();
        let _ = job.terminate();
        return Err(e);
    }
    drop(thread);

    match spec.stdin {
        Some(bytes) => {
            std::thread::spawn(move || {
                let mut f = std::fs::File::from(in_w);
                let _ = f.write_all(&bytes);
            });
        }
        // End of file at once.
        None => drop(in_w),
    }
    Ok(Running { job, process, pid: pi.dwProcessId, out: drain(out_r, spec.output_cap), err: drain(err_r, spec.output_cap) })
}

impl Running {
    pub fn stopper(&self) -> Stopper {
        Stopper(self.job.clone())
    }

    fn wait_process(&self, limit: Duration) -> bool {
        let ms = u32::try_from(limit.as_millis()).unwrap_or(u32::MAX - 1);
        // SAFETY: process is open.
        let r = unsafe { WaitForSingleObject(self.process.as_raw_handle(), ms) };
        r == WAIT_OBJECT_0
    }

    fn exit_code(&self) -> Option<u32> {
        let mut code = 0u32;
        // SAFETY: process is open.
        let ok = unsafe { GetExitCodeProcess(self.process.as_raw_handle(), &mut code) };
        (ok != 0 && code != STILL_ACTIVE).then_some(code)
    }

    /// Wait for the command. After `timeout` the whole job is ended. When the
    /// first process ends on its own and `end_rest` is set, whatever it left
    /// in the job (a server started with `start /b`) is ended too: the
    /// foreground tool's contract. A background run passes false and keeps
    /// the Stopper.
    pub fn wait(self, timeout: Duration, end_rest: bool) -> Outcome {
        let mut timed_out = false;
        if !self.wait_process(timeout) {
            timed_out = true;
            let _ = self.job.terminate();
            self.wait_process(Duration::from_secs(5));
        } else if end_rest {
            let _ = self.job.terminate();
        }
        let left_running = if timed_out || end_rest { self.job.wait_empty(Duration::from_secs(3)) } else { 0 };
        let exit_code = self.exit_code();
        let grace = Duration::from_secs(3);
        let stdout = self.out.recv_timeout(grace).unwrap_or_default();
        let stderr = self.err.recv_timeout(grace).unwrap_or_default();
        Outcome { exit_code, timed_out, stdout, stderr, left_running }
    }
}

const STILL_ACTIVE: u32 = 259;
