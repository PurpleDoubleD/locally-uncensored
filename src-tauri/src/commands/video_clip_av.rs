//! Still frames, length and size of a clip through ComfyUI's own Python (A191,
//! discussion #421): the way out of video_last_frame.rs when no ffmpeg on this
//! computer reads the clip.
//!
//! The Windows window decodes the sound of an MP4 but not every picture in it
//! (HEVC without the codec from the Store, ProRes, MPEG-4 Part 2), and a
//! Windows computer rarely has an ffmpeg. ComfyUI lists PyAV and Pillow in its
//! requirements.txt, and PyAV carries its own decoders. The script is
//! video_clip_av.py; it reads the one local file LU wrote and writes PNGs into
//! the same private folder.

use crate::commands::video_last_frame::{container_of, read_png, wait_until, ClipFacts, FramePick};
use std::path::Path;
use std::process::Stdio;
use std::time::Duration;

const SCRIPT: &str = include_str!("video_clip_av.py");

/// What the script is asked for (its PICK).
#[derive(Debug, Clone, Copy, PartialEq)]
pub(crate) enum Ask {
    Frames(FramePick),
    Last,
    Facts,
}

fn pick_arg(ask: Ask) -> String {
    match ask {
        Ask::Frames(FramePick::Even(n)) => format!("even:{n}"),
        Ask::Frames(FramePick::At(t)) => format!("at:{t:.3}"),
        Ask::Last => "last".into(),
        Ask::Facts => "probe".into(),
    }
}

/// Runs the script over `clip` and hands its folder to `read`. None when the
/// clip could not be written, the script failed or `read` found nothing.
fn run<T>(clip: &[u8], ask: Ask, python: &str, limit: Duration, read: impl FnOnce(&Path) -> Option<T>) -> Option<T> {
    let (format, ending) = container_of(clip)?;
    let dir = tempfile::tempdir().ok()?;
    let (script, video, out) = (dir.path().join("video_clip_av.py"), dir.path().join(format!("clip.{ending}")), dir.path().join("out"));
    std::fs::create_dir(&out).ok()?;
    std::fs::write(&script, SCRIPT).ok()?;
    std::fs::write(&video, clip).ok()?;
    let mut cmd = crate::python::python_command(python);
    cmd.arg("-I").arg(&script).arg(&video).arg(format).arg(&out).arg(pick_arg(ask));
    cmd.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
    if !wait_until(cmd, limit) {
        tracing::warn!(python, "ComfyUI's Python could not read a clip the window cannot play");
        return None;
    }
    read(&out)
}

/// The frames `ask` names, as PNGs in order.
pub(crate) fn frames(clip: &[u8], ask: Ask, python: &str, limit: Duration) -> Option<Vec<Vec<u8>>> {
    let n = if let Ask::Frames(FramePick::Even(n)) = ask { n } else { 1 };
    run(clip, ask, python, limit, |out| (0..n).map(|i| read_png(&out.join(format!("{i}.png")))).collect())
}

/// Length and size of the clip.
pub(crate) fn facts(clip: &[u8], python: &str, limit: Duration) -> Option<ClipFacts> {
    run(clip, Ask::Facts, python, limit, |out| {
        let facts: ClipFacts = serde_json::from_slice(&std::fs::read(out.join("facts.json")).ok()?).ok()?;
        (facts.seconds > 0.0 && facts.width > 0 && facts.height > 0).then_some(facts)
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 1 s of 160x90 in MPEG-4 Part 2 with Opus sound: no web view decodes this
    /// picture, all of them play the sound.
    const CLIP: &[u8] = include_bytes!("../../../e2e/fixtures/picture-not-decodable.mp4");
    const LIMIT: Duration = Duration::from_secs(60);

    #[test]
    fn the_script_is_asked_the_way_it_reads_its_arguments() {
        assert_eq!(pick_arg(Ask::Frames(FramePick::Even(8))), "even:8");
        assert_eq!(pick_arg(Ask::Frames(FramePick::At(2.5))), "at:2.500");
        assert_eq!(pick_arg(Ask::Last), "last");
        assert_eq!(pick_arg(Ask::Facts), "probe");
    }

    #[test]
    fn a_python_that_is_not_there_gives_nothing() {
        assert_eq!(frames(CLIP, Ask::Last, "/nonexistent/python", LIMIT), None);
        assert_eq!(facts(CLIP, "/nonexistent/python", LIMIT), None);
    }

    /// Needs a Python with PyAV and Pillow, as ComfyUI has it:
    /// LU_TEST_AV_PYTHON=/path/to/python cargo test --lib video_clip_av -- --ignored
    #[test]
    #[ignore = "needs a Python with PyAV (LU_TEST_AV_PYTHON)"]
    fn pyav_reads_the_clip_no_window_decodes() {
        let python = std::env::var("LU_TEST_AV_PYTHON").expect("LU_TEST_AV_PYTHON");
        let even = frames(CLIP, Ask::Frames(FramePick::Even(4)), &python, LIMIT).expect("four frames");
        assert_eq!(even.len(), 4);
        assert_ne!(even[0], even[3]);
        let first = image::load_from_memory(&even[0]).unwrap();
        assert_eq!((first.width(), first.height()), (160, 90));
        assert_eq!(frames(CLIP, Ask::Last, &python, LIMIT).unwrap().len(), 1);
        assert_eq!(frames(CLIP, Ask::Frames(FramePick::At(99.0)), &python, LIMIT).unwrap().len(), 1);
        let facts = facts(CLIP, &python, LIMIT).unwrap();
        assert_eq!((facts.width, facts.height), (160, 90));
        assert!((facts.seconds - 1.0).abs() < 0.2, "{}", facts.seconds);
    }
}
