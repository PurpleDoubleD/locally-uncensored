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
//! downloaded. The clip is written into a temporary folder of its own, its
//! container is told from its first bytes (only MP4/MOV and Matroska/WebM),
//! and ffmpeg reads only that local file.

use crate::commands::video_thumb::ffmpeg_candidates;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

/// Decoding the end of a clip takes a moment; a clip without a known length
/// (recorded in a browser) is decoded from the start, so some room.
const FRAME_TIMEOUT: Duration = Duration::from_secs(60);
/// Largest PNG read back (an 8K frame is well below).
const MAX_PNG_BYTES: u64 = 256 * 1024 * 1024;
const PNG_MAGIC: [u8; 8] = [0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];

pub(crate) const NOT_A_CLIP: &str = "this file is not an MP4, MOV or WebM video.";
pub(crate) const NO_FFMPEG: &str =
    "this video does not play in the app window here, and there is no ffmpeg to read it. Install ffmpeg, then pick the clip again.";
pub(crate) const UNREADABLE: &str = "ffmpeg could not read this video either. It may be damaged.";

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

fn read_png(png: &Path) -> Option<Vec<u8>> {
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

/// Body: the clip. Answers the PNG of its last frame.
#[tauri::command]
pub async fn video_last_frame(app: tauri::AppHandle, request: tauri::ipc::Request<'_>) -> Result<tauri::ipc::Response, String> {
    use tauri::Manager;
    let clip = match request.body() {
        tauri::ipc::InvokeBody::Raw(b) => b.clone(),
        _ => return Err(NOT_A_CLIP.to_string()),
    };
    let comfy = app
        .try_state::<crate::state::AppState>()
        .and_then(|s| crate::commands::process::comfy_path_or_search(&s.comfy_path))
        .map(PathBuf::from);
    let png = tokio::task::spawn_blocking(move || {
        let path_env = std::env::var_os("PATH");
        let ffmpegs = ffmpeg_candidates(path_env.as_deref(), &crate::os_paths::data_dir(), comfy.as_deref());
        last_frame_png(&clip, &ffmpegs, FRAME_TIMEOUT)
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

    #[cfg(unix)]
    #[test]
    fn an_ffmpeg_that_hangs_is_stopped() {
        let bin = tempfile::tempdir().unwrap();
        let stuck = script(bin.path(), "ffmpeg", "exec sleep 30");
        let started = Instant::now();
        assert_eq!(last_frame_png(&MP4_HEAD, &[stuck], Duration::from_millis(300)), Err(UNREADABLE.to_string()));
        assert!(started.elapsed() < Duration::from_secs(10));
    }
}
