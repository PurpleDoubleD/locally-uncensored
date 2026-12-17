"""Audio editing (GitHub #308): resources/audio_edit.py, the worker that cuts
and cleans a recording. It runs on the Python of Voice and dictation, so its
tests live with theirs. Sound is made here: a tone with a noise floor, never a
microphone.
"""

import importlib.util
import json
import os
import subprocess
import sys
from fractions import Fraction

import av
import numpy as np
import pytest

WORKER = os.path.join(os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))), "audio_edit.py")
spec = importlib.util.spec_from_file_location("audio_edit", WORKER)
audio_edit = importlib.util.module_from_spec(spec)
spec.loader.exec_module(audio_edit)

RATE = 16000


def write_wav(path: str, samples: np.ndarray, rate: int = RATE) -> None:
    with av.open(path, "w", format="wav") as out:
        stream = out.add_stream("pcm_s16le", rate=rate, layout="mono")
        frame = av.AudioFrame.from_ndarray(samples.reshape(1, -1).astype(np.float32), format="fltp", layout="mono")
        frame.sample_rate = rate
        frame.pts = 0
        frame.time_base = Fraction(1, rate)
        for packet in stream.encode(frame):
            out.mux(packet)
        for packet in stream.encode(None):
            out.mux(packet)


def read_wav(path: str) -> tuple[np.ndarray, int]:
    with av.open(path) as container:
        stream = container.streams.audio[0]
        rate = stream.codec_context.sample_rate
        data = np.concatenate([f.to_ndarray().reshape(-1) for f in container.decode(stream)])
    return data.astype(np.float32) / (32768.0 if data.dtype == np.int16 else 1.0), rate


def run(job: dict) -> list[dict]:
    done = subprocess.run(
        [sys.executable, "-B", "-I", WORKER], input=json.dumps(job) + "\n", capture_output=True, text=True, timeout=120,
    )
    return [json.loads(line) for line in done.stdout.splitlines() if line.strip()]


@pytest.fixture
def recording(tmp_path):
    """Ten seconds: noise throughout, a tone from 2 to 4 s and from 6 to 8 s."""
    rng = np.random.default_rng(7)
    t = np.arange(10 * RATE) / RATE
    noise = rng.normal(0, 0.02, len(t))
    tone = 0.4 * np.sin(2 * np.pi * 440 * t) * (((t >= 2) & (t < 4)) | ((t >= 6) & (t < 8)))
    path = str(tmp_path / "talk.wav")
    write_wav(path, (noise + tone).astype(np.float32))
    return path


def test_the_spans_to_keep_are_sorted_and_joined():
    assert audio_edit.merged([[6, 8], [1, 3], [2.5, 4], [9, 9], [-1, 0.5]]) == [(0.0, 0.5), (1.0, 4.0), (6.0, 8.0)]


def test_a_cut_fades_in_and_out_instead_of_clicking():
    samples = np.ones((1, RATE), dtype=np.float32)
    (piece,) = audio_edit.kept_samples(samples, 0.0, RATE, [(0.25, 0.75)])
    assert piece.shape == (1, RATE // 2)
    assert piece[0, 0] == 0.0 and piece[0, -1] < 0.01
    assert piece[0, RATE // 4] == 1.0


def test_only_the_kept_stretches_end_up_in_the_new_file_and_the_original_stays(recording, tmp_path):
    before = open(recording, "rb").read()
    partial = str(tmp_path / "talk (edited).partial.wav")
    lines = run({"job": "render", "path": recording, "out": str(tmp_path / "talk (edited).wav"), "partial": partial, "keep": [[6, 8], [2, 4]], "denoise": False})
    assert lines[-1] == {"type": "done", "secs": 4.0}
    assert any(line["type"] == "progress" for line in lines)
    data, rate = read_wav(partial)
    assert rate == RATE and abs(len(data) / RATE - 4.0) < 0.01
    # Both stretches are the tone: loud everywhere but at the fades.
    middle = np.concatenate([data[int(0.1 * RATE):int(1.9 * RATE)], data[int(2.1 * RATE):int(3.9 * RATE)]])
    assert np.sqrt(np.mean(middle ** 2)) > 0.2
    assert open(recording, "rb").read() == before


def test_noise_reduction_lowers_the_floor_and_keeps_the_voice(recording, tmp_path):
    out = {}
    for denoise in (False, True):
        partial = str(tmp_path / ("clean.partial.wav" if denoise else "raw.partial.wav"))
        assert run({"job": "render", "path": recording, "out": str(tmp_path / "x.wav"), "partial": partial, "keep": [[0, 10]], "denoise": denoise})[-1]["type"] == "done"
        out[denoise], _ = read_wav(partial)
    rms = lambda x: float(np.sqrt(np.mean(x ** 2)))  # noqa: E731
    quiet = slice(int(0.5 * RATE), int(1.5 * RATE))
    loud = slice(int(2.5 * RATE), int(3.5 * RATE))
    assert rms(out[True][quiet]) < rms(out[False][quiet]) / 2
    assert rms(out[True][loud]) > rms(out[False][loud]) * 0.8


def test_a_file_without_sound_says_so(tmp_path):
    path = tmp_path / "notes.txt"
    path.write_text("not audio")
    lines = run({"job": "render", "path": str(path), "out": str(tmp_path / "a.wav"), "partial": str(tmp_path / "a.partial.wav"), "keep": [[0, 1]]})
    assert lines[-1]["type"] == "error"


def test_nothing_to_keep_writes_nothing(recording, tmp_path):
    partial = tmp_path / "none.partial.wav"
    lines = run({"job": "render", "path": recording, "out": str(tmp_path / "none.wav"), "partial": str(partial), "keep": []})
    assert lines[-1] == {"type": "error", "message": "Nothing is left to keep."}
    assert not partial.exists()
