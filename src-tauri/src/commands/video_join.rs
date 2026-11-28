//! Joins the clips of a long video made of scenes on the Mac (W46, 3.1.4).
//!
//! Every scene after the first was animated from the last frame of the scene
//! before, so its first frame is that frame a second time. The join drops it
//! (`trim=start_frame=1`, and the same stretch of sound when every clip has
//! sound) and writes one H.264 clip next to the others.
//!
//! A child module of `commands::video`. The ffmpeg is the one the engines
//! already bring (`imageio-ffmpeg==0.6.0`, pinned in both venvs): the link
//! the LTX engine keeps in `venv-ltx2/lu-bin/ffmpeg`, else asked of either
//! venv's Python. Nothing is downloaded.
//!
//! Only files inside `outputs_root()` are read, and the result is written
//! there: the command cannot be pointed at other files of the Mac.

use super::{ltx2mlx, outputs_root, own_venv_dir, venv_python};
use crate::commands::{bad_request, internal, CmdResult};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use crate::process_util::hidden_command;
use std::process::Stdio;

/// More than six scenes never come from Create (MAX_SCENES); a few to spare.
const MAX_CLIPS: usize = 12;

fn find_ffmpeg() -> Option<PathBuf> {
    let linked = ltx2mlx::venv_dir().join("lu-bin").join("ffmpeg");
    if linked.is_file() {
        return Some(linked);
    }
    for venv in [own_venv_dir(), ltx2mlx::venv_dir()] {
        let python = venv_python(&venv);
        if !python.is_file() {
            continue;
        }
        let out = hidden_command(&python)
            .args(["-I", "-c", "import imageio_ffmpeg; print(imageio_ffmpeg.get_ffmpeg_exe())"])
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .output()
            .ok()?;
        let exe = PathBuf::from(String::from_utf8_lossy(&out.stdout).trim());
        if out.status.success() && exe.is_file() {
            return Some(exe);
        }
    }
    None
}

/// The clips, each a real file inside `root` (links and `..` resolved first).
pub(super) fn checked_clips(root: &Path, paths: &[String]) -> Result<Vec<PathBuf>, String> {
    if paths.len() < 2 {
        return Err(bad_request("Joining needs two clips or more."));
    }
    if paths.len() > MAX_CLIPS {
        return Err(bad_request(format!("At most {MAX_CLIPS} clips can be joined.")));
    }
    let root = root.canonicalize().map_err(|_| internal("The video folder is missing."))?;
    paths
        .iter()
        .map(|p| {
            let real = Path::new(p).canonicalize().map_err(|_| bad_request(format!("Clip not found: {p}")))?;
            if !real.starts_with(&root) || !real.is_file() {
                return Err(bad_request(format!("Only clips LU made can be joined: {p}")));
            }
            Ok(real)
        })
        .collect()
}

/// Whether ffmpeg's look at a file found sound, and the frame rate it named.
pub(super) fn probe_text(stderr: &str) -> (bool, Option<f64>) {
    let audio = stderr.lines().any(|l| l.contains("Stream #") && l.contains("Audio:"));
    let fps = stderr
        .lines()
        .find(|l| l.contains("Stream #") && l.contains("Video:"))
        .and_then(|l| l.split(',').find(|part| part.trim_end().ends_with(" fps")))
        .and_then(|part| part.trim().trim_end_matches(" fps").trim().parse::<f64>().ok())
        .filter(|f| *f > 0.0);
    (audio, fps)
}

fn probe(ffmpeg: &Path, clip: &Path) -> (bool, Option<f64>) {
    let out = hidden_command(ffmpeg)
        .args(["-hide_banner", "-i"])
        .arg(clip)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .output();
    match out {
        Ok(o) => probe_text(&String::from_utf8_lossy(&o.stderr)),
        Err(_) => (false, None),
    }
}

/// The filter graph: the first clip whole, each later one without its first
/// frame (and that much sound), all in a row.
pub(super) fn filter_graph(count: usize, audio_skip: Option<f64>) -> String {
    let mut graph = String::new();
    let mut joined = String::new();
    for i in 0..count {
        if i == 0 {
            graph.push_str("[0:v]setpts=PTS-STARTPTS[v0];");
        } else {
            graph.push_str(&format!("[{i}:v]trim=start_frame=1,setpts=PTS-STARTPTS[v{i}];"));
        }
        joined.push_str(&format!("[v{i}]"));
        if let Some(skip) = audio_skip {
            if i == 0 {
                graph.push_str("[0:a]asetpts=PTS-STARTPTS[a0];");
            } else {
                graph.push_str(&format!("[{i}:a]atrim=start={skip:.6},asetpts=PTS-STARTPTS[a{i}];"));
            }
            joined.push_str(&format!("[a{i}]"));
        }
    }
    let a = if audio_skip.is_some() { 1 } else { 0 };
    graph.push_str(&format!("{joined}concat=n={count}:v=1:a={a}[v]"));
    if a == 1 {
        graph.push_str("[a]");
    }
    graph
}

pub(super) fn join_clips(args: &Value) -> CmdResult {
    let paths: Vec<String> = args
        .get("paths")
        .and_then(Value::as_array)
        .map(|a| a.iter().filter_map(|v| v.as_str().map(str::to_string)).collect())
        .unwrap_or_default();
    let root = outputs_root();
    let clips = checked_clips(&root, &paths)?;
    let ffmpeg = find_ffmpeg().ok_or_else(|| internal("The video engine's ffmpeg was not found. Install the local video engine again."))?;
    let looks: Vec<(bool, Option<f64>)> = clips.iter().map(|c| probe(&ffmpeg, c)).collect();
    let fps = looks.first().and_then(|l| l.1).unwrap_or(24.0);
    let audio_skip = if looks.iter().all(|l| l.0) { Some(1.0 / fps) } else { None };

    let out = root.join(format!("scenes-{}.mp4", uuid::Uuid::new_v4()));
    let mut cmd = hidden_command(&ffmpeg);
    cmd.args(["-hide_banner", "-loglevel", "error", "-y"]);
    for c in &clips {
        cmd.arg("-i").arg(c);
    }
    cmd.args(["-filter_complex", &filter_graph(clips.len(), audio_skip), "-map", "[v]"]);
    if audio_skip.is_some() {
        cmd.args(["-map", "[a]", "-c:a", "aac", "-b:a", "192k"]);
    }
    cmd.args(["-c:v", "libx264", "-crf", "17", "-preset", "medium", "-pix_fmt", "yuv420p", "-movflags", "+faststart"]);
    cmd.arg(&out);
    let done = cmd
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .output()
        .map_err(|e| internal(crate::os_error::english(&e)))?;
    if !done.status.success() || !out.is_file() {
        let _ = std::fs::remove_file(&out);
        let why = String::from_utf8_lossy(&done.stderr);
        let line = why.lines().last().unwrap_or("ffmpeg stopped").trim().to_string();
        return Err(internal(format!("The scenes could not be joined: {line}")));
    }
    Ok(json!({ "path": out.to_string_lossy() }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_graph_drops_the_first_frame_of_every_later_clip() {
        assert_eq!(
            filter_graph(3, None),
            "[0:v]setpts=PTS-STARTPTS[v0];[1:v]trim=start_frame=1,setpts=PTS-STARTPTS[v1];[2:v]trim=start_frame=1,setpts=PTS-STARTPTS[v2];[v0][v1][v2]concat=n=3:v=1:a=0[v]"
        );
        let with_sound = filter_graph(2, Some(1.0 / 24.0));
        assert!(with_sound.contains("[1:a]atrim=start=0.041667,asetpts=PTS-STARTPTS[a1];"));
        assert!(with_sound.ends_with("[v0][a0][v1][a1]concat=n=2:v=1:a=1[v][a]"));
    }

    #[test]
    fn the_probe_reads_sound_and_rate() {
        let text = "  Stream #0:0[0x1](und): Video: h264 (High) (avc1 / 0x31637661), yuv420p(progressive), 768x512, 1043 kb/s, 24 fps, 24 tbr, 12288 tbn (default)\n  Stream #0:1[0x2](und): Audio: aac (LC) (mp4a / 0x6134706D), 48000 Hz, stereo, fltp, 128 kb/s (default)";
        assert_eq!(probe_text(text), (true, Some(24.0)));
        let silent = "  Stream #0:0: Video: h264, yuv420p, 832x480, 16 fps, 16 tbr";
        assert_eq!(probe_text(silent), (false, Some(16.0)));
    }

    #[test]
    fn only_clips_inside_the_video_folder_are_read() {
        let root = tempfile::tempdir().unwrap();
        let other = tempfile::tempdir().unwrap();
        let a = root.path().join("a.mp4");
        let b = root.path().join("b.mp4");
        let c = other.path().join("c.mp4");
        for p in [&a, &b, &c] {
            std::fs::write(p, b"x").unwrap();
        }
        let s = |p: &Path| p.to_string_lossy().to_string();
        assert_eq!(checked_clips(root.path(), &[s(&a), s(&b)]).unwrap().len(), 2);
        assert!(checked_clips(root.path(), &[s(&a)]).unwrap_err().contains("two clips"));
        assert!(checked_clips(root.path(), &[s(&a), s(&c)]).unwrap_err().contains("Only clips LU made"));
        let sneaky = format!("{}/../{}/c.mp4", root.path().display(), other.path().file_name().unwrap().to_string_lossy());
        assert!(checked_clips(root.path(), &[s(&a), sneaky]).is_err());
        assert!(checked_clips(root.path(), &[s(&a), s(&root.path().join("missing.mp4"))]).unwrap_err().contains("not found"));
    }
}
