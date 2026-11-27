//! One job object per run.
//!
//! No `JOB_OBJECT_LIMIT_BREAKAWAY_OK` and no `SILENT_BREAKAWAY_OK`: a child
//! that asks for `CREATE_BREAKAWAY_FROM_JOB` gets an error instead of leaving.
//! What a job does NOT hold: a process that a service starts on the command's
//! behalf (WMI `Win32_Process.Create`, the task scheduler). The probe tries
//! WMI and reports it.

use std::io;
use std::os::windows::io::{AsRawHandle, OwnedHandle};
use std::time::{Duration, Instant};

use windows_sys::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, JobObjectBasicAccountingInformation, JobObjectBasicUIRestrictions,
    JobObjectExtendedLimitInformation, QueryInformationJobObject, SetInformationJobObject, TerminateJobObject,
    JOBOBJECT_BASIC_ACCOUNTING_INFORMATION, JOBOBJECT_BASIC_UI_RESTRICTIONS, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
    JOB_OBJECT_LIMIT_DIE_ON_UNHANDLED_EXCEPTION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, JOB_OBJECT_UILIMIT_DESKTOP,
    JOB_OBJECT_UILIMIT_DISPLAYSETTINGS, JOB_OBJECT_UILIMIT_EXITWINDOWS, JOB_OBJECT_UILIMIT_GLOBALATOMS,
    JOB_OBJECT_UILIMIT_HANDLES, JOB_OBJECT_UILIMIT_READCLIPBOARD, JOB_OBJECT_UILIMIT_SYSTEMPARAMETERS,
    JOB_OBJECT_UILIMIT_WRITECLIPBOARD,
};

use super::handle::{check, owned};

/// The exit code a stopped or timed out job's processes get.
pub const STOPPED_EXIT_CODE: u32 = 0xC000_013A; // STATUS_CONTROL_C_EXIT, what Ctrl+C leaves

pub struct Job(OwnedHandle);

impl Job {
    /// A fresh job. `kill_on_close`: closing the last handle (LU quits or
    /// crashes) ends every process in it; set it for background runs too,
    /// the app keeps the handle for as long as the run may live.
    /// `ui_limits`: the UI restrictions below. On by default; the probe can
    /// switch them off (`--no-ui-limits`) to tell whether a tool fails on them.
    pub fn new(kill_on_close: bool, ui_limits: bool) -> io::Result<Job> {
        // SAFETY: no attributes, no name.
        let job = Job(unsafe { owned(CreateJobObjectW(std::ptr::null(), std::ptr::null())) }?);
        // SAFETY: zeroed is a valid value for this plain C struct.
        let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { std::mem::zeroed() };
        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_DIE_ON_UNHANDLED_EXCEPTION
            | if kill_on_close { JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE } else { 0 };
        // SAFETY: info lives across the call and has the size we pass.
        check(unsafe {
            SetInformationJobObject(
                job.raw(),
                JobObjectExtendedLimitInformation,
                &info as *const _ as *const _,
                std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            )
        })?;
        if !ui_limits {
            return Ok(job);
        }
        // No clipboard (the Mac sandbox closes it too), no global atoms, no
        // handles of other processes' windows, no system settings, no logoff.
        let ui = JOBOBJECT_BASIC_UI_RESTRICTIONS {
            UIRestrictionsClass: JOB_OBJECT_UILIMIT_DESKTOP
                | JOB_OBJECT_UILIMIT_DISPLAYSETTINGS
                | JOB_OBJECT_UILIMIT_EXITWINDOWS
                | JOB_OBJECT_UILIMIT_GLOBALATOMS
                | JOB_OBJECT_UILIMIT_HANDLES
                | JOB_OBJECT_UILIMIT_READCLIPBOARD
                | JOB_OBJECT_UILIMIT_SYSTEMPARAMETERS
                | JOB_OBJECT_UILIMIT_WRITECLIPBOARD,
        };
        // SAFETY: as above.
        check(unsafe {
            SetInformationJobObject(
                job.raw(),
                JobObjectBasicUIRestrictions,
                &ui as *const _ as *const _,
                std::mem::size_of::<JOBOBJECT_BASIC_UI_RESTRICTIONS>() as u32,
            )
        })?;
        Ok(job)
    }

    pub fn raw(&self) -> windows_sys::Win32::Foundation::HANDLE {
        self.0.as_raw_handle()
    }

    /// Put a (suspended) process into the job.
    pub fn assign(&self, process: &OwnedHandle) -> io::Result<()> {
        // SAFETY: both handles are open for the duration of the call.
        check(unsafe { AssignProcessToJobObject(self.raw(), process.as_raw_handle()) })
    }

    /// End every process in the job. Stop and the time limit both land here.
    pub fn terminate(&self) -> io::Result<()> {
        // SAFETY: the job handle is open.
        check(unsafe { TerminateJobObject(self.raw(), STOPPED_EXIT_CODE) })
    }

    /// How many processes in the job are still alive.
    pub fn active_processes(&self) -> io::Result<u32> {
        // SAFETY: zeroed is valid; the buffer has the size we pass.
        let mut info: JOBOBJECT_BASIC_ACCOUNTING_INFORMATION = unsafe { std::mem::zeroed() };
        check(unsafe {
            QueryInformationJobObject(
                self.raw(),
                JobObjectBasicAccountingInformation,
                &mut info as *mut _ as *mut _,
                std::mem::size_of::<JOBOBJECT_BASIC_ACCOUNTING_INFORMATION>() as u32,
                std::ptr::null_mut(),
            )
        })?;
        Ok(info.ActiveProcesses)
    }

    /// Wait until the job is empty or `limit` has passed; the count left.
    /// TerminateJobObject returns before the processes are gone.
    pub fn wait_empty(&self, limit: Duration) -> u32 {
        let end = Instant::now() + limit;
        loop {
            let n = self.active_processes().unwrap_or(u32::MAX);
            if n == 0 || Instant::now() >= end {
                return n;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
    }
}
