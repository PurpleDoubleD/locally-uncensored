//! A stand-in for `lu-llama-server` on a computer that cannot run its newest
//! CPU build (GH #282).
//!
//! It runs into a real illegal instruction, so the parent sees what LU sees on
//! the reporter's Zen 5 laptop: exit code 0xC000001D on Windows, SIGILL
//! elsewhere, and not a word on stderr. Which builds "run here" is read off the
//! model's name, and which build it would load off `LU_GGML_CPU_CAP`, the
//! variable patch 0005 reads in the real engine:
//!
//! - `avx2`      every build without AVX-512 runs
//! - `sse42`     only the baseline runs
//! - `none`      no build runs
//! - `later`     like `avx2`, but it serves first and dies on the first request
//!   that is not `/health`, the way a fault in the first answer looks
//!
//! `--list-devices` dies or lists a card by the same rule: the real engine
//! loads its CPU build for that call too.
//!
//! An example for the reasons in `park.rs`: `cargo test` builds it, the app
//! does not contain it.

use std::io::{Read, Write};

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let value = |name: &str| args.iter().position(|a| a == name).and_then(|at| args.get(at + 1)).cloned();
    let level = match std::env::var("LU_GGML_CPU_CAP").as_deref() {
        Ok("sse42") => 0,
        Ok("avx2") => 1,
        _ => 2,
    };
    if args.iter().any(|a| a == "--list-devices") {
        if level > 1 {
            illegal_instruction();
        }
        println!("Available devices:\n  Vulkan0: Test Card (8192 MiB, 7000 MiB free)");
        return;
    }
    let model = value("-m").unwrap_or_default();
    let runs = if model.contains("none") {
        false
    } else if model.contains("sse42") {
        level == 0
    } else {
        level <= 1
    };
    let later = model.contains("later");
    if !runs && !later {
        illegal_instruction();
    }
    let port: u16 = value("--port").and_then(|p| p.parse().ok()).expect("--port");
    let listener = std::net::TcpListener::bind(("127.0.0.1", port)).expect("the port of the test");
    for mut stream in listener.incoming().flatten() {
        let mut request = [0; 1024];
        let read = stream.read(&mut request).unwrap_or(0);
        if !runs && !request[..read].starts_with(b"GET /health") {
            illegal_instruction();
        }
        let _ = stream.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok");
    }
}

/// The one instruction each processor family promises never to define.
fn illegal_instruction() -> ! {
    #[cfg(any(target_arch = "x86_64", target_arch = "x86"))]
    unsafe {
        std::arch::asm!("ud2", options(noreturn))
    }
    #[cfg(target_arch = "aarch64")]
    unsafe {
        std::arch::asm!("udf #0", options(noreturn))
    }
    #[cfg(not(any(target_arch = "x86_64", target_arch = "x86", target_arch = "aarch64")))]
    unreachable!("the tests run on x86 and ARM")
}
