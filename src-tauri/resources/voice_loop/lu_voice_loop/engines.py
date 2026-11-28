"""The speech models, loaded once per process and shared by every session.

Importing torch and loading the weights takes seconds, so it happens in a
worker thread right after the server starts listening. /health reports
"loading" until it is done.
"""

import os
import tempfile
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable

from .models import (
    STT_ID, TTS_ID, Language, ModelEntry, ModelFile, installed_voices, language_installed, languages, voices,
)

ENGLISH = "english"

# CPU threads for Whisper. The LLM usually runs on the same machine, so the
# recognizer must not grab every core.
STT_THREADS = max(1, min(4, (os.cpu_count() or 2) // 2))


@dataclass
class Engines:
    whisper: Any
    tts: Any
    voice_states: dict[str, Any] = field(default_factory=dict)
    tts_sample_rate: int = 24000
    # Every voice LU offers, and where its state file belongs. A voice the
    # user picked after this process started is on disk but not loaded yet.
    models_dir: Path | None = None
    voice_files: dict[str, ModelFile] = field(default_factory=dict)
    # The other languages of read-aloud. One of them is held in memory at a
    # time, next to the English model the sessions use: a speech model is
    # about 400 MB once loaded.
    languages: dict[str, Language] = field(default_factory=dict)
    language_loader: Callable[[Path, str], Any] | None = None
    _language: tuple[str, Any] | None = None
    _language_states: dict[str, Any] = field(default_factory=dict)

    def _voice_path(self, name: str) -> Path | None:
        f = self.voice_files.get(name)
        if f is None or self.models_dir is None:
            return None
        path = self.models_dir / f.path
        try:
            return path if path.is_file() and path.stat().st_size == f.size else None
        except OSError:
            return None

    def has_voice(self, name: str) -> bool:
        """The voice is loaded, or installed and loadable."""
        return name in self.voice_states or self._voice_path(name) is not None

    def voice_state(self, name: str) -> Any:
        """The state of an installed voice. Blocking the first time a voice is asked for."""
        state = self.voice_states.get(name)
        if state is None:
            path = self._voice_path(name)
            if path is None:
                raise KeyError(name)
            state = self.tts.get_state_for_audio_prompt(str(path))
            self.voice_states[name] = state
        return state


    def speaks(self, language: str, voice: str) -> bool:
        """Read-aloud can use `voice` in `language` right now, without a download."""
        if language == ENGLISH:
            return self.has_voice(voice)
        entry = self.languages.get(language)
        return entry is not None and self.models_dir is not None and language_installed(self.models_dir, entry, voice)

    def speech_for(self, language: str, voice: str) -> tuple[Any, Any]:
        """Blocking. The speech model of `language` and the state of `voice` for it.

        English is the model every session uses. Another language is loaded
        the first time it is asked for and replaces the one held before.
        """
        if language == ENGLISH:
            return self.tts, self.voice_state(voice)
        if not self.speaks(language, voice):
            raise KeyError(language)
        entry = self.languages[language]
        if self._language is None or self._language[0] != language:
            self._language = None
            self._language_states = {}
            loader = self.language_loader or load_tts
            model = loader(self.models_dir / Path(entry.model.path).parent, language)
            self._language = (language, model)
        model = self._language[1]
        state = self._language_states.get(voice)
        if state is None:
            state = model.get_state_for_audio_prompt(str(self.models_dir / entry.voices[voice].path))
            self._language_states[voice] = state
        return model, state


def _pocket_tts_config(tts_dir: Path, language: str = ENGLISH) -> str:
    """Pocket TTS config for the model of `language`, pointing at the installed files.

    The packaged config names Hugging Face paths, which would download at
    first use. The architecture is copied from it and only the three file
    locations are replaced, so nothing leaves the machine.
    """
    import yaml
    from pocket_tts.models import tts_model as pocket_module

    packaged = Path(pocket_module.CONFIGS_DIR) / ("%s.yaml" % language)
    config = yaml.safe_load(packaged.read_text(encoding="utf-8"))
    config["weights_path"] = str(tts_dir / "model.safetensors")
    config.pop("weights_path_without_voice_cloning", None)
    config["flow_lm"]["lookup_table"]["tokenizer_path"] = str(tts_dir / "tokenizer.model")
    return yaml.safe_dump(config)


def load_tts(tts_dir: Path, language: str = ENGLISH) -> Any:
    """Blocking. The Pocket TTS model of `language` from its installed files."""
    from pocket_tts import TTSModel

    # load_model only accepts a config file path. The file is removed again
    # right after loading.
    fd, config_path = tempfile.mkstemp(prefix="lu-voice-tts-", suffix=".yaml")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            f.write(_pocket_tts_config(tts_dir, language))
        return TTSModel.load_model(config=config_path)
    finally:
        try:
            os.unlink(config_path)
        except OSError:
            pass


def load_engines(models_dir: Path, manifest: dict[str, ModelEntry]) -> Engines:
    """Blocking. Call from a worker thread."""
    import threading

    from tqdm import tqdm

    # tqdm (pulled in by the model libraries) otherwise creates a
    # multiprocessing lock, which starts a resource tracker child process.
    tqdm.set_lock(threading.RLock())

    from faster_whisper import WhisperModel

    whisper = WhisperModel(
        str(models_dir / manifest[STT_ID].dir), device="cpu", compute_type="int8",
        cpu_threads=STT_THREADS, local_files_only=True,
    )

    tts = load_tts(models_dir / manifest[TTS_ID].dir)

    states = {
        name: tts.get_state_for_audio_prompt(str(path))
        for name, path in installed_voices(models_dir, manifest).items()
    }

    # First inference pays for lazy initialisation in both runtimes. Spend it
    # here and not in the user's first turn.
    import numpy as np

    segments, _ = whisper.transcribe(np.zeros(16000, dtype=np.float32), language="en", beam_size=1)
    list(segments)
    if states:
        for _ in tts.generate_audio_stream(next(iter(states.values())), "Ready.", copy_state=True):
            break

    return Engines(
        whisper=whisper, tts=tts, voice_states=states, tts_sample_rate=int(tts.sample_rate),
        models_dir=models_dir, voice_files=voices(manifest), languages=languages(manifest),
    )
