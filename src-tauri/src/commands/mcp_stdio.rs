//! External MCP servers in the agent sandbox (314, 27.11.2026).
//!
//! The WebView starts an external MCP server (`npx …`, `uvx …`) itself, through
//! `@tauri-apps/plugin-shell` (api/mcp/external-client.ts). That process is
//! none of Rust's, so the agent sandbox (`agent_sandbox`) never reached it: a
//! server ran with the user's full rights while the sandbox was on.
//!
//! With the sandbox on, the server is started here instead, behind a fence of
//! its own:
//!
//! * it writes only in its own folder (`<data>/mcp/<server>/`, which also
//!   holds its temp folder and its npm and uv caches), in the per-user temp
//!   folder of a Mac, and in the work folder of LU's REA plugin when that is
//!   the folder it runs in,
//! * key, token and browser folders and LU's stores stay closed, as for the
//!   agent's commands,
//! * the network follows the sandbox's own switch.
//!
//! WHO DECIDES THE ROUTE: this module, not the caller. [`route_for`] says
//! "shell" (the old way, unchanged) when the sandbox is off, when this machine
//! has none (Windows, a Linux without a working bwrap), or when the user let
//! this one server run outside it. [`mcp_stdio_start`] never starts anything
//! unconfined: with no sandbox it refuses, so it is no second, unchecked door
//! to the programs the WebView may start.
//!
//! THE EXCEPTION is bound to the server's id AND to its command, arguments
//! and folder ([`fingerprint`]). An entry that is edited afterwards runs in
//! the sandbox again. Turning it on asks in a window of the system, like
//! loosening the sandbox itself (`agent_sandbox_set`).
//!
//! WHY OWN CACHES and not the user's `~/.npm` and `~/.cache/uv`: a confined
//! server that may write the user's cache can put code into `_npx` or into
//! uv's environments, and the next `npx` or `uvx` OUTSIDE the sandbox (a
//! server the user exempted, a terminal) runs it with full rights. Each
//! server gets caches of its own, so it cannot touch another server's code
//! either; the price is that its first start in the sandbox downloads again.

use crate::agent_sandbox::{self, Fence, Mode, Setting, Support};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{mpsc, Arc, LazyLock, Mutex, OnceLock};
use std::time::{Duration, Instant};

// ─── The programs a server may be started with ───

/// The main window's capability. Its `shell:allow-spawn` list is the ONE list
/// of programs an MCP server may be started with, for the shell plugin and
/// for this module alike: read here at build time, not copied.
const CAPABILITY: &str = include_str!("../../capabilities/default.json");

/// One entry of `shell:allow-spawn`: the scope name the WebView passes and
/// the program it stands for.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Starter {
    pub name: String,
    pub cmd: String,
}

/// The `shell:allow-spawn` entries of a capability file.
pub fn starters_from(capability: &str) -> Vec<Starter> {
    let Ok(v) = serde_json::from_str::<serde_json::Value>(capability) else { return Vec::new() };
    let mut out = Vec::new();
    for p in v.get("permissions").and_then(|p| p.as_array()).into_iter().flatten() {
        if p.get("identifier").and_then(|i| i.as_str()) != Some("shell:allow-spawn") {
            continue;
        }
        for a in p.get("allow").and_then(|a| a.as_array()).into_iter().flatten() {
            if let (Some(name), Some(cmd)) = (a.get("name").and_then(|n| n.as_str()), a.get("cmd").and_then(|c| c.as_str())) {
                out.push(Starter { name: name.to_string(), cmd: cmd.to_string() });
            }
        }
    }
    out
}

fn starters() -> &'static [Starter] {
    static S: OnceLock<Vec<Starter>> = OnceLock::new();
    S.get_or_init(|| starters_from(CAPABILITY))
}

/// The program a scope name stands for, the way the shell plugin reads it:
/// `$HOME` at the front is the home folder. None for a name not in the list.
pub fn program_for(name: &str, starters: &[Starter], home: &Path) -> Option<PathBuf> {
    let s = starters.iter().find(|s| s.name == name)?;
    match s.cmd.strip_prefix("$HOME/") {
        Some(rest) => Some(home.join(rest)),
        None => Some(PathBuf::from(&s.cmd)),
    }
}

#[cfg(unix)]
fn is_program(p: &Path) -> bool {
    use std::os::unix::fs::PermissionsExt;
    std::fs::metadata(p).map(|m| m.is_file() && m.permissions().mode() & 0o111 != 0).unwrap_or(false)
}

#[cfg(not(unix))]
fn is_program(p: &Path) -> bool {
    p.is_file()
}

/// Where `program` is: itself when it is a path, otherwise the first match on
/// `path` (the PATH the server is given), or on LU's own PATH.
///
/// Looked up here and not left to sandbox-exec or bwrap, so a missing `uvx`
/// fails the start with the same "not found" the shell plugin gives, which the
/// WebView turns into its install hint (`spawnFailureMessage`).
pub fn find_program(program: &Path, path: Option<&str>) -> Option<PathBuf> {
    if program.components().count() > 1 {
        return is_program(program).then(|| program.to_path_buf());
    }
    let path = path.map(std::ffi::OsString::from).or_else(|| std::env::var_os("PATH"))?;
    std::env::split_paths(&path).map(|d| d.join(program)).find(|p| is_program(p))
}

// ─── The server's own folder ───

/// The folder name for a server id. Ids are uuids or short slugs; anything
/// else (a path, dots, a very long name) is hashed, so no id can name a
/// folder outside `mcp/`.
pub fn folder_name(server_id: &str) -> String {
    let plain = !server_id.is_empty()
        && server_id.len() <= 64
        && server_id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_');
    if plain {
        server_id.to_string()
    } else {
        format!("id-{}", &sha256_hex(server_id.as_bytes())[..16])
    }
}

fn sha256_hex(bytes: &[u8]) -> String {
    use sha2::{Digest, Sha256};
    Sha256::digest(bytes).iter().map(|b| format!("{b:02x}")).collect()
}

/// `<data>/mcp/<server>/`, with the temp and cache folders inside it.
fn server_dir(data: &Path, server_id: &str) -> PathBuf {
    data.join("mcp").join(folder_name(server_id))
}

/// The fence of one MCP server. Pure, so the test can build it around a
/// folder of its own; [`fence_for_server`] fills it from the app's folders.
pub fn server_fence(home: &Path, own: &Path, extra_write: Vec<PathBuf>, secrets: Vec<PathBuf>, no_write: Vec<PathBuf>, block_network: bool) -> Fence {
    Fence {
        home: home.to_path_buf(),
        workspace: own.to_path_buf(),
        tmp: own.join("tmp"),
        cache: own.join("cache"),
        extra_write,
        secrets,
        no_write,
        block_network,
    }
}

fn make_dirs(own: &Path) -> Result<(), String> {
    for d in [own.to_path_buf(), own.join("tmp"), own.join("cache")] {
        std::fs::create_dir_all(&d)
            .map_err(|e| format!("LU could not create the sandbox folder of this server ({}): {}", d.display(), crate::os_error::english(&e)))?;
    }
    Ok(())
}

fn fence_for_server(own: &Path, block_network: bool) -> Result<Fence, String> {
    make_dirs(own)?;
    let real = agent_sandbox::real;
    let home = real(&crate::os_paths::home());
    let mut secrets: Vec<PathBuf> = agent_sandbox::HOME_SECRETS.iter().map(|r| home.join(r)).collect();
    secrets.extend(agent_sandbox::lu_secret_dirs().iter().map(|p| real(p)));
    let no_write = agent_sandbox::lu_no_write_dirs().iter().map(|p| real(p)).collect();
    Ok(server_fence(&home, &real(own), agent_sandbox::system_temp(), secrets, no_write, block_network))
}

/// Environment a confined server gets on top of the sandbox's own
/// (`agent_sandbox::sandbox_env` already moves TMPDIR, the npm, pip and uv
/// caches and XDG_CACHE_HOME into the fence's folders):
///
/// * npm reads no `~/.npmrc`: it is closed in the sandbox (it can carry a
///   registry token), and npm's own config file is moved to the server's
///   folder, where it does not exist,
/// * uv's managed Pythons and tools land in the server's cache, should uvx
///   need to fetch a Python,
/// * no update check from npm.
///
/// Must run after `agent_sandbox::confine_in`, which sets the sandbox's own.
fn server_env(cmd: &mut std::process::Command, fence: &Fence) {
    cmd.env("NPM_CONFIG_USERCONFIG", fence.workspace.join("npmrc"))
        .env("npm_config_update_notifier", "false")
        .env("UV_PYTHON_INSTALL_DIR", fence.cache.join("uv-python"))
        .env("UV_TOOL_DIR", fence.cache.join("uv-tools"))
        // pnpm's store, which npm does not know and warns about on every start.
        .env_remove("npm_config_store_dir");
}

// ─── Route and exception ───

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Route {
    /// The shell plugin, as before the sandbox existed.
    Shell,
    /// [`mcp_stdio_start`], in the sandbox.
    Sandbox,
}

/// Which way this server starts.
pub fn route_for(setting: &Setting, support: Support, exempt: bool) -> Route {
    if setting.mode != Mode::Off && support != Support::None && !exempt {
        Route::Sandbox
    } else {
        Route::Shell
    }
}

/// What the WebView needs for a server: the route, and for the row whether
/// the sandbox is on here and whether this server runs outside it.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RouteInfo {
    pub route: Route,
    pub sandbox_on: bool,
    pub exempt: bool,
    pub block_network: bool,
}

/// What an exception is bound to: the command, its arguments and its folder.
/// The folder belongs to it because `npx foo` in a folder with its own
/// `node_modules/.bin/foo` runs that one.
pub fn fingerprint(command: &str, args: &[String], cwd: Option<&str>) -> String {
    let body = serde_json::to_vec(&(command, args, cwd.unwrap_or(""))).unwrap_or_default();
    sha256_hex(&body)
}

#[derive(Default, Serialize, Deserialize)]
struct Exceptions {
    /// Server id to the fingerprint it was let out with.
    #[serde(default)]
    servers: HashMap<String, String>,
}

const EXCEPTIONS_FILE: &str = "mcp-sandbox-exceptions.json";
static EXCEPTIONS_LOCK: Mutex<()> = Mutex::new(());

fn exceptions_path() -> PathBuf {
    crate::os_paths::data_dir().join(EXCEPTIONS_FILE)
}

fn load_exceptions(path: &Path) -> Exceptions {
    std::fs::read(path).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()
}

fn save_exceptions(path: &Path, ex: &Exceptions) -> Result<(), String> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(|e| crate::os_error::english(&e))?;
    }
    let tmp = path.with_extension("json.tmp");
    let body = serde_json::to_vec_pretty(ex).map_err(|e| e.to_string())?;
    std::fs::write(&tmp, body).map_err(|e| crate::os_error::english(&e))?;
    std::fs::rename(&tmp, path).map_err(|e| crate::os_error::english(&e))
}

/// Does this server, exactly as it is configured now, run outside the sandbox?
fn exempt_in(path: &Path, server_id: &str, fp: &str) -> bool {
    load_exceptions(path).servers.get(server_id).map(String::as_str) == Some(fp)
}

/// Let the server out (`Some(fingerprint)`) or take it back in (`None`).
fn set_exception(path: &Path, server_id: &str, fp: Option<&str>) -> Result<(), String> {
    let _g = EXCEPTIONS_LOCK.lock().unwrap_or_else(|p| p.into_inner());
    let mut ex = load_exceptions(path);
    match fp {
        Some(fp) => {
            ex.servers.insert(server_id.to_string(), fp.to_string());
        }
        None => {
            if ex.servers.remove(server_id).is_none() {
                return Ok(());
            }
        }
    }
    save_exceptions(path, &ex)
}

fn route_info(server_id: &str, fp: &str) -> RouteInfo {
    let setting = agent_sandbox::current();
    let (support, _) = agent_sandbox::support();
    let exempt = exempt_in(&exceptions_path(), server_id, fp);
    RouteInfo {
        route: route_for(&setting, support, exempt),
        sandbox_on: setting.mode != Mode::Off && support != Support::None,
        exempt,
        block_network: setting.block_network,
    }
}

// ─── Running servers ───

/// What the WebView hears from a running server, in order.
#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(tag = "event", rename_all = "lowercase")]
pub enum StdioEvent {
    /// One line of stdout, its newline included.
    Stdout { data: String },
    /// One line of stderr.
    Stderr { data: String },
    /// The process is gone. `code` is None when it was killed. `blocked` says
    /// that its last stderr reads like the sandbox refused something.
    Exit { code: Option<i32>, blocked: bool },
}

pub type Sink = Arc<dyn Fn(StdioEvent) + Send + Sync>;

struct Entry {
    child: Child,
    stdin: Arc<Mutex<Option<ChildStdin>>>,
    /// The WebView page that started it ([`start_confined`]).
    page: String,
}

static REGISTRY: LazyLock<Mutex<HashMap<u64, Entry>>> = LazyLock::new(|| Mutex::new(HashMap::new()));
static NEXT_HANDLE: AtomicU64 = AtomicU64::new(1);

fn registry() -> std::sync::MutexGuard<'static, HashMap<u64, Entry>> {
    REGISTRY.lock().unwrap_or_else(|p| p.into_inner())
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Started {
    /// What `mcp_stdio_write` and `mcp_stdio_kill` take.
    pub handle: u64,
    pub pid: u32,
}

/// How much of stderr is kept to tell a sandbox refusal at the end.
const STDERR_TAIL: usize = 8 * 1024;
/// How often the reaper looks whether the server has ended.
const REAP_POLL: Duration = Duration::from_millis(50);
/// How long the end waits for the last lines after the process is gone.
const DRAIN_WAIT: Duration = Duration::from_millis(1000);

fn pump(stream: impl Read, sink: Sink, err: bool, tail: Arc<Mutex<Vec<u8>>>, done: mpsc::Sender<()>) {
    let mut reader = BufReader::new(stream);
    let mut line = Vec::new();
    loop {
        line.clear();
        match reader.read_until(b'\n', &mut line) {
            Ok(0) | Err(_) => break,
            Ok(_) => {
                let data = String::from_utf8_lossy(&line).into_owned();
                if err {
                    let mut t = tail.lock().unwrap_or_else(|p| p.into_inner());
                    t.extend_from_slice(&line);
                    if t.len() > STDERR_TAIL {
                        let cut = t.len() - STDERR_TAIL;
                        t.drain(..cut);
                    }
                    drop(t);
                    sink(StdioEvent::Stderr { data });
                } else {
                    sink(StdioEvent::Stdout { data });
                }
            }
        }
    }
    let _ = done.send(());
}

/// Signal a server's process group. Each server is the leader of its own
/// (`spawn_piped`), so this also reaches a process that left the tree
/// because its parent already ended.
#[cfg(unix)]
fn signal_group(pid: u32, sig: i32) {
    // SAFETY: plain syscall; a group that no longer exists answers ESRCH.
    unsafe {
        libc::killpg(pid as libc::pid_t, sig);
    }
}

/// Take down the servers a page that is gone started. One window starts MCP
/// servers, and each load of it has a token of its own: a server with
/// another token belongs to a page that was reloaded, and nothing can reach
/// it any more. Done at the next start, so a server of the live page is never
/// hit by a sweep that runs while it starts.
fn sweep_other_pages(page: &str) -> usize {
    let stale: Vec<u64> = registry().iter().filter(|(_, e)| e.page != page).map(|(h, _)| *h).collect();
    stale.into_iter().filter(|h| kill(*h)).count()
}

/// Start `program` confined behind `fence` and hand its output to `sink`.
/// The one start of this module; the command and the test both come here.
///
/// Refuses when the sandbox cannot run on this machine: a server that is
/// meant to be confined never starts without it.
#[allow(clippy::too_many_arguments)]
pub fn start_confined(
    page: &str,
    program: &Path,
    args: &[String],
    env: &HashMap<String, String>,
    cwd: &Path,
    fence: &Fence,
    reopen: &[PathBuf],
    sink: Sink,
) -> Result<Started, String> {
    let mut inner = crate::process_util::foreign_system_command(program);
    inner.args(args).current_dir(cwd);
    for (k, v) in env {
        inner.env(k, v);
    }
    let confined = agent_sandbox::confine_in(inner, fence, reopen)?;
    if !confined.active {
        return Err("The sandbox cannot run on this machine, so LU does not start this server through it.".into());
    }
    sweep_other_pages(page);
    let mut cmd = confined.cmd;
    server_env(&mut cmd, fence);
    cmd.stdin(Stdio::piped());
    let mut child = crate::process_util::spawn_piped(cmd).map_err(|e| crate::os_error::english(&e))?;
    let pid = child.id();
    let stdin = Arc::new(Mutex::new(child.stdin.take()));
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();
    let handle = NEXT_HANDLE.fetch_add(1, Ordering::Relaxed);
    registry().insert(handle, Entry { child, stdin, page: page.to_string() });
    arm_exit_sweep();

    let tail = Arc::new(Mutex::new(Vec::new()));
    let (done_tx, done_rx) = mpsc::channel::<()>();
    let mut readers = 0;
    if let Some(out) = stdout {
        let (sink, tail, done) = (sink.clone(), tail.clone(), done_tx.clone());
        std::thread::spawn(move || pump(out, sink, false, tail, done));
        readers += 1;
    }
    if let Some(err) = stderr {
        let (sink, tail, done) = (sink.clone(), tail.clone(), done_tx.clone());
        std::thread::spawn(move || pump(err, sink, true, tail, done));
        readers += 1;
    }
    drop(done_tx);

    // The reaper. It reaps with try_wait while HOLDING the registry lock, and
    // `kill` takes the entry out under the same lock: a pid that the kill
    // reads is never one the kernel has already handed to somebody else.
    std::thread::spawn(move || {
        let code = loop {
            {
                let mut reg = registry();
                let Some(entry) = reg.get_mut(&handle) else { break None };
                match entry.child.try_wait() {
                    Ok(Some(status)) => {
                        reg.remove(&handle);
                        // Whatever the server left running in its group goes too.
                        #[cfg(unix)]
                        signal_group(pid, libc::SIGTERM);
                        break status.code();
                    }
                    Ok(None) => {}
                    Err(_) => {
                        reg.remove(&handle);
                        break None;
                    }
                }
            }
            std::thread::sleep(REAP_POLL);
        };
        let until = Instant::now() + DRAIN_WAIT;
        for _ in 0..readers {
            if done_rx.recv_timeout(until.saturating_duration_since(Instant::now())).is_err() {
                break;
            }
        }
        let text = String::from_utf8_lossy(&tail.lock().unwrap_or_else(|p| p.into_inner())).into_owned();
        sink(StdioEvent::Exit { code, blocked: agent_sandbox::looks_blocked(&text) });
    });

    Ok(Started { handle, pid })
}

/// Write to a server's stdin. The registry lock is not held during the
/// write: a server that does not read would otherwise stall every other
/// server's kill behind a full pipe.
pub fn write_to(handle: u64, data: &str) -> Result<(), String> {
    let stdin = registry().get(&handle).map(|e| e.stdin.clone()).ok_or_else(|| "Server process exited".to_string())?;
    let mut g = stdin.lock().unwrap_or_else(|p| p.into_inner());
    let pipe = g.as_mut().ok_or_else(|| "Server process exited".to_string())?;
    pipe.write_all(data.as_bytes()).and_then(|_| pipe.flush()).map_err(|e| crate::os_error::english(&e))
}

/// Take a server down, its whole tree. False when it was already gone.
pub fn kill(handle: u64) -> bool {
    let Some(mut entry) = registry().remove(&handle) else { return false };
    // stdin closed first: a server that ends on EOF ends cleanly.
    if let Ok(mut g) = entry.stdin.try_lock() {
        g.take();
    }
    let _pid = entry.child.id();
    let _ = crate::process_util::kill_tree(&mut entry.child);
    // Not reaped yet (kill_tree's own thread does that after its grace), so
    // the group id still belongs to this server.
    #[cfg(unix)]
    signal_group(_pid, libc::SIGTERM);
    true
}

/// Every server this module started, on quit.
// Called from the exit sweep, which is armed on Unix only: Windows starts no
// server through this module (no sandbox there).
#[cfg_attr(not(unix), allow(dead_code))]
pub fn kill_all() -> usize {
    let handles: Vec<u64> = {
        // try_lock with a short retry: this also runs from the exit hook,
        // where a thread holding the lock may never run again.
        let mut got = None;
        for _ in 0..20 {
            if let Ok(g) = REGISTRY.try_lock() {
                got = Some(g.keys().copied().collect());
                break;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        got.unwrap_or_default()
    };
    handles.into_iter().filter(|h| kill(*h)).count()
}

/// Run [`kill_all`] when the process exits: every quit path ends in `exit()`
/// (tray Quit, `exit_app`, the updater, Tauri's own exit), the same hook
/// `bg_tasks` uses for the agent's background tasks.
#[cfg(unix)]
fn arm_exit_sweep() {
    use std::sync::Once;
    static ARMED: Once = Once::new();
    extern "C" fn sweep() {
        kill_all();
    }
    extern "C" {
        fn atexit(cb: extern "C" fn()) -> std::os::raw::c_int;
    }
    ARMED.call_once(|| unsafe {
        atexit(sweep);
    });
}

/// Windows needs no sweep: the sandbox's launcher ends itself, and with its
/// Job Object the server, when LU ends (agent_sandbox_win.rs).
#[cfg(not(unix))]
fn arm_exit_sweep() {}

// ─── Commands ───

/// Which way the server starts, and what its row shows.
#[tauri::command]
pub async fn mcp_stdio_route(server_id: String, command: String, args: Vec<String>, cwd: Option<String>) -> Result<RouteInfo, String> {
    tokio::task::spawn_blocking(move || route_info(&server_id, &fingerprint(&command, &args, cwd.as_deref())))
        .await
        .map_err(|e| e.to_string())
}

fn clip(s: &str, max: usize) -> String {
    if s.chars().count() <= max {
        s.to_string()
    } else {
        format!("{}…", s.chars().take(max).collect::<String>())
    }
}

/// Let one server run outside the sandbox, or take it back in. Letting it out
/// asks in a window of the system first, which a script in the WebView cannot
/// click.
#[tauri::command]
pub async fn mcp_sandbox_exempt(
    server_id: String,
    name: String,
    command: String,
    args: Vec<String>,
    cwd: Option<String>,
    exempt: bool,
) -> Result<RouteInfo, String> {
    let fp = fingerprint(&command, &args, cwd.as_deref());
    if exempt {
        let line = clip(&format!("{} {}", command, args.join(" ")), 200);
        let what = format!(
            "\"{}\" will run outside the agent sandbox, with your rights: it can write anywhere you can and read your key and token folders.\n\n{}\n\nIf the command or its arguments change, it runs in the sandbox again.",
            clip(&name, 80),
            line
        );
        if let Some(why) = agent_sandbox::ask_window_missing() {
            return Err(why);
        }
        let answer = rfd::AsyncMessageDialog::new()
            .set_level(rfd::MessageLevel::Warning)
            .set_title("Run this MCP server outside the sandbox?")
            .set_description(what)
            .set_buttons(rfd::MessageButtons::OkCancelCustom("Run outside".to_string(), "Cancel".to_string()))
            .show()
            .await;
        let yes = matches!(&answer, rfd::MessageDialogResult::Ok)
            || matches!(&answer, rfd::MessageDialogResult::Custom(label) if label == "Run outside");
        if yes {
            let (id, fp) = (server_id.clone(), fp.clone());
            tokio::task::spawn_blocking(move || set_exception(&exceptions_path(), &id, Some(&fp)))
                .await
                .map_err(|e| e.to_string())??;
        }
    } else {
        let id = server_id.clone();
        tokio::task::spawn_blocking(move || set_exception(&exceptions_path(), &id, None))
            .await
            .map_err(|e| e.to_string())??;
    }
    tokio::task::spawn_blocking(move || route_info(&server_id, &fp)).await.map_err(|e| e.to_string())
}

/// Start a server in the sandbox. `program` is a scope name of
/// `shell:allow-spawn`, as the shell plugin takes it; `page` the token of the
/// WebView page that starts it.
#[tauri::command]
pub async fn mcp_stdio_start(
    page: String,
    server_id: String,
    program: String,
    args: Vec<String>,
    env: Option<HashMap<String, String>>,
    cwd: Option<String>,
    on_event: tauri::ipc::Channel<StdioEvent>,
) -> Result<Started, String> {
    tokio::task::spawn_blocking(move || {
        let setting = agent_sandbox::current();
        if setting.mode == Mode::Off {
            return Err("The agent sandbox is off, so this server starts the usual way.".to_string());
        }
        let home = crate::os_paths::home();
        let named = program_for(&program, starters(), &home)
            .ok_or_else(|| format!("LU only starts MCP servers through npx or uvx, not `{program}`."))?;
        let env = env.unwrap_or_default();
        let path = env.iter().find(|(k, _)| k.eq_ignore_ascii_case("PATH")).map(|(_, v)| v.as_str());
        let resolved = find_program(&named, path).ok_or_else(|| format!("program not found: {program}"))?;
        let data = crate::os_paths::data_dir();
        let own = server_dir(&data, &server_id);
        let fence = fence_for_server(&own, setting.block_network)?;
        let mut reopen = vec![fence.workspace.clone()];
        let cwd = match cwd.filter(|c| !c.trim().is_empty()) {
            Some(c) => {
                let p = PathBuf::from(&c);
                if !p.is_dir() {
                    return Err(format!("The folder this server runs in does not exist: {c}"));
                }
                // REA works in a folder of its own inside LU's data folder.
                let rea_work = crate::commands::plugin_rea::work_dir(&crate::commands::plugin_rea::plugin_dir(&data));
                if agent_sandbox::real(&p) == agent_sandbox::real(&rea_work) {
                    reopen.push(agent_sandbox::real(&p));
                }
                p
            }
            None => fence.workspace.clone(),
        };
        let channel = on_event;
        let sink: Sink = Arc::new(move |ev| {
            let _ = channel.send(ev);
        });
        start_confined(&page, &resolved, &args, &env, &cwd, &fence, &reopen, sink)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn mcp_stdio_write(handle: u64, data: String) -> Result<(), String> {
    tokio::task::spawn_blocking(move || write_to(handle, &data)).await.map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn mcp_stdio_kill(handle: u64) -> Result<bool, String> {
    tokio::task::spawn_blocking(move || kill(handle)).await.map_err(|e| e.to_string())
}


#[cfg(test)]
mod tests {
    use super::*;

    /// The registry is one per process, and a start sweeps the servers of
    /// other pages: the tests that start servers take turns.
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    static SERIAL: Mutex<()> = Mutex::new(());

    /// A fenced stand-in server in a fresh folder: (root, own folder, fence).
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    fn fake_fence(name: &str) -> (tempfile::TempDir, PathBuf, PathBuf, Fence) {
        let real = agent_sandbox::real;
        #[cfg(target_os = "macos")]
        let root = tempfile::tempdir().unwrap();
        // bwrap lays the sandbox's own temp folder over /tmp: a folder there
        // would be probed inside the sandbox's copy, not the real one.
        #[cfg(target_os = "linux")]
        let root = tempfile::Builder::new().prefix(".lu-mcp-test-").tempdir_in(crate::os_paths::home()).unwrap();
        let data = real(root.path()).join("data");
        let own = server_dir(&data, name);
        make_dirs(&own).unwrap();
        let home = real(&crate::os_paths::home());
        let secrets: Vec<PathBuf> = agent_sandbox::HOME_SECRETS.iter().map(|r| home.join(r)).collect();
        // No per-user temp folder here: the test's own folders live in it.
        let fence = server_fence(&home, &own, vec![], secrets, vec![data.clone()], false);
        (root, data, own, fence)
    }

    #[cfg(any(target_os = "macos", target_os = "linux"))]
    fn fake_script() -> String {
        Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/mcp-fake-server.sh").to_string_lossy().to_string()
    }

    #[cfg(any(target_os = "macos", target_os = "linux"))]
    fn alive(pid: i32) -> bool {
        // SAFETY: signal 0 only asks whether the process exists.
        unsafe { libc::kill(pid, 0) == 0 }
    }

    /// Everything below a started server, as this system numbers it. Under
    /// bwrap the server has process ids of its own, so the number in its
    /// `child.pid` says nothing out here (Linux run 27.11.2026).
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    fn below(pid: u32) -> Vec<i32> {
        use sysinfo::{ProcessesToUpdate, System};
        let mut sys = System::new();
        sys.refresh_processes(ProcessesToUpdate::All, true);
        crate::commands::shell::descendants(pid, &sys).into_iter().map(|p| p as i32).collect()
    }

    /// False, with a line that says so, where the sandbox cannot start (a
    /// Linux without bwrap or without user namespaces, as on a CI runner).
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    fn sandbox_runs_here() -> bool {
        let (support, note) = agent_sandbox::support();
        if support == agent_sandbox::Support::None {
            println!("no sandbox on this machine, nothing to prove here: {}", note.unwrap_or_default());
            return false;
        }
        true
    }

    #[cfg(any(target_os = "macos", target_os = "linux"))]
    fn wait_until(secs: u64, done: impl Fn() -> bool) -> bool {
        let until = Instant::now() + Duration::from_secs(secs);
        while Instant::now() < until {
            if done() {
                return true;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        done()
    }

    #[test]
    fn the_programs_are_the_capability_s_and_nothing_else() {
        let list = starters_from(CAPABILITY);
        let names: Vec<&str> = list.iter().map(|s| s.name.as_str()).collect();
        assert_eq!(names, ["npx", "npx.cmd", "uvx", "uvx.cmd", "uvx-local-bin"]);
        for s in &list {
            let base = Path::new(&s.cmd).file_name().unwrap().to_string_lossy().to_lowercase();
            let bare = base.trim_end_matches(".cmd").trim_end_matches(".exe");
            assert!(bare == "npx" || bare == "uvx", "{} starts {}", s.name, s.cmd);
        }
        // The file the build reads is the file on disk.
        let on_disk = std::fs::read_to_string(Path::new(env!("CARGO_MANIFEST_DIR")).join("capabilities/default.json")).unwrap();
        assert_eq!(starters_from(&on_disk), list);
    }

    #[test]
    fn a_name_outside_the_list_has_no_program() {
        let list = starters_from(CAPABILITY);
        let home = Path::new("/Users/u");
        assert_eq!(program_for("npx", &list, home), Some(PathBuf::from("npx")));
        assert_eq!(program_for("uvx-local-bin", &list, home), Some(PathBuf::from("/Users/u/.local/bin/uvx.exe")));
        for other in ["node", "python", "/bin/sh", "bash", "npx ", "NPX", "uvx.exe", "docker"] {
            assert_eq!(program_for(other, &list, home), None, "{other}");
        }
        assert!(starters_from("{not json").is_empty());
    }

    #[test]
    fn the_route_is_the_shell_unless_the_sandbox_can_take_the_server() {
        let off = Setting::default();
        let on = Setting { mode: Mode::Workspace, block_network: false };
        assert_eq!(route_for(&off, Support::Seatbelt, false), Route::Shell, "sandbox off: the old way");
        assert_eq!(route_for(&off, Support::None, false), Route::Shell);
        assert_eq!(route_for(&on, Support::None, false), Route::Shell, "no sandbox on this machine (Linux without bwrap)");
        assert_eq!(route_for(&on, Support::Seatbelt, true), Route::Shell, "the user let it out");
        assert_eq!(route_for(&on, Support::Seatbelt, false), Route::Sandbox);
        assert_eq!(route_for(&on, Support::Bubblewrap, false), Route::Sandbox);
    }

    #[test]
    fn an_exception_holds_only_for_the_command_it_was_given_for() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(EXCEPTIONS_FILE);
        let args = vec!["-y".to_string(), "@modelcontextprotocol/server-filesystem".to_string(), "/Users/u/Notes".to_string()];
        let fp = fingerprint("npx", &args, None);
        assert!(!exempt_in(&path, "a", &fp), "no file: no exception");
        set_exception(&path, "a", Some(&fp)).unwrap();
        assert!(exempt_in(&path, "a", &fp));
        assert!(!exempt_in(&path, "b", &fp), "bound to the id");
        let mut other_args = args.clone();
        other_args[2] = "/".to_string();
        assert!(!exempt_in(&path, "a", &fingerprint("npx", &other_args, None)), "an edited argument loses it");
        assert!(!exempt_in(&path, "a", &fingerprint("uvx", &args, None)), "an edited command loses it");
        assert!(!exempt_in(&path, "a", &fingerprint("npx", &args, Some("/Users/u/project"))), "another folder loses it");
        // The argument boundaries count: ["a b"] is not ["a", "b"].
        assert_ne!(fingerprint("npx", &["a b".into()], None), fingerprint("npx", &["a".into(), "b".into()], None));
        set_exception(&path, "a", None).unwrap();
        assert!(!exempt_in(&path, "a", &fp));
        std::fs::write(&path, b"{broken").unwrap();
        assert!(!exempt_in(&path, "a", &fp), "a broken file lets nothing out");
    }

    #[test]
    fn no_server_id_names_a_folder_outside_its_own() {
        assert_eq!(folder_name("5f0c2a9e-1b7d-4c1e-9a77-0e3c0c1f2b3a"), "5f0c2a9e-1b7d-4c1e-9a77-0e3c0c1f2b3a");
        assert_eq!(folder_name("rea"), "rea");
        for bad in ["..", "../x", "/etc", "a/b", "", "a b", &"x".repeat(65)] {
            let f = folder_name(bad);
            assert!(f.starts_with("id-") && f.len() == 19, "{bad:?} -> {f}");
        }
        let data = Path::new("/d");
        assert_eq!(server_dir(data, "../../x").parent(), Some(Path::new("/d/mcp")));
    }

    #[test]
    fn a_missing_program_is_not_found_and_a_path_is_taken_as_is() {
        let dir = tempfile::tempdir().unwrap();
        assert_eq!(find_program(Path::new("lu-no-such-program"), Some(&dir.path().to_string_lossy())), None);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let p = dir.path().join("npx");
            std::fs::write(&p, b"#!/bin/sh\n").unwrap();
            assert_eq!(find_program(Path::new("npx"), Some(&dir.path().to_string_lossy())), None, "not executable");
            std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o755)).unwrap();
            assert_eq!(find_program(Path::new("npx"), Some(&dir.path().to_string_lossy())), Some(p.clone()));
            assert_eq!(find_program(&p, None), Some(p));
        }
    }

    #[test]
    fn the_events_reach_the_webview_in_the_shape_it_reads() {
        let v = serde_json::to_value(StdioEvent::Stdout { data: "x\n".into() }).unwrap();
        assert_eq!(v, serde_json::json!({ "event": "stdout", "data": "x\n" }));
        let v = serde_json::to_value(StdioEvent::Exit { code: None, blocked: true }).unwrap();
        assert_eq!(v, serde_json::json!({ "event": "exit", "code": null, "blocked": true }));
        let v = serde_json::to_value(RouteInfo { route: Route::Sandbox, sandbox_on: true, exempt: false, block_network: true }).unwrap();
        assert_eq!(v, serde_json::json!({ "route": "sandbox", "sandboxOn": true, "exempt": false, "blockNetwork": true }));
    }

    /// The fence of a server writes in its own folder, its temp and cache
    /// inside it, and reopens it after LU's folders are closed for writing.
    #[cfg(target_os = "macos")]
    #[test]
    fn the_profile_reopens_the_servers_folder_after_lus_folders_close() {
        let own = Path::new("/Users/u/Library/Application Support/lu-x/mcp/s1");
        let f = server_fence(Path::new("/Users/u"), own, vec![], vec![PathBuf::from("/Users/u/.ssh")], vec![PathBuf::from("/Users/u/Library/Application Support/lu-x")], false);
        assert_eq!(f.tmp, own.join("tmp"));
        assert_eq!(f.cache, own.join("cache"));
        let c = agent_sandbox::confine_in(std::process::Command::new("/bin/true"), &f, &[own.to_path_buf()]).unwrap();
        assert!(c.active);
        let args: Vec<String> = c.cmd.get_args().map(|a| a.to_string_lossy().to_string()).collect();
        let profile = &args[1];
        let close = profile.find("(deny file-write* (subpath \"/Users/u/Library/Application Support/lu-x\"))").unwrap();
        let reopen = profile.rfind("(allow file-write* (subpath \"/Users/u/Library/Application Support/lu-x/mcp/s1\"))").unwrap();
        assert!(close < reopen, "the last match wins");
        let envs: HashMap<String, String> = c.cmd.get_envs().filter_map(|(k, v)| Some((k.to_string_lossy().to_string(), v?.to_string_lossy().to_string()))).collect();
        assert_eq!(envs["npm_config_cache"], own.join("cache/npm").to_string_lossy());
        assert_eq!(envs["UV_CACHE_DIR"], own.join("cache/uv").to_string_lossy());
        assert_eq!(envs["TMPDIR"], own.join("tmp").to_string_lossy());
    }

    /// A real start in the sandbox (Seatbelt on a Mac, bwrap on Linux; the
    /// name is from the first version), through the one start function:
    /// a stand-in MCP server (tests/fixtures/mcp-fake-server.sh, JSON-RPC over
    /// stdio, no dependencies) answers the handshake, writes in its own
    /// folder and its temp folder, not beside them, does not read `~/.ssh`,
    /// and the kill takes the process and the child it started.
    ///
    /// The probes print only OPEN or BLOCKED, never a name or a content.
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    #[test]
    fn a_server_really_runs_fenced_under_seatbelt() {
        let _turn = SERIAL.lock().unwrap_or_else(|p| p.into_inner());
        if !sandbox_runs_here() {
            return;
        }
        let (_root, data, own, fence) = fake_fence("fake-1");
        let home = agent_sandbox::real(&crate::os_paths::home());

        let events: Arc<Mutex<Vec<StdioEvent>>> = Arc::new(Mutex::new(Vec::new()));
        let seen = events.clone();
        let sink: Sink = Arc::new(move |ev| seen.lock().unwrap().push(ev));
        let started = start_confined("test-page", Path::new("/bin/sh"), &[fake_script()], &HashMap::new(), &own, &fence, std::slice::from_ref(&own), sink).unwrap();

        let answer = |id: u32| -> String {
            let needle = format!("\"id\":{id},");
            let until = Instant::now() + Duration::from_secs(10);
            while Instant::now() < until {
                if let Some(line) = events.lock().unwrap().iter().find_map(|e| match e {
                    StdioEvent::Stdout { data } if data.contains(&needle) => Some(data.clone()),
                    _ => None,
                }) {
                    return line;
                }
                std::thread::sleep(Duration::from_millis(20));
            }
            panic!("no answer to request {id}: {:?}", events.lock().unwrap());
        };

        write_to(started.handle, "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"initialize\",\"params\":{}}\n").unwrap();
        assert!(answer(1).contains("\"serverInfo\""), "the handshake goes through");
        write_to(started.handle, "{\"jsonrpc\":\"2.0\",\"id\":2,\"method\":\"tools/list\"}\n").unwrap();
        assert!(answer(2).contains("\"probe\""));
        write_to(started.handle, "{\"jsonrpc\":\"2.0\",\"id\":3,\"method\":\"tools/call\",\"params\":{\"name\":\"probe\"}}\n").unwrap();
        let probe = answer(3);
        println!("fake server probe: {}", probe.trim());
        assert!(probe.contains("own=OPEN"), "its own folder is writable: {probe}");
        assert!(probe.contains("tmp=OPEN"), "its temp folder is writable: {probe}");
        assert!(probe.contains("beside=BLOCKED"), "next to its folder is closed: {probe}");
        assert!(probe.contains("data=BLOCKED"), "LU's data folder is closed: {probe}");
        assert!(!data.join("mcp/beside-probe").exists() && !data.join("data-probe").exists());
        if std::fs::read_dir(home.join(".ssh")).is_ok() {
            assert!(probe.contains("ssh=BLOCKED"), "~/.ssh is readable outside and must not be inside: {probe}");
        } else {
            println!("this machine has no readable ~/.ssh; the ssh probe proves nothing here");
        }

        let tree = below(started.pid);
        assert!(!tree.is_empty() && tree.iter().all(|p| alive(*p)), "the server's own child runs: {tree:?}");
        // On a Mac the server keeps this system's numbers: its child is the one it wrote down.
        #[cfg(target_os = "macos")]
        assert!(tree.contains(&std::fs::read_to_string(own.join("child.pid")).unwrap().trim().parse().unwrap()), "{tree:?}");
        assert!(kill(started.handle));
        assert!(wait_until(5, || !alive(started.pid as i32) && tree.iter().all(|p| !alive(*p))), "the server and its child are gone: {tree:?}");
        wait_until(3, || events.lock().unwrap().iter().any(|e| matches!(e, StdioEvent::Exit { .. })));
        assert!(events.lock().unwrap().iter().any(|e| matches!(e, StdioEvent::Exit { code: None, .. })), "the end is reported");
        assert!(!kill(started.handle), "a second kill finds nothing");
        assert!(write_to(started.handle, "x\n").is_err());
    }

    /// A reload loses every handle of the page. The next start of the live
    /// page takes the servers of the old one down, its own stay.
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    #[test]
    fn the_next_start_takes_down_what_a_reloaded_page_left() {
        let _turn = SERIAL.lock().unwrap_or_else(|p| p.into_inner());
        if !sandbox_runs_here() {
            return;
        }
        let quiet: Sink = Arc::new(|_| {});
        let (_r1, _d1, own1, fence1) = fake_fence("old-page-server");
        let old = start_confined("page-before-reload", Path::new("/bin/sh"), &[fake_script()], &HashMap::new(), &own1, &fence1, std::slice::from_ref(&own1), quiet.clone()).unwrap();
        assert!(wait_until(5, || own1.join("child.pid").exists()));
        let old_tree = below(old.pid);
        assert!(!old_tree.is_empty(), "the old server's child runs");
        let (_r2, _d2, own2, fence2) = fake_fence("new-page-server");
        let new = start_confined("page-after-reload", Path::new("/bin/sh"), &[fake_script()], &HashMap::new(), &own2, &fence2, std::slice::from_ref(&own2), quiet.clone()).unwrap();
        assert!(wait_until(5, || !alive(old.pid as i32) && old_tree.iter().all(|p| !alive(*p))), "the old page's server and its child are gone: {old_tree:?}");
        assert!(!kill(old.handle), "and out of the registry");
        let (_r3, _d3, own3, fence3) = fake_fence("second-new-page-server");
        let second = start_confined("page-after-reload", Path::new("/bin/sh"), &[fake_script()], &HashMap::new(), &own3, &fence3, std::slice::from_ref(&own3), quiet).unwrap();
        assert!(alive(new.pid as i32), "a server of the live page stays");
        assert_eq!(kill_all(), 2);
        assert!(wait_until(5, || !alive(new.pid as i32) && !alive(second.pid as i32)), "quit takes every server");
    }

    /// npx itself in the fence, with the network blocked: a package tarball
    /// on disk (`npm pack` of a package with a `lu-fake-mcp` bin, nothing
    /// from the registry) installs into the server's own `_npx` cache and
    /// answers the handshake. For the manual matrix on a Mac. A package FOLDER
    /// does not work in the fence: npm links it and then changes the mode of
    /// its bin file, which lies outside the fence. Run:
    /// LU_MCP_NPX_PKG=<dir> cargo test npx_runs_a_local_package -- --ignored --nocapture
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    #[test]
    #[ignore]
    fn npx_runs_a_local_package_fenced_and_offline() {
        let _turn = SERIAL.lock().unwrap_or_else(|p| p.into_inner());
        let pkg = std::env::var("LU_MCP_NPX_PKG").expect("LU_MCP_NPX_PKG names a package tarball");
        let (_root, _data, own, mut fence) = fake_fence("npx-local");
        fence.block_network = true;
        let path = std::env::var("PATH").unwrap();
        let npx = find_program(Path::new("npx"), Some(&path)).expect("npx on the PATH");
        let env: HashMap<String, String> = [("PATH".to_string(), path)].into_iter().collect();
        let args: Vec<String> = ["--yes", &format!("--package=file:{pkg}"), "--", "lu-fake-mcp"].iter().map(|s| s.to_string()).collect();
        let events: Arc<Mutex<Vec<StdioEvent>>> = Arc::new(Mutex::new(Vec::new()));
        let seen = events.clone();
        let sink: Sink = Arc::new(move |ev| seen.lock().unwrap().push(ev));
        let started = start_confined("npx-page", &npx, &args, &env, &own, &fence, std::slice::from_ref(&own), sink).unwrap();
        write_to(started.handle, "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"initialize\",\"params\":{}}\n").unwrap();
        let ok = wait_until(60, || events.lock().unwrap().iter().any(|e| matches!(e, StdioEvent::Stdout { data } if data.contains("lu-fake-npx"))));
        for e in events.lock().unwrap().iter() {
            println!("{e:?}");
        }
        assert!(ok, "npx started the package in the fence");
        assert!(own.join("cache/npm/_npx").is_dir(), "npx installed into the server's own cache");
        assert!(kill(started.handle));
    }
}
