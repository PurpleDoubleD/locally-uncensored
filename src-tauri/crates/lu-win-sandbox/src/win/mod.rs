//! The Windows half: job objects, the two cages, access lists. Compiled on
//! Windows only, and UNPROVEN until the box has run `examples/probe.rs`.
//!
//! Every handle is an `OwnedHandle` (closed on drop); every buffer Windows
//! allocates for us (`LocalAlloc` family, `FreeSid`) sits in a guard that
//! frees it on drop.

pub mod acl;
pub mod appcontainer;
pub mod fence;
pub mod handle;
pub mod job;
pub mod lowil;
pub mod spawn;
