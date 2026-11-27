//! A sandbox for LU's agent commands on Windows (314, 27.11.2026).
//!
//! UNPROVEN. Written and type checked on a Mac for `x86_64-pc-windows-msvc`;
//! not one line of the Windows half has run yet. Nothing in the app depends on
//! this package. The Windows box builds it, runs `examples/probe.rs` and only
//! then decides which of the two ways below LU takes (314-SANDBOX.md).
//!
//! What it does on Windows:
//!
//! * Every run gets a job object of its own. The process starts suspended,
//!   joins the job, and only then runs, so no child can start outside it. The
//!   job allows no breakaway. Stop and the time limit end the whole job.
//! * The command runs in one of two cages ([`policy::Way`]):
//!   - `AppContainer`: an app container profile of LU without capabilities.
//!     The workspace and the sandbox's own temp folder get one access entry for
//!     the container's SID. Network only with `internetClient`.
//!   - `LowIntegrity`: LU's own token, lowered to low integrity. The workspace
//!     and the temp folder get a low label. Writes only there, READS
//!     EVERYTHING the user can read, secrets included, and keeps the network.
//! * No access list outside the workspace and the sandbox's temp folder is
//!   ever touched. Every change is written to a journal before it is made and
//!   is taken back after the run ([`win::fence::Fence`]) or, after a crash, by
//!   [`win::fence::recover`].
//!
//! The pure parts (command line, environment block, SID and SDDL texts, the
//! policy and the choice of the way) are plain Rust and tested on every
//! system. The Windows calls live in [`win`], compiled on Windows only.

pub mod cmdline;
pub mod envblock;
pub mod policy;
pub mod sddl;

#[cfg(windows)]
pub mod win;
