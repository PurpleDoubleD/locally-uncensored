//! The last frame of a clip, read by ffmpeg, for Extend in Create (issue #286).
//!
//! The window takes that frame itself where it can play the clip: a video
//! element, a seek, a canvas (src/lib/video-frames.ts). On Linux the window is
//! WebKitGTK, which plays video through GStreamer. The AppImage brings its own
//! GStreamer, built without an H.264 decoder, and a system without gst-libav
//! has none either: an MP4 does not even load there, and Extend said "could
//! not read the video". The window then hands the clip here
//! (src/lib/clip-last-frame.ts).
//!
//! The ffmpeg is looked for like the one for the phone's gallery previews
//! (video_thumb.rs): the PATH, the engine venvs, ComfyUI's Python. Nothing is
//! downloaded. Where no ffmpeg reads the clip, ComfyUI's own PyAV is asked
//! (video_clip_av.rs, A191): on Windows the window decodes the sound of an
//! HEVC clip but not its picture, and an ffmpeg is rarely there. The clip is written into a temporary folder of its own, its
//! container is told from its first bytes (only MP4/MOV and Matroska/WebM),
//! and ffmpeg reads only that local file.
//!
//! `video_frames` does the same for the other places that take still frames
//! out of a clip through a video element (issue #286, the rest): the 3D tab's
//! "From video", "Use frames for a character" and the first frame of a clip
//! for Swap Character and Scene (src/lib/clip-frames.ts). It answers frames
//! spread evenly over the clip or the one frame at a moment.
//!
//! `video_probe` answers how long a clip is and its size, for the places that
//! read only that through a video element: Scene and the length of a Swap or
//! Motion clip (src/lib/clip-frames.ts clipFacts).

use crate::commands::video_clip_av::{self, Ask};
use crate::commands::video_thumb::ffmpeg_candidates;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

/// Decoding the end of a clip takes a moment; a clip without a known length
/// (recorded in a browser) is decoded from the start, so some room.
const FRAME_TIMEOUT: Duration = Duration::from_secs(60);
/// All frames of one `video_frames` call together: up to 32 seeks into a
/// long clip.
const FRAMES_TIMEOUT: Duration = Duration::from_secs(180);
/// Reading length and size needs only the head of a clip.
const PROBE_TIMEOUT: Duration = Duration::from_secs(30);
/// Largest PNG read back (an 8K frame is well below).
const MAX_PNG_BYTES: u64 = 256 * 1024 * 1024;
const PNG_MAGIC: [u8; 8] = [0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];

pub(crate) const NOT_A_CLIP: &str = "this file is not an MP4, MOV or WebM video.";
/// Never the video's fault, so it must not read like it.
pub(crate) const NO_BYTES: &str = "LU could not hand this video from its window to the app.";
pub(crate) const NO_FFMPEG: &str =
    "LU cannot read the picture of this video on this computer. Convert it to an MP4 with H.264, or install ffmpeg, then pick it again.";
pub(crate) const UNREADABLE: &str =
    "LU could not read this video. Convert it to an MP4 with H.264 and pick it again. If that fails too, the file may be damaged.";

/// The container of a clip from its first bytes, as ffmpeg's demuxer name and
/// a file ending: an ISO media box (`ftyp`, or `moov`/`mdat`/`wide`/`free` in
/// an older QuickTime file) or the EBML header of Matroska and WebM.
pub(crate) fn container_of(head: &[u8]) -> Option<(&'static str, &'static str)> {
    if head.starts_with(&[0x1A, 0x45, 0xDF, 0xA3]) {
        return Some(("matroska", "webm"));
    }
    match head.get(4..8)? {
        b"ftyp" | b"moov" | b"mdat" | b"wide" | b"free" => Some(("mov", "mp4")),
        _ => None,
    }
}

/// The ffmpeg arguments for the last frame of `video` (demuxer `format`) as a
/// PNG at `png`, at the clip's own size. The read starts three seconds before
/// the end (`-sseof`; a clip without a known length is read from the start,
/// a shorter one from its start) and `-update 1` keeps overwriting the one
/// picture, so the last decoded frame is what stays. Only local files are
/// read (`-protocol_whitelist file`, `file:`).
pub(crate) fn last_frame_args(video: &Path, format: &str, png: &Path) -> Vec<std::ffi::OsString> {
    let mut input = std::ffi::OsString::from("file:");
    input.push(video.as_os_str());
    let mut output = std::ffi::OsString::from("file:");
    output.push(png.as_os_str());
    ["-v", "error", "-nostdin", "-y", "-protocol_whitelist", "file", "-sseof", "-3", "-f", format, "-i"]
        .iter()
        .map(std::ffi::OsString::from)
        .chain([input])
        .chain(["-an", "-sn", "-dn", "-f", "image2", "-update", "1", "-c:v", "png"].iter().map(std::ffi::OsString::from))
        .chain([output])
        .collect()
}

/// Runs `cmd` to its end; false when it failed or took longer than `limit`.
fn run_until(mut cmd: Command, limit: Duration) -> bool {
    cmd.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
    wait_until(cmd, limit)
}

/// Like `run_until`, with what ffmpeg says on stderr written to `log` (a file,
/// not a pipe, so a long report can never block it). The exit status does
/// not count: ffmpeg asked only to read a clip ends with an error for the
/// missing output, after it said how long the clip is.
fn run_logged(mut cmd: Command, log: &Path, limit: Duration) -> Option<String> {
    let file = std::fs::File::create(log).ok()?;
    cmd.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::from(file));
    wait_until(cmd, limit);
    let text = std::fs::read(log).ok()?;
    Some(String::from_utf8_lossy(&text[..text.len().min(1024 * 1024)]).into_owned())
}

pub(crate) fn wait_until(mut cmd: Command, limit: Duration) -> bool {
    let Ok(mut child) = cmd.spawn() else { return false };
    let started = Instant::now();
    loop {
        match child.try_wait() {
            Ok(Some(status)) => return status.success(),
            Ok(None) if started.elapsed() < limit => std::thread::sleep(Duration::from_millis(50)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return false;
            }
        }
    }
}

pub(crate) fn read_png(png: &Path) -> Option<Vec<u8>> {
    let meta = std::fs::metadata(png).ok()?;
    if meta.len() == 0 || meta.len() > MAX_PNG_BYTES {
        return None;
    }
    let bytes = std::fs::read(png).ok()?;
    bytes.starts_with(&PNG_MAGIC).then_some(bytes)
}

/// The last frame of `clip` as a PNG, trying each ffmpeg in turn.
pub(crate) fn last_frame_png(clip: &[u8], ffmpegs: &[PathBuf], limit: Duration) -> Result<Vec<u8>, String> {
    let (format, ending) = container_of(clip).ok_or_else(|| NOT_A_CLIP.to_string())?;
    if ffmpegs.is_empty() {
        return Err(NO_FFMPEG.to_string());
    }
    let dir = tempfile::tempdir().map_err(|e| format!("could not make a temporary folder: {}", crate::os_error::english(&e)))?;
    let video = dir.path().join(format!("clip.{ending}"));
    std::fs::write(&video, clip).map_err(|e| format!("could not write the clip to a temporary folder: {}", crate::os_error::english(&e)))?;
    let png = dir.path().join("last.png");
    for ffmpeg in ffmpegs {
        let _ = std::fs::remove_file(&png);
        let mut cmd = crate::process_util::foreign_system_command(ffmpeg);
        cmd.args(last_frame_args(&video, format, &png));
        if run_until(cmd, limit) {
            if let Some(bytes) = read_png(&png) {
                return Ok(bytes);
            }
        }
    }
    Err(UNREADABLE.to_string())
}

/// Most frames one call takes across a clip ("Use frames for a character"
/// offers up to 20).
pub(crate) const MAX_EVEN_FRAMES: usize = 32;
pub(crate) const BAD_PICK: &str = "LU asked for frames of this video in a way it does not know.";
pub(crate) const NO_LENGTH: &str = "ffmpeg could not tell how long this video is.";

/// Which frames `video_frames` takes: `even:N`, N frames spread evenly over
/// the clip (the middle of each of N equal parts, as src/lib/video-frames.ts
/// evenFrameTimes), or `at:T`, the frame at T seconds.
#[derive(Debug, Clone, Copy, PartialEq)]
pub(crate) enum FramePick {
    Even(usize),
    At(f64),
}

pub(crate) fn parse_pick(spec: &str) -> Option<FramePick> {
    let (kind, value) = spec.trim().split_once(':')?;
    match kind {
        "even" => value.parse::<usize>().ok().filter(|n| (1..=MAX_EVEN_FRAMES).contains(n)).map(FramePick::Even),
        "at" => value.parse::<f64>().ok().filter(|t| t.is_finite() && *t >= 0.0).map(FramePick::At),
        _ => None,
    }
}

/// The length of a clip in seconds from what ffmpeg reports on reading it
/// (`Duration: 00:01:02.50, start: ...`). None for `N/A`, a clip a browser
/// recorded without a length.
pub(crate) fn parse_duration(report: &str) -> Option<f64> {
    let rest = &report[report.find("Duration: ")? + "Duration: ".len()..];
    let stamp = rest.split(',').next()?.trim();
    let mut parts = stamp.split(':');
    let (h, m, s) = (parts.next()?, parts.next()?, parts.next()?);
    if parts.next().is_some() {
        return None;
    }
    let secs = h.parse::<f64>().ok()? * 3600.0 + m.parse::<f64>().ok()? * 60.0 + s.parse::<f64>().ok()?;
    (secs.is_finite() && secs > 0.0).then_some(secs)
}

/// The moments of `n` frames spread evenly over `duration` seconds.
pub(crate) fn even_times(duration: f64, n: usize) -> Vec<f64> {
    (0..n).map(|i| (i as f64 + 0.5) * duration / n as f64).collect()
}

/// A local path as ffmpeg's `file:` URL, so a name is never read as another
/// protocol.
fn file_arg(path: &Path) -> std::ffi::OsString {
    let mut arg = std::ffi::OsString::from("file:");
    arg.push(path.as_os_str());
    arg
}

/// The ffmpeg arguments that only read `video`: what it says about the clip
/// on stderr carries its length.
pub(crate) fn probe_args(video: &Path, format: &str) -> Vec<std::ffi::OsString> {
    ["-hide_banner", "-nostdin", "-protocol_whitelist", "file", "-f", format, "-i"]
        .iter()
        .map(std::ffi::OsString::from)
        .chain([file_arg(video)])
        .collect()
}

/// The ffmpeg arguments for the one frame at `at` seconds as a PNG at `png`,
/// at the clip's own size. The seek is on the input, which ffmpeg decodes up
/// to the exact moment.
pub(crate) fn frame_at_args(video: &Path, format: &str, at: f64, png: &Path) -> Vec<std::ffi::OsString> {
    ["-v", "error", "-nostdin", "-y", "-protocol_whitelist", "file", "-ss"]
        .iter()
        .map(std::ffi::OsString::from)
        .chain([std::ffi::OsString::from(format!("{at:.3}")), "-f".into(), format.into(), "-i".into(), file_arg(video)])
        .chain(["-an", "-sn", "-dn", "-frames:v", "1", "-f", "image2", "-c:v", "png"].iter().map(std::ffi::OsString::from))
        .chain([file_arg(png)])
        .collect()
}

/// The frames as one answer: each PNG after its length as four bytes, big
/// endian (src/api/video-frames-ffmpeg.ts splits them again).
pub(crate) fn pack_frames(frames: &[Vec<u8>]) -> Vec<u8> {
    let mut out = Vec::with_capacity(frames.iter().map(|f| f.len() + 4).sum());
    for f in frames {
        out.extend_from_slice(&(f.len() as u32).to_be_bytes());
        out.extend_from_slice(f);
    }
    out
}

/// The frames `pick` names, as PNGs in order, with the first ffmpeg that
/// reads the clip.
pub(crate) fn frames_png(clip: &[u8], pick: FramePick, ffmpegs: &[PathBuf], limit: Duration) -> Result<Vec<Vec<u8>>, String> {
    let (format, ending) = container_of(clip).ok_or_else(|| NOT_A_CLIP.to_string())?;
    if ffmpegs.is_empty() {
        return Err(NO_FFMPEG.to_string());
    }
    let dir = tempfile::tempdir().map_err(|e| format!("could not make a temporary folder: {}", crate::os_error::english(&e)))?;
    let video = dir.path().join(format!("clip.{ending}"));
    std::fs::write(&video, clip).map_err(|e| format!("could not write the clip to a temporary folder: {}", crate::os_error::english(&e)))?;
    let png = dir.path().join("frame.png");
    let log = dir.path().join("probe.txt");
    let started = Instant::now();
    // Said only when no ffmpeg could tell the length; one that could, and
    // then failed on a frame, makes it "could not read".
    let mut no_length = false;
    let mut had_length = false;
    for ffmpeg in ffmpegs {
        let left = || limit.saturating_sub(started.elapsed());
        let times = match pick {
            FramePick::At(t) => vec![t],
            FramePick::Even(n) => {
                let mut cmd = crate::process_util::foreign_system_command(ffmpeg);
                cmd.args(probe_args(&video, format));
                match run_logged(cmd, &log, left()).as_deref().and_then(parse_duration) {
                    Some(d) => {
                        had_length = true;
                        even_times(d, n)
                    }
                    None => {
                        no_length = true;
                        continue;
                    }
                }
            }
        };
        let wanted = times.len();
        let mut frames = Vec::with_capacity(wanted);
        for t in times {
            let _ = std::fs::remove_file(&png);
            let mut cmd = crate::process_util::foreign_system_command(ffmpeg);
            cmd.args(frame_at_args(&video, format, t, &png));
            match run_until(cmd, left()).then(|| read_png(&png)).flatten() {
                Some(bytes) => frames.push(bytes),
                None => break,
            }
        }
        if frames.len() == wanted {
            return Ok(frames);
        }
    }
    Err(if no_length && !had_length { NO_LENGTH } else { UNREADABLE }.to_string())
}

/// Length and size of a clip, as the window reports them for a video
/// element: the size as shown, so a phone clip stored on its side with a
/// rotation of 90 degrees counts as standing.
#[derive(Debug, Clone, Copy, PartialEq, serde::Serialize, serde::Deserialize)]
pub(crate) struct ClipFacts {
    pub seconds: f64,
    pub width: u32,
    pub height: u32,
}

/// The size of the first video stream in what ffmpeg reports on reading a
/// clip (`Stream #0:0(und): Video: h264 ..., yuv420p, 1280x720 [SAR 1:1 ...`),
/// turned when its side data says `rotation of -90.00 degrees` (or 90, 270).
pub(crate) fn parse_video_size(report: &str) -> Option<(u32, u32)> {
    let mut lines = report.lines().skip_while(|l| !(l.contains("Stream #") && l.contains(": Video: ")));
    let stream = lines.next()?;
    let (w, h) = stream.split(": Video: ").nth(1)?.split([',', ' ']).find_map(|tok| {
        let (w, h) = tok.split_once('x')?;
        let (w, h) = (w.parse::<u32>().ok()?, h.parse::<u32>().ok()?);
        (w > 0 && h > 0).then_some((w, h))
    })?;
    // The side data of this stream follows it, up to the next stream.
    let turned = lines
        .take_while(|l| !l.contains("Stream #"))
        .filter_map(|l| l.split("rotation of ").nth(1))
        .filter_map(|r| r.split_whitespace().next()?.parse::<f64>().ok())
        .any(|deg| ((deg.abs().round() as i64) % 180) == 90);
    Some(if turned { (h, w) } else { (w, h) })
}

/// Length and size of `clip`, with the first ffmpeg that tells both.
pub(crate) fn clip_facts(clip: &[u8], ffmpegs: &[PathBuf], limit: Duration) -> Result<ClipFacts, String> {
    let (format, ending) = container_of(clip).ok_or_else(|| NOT_A_CLIP.to_string())?;
    if ffmpegs.is_empty() {
        return Err(NO_FFMPEG.to_string());
    }
    let dir = tempfile::tempdir().map_err(|e| format!("could not make a temporary folder: {}", crate::os_error::english(&e)))?;
    let video = dir.path().join(format!("clip.{ending}"));
    std::fs::write(&video, clip).map_err(|e| format!("could not write the clip to a temporary folder: {}", crate::os_error::english(&e)))?;
    let log = dir.path().join("probe.txt");
    let started = Instant::now();
    let mut no_length = false;
    for ffmpeg in ffmpegs {
        let mut cmd = crate::process_util::foreign_system_command(ffmpeg);
        cmd.args(probe_args(&video, format));
        let Some(report) = run_logged(cmd, &log, limit.saturating_sub(started.elapsed())) else { continue };
        match (parse_duration(&report), parse_video_size(&report)) {
            (Some(seconds), Some((width, height))) => return Ok(ClipFacts { seconds, width, height }),
            (None, Some(_)) => no_length = true,
            _ => {}
        }
    }
    Err(if no_length { NO_LENGTH } else { UNREADABLE }.to_string())
}

/// What reads a clip on this computer: the ffmpegs found, and ComfyUI's Python.
struct Readers {
    ffmpegs: Vec<PathBuf>,
    comfy: Option<PathBuf>,
    app: tauri::AppHandle,
}

impl Readers {
    /// Off the main thread: a ComfyUI not known yet is searched on the disk.
    fn find(app: tauri::AppHandle) -> Self {
        use tauri::Manager;
        let comfy = app
            .try_state::<crate::state::AppState>()
            .and_then(|s| crate::commands::process::comfy_path_or_search(&s.comfy_path))
            .map(PathBuf::from);
        let path_env = std::env::var_os("PATH");
        let ffmpegs = ffmpeg_candidates(path_env.as_deref(), &crate::os_paths::data_dir(), comfy.as_deref());
        Self { ffmpegs, comfy, app }
    }

    /// The Python ComfyUI runs with. Looked up only when it is needed: for a
    /// ComfyUI without a venv it may ask every Python on the machine.
    fn comfy_python(&self) -> Option<String> {
        use tauri::Manager;
        let state = self.app.try_state::<crate::state::AppState>()?;
        crate::commands::process::comfy_tool_python(&state, self.comfy.as_deref()?).ok()
    }
}

/// The answer of ffmpeg, else the one of ComfyUI's PyAV, else ffmpeg's error.
/// A file that is no video goes to nobody.
pub(crate) fn or_comfy<T>(
    by_ffmpeg: Result<T, String>,
    python: impl FnOnce() -> Option<String>,
    by_av: impl FnOnce(&str) -> Option<T>,
) -> Result<T, String> {
    match by_ffmpeg {
        Err(e) if e != NOT_A_CLIP => python().and_then(|p| by_av(&p)).ok_or(e),
        done => done,
    }
}

/// The clip out of the body of a call: raw bytes, or `{"b64": "..."}` where the
/// window cannot send raw bytes (src/api/invoke-bytes.ts, the Mac and Linux).
fn clip_of(request: &tauri::ipc::Request<'_>) -> Result<Vec<u8>, String> {
    clip_in(request.body())
}

fn clip_in(body: &tauri::ipc::InvokeBody) -> Result<Vec<u8>, String> {
    use base64::Engine;
    match body {
        tauri::ipc::InvokeBody::Raw(b) => Ok(b.clone()),
        tauri::ipc::InvokeBody::Json(v) => v
            .get("b64")
            .and_then(|b| b.as_str())
            .and_then(|b| base64::engine::general_purpose::STANDARD.decode(b).ok())
            .ok_or_else(|| NO_BYTES.to_string()),
    }
}

/// Body: the clip. Answers its length and size (ClipFacts).
#[tauri::command]
pub async fn video_probe(app: tauri::AppHandle, request: tauri::ipc::Request<'_>) -> Result<ClipFacts, String> {
    let clip = clip_of(&request)?;
    tokio::task::spawn_blocking(move || {
        let r = Readers::find(app);
        or_comfy(clip_facts(&clip, &r.ffmpegs, PROBE_TIMEOUT), || r.comfy_python(), |p| video_clip_av::facts(&clip, p, FRAME_TIMEOUT))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Body: the clip. Header `x-lu-frames`: `even:N` or `at:T` (see FramePick).
/// Answers the PNGs, packed by `pack_frames`.
#[tauri::command]
pub async fn video_frames(app: tauri::AppHandle, request: tauri::ipc::Request<'_>) -> Result<tauri::ipc::Response, String> {
    let pick = request
        .headers()
        .get("x-lu-frames")
        .and_then(|v| v.to_str().ok())
        .and_then(parse_pick)
        .ok_or_else(|| BAD_PICK.to_string())?;
    let clip = clip_of(&request)?;
    let frames = tokio::task::spawn_blocking(move || {
        let r = Readers::find(app);
        or_comfy(
            frames_png(&clip, pick, &r.ffmpegs, FRAMES_TIMEOUT),
            || r.comfy_python(),
            |p| video_clip_av::frames(&clip, Ask::Frames(pick), p, FRAMES_TIMEOUT),
        )
    })
    .await
    .map_err(|e| e.to_string())??;
    Ok(tauri::ipc::Response::new(pack_frames(&frames)))
}

/// Body: the clip. Answers the PNG of its last frame.
#[tauri::command]
pub async fn video_last_frame(app: tauri::AppHandle, request: tauri::ipc::Request<'_>) -> Result<tauri::ipc::Response, String> {
    let clip = clip_of(&request)?;
    let png = tokio::task::spawn_blocking(move || {
        let r = Readers::find(app);
        or_comfy(
            last_frame_png(&clip, &r.ffmpegs, FRAME_TIMEOUT),
            || r.comfy_python(),
            |p| video_clip_av::frames(&clip, Ask::Last, p, FRAME_TIMEOUT)?.into_iter().next(),
        )
    })
    .await
    .map_err(|e| e.to_string())??;
    Ok(tauri::ipc::Response::new(png))
}

#[cfg(test)]
mod tests {
    use super::*;

    const MP4_HEAD: [u8; 12] = [0, 0, 0, 0x18, b'f', b't', b'y', b'p', b'i', b's', b'o', b'm'];

    #[test]
    fn the_container_comes_from_the_first_bytes_not_from_a_name() {
        assert_eq!(container_of(&MP4_HEAD), Some(("mov", "mp4")));
        assert_eq!(container_of(&[0, 0, 0, 8, b'w', b'i', b'd', b'e']), Some(("mov", "mp4")));
        assert_eq!(container_of(&[0x1A, 0x45, 0xDF, 0xA3, 0x9F]), Some(("matroska", "webm")));
        for bad in [&b"#EXTM3U\n"[..], b"ffconcat", b"\x89PNG\r\n\x1a\n", b"", b"abc"] {
            assert_eq!(container_of(bad), None, "{bad:?}");
        }
    }

    #[test]
    fn ffmpeg_reads_the_end_of_the_local_clip_and_keeps_its_last_frame() {
        let args: Vec<String> = last_frame_args(Path::new("/t/clip.mp4"), "mov", Path::new("/t/last.png"))
            .iter()
            .map(|a| a.to_string_lossy().into_owned())
            .collect();
        assert!(args.windows(2).any(|w| w == ["-protocol_whitelist", "file"]));
        assert!(args.windows(2).any(|w| w == ["-sseof", "-3"]));
        assert!(args.windows(4).any(|w| w == ["-f", "mov", "-i", "file:/t/clip.mp4"]));
        assert!(args.windows(2).any(|w| w == ["-update", "1"]));
        // No scaling: Extend starts the next clip at the size of this one.
        assert!(!args.iter().any(|a| a.contains("scale")));
        assert_eq!(args.last().unwrap(), "file:/t/last.png");
    }

    #[test]
    fn without_an_ffmpeg_the_message_says_what_to_install() {
        assert_eq!(last_frame_png(&MP4_HEAD, &[], FRAME_TIMEOUT), Err(NO_FFMPEG.to_string()));
        assert_eq!(last_frame_png(b"not a video", &[], FRAME_TIMEOUT), Err(NOT_A_CLIP.to_string()));
    }

    #[cfg(unix)]
    fn script(dir: &Path, name: &str, body: &str) -> PathBuf {
        use std::os::unix::fs::PermissionsExt;
        let p = dir.join(name);
        std::fs::write(&p, format!("#!/bin/sh\n{body}\n")).unwrap();
        std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o755)).unwrap();
        p
    }

    // The Linux case of #286 end to end, with stand-ins for ffmpeg: the first
    // one found fails, the next writes the picture to the last argument.
    #[cfg(unix)]
    #[test]
    fn the_first_ffmpeg_that_answers_with_a_png_gives_the_frame() {
        let bin = tempfile::tempdir().unwrap();
        let broken = script(bin.path(), "ffmpeg-broken", "exit 1");
        let liar = script(bin.path(), "ffmpeg-liar", r#"for a; do last=$a; done; printf 'nope' > "${last#file:}""#);
        let good = script(bin.path(), "ffmpeg", r#"for a; do last=$a; done; printf '\211PNG\r\n\032\nframe' > "${last#file:}""#);
        let png = last_frame_png(&MP4_HEAD, &[broken.clone(), liar.clone(), good], FRAME_TIMEOUT).unwrap();
        assert!(png.starts_with(&PNG_MAGIC));
        assert!(png.ends_with(b"frame"));
        assert_eq!(last_frame_png(&MP4_HEAD, &[broken, liar], FRAME_TIMEOUT), Err(UNREADABLE.to_string()));
    }

    #[test]
    fn the_frames_asked_for_are_read_from_the_header() {
        assert_eq!(parse_pick("even:8"), Some(FramePick::Even(8)));
        assert_eq!(parse_pick(" even:20 "), Some(FramePick::Even(20)));
        assert_eq!(parse_pick("at:0"), Some(FramePick::At(0.0)));
        assert_eq!(parse_pick("at:2.75"), Some(FramePick::At(2.75)));
        for bad in ["", "even", "even:0", "even:33", "even:-1", "at:-1", "at:NaN", "at:inf", "last:1", "at:1;rm"] {
            assert_eq!(parse_pick(bad), None, "{bad}");
        }
    }

    #[test]
    fn the_length_of_a_clip_comes_from_what_ffmpeg_says_about_it() {
        let report = "Input #0, mov,mp4,m4a,3gp,3g2,mj2, from 'file:/t/clip.mp4':\n  Duration: 00:01:02.50, start: 0.000000, bitrate: 812 kb/s\n";
        assert_eq!(parse_duration(report), Some(62.5));
        assert_eq!(parse_duration("  Duration: 01:00:00.00, start: 0"), Some(3600.0));
        // A clip a browser recorded tells no length.
        assert_eq!(parse_duration("  Duration: N/A, start: 0.000000, bitrate: N/A"), None);
        assert_eq!(parse_duration("  Duration: 00:00:00.00, start: 0"), None);
        assert_eq!(parse_duration("no such line"), None);
    }

    #[test]
    fn frames_across_a_clip_sit_in_the_middle_of_equal_parts() {
        assert_eq!(even_times(4.0, 4), vec![0.5, 1.5, 2.5, 3.5]);
        assert_eq!(even_times(10.0, 1), vec![5.0]);
    }

    #[test]
    fn ffmpeg_seeks_the_local_clip_to_the_moment_and_keeps_one_frame() {
        let args: Vec<String> = frame_at_args(Path::new("/t/clip.mp4"), "mov", 2.5, Path::new("/t/frame.png"))
            .iter()
            .map(|a| a.to_string_lossy().into_owned())
            .collect();
        assert!(args.windows(2).any(|w| w == ["-protocol_whitelist", "file"]));
        // The seek comes before the input, so ffmpeg does not decode the clip from its start.
        assert!(args.windows(6).any(|w| w == ["-ss", "2.500", "-f", "mov", "-i", "file:/t/clip.mp4"]));
        assert!(args.windows(2).any(|w| w == ["-frames:v", "1"]));
        assert!(!args.iter().any(|a| a.contains("scale")));
        assert_eq!(args.last().unwrap(), "file:/t/frame.png");
        let probe: Vec<String> = probe_args(Path::new("/t/clip.webm"), "matroska").iter().map(|a| a.to_string_lossy().into_owned()).collect();
        assert!(probe.windows(2).any(|w| w == ["-protocol_whitelist", "file"]));
        assert_eq!(probe.last().unwrap(), "file:/t/clip.webm");
    }

    #[test]
    fn the_frames_go_back_each_after_its_length() {
        assert_eq!(pack_frames(&[b"ab".to_vec(), b"cde".to_vec()]), vec![0, 0, 0, 2, b'a', b'b', 0, 0, 0, 3, b'c', b'd', b'e']);
        assert!(pack_frames(&[]).is_empty());
    }

    #[test]
    fn frames_without_an_ffmpeg_say_what_to_install() {
        assert_eq!(frames_png(&MP4_HEAD, FramePick::Even(4), &[], FRAME_TIMEOUT), Err(NO_FFMPEG.to_string()));
        assert_eq!(frames_png(b"not a video", FramePick::At(0.0), &[], FRAME_TIMEOUT), Err(NOT_A_CLIP.to_string()));
    }

    /// A stand-in ffmpeg: asked only to read the clip it reports `duration` on
    /// stderr and fails as ffmpeg does; asked for a frame it writes a PNG
    /// whose tail is the moment it was asked for.
    #[cfg(unix)]
    fn ffmpeg_with_length(dir: &Path, name: &str, duration: &str) -> PathBuf {
        script(
            dir,
            name,
            &format!(
                r#"prev=; ss=; for a; do [ "$prev" = "-ss" ] && ss=$a; prev=$a; last=$a; done
case " $* " in
  *" -frames:v "*) printf '\211PNG\r\n\032\n%s' "$ss" > "${{last#file:}}" ;;
  *) echo "  Duration: {duration}, start: 0.000000, bitrate: 1 kb/s" >&2; exit 1 ;;
esac"#
            ),
        )
    }

    // The 3D tab and "Use frames for a character" on Linux (#286), end to
    // end with stand-ins for ffmpeg.
    #[cfg(unix)]
    #[test]
    fn frames_across_a_clip_the_window_cannot_play() {
        let bin = tempfile::tempdir().unwrap();
        let broken = script(bin.path(), "ffmpeg-broken", "exit 1");
        let good = ffmpeg_with_length(bin.path(), "ffmpeg", "00:00:04.00");
        let frames = frames_png(&MP4_HEAD, FramePick::Even(4), &[broken.clone(), good.clone()], FRAME_TIMEOUT).unwrap();
        let tails: Vec<&[u8]> = frames.iter().map(|f| &f[PNG_MAGIC.len()..]).collect();
        assert!(frames.iter().all(|f| f.starts_with(&PNG_MAGIC)));
        assert_eq!(tails, vec![&b"0.500"[..], b"1.500", b"2.500", b"3.500"]);
        // The one frame at a moment needs no length.
        let one = frames_png(&MP4_HEAD, FramePick::At(0.0), &[good], FRAME_TIMEOUT).unwrap();
        assert_eq!(&one[0][PNG_MAGIC.len()..], b"0.000");
        assert_eq!(frames_png(&MP4_HEAD, FramePick::At(1.0), &[broken], FRAME_TIMEOUT), Err(UNREADABLE.to_string()));
    }

    #[test]
    fn the_size_comes_from_the_first_video_stream_as_shown() {
        let plain = "Input #0, mov,mp4,m4a,3gp,3g2,mj2, from 'file:/t/clip.mp4':\n  Duration: 00:00:04.00, start: 0.000000, bitrate: 42 kb/s\n  Stream #0:0[0x1](und): Video: h264 (High) (avc1 / 0x31637661), yuv420p(progressive), 1280x720 [SAR 1:1 DAR 16:9], 38 kb/s, 24 fps, 24 tbr, 12288 tbn (default)\n  Stream #0:1[0x2](und): Audio: aac (LC) (mp4a / 0x6134706D), 48000 Hz, stereo, fltp, 128 kb/s (default)\n";
        assert_eq!(parse_video_size(plain), Some((1280, 720)));
        // A phone clip stored lying down, with a turn in its side data.
        let phone = "  Stream #0:0[0x1](und): Video: hevc (Main) (hvc1 / 0x31637668), yuv420p(tv, bt709), 1920x1080, 9000 kb/s, 30 fps (default)\n      Metadata:\n        handler_name    : Core Media Video\n      Side data:\n        displaymatrix: rotation of -90.00 degrees\n  Stream #0:1[0x2](und): Audio: aac\n";
        assert_eq!(parse_video_size(phone), Some((1080, 1920)));
        // A turn of a later stream does not count for this one.
        let later = "  Stream #0:0: Video: vp9, yuv420p(tv), 640x360, SAR 1:1 DAR 16:9, 30 fps\n  Stream #0:1: Video: png, rgb24, 10x10\n      Side data:\n        displaymatrix: rotation of 90.00 degrees\n";
        assert_eq!(parse_video_size(later), Some((640, 360)));
        // The hex tag of a codec (0x31637661) is not a size.
        assert_eq!(parse_video_size("  Stream #0:0: Video: h264 (avc1 / 0x31637661), yuv420p\n"), None);
        assert_eq!(parse_video_size("  Stream #0:0: Audio: aac, 48000 Hz\n"), None);
    }

    #[test]
    fn facts_without_an_ffmpeg_say_what_to_install() {
        assert_eq!(clip_facts(&MP4_HEAD, &[], PROBE_TIMEOUT), Err(NO_FFMPEG.to_string()));
        assert_eq!(clip_facts(b"not a video", &[], PROBE_TIMEOUT), Err(NOT_A_CLIP.to_string()));
    }

    // Scene and the length of a Swap or Motion clip on Linux (#286), with
    // stand-ins for ffmpeg.
    #[cfg(unix)]
    #[test]
    fn length_and_size_of_a_clip_the_window_cannot_play() {
        let bin = tempfile::tempdir().unwrap();
        let broken = script(bin.path(), "ffmpeg-broken", "exit 1");
        let good = script(
            bin.path(),
            "ffmpeg",
            r#"printf '  Duration: 00:00:06.50, start: 0.000000, bitrate: 1 kb/s\n  Stream #0:0(und): Video: h264 (High), yuv420p(progressive), 1280x720 [SAR 1:1 DAR 16:9], 24 fps\n' >&2; exit 1"#,
        );
        assert_eq!(clip_facts(&MP4_HEAD, &[broken.clone(), good], PROBE_TIMEOUT), Ok(ClipFacts { seconds: 6.5, width: 1280, height: 720 }));
        assert_eq!(clip_facts(&MP4_HEAD, &[broken], PROBE_TIMEOUT), Err(UNREADABLE.to_string()));
        let blind = ffmpeg_with_length(bin.path(), "ffmpeg-blind", "N/A");
        // The stand-in says no size either, so this is "could not read".
        assert_eq!(clip_facts(&MP4_HEAD, &[blind], PROBE_TIMEOUT), Err(UNREADABLE.to_string()));
    }

    #[cfg(unix)]
    #[test]
    fn a_clip_without_a_length_says_so() {
        let bin = tempfile::tempdir().unwrap();
        let blind = ffmpeg_with_length(bin.path(), "ffmpeg", "N/A");
        assert_eq!(frames_png(&MP4_HEAD, FramePick::Even(4), &[blind], FRAME_TIMEOUT), Err(NO_LENGTH.to_string()));
    }

    #[cfg(unix)]
    #[test]
    fn an_ffmpeg_that_hangs_is_stopped() {
        let bin = tempfile::tempdir().unwrap();
        let stuck = script(bin.path(), "ffmpeg", "exec sleep 30");
        let started = Instant::now();
        assert_eq!(last_frame_png(&MP4_HEAD, &[stuck], Duration::from_millis(300)), Err(UNREADABLE.to_string()));
        assert!(started.elapsed() < Duration::from_secs(10));
    }

    // A191: a Windows computer without ffmpeg has ComfyUI's PyAV.
    #[test]
    fn comfyuis_python_is_asked_only_when_no_ffmpeg_read_the_clip() {
        let python = || Some("py".to_string());
        assert_eq!(or_comfy(Ok(1), || panic!("not needed"), |_| Some(2)), Ok(1));
        assert_eq!(or_comfy(Err(NO_FFMPEG.into()), python, |p| (p == "py").then_some(2)), Ok(2));
        assert_eq!(or_comfy(Err(UNREADABLE.into()), python, |_| Some(2)), Ok(2));
        assert_eq!(or_comfy(Err(NO_LENGTH.into()), python, |_| Some(2)), Ok(2));
        assert_eq!(or_comfy(Err::<i32, _>(NO_FFMPEG.into()), || None, |_| Some(2)), Err(NO_FFMPEG.to_string()));
        assert_eq!(or_comfy(Err::<i32, _>(UNREADABLE.into()), python, |_| None), Err(UNREADABLE.to_string()));
        // Not a video at all: no program is started for it.
        assert_eq!(or_comfy(Err::<i32, _>(NOT_A_CLIP.into()), || panic!("not a video"), |_| None), Err(NOT_A_CLIP.to_string()));
    }

    // A191: on the Mac and on Linux the clip arrived as JSON and was called
    // "not an MP4, MOV or WebM video".
    #[test]
    fn a_clip_arrives_raw_or_as_base64() {
        use tauri::ipc::InvokeBody;
        assert_eq!(clip_in(&InvokeBody::Raw(MP4_HEAD.to_vec())), Ok(MP4_HEAD.to_vec()));
        assert_eq!(clip_in(&InvokeBody::Json(serde_json::json!({ "b64": "AAAAGGZ0eXBpc29t" }))), Ok(MP4_HEAD.to_vec()));
        for bad in [serde_json::json!({}), serde_json::json!({ "b64": "%" }), serde_json::json!([0, 0, 0, 24])] {
            assert_eq!(clip_in(&InvokeBody::Json(bad)), Err(NO_BYTES.to_string()));
        }
    }

    #[test]
    fn every_dead_end_names_a_way_out() {
        for text in [NO_FFMPEG, UNREADABLE] {
            assert!(text.contains("Convert it to an MP4 with H.264"), "{text}");
        }
    }

    /// The real decoder of this computer on a clip whose picture no window
    /// decodes; nothing to prove on a computer without ffmpeg.
    #[test]
    fn a_real_ffmpeg_reads_the_clip_no_window_decodes() {
        let clip = include_bytes!("../../../e2e/fixtures/picture-not-decodable.mp4");
        let ffmpegs = ffmpeg_candidates(std::env::var_os("PATH").as_deref(), Path::new("/nonexistent"), None);
        if ffmpegs.is_empty() {
            eprintln!("skipped: no ffmpeg on this computer");
            return;
        }
        let frames = frames_png(clip, FramePick::Even(4), &ffmpegs, FRAMES_TIMEOUT).unwrap();
        assert_eq!(frames.len(), 4);
        assert_ne!(frames[0], frames[3]);
        let facts = clip_facts(clip, &ffmpegs, PROBE_TIMEOUT).unwrap();
        assert_eq!((facts.width, facts.height), (160, 90));
    }
}
