//! The command line `CreateProcessW` gets, and the program it starts.
//!
//! Windows hands a child ONE string; the child's C runtime splits it again.
//! [`quote_arg`] writes an argument so that the Microsoft C runtime (and Rust,
//! Python, Node, Git for Windows, which follow the same rules) reads back
//! exactly that argument.
//!
//! cmd.exe does NOT follow these rules: it reads `&`, `|`, `<`, `>`, `^` and
//! `%` in its own way, inside quotes too. That is why a batch file is never
//! started as a program here ([`ProgramError::Batch`], the "BatBadBut" class of
//! bugs), and why a cmd line goes in as one raw argument through [`cmd_c`],
//! where the caller states that it is a cmd script.

/// One argument on the command line.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Arg {
    /// Quoted by the C runtime rules.
    Plain(String),
    /// Appended as is, after a space. For the script after `cmd /c`.
    Raw(String),
}

impl Arg {
    pub fn plain(s: impl Into<String>) -> Self {
        Arg::Plain(s.into())
    }
}

/// The limit of `lpCommandLine`, terminator included.
pub const MAX_COMMAND_LINE: usize = 32_767;

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum LineError {
    /// A NUL ends the string early on the Windows side.
    Nul,
    /// The program name cannot be quoted: it contains a quote.
    QuoteInProgram,
    /// Longer than [`MAX_COMMAND_LINE`] UTF-16 units with the terminator.
    TooLong(usize),
}

impl std::fmt::Display for LineError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            LineError::Nul => write!(f, "the command line contains a NUL character"),
            LineError::QuoteInProgram => write!(f, "the program path contains a quote"),
            LineError::TooLong(n) => write!(f, "the command line is {n} characters long; Windows takes at most {}", MAX_COMMAND_LINE - 1),
        }
    }
}

impl std::error::Error for LineError {}

/// Append `arg` to `out` the way the C runtime reads it back.
///
/// No quotes when nothing needs them. Inside quotes, backslashes are literal
/// unless a quote follows: then each one is doubled and the quote is escaped.
/// Backslashes before the closing quote are doubled as well.
pub fn quote_arg(arg: &str, out: &mut String) {
    let needs = arg.is_empty() || arg.chars().any(|c| matches!(c, ' ' | '\t' | '\n' | '\u{0b}' | '"'));
    if !needs {
        out.push_str(arg);
        return;
    }
    out.push('"');
    let mut backslashes = 0usize;
    for c in arg.chars() {
        match c {
            '\\' => backslashes += 1,
            '"' => {
                out.extend(std::iter::repeat_n('\\', backslashes * 2 + 1));
                out.push('"');
                backslashes = 0;
            }
            other => {
                out.extend(std::iter::repeat_n('\\', backslashes));
                out.push(other);
                backslashes = 0;
            }
        }
    }
    out.extend(std::iter::repeat_n('\\', backslashes * 2));
    out.push('"');
}

/// The whole command line: the program in quotes, then the arguments.
///
/// The program is always quoted. For argv\[0\] the C runtime takes everything
/// up to the next quote, backslashes included, so a quote inside it cannot be
/// written at all.
pub fn command_line(program: &str, args: &[Arg]) -> Result<String, LineError> {
    if program.contains('"') {
        return Err(LineError::QuoteInProgram);
    }
    let mut out = String::with_capacity(program.len() + 2 + args.len() * 8);
    out.push('"');
    out.push_str(program);
    out.push('"');
    for a in args {
        out.push(' ');
        match a {
            Arg::Plain(s) => quote_arg(s, &mut out),
            Arg::Raw(s) => out.push_str(s),
        }
    }
    if out.contains('\0') {
        return Err(LineError::Nul);
    }
    let units = out.encode_utf16().count() + 1;
    if units > MAX_COMMAND_LINE {
        return Err(LineError::TooLong(units));
    }
    Ok(out)
}

/// The arguments for `cmd.exe` to run `script` as a cmd line: no AutoRun
/// commands from the registry (`/d`), and `/s`, which makes cmd strip exactly
/// the first and the last quote and keep everything between them as it is.
pub fn cmd_c(script: &str) -> Vec<Arg> {
    vec![Arg::plain("/d"), Arg::plain("/s"), Arg::plain("/c"), Arg::Raw(format!("\"{script}\""))]
}

/// What [`resolve_program`] found.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ProgramError {
    /// Not on the PATH, not at the given place.
    NotFound,
    /// A .bat or .cmd file. It would run through cmd.exe with cmd's parsing of
    /// the arguments; the caller must say `cmd.exe /d /s /c` itself.
    Batch(String),
    /// A relative path with a folder in it (`tools\x.exe`): it would depend on
    /// the folder LU runs in.
    Relative,
}

impl std::fmt::Display for ProgramError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            ProgramError::NotFound => write!(f, "program not found"),
            ProgramError::Batch(p) => write!(f, "{p} is a batch file; run it through cmd.exe /d /s /c"),
            ProgramError::Relative => write!(f, "a relative program path is not allowed"),
        }
    }
}

impl std::error::Error for ProgramError {}

fn has_extension(name: &str) -> bool {
    let file = name.rsplit(['\\', '/']).next().unwrap_or(name);
    file.rfind('.').is_some_and(|i| i > 0 && i + 1 < file.len())
}

fn is_batch(path: &str) -> bool {
    let l = path.to_ascii_lowercase();
    l.ends_with(".bat") || l.ends_with(".cmd")
}

fn is_absolute(p: &str) -> bool {
    let b = p.as_bytes();
    (b.len() >= 3 && b[0].is_ascii_alphabetic() && b[1] == b':' && (b[2] == b'\\' || b[2] == b'/'))
        || p.starts_with("\\\\")
}

/// The full path of `name`, found the way LU wants it found.
///
/// Unlike `CreateProcessW` with no application name, this never looks in the
/// current folder first (a `git.exe` planted in the workspace would win
/// there), and it takes only `.exe` and `.com`: a batch file is refused with
/// [`ProgramError::Batch`]. `is_file` is asked for every candidate, which
/// keeps this testable without a disk.
pub fn resolve_program(name: &str, path_var: &str, is_file: &dyn Fn(&str) -> bool) -> Result<String, ProgramError> {
    const EXTS: [&str; 4] = [".com", ".exe", ".bat", ".cmd"];
    let check = |cand: String| -> Option<Result<String, ProgramError>> {
        if !is_file(&cand) {
            return None;
        }
        if is_batch(&cand) {
            Some(Err(ProgramError::Batch(cand)))
        } else {
            Some(Ok(cand))
        }
    };
    let try_exts = |base: &str| -> Option<Result<String, ProgramError>> {
        if has_extension(base) {
            return check(base.to_string());
        }
        EXTS.iter().find_map(|e| check(format!("{base}{e}")))
    };
    if name.contains(['\\', '/']) || name.contains(':') {
        if !is_absolute(name) {
            return Err(ProgramError::Relative);
        }
        return try_exts(name).unwrap_or(Err(ProgramError::NotFound));
    }
    for dir in path_var.split(';') {
        let dir = dir.trim().trim_matches('"');
        if dir.is_empty() || !is_absolute(dir) {
            // An empty or relative PATH entry means the current folder.
            continue;
        }
        let base = format!("{}\\{}", dir.trim_end_matches(['\\', '/']), name);
        if let Some(r) = try_exts(&base) {
            return r;
        }
    }
    Err(ProgramError::NotFound)
}

/// The build number in what `cmd /c ver` prints:
/// `Microsoft Windows [Version 10.0.22631.4460]` gives 22631.
pub fn parse_ver(text: &str) -> Option<u32> {
    let start = text.find("Version ")? + "Version ".len();
    let rest = &text[start..];
    let end = rest.find(']').unwrap_or(rest.len());
    rest[..end].trim().split('.').nth(2)?.parse().ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn q(s: &str) -> String {
        let mut o = String::new();
        quote_arg(s, &mut o);
        o
    }

    /// The C runtime's reading of a command line (the documented rules for
    /// the arguments after argv[0]), to check the writer against.
    fn crt_split(line: &str) -> Vec<String> {
        let mut out = Vec::new();
        let chars: Vec<char> = line.chars().collect();
        let mut i = 0;
        while i < chars.len() {
            while i < chars.len() && (chars[i] == ' ' || chars[i] == '\t') {
                i += 1;
            }
            if i >= chars.len() {
                break;
            }
            let mut arg = String::new();
            let mut in_quotes = false;
            while i < chars.len() {
                let c = chars[i];
                if c == '\\' {
                    let mut n = 0;
                    while i < chars.len() && chars[i] == '\\' {
                        n += 1;
                        i += 1;
                    }
                    if i < chars.len() && chars[i] == '"' {
                        arg.extend(std::iter::repeat_n('\\', n / 2));
                        if n % 2 == 1 {
                            arg.push('"');
                            i += 1;
                        }
                    } else {
                        arg.extend(std::iter::repeat_n('\\', n));
                    }
                    continue;
                }
                if c == '"' {
                    if in_quotes && i + 1 < chars.len() && chars[i + 1] == '"' {
                        arg.push('"');
                        i += 2;
                        continue;
                    }
                    in_quotes = !in_quotes;
                    i += 1;
                    continue;
                }
                if !in_quotes && (c == ' ' || c == '\t') {
                    break;
                }
                arg.push(c);
                i += 1;
            }
            out.push(arg);
        }
        out
    }

    #[test]
    fn plain_words_stay_unquoted() {
        assert_eq!(q("install"), "install");
        assert_eq!(q(r"C:\dir\file.txt"), r"C:\dir\file.txt");
        assert_eq!(q(r"a\\b\"), r"a\\b\");
    }

    #[test]
    fn spaces_quotes_and_backslashes_are_written_as_the_crt_reads_them() {
        assert_eq!(q(""), "\"\"");
        assert_eq!(q("a b"), "\"a b\"");
        assert_eq!(q(r#"say "hi""#), r#""say \"hi\"""#);
        assert_eq!(q(r"C:\Program Files\"), r#""C:\Program Files\\""#);
        assert_eq!(q(r#"a\"b c"#), r#""a\\\"b c""#);
    }

    #[test]
    fn every_tricky_argument_survives_the_round_trip() {
        let cases = [
            "", " ", "a", "a b", "\"", "\\", "\\\\", "a\\", "a\\\\", "a\\\"", "\"a b\"", "x\ty", "x\ny",
            r"C:\Program Files\Git\", r#"--message="it's \"done\"""#, "& calc.exe", "%PATH%", "ü ß 中",
        ];
        let args: Vec<Arg> = cases.iter().map(|s| Arg::plain(*s)).collect();
        let line = command_line(r"C:\Windows\System32\where.exe", &args).unwrap();
        let rest = line.strip_prefix(r#""C:\Windows\System32\where.exe" "#).unwrap();
        assert_eq!(crt_split(rest), cases.to_vec(), "{line}");
    }

    #[test]
    fn the_program_is_always_quoted_and_may_not_hold_a_quote() {
        assert_eq!(command_line(r"C:\Program Files\Git\cmd\git.exe", &[Arg::plain("--version")]).unwrap(), r#""C:\Program Files\Git\cmd\git.exe" --version"#);
        assert_eq!(command_line("C:\\a\"b.exe", &[]), Err(LineError::QuoteInProgram));
    }

    #[test]
    fn a_nul_or_an_overlong_line_is_refused() {
        assert_eq!(command_line(r"C:\x.exe", &[Arg::plain("a\0b")]), Err(LineError::Nul));
        assert_eq!(command_line(r"C:\x.exe", &[Arg::Raw("a\0b".into())]), Err(LineError::Nul));
        let long = "x".repeat(MAX_COMMAND_LINE);
        assert!(matches!(command_line(r"C:\x.exe", &[Arg::plain(long)]), Err(LineError::TooLong(_))));
        let fits = "x".repeat(MAX_COMMAND_LINE - 1 - r#""C:\x.exe" "#.len());
        assert!(command_line(r"C:\x.exe", &[Arg::plain(fits)]).is_ok());
    }

    #[test]
    fn cmd_c_hands_the_script_over_in_one_pair_of_quotes() {
        let line = command_line(r"C:\Windows\System32\cmd.exe", &cmd_c(r#"git init "my repo" & echo %CD%"#)).unwrap();
        assert_eq!(line, r#""C:\Windows\System32\cmd.exe" /d /s /c "git init "my repo" & echo %CD%""#);
    }

    #[test]
    fn programs_are_found_on_the_path_never_in_the_current_folder() {
        let files = [r"C:\Program Files\Git\cmd\git.exe", r"C:\tools\npm.cmd", r"C:\Windows\System32\cmd.exe", r"C:\ws\git.exe"];
        let is_file = |p: &str| files.iter().any(|f| f.eq_ignore_ascii_case(p));
        let path = r#"C:\Windows\System32;"C:\Program Files\Git\cmd";;.;C:\tools\"#;
        assert_eq!(resolve_program("git", path, &is_file), Ok(r"C:\Program Files\Git\cmd\git.exe".into()));
        assert_eq!(resolve_program("cmd.exe", path, &is_file), Ok(r"C:\Windows\System32\cmd.exe".into()));
        assert_eq!(resolve_program("npm", path, &is_file), Err(ProgramError::Batch(r"C:\tools\npm.cmd".into())));
        assert_eq!(resolve_program("nothere", path, &is_file), Err(ProgramError::NotFound));
        assert_eq!(resolve_program(r"C:\ws\git", "", &is_file), Ok(r"C:\ws\git.exe".into()));
        assert_eq!(resolve_program(r"tools\git.exe", path, &is_file), Err(ProgramError::Relative));
        assert_eq!(resolve_program(r".\git.exe", path, &is_file), Err(ProgramError::Relative));
    }

    #[test]
    fn the_build_number_comes_out_of_ver() {
        assert_eq!(parse_ver("\r\nMicrosoft Windows [Version 10.0.22631.4460]\r\n"), Some(22631));
        assert_eq!(parse_ver("Microsoft Windows [Version 10.0.19045.5131]"), Some(19045));
        assert_eq!(parse_ver("garbage"), None);
    }
}
