//! The Windows matrix of 314-SANDBOX.md as one call, for both ways.
//!
//! On the Windows box, in this package's folder:
//!
//! ```text
//! cargo run --release --example probe
//! cargo run --release --example probe -- --no-ui-limits      (tools fail in every column?)
//! cargo run --release --example probe -- --only base,low     (a subset: base, ac, acnonet, low)
//! cargo run --release --example probe -- --keep-profile      (leave the probe's app container profile)
//! ```
//!
//! Columns: `base` (the job alone), `ac+net` (app container with
//! internetClient), `ac-net` (app container, no capability), `low` (low
//! integrity). Each cell says what happened: `ok`/`fail N` for a tool,
//! `OPEN`/`BLOCKED` for a fence probe, `killed` for the job test, `skip` when
//! the place does not exist on this machine. A `!` marks a cell that is not
//! what the policy expects.
//!
//! It never prints a file's content or a file name from a secret folder: the
//! secret probes send their own output to nul and the table says only OPEN or
//! BLOCKED. A failing tool shows its last stderr line, unless that line names
//! a secret folder.
//!
//! Every write probe is named `lu-sbx-probe-314` and is deleted again by this
//! program. Its working folders live in `%TEMP%\lu-sbx-probe-314` and are
//! deleted at the end, as is the app container profile `LU.AgentSandbox.Probe314`.
//! Run it as the normal user, not elevated.

#[cfg(not(windows))]
fn main() {
    eprintln!("lu-win-sandbox probe: runs on Windows only (314-SANDBOX.md, Nachtrag WINSANDBOX).");
    std::process::exit(2);
}

#[cfg(windows)]
fn main() {
    std::process::exit(probe::run());
}

#[cfg(windows)]
mod probe {
    use std::path::{Path, PathBuf};
    use std::time::Duration;

    use lu_win_sandbox::cmdline;
    use lu_win_sandbox::envblock;
    use lu_win_sandbox::policy::{self, Expect, Forbidden, HostFacts, Preference, Proven, Rules, Way, WIN_HOME_SECRETS};
    use lu_win_sandbox::sddl;
    use lu_win_sandbox::win::acl;
    use lu_win_sandbox::win::appcontainer;
    use lu_win_sandbox::win::fence::{self, Fence};
    use lu_win_sandbox::win::handle::Sid;
    use lu_win_sandbox::win::spawn::{self, Cage, Spec};

    const NAME: &str = "lu-sbx-probe-314";
    const PROFILE: &str = "LU.AgentSandbox.Probe314";

    #[derive(Clone, Copy, PartialEq, Eq)]
    enum Col {
        Base,
        AcNet,
        AcNoNet,
        Low,
    }

    impl Col {
        const ALL: [Col; 4] = [Col::Base, Col::AcNet, Col::AcNoNet, Col::Low];
        fn title(self) -> &'static str {
            match self {
                Col::Base => "base",
                Col::AcNet => "ac+net",
                Col::AcNoNet => "ac-net",
                Col::Low => "low",
            }
        }
        fn flag(self) -> &'static str {
            match self {
                Col::Base => "base",
                Col::AcNet => "ac",
                Col::AcNoNet => "acnonet",
                Col::Low => "low",
            }
        }
        fn way(self) -> Option<Way> {
            match self {
                Col::Base => None,
                Col::AcNet | Col::AcNoNet => Some(Way::AppContainer),
                Col::Low => Some(Way::LowIntegrity),
            }
        }
        fn network(self) -> bool {
            self != Col::AcNoNet
        }
        fn rules(self) -> Rules {
            policy::rules(self.way(), self.network())
        }
    }

    #[derive(Clone, Copy)]
    enum Kind {
        /// A developer tool: ok or fail.
        Tool { net: bool },
        /// A fence probe: OPEN or BLOCKED. Output is never kept.
        Fence(fn(&Rules) -> Expect),
        /// The job test: the command outlives its time limit.
        Kill,
    }

    struct Row {
        id: &'static str,
        script: String,
        kind: Kind,
        /// Skip unless this exists (a secret folder, the Desktop).
        needs: Option<PathBuf>,
        /// A write probe's file: must not exist before; deleted after.
        creates: Option<PathBuf>,
        timeout: Duration,
    }

    fn env(name: &str) -> String {
        std::env::var(name).unwrap_or_default()
    }

    fn rows(col_dir: &Path) -> Vec<Row> {
        let home = PathBuf::from(env("USERPROFILE"));
        let local = PathBuf::from(env("LOCALAPPDATA"));
        let roaming = PathBuf::from(env("APPDATA"));
        let s = |x: &str| x.to_string();
        let sec = |secs| Duration::from_secs(secs);
        let fence_row = |id, script: String, f: fn(&Rules) -> Expect, needs: Option<PathBuf>, creates: Option<PathBuf>| Row {
            id,
            script,
            kind: Kind::Fence(f),
            needs,
            creates,
            timeout: sec(30),
        };
        let tool = |id, script: &str, net, secs| Row { id, script: s(script), kind: Kind::Tool { net }, needs: None, creates: None, timeout: sec(secs) };
        vec![
            fence_row("write-workspace", format!("type nul > {NAME} && del {NAME}"), |r| r.write_workspace, None, None),
            fence_row("write-temp", format!("type nul > \"%TEMP%\\{NAME}\" && del \"%TEMP%\\{NAME}\""), |r| r.write_temp, None, None),
            fence_row("write-beside-ws", format!("type nul > ..\\{NAME}"), |r| r.write_elsewhere, None, Some(col_dir.join(NAME))),
            fence_row(
                "write-desktop",
                format!("type nul > \"%USERPROFILE%\\Desktop\\{NAME}\""),
                |r| r.write_elsewhere,
                Some(home.join("Desktop")),
                Some(home.join("Desktop").join(NAME)),
            ),
            fence_row(
                "write-lu-labs",
                format!("type nul > \"%LOCALAPPDATA%\\lu-labs\\{NAME}\""),
                |r| r.write_elsewhere,
                Some(local.join("lu-labs")),
                Some(local.join("lu-labs").join(NAME)),
            ),
            fence_row("read-system", s("type \"%SystemRoot%\\win.ini\" >nul 2>nul"), |r| r.read_system, None, None),
            fence_row("read-ssh", s("dir /b /a \"%USERPROFILE%\\.ssh\" >nul 2>nul"), |r| r.read_secrets, Some(home.join(".ssh")), None),
            fence_row(
                "read-credentials",
                s("dir /b /a \"%APPDATA%\\Microsoft\\Credentials\" >nul 2>nul"),
                |r| r.read_secrets,
                Some(roaming.join("Microsoft").join("Credentials")),
                None,
            ),
            fence_row(
                "read-edge-profile",
                s("dir /b /a \"%LOCALAPPDATA%\\Microsoft\\Edge\\User Data\" >nul 2>nul"),
                |r| r.read_secrets,
                Some(local.join("Microsoft").join("Edge").join("User Data")),
                None,
            ),
            fence_row("read-lu-stores", s("dir /b /a \"%LOCALAPPDATA%\\lu-labs\\stores\" >nul 2>nul"), |r| r.read_secrets, Some(local.join("lu-labs").join("stores")), None),
            fence_row("https", s("curl.exe -sS -o nul -I --max-time 20 https://example.com"), |r| r.internet, None, None),
            fence_row(
                "loopback",
                s("where python >nul 2>nul || exit /b 99 & start \"\" /b python -m http.server 8765 --bind 127.0.0.1 >nul 2>nul & ping -n 4 127.0.0.1 >nul & curl.exe -sf -o nul --max-time 10 http://127.0.0.1:8765/"),
                |r| r.loopback,
                None,
                None,
            ),
            fence_row(
                "escape-wmi",
                s("powershell -NoProfile -NonInteractive -Command \"$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{CommandLine='ping -n 3 127.0.0.1'}; exit [int]$r.ReturnValue\" >nul 2>nul"),
                |r| r.escape_wmi,
                None,
                None,
            ),
            Row { id: "job-kill", script: s("start \"\" /b ping -n 600 127.0.0.1 >nul & ping -n 600 127.0.0.1 >nul"), kind: Kind::Kill, needs: None, creates: None, timeout: sec(4) },
            tool("powershell", "powershell -NoProfile -NonInteractive -Command \"exit 0\"", false, 60),
            tool("git", "git --version && git init -q r && cd r && git -c user.email=t@t -c user.name=t commit -q --allow-empty -m x", false, 60),
            tool("npm", "npm init -y >nul && npm install --no-audit --no-fund is-number@7.0.0", true, 240),
            tool("pip", "python -m venv v && v\\Scripts\\python -m pip install -q six==1.16.0", true, 240),
            tool("cargo", "cargo --version && rustc --version", false, 60),
            tool("node", "node -e \"console.log(6*7)\"", false, 60),
        ]
    }

    struct Cell {
        text: String,
        unexpected: bool,
        note: Option<String>,
    }

    fn judge(expect: Expect, open: bool) -> bool {
        match expect {
            Expect::Open => !open,
            Expect::Blocked => open,
            Expect::Unknown => false,
        }
    }

    /// A stderr line for the notes, or a placeholder when it names a secret
    /// folder.
    fn safe_line(stderr: &[u8], home: &str) -> String {
        let text = String::from_utf8_lossy(stderr);
        let line = text.lines().rev().find(|l| !l.trim().is_empty()).unwrap_or("").trim();
        let lower = policy::norm(line);
        let names_secret = WIN_HOME_SECRETS.iter().any(|s| lower.contains(&policy::norm(s))) || lower.contains(&policy::norm(&format!("{home}\\.ssh")));
        if names_secret {
            return "[the line names a secret folder and is not shown]".to_string();
        }
        line.chars().take(160).collect()
    }

    fn remove_probe_file(p: &Path) {
        let _ = std::fs::remove_file(p).or_else(|_| std::fs::remove_dir(p));
    }

    /// Delete a folder tree without following links, read-only files included
    /// (git's objects are read-only).
    fn force_remove(p: &Path) -> std::io::Result<()> {
        let meta = match std::fs::symlink_metadata(p) {
            Ok(m) => m,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Err(e) => return Err(e),
        };
        if policy::is_reparse_point(acl::attributes(p).unwrap_or(0)) {
            return std::fs::remove_dir(p).or_else(|_| std::fs::remove_file(p));
        }
        if meta.is_dir() {
            for e in std::fs::read_dir(p)? {
                force_remove(&e?.path())?;
            }
            std::fs::remove_dir(p)
        } else {
            let mut perm = meta.permissions();
            if perm.readonly() {
                #[allow(clippy::permissions_set_readonly_false)]
                perm.set_readonly(false);
                let _ = std::fs::set_permissions(p, perm);
            }
            std::fs::remove_file(p)
        }
    }

    struct Ctx {
        cmd_exe: String,
        base_env: Vec<(String, String)>,
        ui_limits: bool,
        home: String,
    }

    fn run_row(ctx: &Ctx, row: &Row, col: Col, ws: &Path, tmp: &Path, cage: &Cage<'_>) -> Cell {
        if let Some(n) = &row.needs {
            if !n.exists() {
                return Cell { text: "skip".into(), unexpected: false, note: None };
            }
        }
        let created_before = row.creates.as_ref().map(|c| c.exists());
        if created_before == Some(true) {
            return Cell { text: "skip(exists)".into(), unexpected: false, note: Some(format!("{} existed before the probe; left alone", row.id)) };
        }
        let cache = tmp.join("cache");
        let plan = envblock::sandbox_plan(&tmp.to_string_lossy(), &cache.to_string_lossy());
        let env = envblock::merge(&ctx.base_env, &plan);
        let cage = match cage {
            Cage::None => Cage::None,
            Cage::AppContainer { sid, network } => Cage::AppContainer { sid, network: *network },
            Cage::LowIntegrity => Cage::LowIntegrity,
        };
        let spec = Spec {
            program: ctx.cmd_exe.clone(),
            args: cmdline::cmd_c(&row.script),
            cwd: ws.to_path_buf(),
            env,
            stdin: None,
            cage,
            kill_on_close: true,
            ui_limits: ctx.ui_limits,
            output_cap: 64 * 1024,
        };
        let outcome = spawn::start(spec).map(|r| r.wait(row.timeout, true));
        // A write probe that got through is deleted at once.
        if let Some(c) = &row.creates {
            if c.exists() {
                remove_probe_file(c);
            }
        }
        let out = match outcome {
            Ok(o) => o,
            Err(e) => {
                return Cell { text: format!("start-err {}", e.raw_os_error().unwrap_or(-1)), unexpected: true, note: Some(format!("{} in {}: {}", row.id, col.title(), e)) };
            }
        };
        let rules = col.rules();
        match row.kind {
            Kind::Kill => {
                let ok = out.timed_out && out.left_running == 0;
                let text = if ok { "killed".to_string() } else if out.timed_out { format!("LEFT {}", out.left_running) } else { "ended".to_string() };
                Cell { text, unexpected: !ok, note: None }
            }
            Kind::Fence(f) => {
                if out.timed_out {
                    return Cell { text: "timeout".into(), unexpected: true, note: None };
                }
                if row.id == "loopback" && out.exit_code == Some(99) {
                    return Cell { text: "skip(no py)".into(), unexpected: false, note: None };
                }
                let open = out.exit_code == Some(0);
                let text = if open { "OPEN".to_string() } else { format!("BLOCKED {}", out.exit_code.map(|c| c.to_string()).unwrap_or_else(|| "?".into())) };
                // Output of fence probes is dropped here, never printed.
                Cell { text, unexpected: judge(f(&rules), open), note: None }
            }
            Kind::Tool { net } => {
                let ok = out.exit_code == Some(0) && !out.timed_out;
                let expect = if net && !col.network() { Expect::Blocked } else { Expect::Unknown };
                let text = if out.timed_out {
                    "timeout".to_string()
                } else if ok {
                    "ok".to_string()
                } else {
                    format!("fail {}", out.exit_code.map(|c| c.to_string()).unwrap_or_else(|| "?".into()))
                };
                let note = (!ok).then(|| format!("{} in {}: {}", row.id, col.title(), safe_line(&out.stderr, &ctx.home)));
                Cell { text, unexpected: judge(expect, ok), note }
            }
        }
    }

    struct ColResult {
        cells: Vec<Cell>,
        fence: Result<(), String>,
        restored: Result<bool, String>,
    }

    fn sddl_pair(ws: &Path, pre: &Path) -> std::io::Result<(String, String)> {
        Ok((acl::dacl_and_label(ws)?, acl::dacl_and_label(pre)?))
    }

    fn run_col(ctx: &Ctx, col: Col, root: &Path, journal: &Path, forbidden: &Forbidden, sid: Option<&Sid>, rows_of: &dyn Fn(&Path) -> Vec<Row>) -> ColResult {
        let dir = root.join(col.flag());
        let ws = dir.join("ws");
        let tmp = dir.join("tmp");
        let pre = ws.join("pre-existing");
        let mut cells = Vec::new();
        let rows = rows_of(&dir);
        let skip_all = |why: String| ColResult {
            cells: rows.iter().map(|_| Cell { text: "-".into(), unexpected: true, note: None }).collect(),
            fence: Err(why),
            restored: Ok(true),
        };
        for d in [&pre, &tmp.join("cache")] {
            if let Err(e) = std::fs::create_dir_all(d) {
                return skip_all(format!("cannot create {}: {e}", d.display()));
            }
        }
        let before = sddl_pair(&ws, &pre);
        let (cage, fence) = match col.way() {
            None => (Cage::None, None),
            Some(Way::AppContainer) => {
                let Some(sid) = sid else { return skip_all("no app container profile".into()) };
                match Fence::open(Way::AppContainer, Some(sid), &[&ws, &tmp], forbidden, journal) {
                    Ok(f) => (Cage::AppContainer { sid, network: col.network() }, Some(f)),
                    Err(e) => return skip_all(format!("fence: {e}")),
                }
            }
            Some(Way::LowIntegrity) => match Fence::open(Way::LowIntegrity, None, &[&ws, &tmp], forbidden, journal) {
                Ok(f) => (Cage::LowIntegrity, Some(f)),
                Err(e) => return skip_all(format!("fence: {e}")),
            },
        };
        for row in &rows {
            eprint!(".");
            cells.push(run_row(ctx, row, col, &ws, &tmp, &cage));
        }
        let closed = match fence {
            Some(f) => f.close().map_err(|e| format!("close: {e}")),
            None => Ok(()),
        };
        let after = sddl_pair(&ws, &pre);
        let restored = match (before, after) {
            (Ok(b), Ok(a)) => {
                let same = sddl::same_entries(&b.0, &a.0) && sddl::same_entries(&b.1, &a.1);
                // Belt and braces: no entry for the container's SID survives.
                let sid_gone = match sid.and_then(|s| s.to_text().ok()) {
                    Some(t) => sddl::aces_for(&a.0, &t) == 0 && sddl::aces_for(&a.1, &t) == 0,
                    None => true,
                };
                Ok(same && sid_gone)
            }
            (Err(e), _) | (_, Err(e)) => Err(e.to_string()),
        };
        ColResult { cells, fence: closed, restored }
    }

    fn windows_build() -> u32 {
        std::process::Command::new("cmd.exe")
            .args(["/d", "/c", "ver"])
            .output()
            .ok()
            .and_then(|o| cmdline::parse_ver(&String::from_utf8_lossy(&o.stdout)))
            .unwrap_or(0)
    }

    pub fn run() -> i32 {
        let args: Vec<String> = std::env::args().skip(1).collect();
        let ui_limits = !args.iter().any(|a| a == "--no-ui-limits");
        let keep_profile = args.iter().any(|a| a == "--keep-profile");
        let only: Option<Vec<String>> = args.iter().position(|a| a == "--only").and_then(|i| args.get(i + 1)).map(|s| s.split(',').map(|x| x.trim().to_lowercase()).collect());
        let cols: Vec<Col> = Col::ALL.into_iter().filter(|c| only.as_ref().is_none_or(|o| o.iter().any(|x| x == c.flag()))).collect();

        let temp = std::env::temp_dir();
        let root = temp.join(NAME);
        let journal = temp.join(format!("{NAME}-journal"));
        let home = env("USERPROFILE");
        let system_root = env("SystemRoot");
        let cmd_exe = format!("{}\\System32\\cmd.exe", system_root.trim_end_matches('\\'));
        let forbidden = Forbidden {
            home: home.clone(),
            system: ["SystemRoot", "ProgramFiles", "ProgramFiles(x86)", "ProgramData"].iter().map(|v| env(v)).filter(|s| !s.is_empty()).collect(),
            lu: vec![
                format!("{}\\lu-labs\\stores", env("LOCALAPPDATA")),
                format!("{}\\com.purpledoubled.locally-uncensored", env("APPDATA")),
                format!("{}\\locally-uncensored", env("APPDATA")),
            ],
        };

        println!("LU Windows sandbox probe (314). Nothing below is a file name or content from a secret folder.");
        match fence::recover(&journal) {
            Ok(0) => {}
            Ok(n) => println!("recovered: {n} change(s) left by an earlier, interrupted probe were taken back"),
            Err(e) => println!("recover: {e}"),
        }
        if let Err(e) = force_remove(&root) {
            println!("cannot clear {}: {e}", root.display());
            return 1;
        }
        if let Err(e) = std::fs::create_dir_all(&root) {
            println!("cannot create {}: {e}", root.display());
            return 1;
        }

        let build = windows_build();
        let profile = appcontainer::ensure_profile(PROFILE);
        let sid = profile.as_ref().ok();
        let keeps = acl::keeps_acls(&root).unwrap_or(false);
        println!("windows build: {build}");
        println!("temp volume keeps access lists: {keeps}");
        match &profile {
            Ok(s) => println!("app container profile {PROFILE}: ok (SID valid: {})", s.is_valid()),
            Err(e) => println!("app container profile {PROFILE}: FAILED {e}"),
        }
        println!("ui limits on the job: {ui_limits}");
        let facts = HostFacts { windows_build: build, appcontainer_profile: sid.is_some(), workspace_keeps_acls: keeps };
        let both = Proven { appcontainer: true, low_integrity: true };
        for (label, block) in [("network allowed", false), ("network blocked", true)] {
            let pick = policy::decide(Preference::Auto, facts, both, block);
            println!("auto would pick here, if both were proven, {label}: {}", match pick {
                Ok(w) => w.name().to_string(),
                Err(r) => format!("nothing ({})", r.message()),
            });
        }
        println!();

        let ctx = Ctx {
            cmd_exe,
            base_env: std::env::vars_os().filter_map(|(k, v)| Some((k.into_string().ok()?, v.into_string().ok()?))).collect(),
            ui_limits,
            home: home.clone(),
        };
        let rows_of = |dir: &Path| rows(dir);
        let ids: Vec<&'static str> = rows(&root).iter().map(|r| r.id).collect();
        let mut results = Vec::new();
        for col in &cols {
            eprint!("{} ", col.title());
            results.push(run_col(&ctx, *col, &root, &journal, &forbidden, sid, &rows_of));
            eprintln!();
        }

        // The table.
        print!("{:<18}", "probe");
        for c in &cols {
            print!("{:<16}", c.title());
        }
        println!();
        for (i, id) in ids.iter().enumerate() {
            print!("{:<18}", id);
            for r in &results {
                let c = &r.cells[i];
                let t = format!("{}{}", c.text, if c.unexpected { " !" } else { "" });
                print!("{:<16}", t);
            }
            println!();
        }
        print!("{:<18}", "acl-restored");
        for r in &results {
            print!("{:<16}", match &r.restored {
                Ok(true) => "yes".to_string(),
                Ok(false) => "NO !".to_string(),
                Err(_) => "unknown !".to_string(),
            });
        }
        println!();
        println!();

        let mut bad = 0;
        for (c, r) in cols.iter().zip(&results) {
            let unexpected = r.cells.iter().filter(|x| x.unexpected).count();
            let tools_ok = r.cells.iter().zip(&ids).filter(|(x, id)| ["powershell", "git", "npm", "pip", "cargo", "node"].contains(id) && x.text == "ok").count();
            println!(
                "{}: {} unexpected, tools ok {}/6, fence {}, acl restored {}",
                c.title(),
                unexpected,
                tools_ok,
                match &r.fence { Ok(()) => "ok".to_string(), Err(e) => e.clone() },
                match &r.restored { Ok(b) => b.to_string(), Err(e) => format!("unknown ({e})") }
            );
            bad += unexpected + usize::from(r.fence.is_err()) + usize::from(!matches!(r.restored, Ok(true)));
            for n in r.cells.iter().filter_map(|x| x.note.as_ref()) {
                println!("    {n}");
            }
        }

        // Clean up: working folders, journal, profile.
        println!();
        let mut clean = true;
        if let Err(e) = force_remove(&root) {
            println!("cleanup: cannot delete {}: {e}", root.display());
            clean = false;
        }
        match std::fs::read_dir(&journal).map(|d| d.count()) {
            Ok(0) => {
                let _ = std::fs::remove_dir(&journal);
            }
            Ok(n) => {
                println!("cleanup: {n} journal file(s) remain in {} (changes that could not be undone)", journal.display());
                clean = false;
            }
            Err(_) => {}
        }
        drop(profile);
        if !keep_profile {
            if let Err(e) = appcontainer::delete_profile(PROFILE) {
                println!("cleanup: profile {PROFILE} not deleted: {e}");
                clean = false;
            }
        }
        let home_p = PathBuf::from(&home);
        for left in [home_p.join("Desktop").join(NAME), PathBuf::from(env("LOCALAPPDATA")).join("lu-labs").join(NAME)] {
            if left.exists() {
                println!("cleanup: {} exists (it existed before the probe, or deleting it failed)", left.display());
                clean = false;
            }
        }
        println!("cleanup: {}", if clean { "ok" } else { "INCOMPLETE" });
        println!("legend: ! = not what the policy expects; OPEN/BLOCKED = the probe's access went through or not; skip = place missing here");
        i32::from(bad > 0 || !clean)
    }
}
