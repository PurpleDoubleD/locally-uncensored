//! Is ComfyUI there, and what happens the moment it is not (GH #368, A209).
//!
//! Two things were wrong. LU asked "is it running" with `/system_stats`, which
//! reads the graphics card on ComfyUI's one event loop: during a large run the
//! answer waits past every limit, so a ComfyUI in the middle of a picture read
//! as stopped, with Start and Repair environment next to it. And when it did
//! end, nobody was told: the Create tab kept the answer from when it opened.
//!
//! So: `GET /prompt` (the queue count, no graphics card), no answer in time is
//! not the same as nobody there, and one watch that sees every end, tells the
//! window and brings ComfyUI back.

use std::sync::atomic::Ordering;
use std::time::{Duration, Instant};

use tauri::{AppHandle, Emitter, Manager};

use super::comfy_exit::ComfyExit;
use crate::state::AppState;

/// What a look at the port found.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Port {
    /// It answered.
    Answers,
    /// The connection stands and no answer came in time: busy, not gone.
    Silent,
    /// Nobody there, or something that is no ComfyUI.
    Nobody,
}

const ANSWER_LIMIT: Duration = Duration::from_secs(3);
/// Shorter than [`ANSWER_LIMIT`], so a closed port (two seconds on Windows)
/// ends as a failed connection and never as a silent one.
const CONNECT_LIMIT: Duration = Duration::from_secs(1);
/// Another machine may need longer for the connection.
const CONNECT_LIMIT_REMOTE: Duration = Duration::from_millis(2500);

pub(crate) fn queue_url(host: &str, port: u16) -> String {
    format!("http://{host}:{port}/prompt")
}

fn connect_limit(host: &str) -> Duration {
    if super::process::is_local_host(host) { CONNECT_LIMIT } else { CONNECT_LIMIT_REMOTE }
}

fn read_failure(e: &reqwest::Error) -> Port {
    if e.is_timeout() && !e.is_connect() { Port::Silent } else { Port::Nobody }
}

pub(crate) async fn look(host: &str, port: u16) -> Port {
    let Ok(client) = reqwest::Client::builder().connect_timeout(connect_limit(host)).timeout(ANSWER_LIMIT).build() else {
        return Port::Nobody;
    };
    match client.get(queue_url(host, port)).send().await {
        Ok(r) if r.status().is_success() => Port::Answers,
        Ok(_) => Port::Nobody,
        Err(e) => read_failure(&e),
    }
}

/// Is it a ComfyUI that answers on this local port, by the shape of its queue
/// count? None: the connection stands and no answer came, so nobody can say.
pub(crate) async fn is_comfyui(port: u16) -> Option<bool> {
    let client = reqwest::Client::builder().connect_timeout(CONNECT_LIMIT).timeout(ANSWER_LIMIT).build().ok()?;
    let answer = match client.get(queue_url("localhost", port)).send().await {
        Ok(r) if r.status().is_success() => r.json::<serde_json::Value>().await,
        Ok(_) => return Some(false),
        Err(e) => Err(e),
    };
    match answer {
        Ok(v) => Some(v["exec_info"]["queue_remaining"].is_number()),
        Err(e) if read_failure(&e) == Port::Silent => None,
        Err(_) => Some(false),
    }
}

pub(crate) fn look_blocking(host: &str, port: u16) -> Port {
    let Ok(client) =
        reqwest::blocking::Client::builder().connect_timeout(connect_limit(host)).timeout(ANSWER_LIMIT).build()
    else {
        return Port::Nobody;
    };
    match client.get(queue_url(host, port)).send() {
        Ok(r) if r.status().is_success() => Port::Answers,
        Ok(_) => Port::Nobody,
        Err(e) => read_failure(&e),
    }
}

/// Is a ComfyUI on this port, a busy one included. A silent port counts only
/// when the process behind it is one LU started: anything can hold a port.
pub(crate) fn serves(port: Port, own_child_alive: bool, orphan: impl FnOnce() -> bool) -> bool {
    match port {
        Port::Answers => true,
        Port::Silent => own_child_alive || orphan(),
        Port::Nobody => false,
    }
}

// ── The watch ───────────────────────────────────────────────────────────────

/// Sent when a ComfyUI that LU started ended on its own. Twice for one end:
/// at once, and again with the outcome of the restart (`restarting: false`).
pub const COMFY_ENDED_EVENT: &str = "lu-comfyui-ended";
const WATCH_INTERVAL: Duration = Duration::from_millis(500);
/// How long a run waits for the watch to notice, and for its restart.
const NOTICE_LIMIT: Duration = Duration::from_millis(1500);
const RESTART_LIMIT: Duration = Duration::from_secs(120);
/// A run asks about an end this old at most.
const ANSWER_FRESH: Duration = Duration::from_secs(120);

/// The outcome of the last end the watch handled, for a run that asks.
#[derive(Debug, Clone)]
pub struct HandledEnd {
    pub at: Instant,
    pub answer: serde_json::Value,
}

#[derive(Default)]
pub(crate) struct ComfyWatch {
    /// The process whose port answered. One that dies before that failed to
    /// start, and whoever started it says so; it is not started again.
    up: Option<u32>,
    seen: Option<(u32, Instant)>,
}

impl ComfyWatch {
    /// One look. `probe` asks the port, and only until it answered once.
    /// Returns a new end and whether that ComfyUI had been up.
    pub(crate) fn look(&mut self, state: &AppState, probe: impl FnOnce() -> Port) -> Option<(ComfyExit, bool)> {
        let pid = state.comfy_process.lock().ok()?.as_ref().map(|c| c.id());
        if pid.is_some() && pid != self.up && probe() != Port::Nobody {
            self.up = pid;
        }
        let exit = state.comfy_last_exit.lock().ok()?.clone()?;
        if self.seen == Some((exit.pid, exit.at)) {
            return None;
        }
        self.seen = Some((exit.pid, exit.at));
        let was_up = self.up == Some(exit.pid);
        Some((exit, was_up))
    }
}

/// Handle one end: tell the window, start ComfyUI again (the budget and the
/// careful settings are `comfyui_after_crash_blocking`'s), tell it the outcome.
pub(crate) fn handle_end(
    state: &AppState,
    exit: &ComfyExit,
    restart: bool,
    supported_here: bool,
    start: impl FnOnce(&AppState) -> Result<(), String>,
    tell: impl Fn(serde_json::Value),
) {
    let plain = |restarting: bool| {
        serde_json::json!({ "state": "exited", "exit": exit, "restarted": false, "limited": false, "restarting": restarting })
    };
    if let Ok(mut slot) = state.comfy_handled_end.lock() {
        *slot = None;
    }
    if !restart {
        tell(plain(false));
        return;
    }
    state.comfy_restarting.store(true, Ordering::SeqCst);
    tell(plain(true));
    let mut answer = super::process::comfyui_after_crash_blocking(state, supported_here, start);
    // A run asked first and holds the outcome: it is being taken care of.
    if answer["state"] != "exited" {
        answer = plain(false);
    } else if let Ok(mut slot) = state.comfy_handled_end.lock() {
        *slot = Some(HandledEnd { at: exit.at, answer: answer.clone() });
    }
    state.comfy_restarting.store(false, Ordering::SeqCst);
    answer["restarting"] = false.into();
    tell(answer);
}

/// The watch's outcome for a run that found ComfyUI gone, waited for while it
/// is on its way: the port refuses before the watch has looked, and a start
/// takes its seconds. Given out once. None: the watch has nothing to say.
pub(crate) fn wait_for_handled_end(state: &AppState) -> Option<serde_json::Value> {
    let asked = Instant::now();
    loop {
        // Before the slot: it is filled first and the flag cleared after.
        let restarting = state.comfy_restarting.load(Ordering::SeqCst);
        if let Some(held) = state.comfy_handled_end.lock().ok()?.take() {
            return (held.at.elapsed() < ANSWER_FRESH).then_some(held.answer);
        }
        let limit = if restarting { RESTART_LIMIT } else { NOTICE_LIMIT };
        if asked.elapsed() > limit {
            return None;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
}

/// One thread for the life of the app, like the engine's own watch.
pub fn spawn_comfy_watch(app: AppHandle) {
    if !super::process::comfy_supported_here() {
        return;
    }
    std::thread::spawn(move || {
        let mut watch = ComfyWatch::default();
        loop {
            std::thread::sleep(WATCH_INTERVAL);
            let state = app.state::<AppState>();
            let port = state.comfy_port.lock().map(|p| *p).unwrap_or(super::process::COMFY_DEFAULT_PORT);
            let Some((exit, was_up)) = watch.look(&state, || look_blocking("localhost", port)) else { continue };
            // An install, repair or update owns the folder and starts it itself.
            let restart = was_up && !crate::commands::install::comfy_job_running();
            handle_end(
                &state,
                &exit,
                restart,
                true,
                |s| super::process::start_comfyui_blocking(s).map(|_| ()),
                |payload| {
                    let _ = app.emit(COMFY_ENDED_EVENT, payload);
                },
            );
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::net::TcpListener;

    fn block<T>(f: impl std::future::Future<Output = T>) -> T {
        tokio::runtime::Builder::new_multi_thread().worker_threads(2).enable_all().build().unwrap().block_on(f)
    }

    /// A port that takes the connection and never answers: ComfyUI's event
    /// loop while a run holds the graphics card.
    fn busy_port() -> (TcpListener, u16) {
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = l.local_addr().unwrap().port();
        (l, port)
    }

    fn answering_port(status: &'static str) -> u16 {
        let (l, port) = busy_port();
        std::thread::spawn(move || {
            for s in l.incoming() {
                let Ok(mut s) = s else { return };
                let mut buf = [0u8; 2048];
                let n = s.read(&mut buf).unwrap_or(0);
                let body = if buf[..n].starts_with(b"GET /prompt ") { r#"{"exec_info":{"queue_remaining":0}}"# } else { "{}" };
                let _ = write!(s, "HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
            }
        });
        port
    }

    /// The queue count comes, /system_stats does not: a ComfyUI whose graphics
    /// card is held by a run (A29).
    #[cfg(unix)]
    fn answering_queue_only() -> u16 {
        let (l, port) = busy_port();
        std::thread::spawn(move || {
            let mut held = Vec::new();
            for s in l.incoming() {
                let Ok(mut s) = s else { return };
                let mut buf = [0u8; 2048];
                let n = s.read(&mut buf).unwrap_or(0);
                if buf[..n].starts_with(b"GET /prompt ") {
                    let body = r#"{"exec_info":{"queue_remaining":1}}"#;
                    let _ = write!(s, "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
                } else {
                    held.push(s);
                }
            }
        });
        port
    }

    #[test]
    fn busy_is_not_gone() {
        let (_held, busy) = busy_port();
        let gone = {
            let (l, port) = busy_port();
            drop(l);
            port
        };
        for (port, expected) in [
            (busy, Port::Silent),
            (gone, Port::Nobody),
            (answering_port("200 OK"), Port::Answers),
            (answering_port("404 Not Found"), Port::Nobody),
        ] {
            assert_eq!(look_blocking("localhost", port), expected);
            assert_eq!(block(look("localhost", port)), expected);
        }
        assert_eq!(block(is_comfyui(busy)), None);
        assert_eq!(block(is_comfyui(gone)), Some(false));
        assert_eq!(block(is_comfyui(answering_port("200 OK"))), Some(true));
        // A silent port is a ComfyUI only when LU started what holds it.
        assert!(serves(Port::Silent, true, || false));
        assert!(serves(Port::Silent, false, || true));
        assert!(!serves(Port::Silent, false, || false));
        assert!(!serves(Port::Nobody, true, || true));
    }

    #[cfg(unix)]
    mod with_processes {
        use super::*;
        use crate::commands::install::clear_own_comfyui_for_repair;
        use crate::commands::process::comfy_crash_tests::{start_stand_in, state_with_log};
        use crate::commands::process::{comfyui_status_of, follow_comfy_port_async, start_comfyui_blocking, stop_comfyui_blocking};
        use std::cell::RefCell;

        fn state_on(name: &str, port: u16) -> AppState {
            let state = state_with_log(&crate::os_paths::test_dir(name));
            *state.comfy_port.lock().unwrap() = port;
            *state.comfy_start_at.lock().unwrap() = Instant::now().checked_sub(Duration::from_secs(3600));
            state
        }

        fn alive(state: &AppState) -> bool {
            state.comfy_process.lock().unwrap().as_mut().is_some_and(|c| matches!(c.try_wait(), Ok(None)))
        }

        /// A209 b): Settings asked during a run, the answer did not come in
        /// time, and the panel said "Not responding" with Start and Repair
        /// environment beside it. The repair then ended the run.
        #[test]
        fn settings_opened_during_a_run_says_running_and_nothing_there_ends_it() {
            let (_held, port) = busy_port();
            let state = state_on("comfy-alive-busy", port);
            start_stand_in(&state, "exec sleep 60");

            for _ in 0..2 {
                let s = block(comfyui_status_of(&state)).unwrap();
                assert_eq!(s["running"], true, "{s}");
                assert_eq!(s["busy"], true, "{s}");
                assert_eq!(s["starting"], false, "{s}");
                assert_eq!(s["stalled"], false, "{s}");
                assert_eq!(s["ownedByApp"], true, "{s}");
                assert_eq!(s["port"], port, "the poll left the port of the run: {s}");
            }
            assert_eq!(block(follow_comfy_port_async(&state)), port);
            // Its queue answers and the graphics card does not: the same.
            let rendering = answering_queue_only();
            *state.comfy_port.lock().unwrap() = rendering;
            assert_eq!(block(follow_comfy_port_async(&state)), rendering, "left the port of a running render");
            *state.comfy_port.lock().unwrap() = port;

            let refused = clear_own_comfyui_for_repair(&state).expect_err("the repair went ahead over a run");
            assert!(refused.contains("working on something"), "{refused}");
            assert!(alive(&state), "the run was ended");
            if crate::commands::process::comfy_supported_here() {
                assert_eq!(start_comfyui_blocking(&state).unwrap()["status"], "already_running");
            }
            stop_comfyui_blocking(&state).unwrap();
        }

        /// The case the repair is for: alive, and never came up.
        #[test]
        fn the_repair_still_clears_a_start_that_hangs() {
            let (l, port) = busy_port();
            drop(l);
            let state = state_on("comfy-alive-hung", port);
            start_stand_in(&state, "exec sleep 60");
            clear_own_comfyui_for_repair(&state).unwrap();
            assert!(state.comfy_process.lock().unwrap().is_none());
        }

        fn wait_for_end(watch: &mut ComfyWatch, state: &AppState, port: u16) -> (ComfyExit, bool) {
            let deadline = Instant::now() + Duration::from_secs(10);
            loop {
                if let Some(end) = watch.look(state, || look_blocking("localhost", port)) {
                    return end;
                }
                assert!(Instant::now() < deadline, "the watch never saw the end");
                std::thread::sleep(Duration::from_millis(50));
            }
        }

        /// A209 a): ComfyUI is killed while nobody asks. The watch sees it
        /// within a second, says so, starts it again, and says that too.
        #[test]
        fn an_end_nobody_asked_about_is_told_at_once_and_comfyui_comes_back() {
            let port = answering_port("200 OK");
            let state = state_on("comfy-alive-watch", port);
            let mut watch = ComfyWatch::default();
            let pid = start_stand_in(&state, "exec sleep 60");
            assert!(watch.look(&state, || look_blocking("localhost", port)).is_none());

            let killed = Instant::now();
            // SAFETY: the pid of the child started two lines up.
            unsafe { libc::kill(pid as i32, libc::SIGKILL) };
            let (exit, was_up) = wait_for_end(&mut watch, &state, port);
            assert!(killed.elapsed() < Duration::from_secs(2), "{:?}", killed.elapsed());
            assert!(was_up);
            assert_eq!(exit.pid, pid);

            let told = RefCell::new(Vec::new());
            handle_end(&state, &exit, was_up, true, |s| { start_stand_in(s, "exec sleep 60"); Ok(()) }, |p| told.borrow_mut().push(p));
            let told = told.into_inner();
            assert_eq!(told.len(), 2, "{told:?}");
            assert_eq!((&told[0]["restarting"], &told[0]["restarted"]), (&true.into(), &false.into()));
            assert_eq!((&told[1]["restarting"], &told[1]["restarted"]), (&false.into(), &true.into()));
            assert_eq!(told[1]["exit"]["kind"], "killed");
            assert!(alive(&state), "ComfyUI is not back");
            assert!(watch.look(&state, || Port::Answers).is_none(), "one end was seen twice");

            // The run that found it gone gets the same outcome, once.
            assert_eq!(wait_for_handled_end(&state).unwrap()["restarted"], true);
            assert!(wait_for_handled_end(&state).is_none());
            stop_comfyui_blocking(&state).unwrap();
            std::thread::sleep(Duration::from_millis(600));
            assert!(watch.look(&state, || Port::Nobody).is_none(), "Stop was told as an end");
        }

        /// The third end within ten minutes stays an end: no endless loop.
        #[test]
        fn a_comfyui_that_keeps_dying_is_left_off_after_two_restarts() {
            let port = answering_port("200 OK");
            let state = state_on("comfy-alive-budget", port);
            let mut watch = ComfyWatch::default();
            let mut starts = 0;
            start_stand_in(&state, "sleep 0.5; exit 1");
            for round in 1..=3 {
                let (exit, was_up) = wait_for_end(&mut watch, &state, port);
                assert!(was_up, "round {round}");
                let last = RefCell::new(serde_json::Value::Null);
                handle_end(&state, &exit, was_up, true, |s| { starts += 1; start_stand_in(s, "sleep 0.5; exit 1"); Ok(()) }, |p| *last.borrow_mut() = p);
                let last = last.into_inner();
                assert_eq!(last["restarted"], round < 3, "round {round}: {last}");
                assert_eq!(last["limited"], round == 3, "round {round}: {last}");
            }
            assert_eq!(starts, 2);
        }

        /// A start that dies before the port opens has its own message and its
        /// own fallbacks. Starting it again would only die again.
        #[test]
        fn a_start_that_never_came_up_is_told_and_not_repeated() {
            let (l, port) = busy_port();
            drop(l);
            let state = state_on("comfy-alive-never-up", port);
            let mut watch = ComfyWatch::default();
            start_stand_in(&state, "sleep 0.3; exit 1");
            let (exit, was_up) = wait_for_end(&mut watch, &state, port);
            assert!(!was_up);
            let told = RefCell::new(Vec::new());
            handle_end(&state, &exit, was_up, true, |_| panic!("started again"), |p| told.borrow_mut().push(p));
            let told = told.into_inner();
            assert_eq!(told.len(), 1, "{told:?}");
            assert_eq!(told[0]["restarting"], false);
        }

        /// The same with a real ComfyUI, started by hand for the evidence:
        /// LU_REAL_COMFY="cd <ComfyUI> && exec <python> main.py --cpu --port <n>"
        /// LU_REAL_COMFY_PORT=<n>, LU_REAL_COMFY_PROMPT=<file with a workflow>.
        #[test]
        #[ignore = "needs a ComfyUI of its own"]
        fn a_real_comfyui_survives_the_settings_page_and_comes_back_after_a_kill() {
            let script = std::env::var("LU_REAL_COMFY").expect("LU_REAL_COMFY");
            let port: u16 = std::env::var("LU_REAL_COMFY_PORT").unwrap().parse().unwrap();
            let body = std::fs::read(std::env::var("LU_REAL_COMFY_PROMPT").unwrap()).unwrap();
            let state = state_on("comfy-alive-real", port);
            let mut watch = ComfyWatch::default();
            let up = |watch: &mut ComfyWatch| {
                let began = Instant::now();
                while look_blocking("localhost", port) != Port::Answers {
                    assert!(began.elapsed() < Duration::from_secs(180), "ComfyUI did not come up");
                    std::thread::sleep(Duration::from_millis(500));
                }
                assert!(watch.look(&state, || look_blocking("localhost", port)).is_none());
                began.elapsed()
            };
            let client = reqwest::blocking::Client::new();
            let submit = |body: Vec<u8>| -> serde_json::Value {
                let r = client.post(queue_url("localhost", port)).header("content-type", "application/json").body(body).send().unwrap();
                r.json().unwrap()
            };
            let get = |path: &str| -> serde_json::Value {
                client.get(format!("http://localhost:{port}{path}")).send().unwrap().json().unwrap()
            };
            let pid = start_stand_in(&state, &script);
            println!("up after {:?}, pid {pid}", up(&mut watch));

            let id = submit(body.clone())["prompt_id"].as_str().expect("prompt_id").to_string();
            let (mut asked, mut slowest, began) = (0, Duration::ZERO, Instant::now());
            while get(&format!("/history/{id}"))[&id].is_null() {
                let t = Instant::now();
                let s = block(comfyui_status_of(&state)).unwrap();
                slowest = slowest.max(t.elapsed());
                asked += 1;
                // Settings asks every five seconds. Without a pause thousands of
                // connections a second use up the ports of this computer.
                std::thread::sleep(Duration::from_millis(200));
                assert_eq!((&s["running"], &s["processAlive"]), (&true.into(), &true.into()), "{s}");
                if asked <= 5 {
                    clear_own_comfyui_for_repair(&state).expect_err("the repair went ahead over a run");
                }
            }
            println!("run ended after {:?}, asked {asked} times, slowest answer {slowest:?}", began.elapsed());
            assert!(asked >= 5, "the run was too short to say anything");
            assert_eq!(get(&format!("/history/{id}"))[&id]["status"]["status_str"], "success");
            assert_eq!(state.comfy_process.lock().unwrap().as_ref().map(|c| c.id()), Some(pid));

            // Another picture, or ComfyUI answers from its cache.
            submit(String::from_utf8(body).unwrap().replace("1536", "1600").into_bytes());
            std::thread::sleep(Duration::from_secs(3));
            assert_eq!(get("/prompt")["exec_info"]["queue_remaining"], 1, "killed after the run, not in it");
            let killed = Instant::now();
            // SAFETY: the pid of the ComfyUI this test started.
            unsafe { libc::kill(pid as i32, libc::SIGKILL) };
            let (exit, was_up) = wait_for_end(&mut watch, &state, port);
            println!("the kill was seen after {:?}", killed.elapsed());
            let s = block(comfyui_status_of(&state)).unwrap();
            assert_eq!(s["running"], false, "{s}");
            // With nobody there LU goes back to 8188 for its own start. This
            // ComfyUI is on a port of its own.
            *state.comfy_port.lock().unwrap() = port;
            handle_end(&state, &exit, was_up, true, |s| { start_stand_in(s, &script); Ok(()) }, |p| println!("told {p}"));
            println!("back after {:?}", up(&mut watch));
            assert_eq!(block(comfyui_status_of(&state)).unwrap()["running"], true);
            stop_comfyui_blocking(&state).unwrap();
        }
    }
}
