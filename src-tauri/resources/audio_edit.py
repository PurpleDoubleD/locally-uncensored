"""
Audio editing for Locally Uncensored (GitHub #308).

One job per run, started by the app (src-tauri/src/commands/audio_edit.rs) on
the Python that dictation uses, which has faster-whisper and with it PyAV.
PyAV carries FFmpeg's own decoders, encoders and filters, so nothing else has
to be installed.

The job is one JSON object on stdin. Every line on stdout is one JSON object:

  {"type": "duration", "secs": 7200.0}
  {"type": "segment", "start": 12.3, "end": 15.8, "text": "..."}      transcribe
  {"type": "progress", "secs": 1830.5}
  {"type": "done", ...}
  {"type": "error", "message": "..."}

Jobs:

  {"job": "transcribe", "path": "<audio>", "model_dir": "<faster-whisper model>"}
      The words with their times. The file is decoded in blocks of a few
      minutes, so a two hour interview never sits in memory as a whole.

  {"job": "render", "path": "<audio>", "out": "<new file>", "keep": [[s, e], ...], "denoise": true}
      The kept stretches, joined with a short fade at every cut, through a
      high pass and FFmpeg's spectral noise reduction (afftdn) when asked,
      written to `out`. The original is only read.

Nothing here logs what was said: stderr carries no transcript text.
"""

import json
import sys
import time
from fractions import Fraction

# Whisper reads 16 kHz mono.
WHISPER_RATE = 16000
# How much audio is transcribed at a time: about 20 MB of samples.
BLOCK_SECS = 300
# A fade at each cut, so a cut never clicks.
FADE_SECS = 0.012
# How much of the start is listened to for the noise floor.
NOISE_PROBE_SECS = 120
# How far the noise reduction turns the noise down, in dB.
NOISE_REDUCTION_DB = 20
# Lines about progress at most this often.
PROGRESS_EVERY_SECS = 0.4

# The container and codec of the new file, by the extension the app chose.
OUTPUTS = {
    ".wav": ("wav", "pcm_s16le", None),
    ".flac": ("flac", "flac", None),
    ".mp3": ("mp3", "libmp3lame", 192_000),
    ".m4a": ("ipod", "aac", 192_000),
}


def say(message: dict) -> None:
    sys.stdout.write(json.dumps(message) + "\n")
    sys.stdout.flush()


class Progress:
    def __init__(self) -> None:
        self._last = 0.0

    def __call__(self, secs: float, force: bool = False) -> None:
        now = time.monotonic()
        if force or now - self._last >= PROGRESS_EVERY_SECS:
            self._last = now
            say({"type": "progress", "secs": round(secs, 2)})


def open_audio(path: str):
    import av

    container = av.open(path)
    streams = [s for s in container.streams if s.type == "audio"]
    if not streams:
        container.close()
        raise ValueError("This file has no sound.")
    return container, streams[0]


def duration_of(container, stream) -> float | None:
    if stream.duration and stream.time_base:
        return float(stream.duration * stream.time_base)
    if container.duration:
        return container.duration / 1_000_000
    return None


def merged(keep) -> list[tuple[float, float]]:
    """The stretches to keep, sorted, without overlap, without empty ones."""
    spans = sorted((max(0.0, float(s)), float(e)) for s, e in keep if float(e) > max(0.0, float(s)))
    out: list[tuple[float, float]] = []
    for start, end in spans:
        if out and start <= out[-1][1]:
            out[-1] = (out[-1][0], max(out[-1][1], end))
        else:
            out.append((start, end))
    return out


def kept_samples(samples, at: float, rate: int, spans: list[tuple[float, float]], fade: float = FADE_SECS):
    """The parts of one piece of audio that fall into `spans`, faded at the cuts.

    `samples` is (channels, n) float32 starting at second `at`. Returns the
    pieces in order, each (channels, m).
    """
    import numpy as np

    n = samples.shape[1]
    end = at + n / rate
    pieces = []
    for start, stop in spans:
        if stop <= at:
            continue
        if start >= end:
            break
        i0 = max(0, int(round((start - at) * rate)))
        i1 = min(n, int(round((stop - at) * rate)))
        if i1 <= i0:
            continue
        piece = samples[:, i0:i1].copy()
        t = at + np.arange(i0, i1, dtype=np.float64) / rate
        gain = np.clip(np.minimum((t - start) / fade, (stop - t) / fade), 0.0, 1.0).astype(np.float32)
        piece *= gain
        pieces.append(piece)
    return pieces


# ---- transcribe -----------------------------------------------------------

def transcribe(job: dict) -> None:
    import av
    import numpy as np
    from faster_whisper import WhisperModel

    container, stream = open_audio(job["path"])
    total = duration_of(container, stream)
    say({"type": "duration", "secs": total})
    model = WhisperModel(job["model_dir"], device="cpu", compute_type="int8")
    resampler = av.AudioResampler(format="flt", layout="mono", rate=WHISPER_RATE)
    progress = Progress()
    language = None
    block: list = []
    held = 0
    offset = 0.0

    def run_block() -> None:
        nonlocal block, held, offset, language
        if not block:
            return
        audio = np.concatenate(block).astype(np.float32)
        block, held = [], 0
        segments, info = model.transcribe(
            audio, language=language, vad_filter=True, condition_on_previous_text=False,
        )
        for seg in segments:
            text = seg.text.strip()
            if text:
                say({"type": "segment", "start": round(offset + seg.start, 2), "end": round(offset + seg.end, 2), "text": text})
            progress(offset + seg.end)
        # The first block decides the language for the rest, when it is sure.
        if language is None and getattr(info, "language_probability", 0) >= 0.6:
            language = info.language
        offset += len(audio) / WHISPER_RATE
        progress(offset, force=True)

    for frame in container.decode(stream):
        for out in resampler.resample(frame):
            data = out.to_ndarray().reshape(-1)
            block.append(data)
            held += len(data)
        if held >= BLOCK_SECS * WHISPER_RATE:
            run_block()
    for out in resampler.resample(None):
        block.append(out.to_ndarray().reshape(-1))
    run_block()
    container.close()
    say({"type": "done", "language": language, "secs": round(offset, 2)})


# ---- render ---------------------------------------------------------------

def floor_db(samples, rate: int) -> float:
    """The level of the steady noise in a recording, in dBFS.

    The quietest tenth of its 50 ms stretches: the pauses between words,
    where only the room, the fan or the hum is left. afftdn needs this number
    (its own noise tracking left a steady hiss untouched in the tests), and
    accepts -80 to -20.
    """
    import numpy as np

    size = max(1, int(rate * 0.05))
    usable = len(samples) - len(samples) % size
    if usable < size:
        return -50.0
    rms = np.sqrt(np.mean(samples[:usable].reshape(-1, size).astype(np.float64) ** 2, axis=1))
    level = float(np.percentile(rms, 10))
    db = 20 * np.log10(level) if level > 0 else -80.0
    return float(min(-20.0, max(-80.0, db)))


def probe_floor(path: str) -> float:
    import av
    import numpy as np

    container, stream = open_audio(path)
    resampler = av.AudioResampler(format="flt", layout="mono", rate=WHISPER_RATE)
    taken: list = []
    held = 0
    for frame in container.decode(stream):
        for out in resampler.resample(frame):
            data = out.to_ndarray().reshape(-1)
            taken.append(data)
            held += len(data)
        if held >= NOISE_PROBE_SECS * WHISPER_RATE:
            break
    container.close()
    return floor_db(np.concatenate(taken) if taken else np.zeros(0, dtype=np.float32), WHISPER_RATE)


def _denoiser(rate: int, layout: str, floor: float):
    import av

    graph = av.filter.Graph()
    source = graph.add_abuffer(format="fltp", sample_rate=rate, layout=layout, time_base=Fraction(1, rate))
    # Rumble and hum below speech go first, then the steady noise floor.
    high = graph.add("highpass", "f=80")
    clean = graph.add("afftdn", "nr=%d:nf=%d" % (NOISE_REDUCTION_DB, round(floor)))
    sink = graph.add("abuffersink")
    source.link_to(high)
    high.link_to(clean)
    clean.link_to(sink)
    graph.configure()
    return graph


def _pulled(graph):
    import av

    while True:
        try:
            yield graph.pull()
        except (av.error.BlockingIOError, av.error.EOFError, EOFError, BlockingIOError):
            return


def render(job: dict) -> None:
    import av
    import numpy as np

    out_path = job["out"]
    ext = "." + out_path.rsplit(".", 1)[-1].lower()
    if ext not in OUTPUTS:
        raise ValueError("The new file has a type LU cannot write.")
    fmt, codec, bit_rate = OUTPUTS[ext]
    spans = merged(job.get("keep") or [])
    if not spans:
        raise ValueError("Nothing is left to keep.")

    container, stream = open_audio(job["path"])
    total = duration_of(container, stream)
    say({"type": "duration", "secs": total})
    rate = stream.codec_context.sample_rate or 44100
    channels = stream.codec_context.channels or 1
    layout = "mono" if channels == 1 else "stereo"
    resampler = av.AudioResampler(format="fltp", layout=layout, rate=rate)

    output = av.open(job["partial"], "w", format=fmt)
    target = output.add_stream(codec, rate=rate, layout=layout)
    if bit_rate:
        target.bit_rate = bit_rate
    graph = _denoiser(rate, layout, probe_floor(job["path"])) if job.get("denoise") else None
    progress = Progress()
    seen = 0
    written = 0

    def encode(frame) -> None:
        for packet in target.encode(frame):
            output.mux(packet)

    def emit(samples) -> None:
        nonlocal written
        frame = av.AudioFrame.from_ndarray(np.ascontiguousarray(samples, dtype=np.float32), format="fltp", layout=layout)
        frame.sample_rate = rate
        frame.pts = written
        frame.time_base = Fraction(1, rate)
        written += samples.shape[1]
        if graph is None:
            encode(frame)
            return
        graph.push(frame)
        for cleaned in _pulled(graph):
            encode(cleaned)

    def take(frames) -> None:
        nonlocal seen
        for out in frames:
            samples = out.to_ndarray().reshape(len(out.layout.channels), -1)
            at = seen / rate
            seen += samples.shape[1]
            for piece in kept_samples(samples, at, rate, spans):
                emit(piece)
            progress(seen / rate)

    for frame in container.decode(stream):
        take(resampler.resample(frame))
        if seen / rate > spans[-1][1]:
            # Everything that is kept is out; the rest is not read.
            break
    else:
        take(resampler.resample(None))
    if graph is not None:
        graph.push(None)
        for cleaned in _pulled(graph):
            encode(cleaned)
    encode(None)
    output.close()
    container.close()
    progress(total or seen / rate, force=True)
    say({"type": "done", "secs": round(written / rate, 2)})


def main() -> None:
    sys.stdout.reconfigure(line_buffering=True)
    try:
        job = json.loads(sys.stdin.readline())
        kind = job.get("job")
        if kind == "transcribe":
            transcribe(job)
        elif kind == "render":
            render(job)
        else:
            raise ValueError("Unknown job.")
    except Exception as e:  # noqa: BLE001  the app shows the sentence
        say({"type": "error", "message": error_text(e)})
        sys.exit(1)


def error_text(e: BaseException) -> str:
    """One exception, in English and without file content (see whisper_server.py)."""
    if isinstance(e, OSError):
        code = getattr(e, "winerror", None) or e.errno
        return "%s (os error %s)" % (type(e).__name__, code) if code is not None else type(e).__name__
    if isinstance(e, ValueError):
        return str(e)
    return "%s: %s" % (type(e).__name__, str(e)[:200])


if __name__ == "__main__":
    main()
