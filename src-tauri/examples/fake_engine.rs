//! A stand-in for `lu-llama-server` whose graphics card is broken (GH #398).
//!
//! It dies the way the engine did on the reporter's RX 7600, whenever the card
//! would be opened: on Windows with a real access violation, so the exit code
//! is 0xC0000005 and nothing is said on stderr. Elsewhere it exits with 139,
//! what a shell reports for the same fault; a real one would leave a crash
//! report on the machine of whoever runs the tests.
//!
//! Only `--device none` keeps the card shut. `-ngl 0` does not, that is what
//! was measured on the real engine. With it the stand-in answers `/health`
//! until it is killed.
//!
//! An example for the reasons in `park.rs`: `cargo test` builds it, the app
//! does not contain it.

use std::io::{Read, Write};

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let value = |name: &str| args.iter().position(|a| a == name).and_then(|at| args.get(at + 1)).cloned();
    let slow = value("-m").is_some_and(|m| m.contains("slow"));
    if !slow && value("--device").as_deref() != Some("none") {
        eprintln!("srv  load_model: loading model");
        die();
    }
    // A model that never finishes loading, for the stop in the middle of it.
    if slow {
        std::thread::sleep(std::time::Duration::from_secs(60));
        return;
    }
    let port: u16 = value("--port").and_then(|p| p.parse().ok()).expect("--port");
    let listener = std::net::TcpListener::bind(("127.0.0.1", port)).expect("the port of the test");
    for mut stream in listener.incoming().flatten() {
        let _ = stream.read(&mut [0; 1024]);
        let _ = stream.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok");
    }
}

#[cfg(windows)]
fn die() -> ! {
    unsafe { std::ptr::write_volatile(8 as *mut u8, 0) };
    unreachable!("address 8 is never mapped")
}

#[cfg(not(windows))]
fn die() -> ! {
    std::process::exit(139)
}
