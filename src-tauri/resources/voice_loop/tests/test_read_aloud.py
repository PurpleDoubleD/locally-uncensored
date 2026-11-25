"""Read-aloud of chat answers in the voice of Voice (3.1.4).

The chat's Read aloud button sends an answer piece by piece to POST /speak and
plays each WAV while the next is made. English uses the model every session
uses; German, Spanish, Portuguese and Italian are speech models of their own
that the user installs when an answer in that language is read for the first
time.
"""

import io
import json
import wave
from pathlib import Path

import httpx
import pytest
from conftest import FakeTTS, FakeWhisper

from lu_voice_loop.engines import Engines
from lu_voice_loop.models import MANIFEST_PATH, check_installed, languages, load_manifest, voices
from lu_voice_loop.server import MAX_SPEAK_CHARS

ALLOWED_LICENSES = {"CC-BY-4.0", "CC0-1.0"}
PINNED = "e041936c75475d350b405bc870bcf7c22da4e9e6"
OFFERED = {"german", "spanish", "portuguese", "italian"}


def raw(role: str) -> list[dict]:
    return [m for m in json.loads(MANIFEST_PATH.read_text(encoding="utf-8"))["models"] if m["role"] == role]


def place(models_dir: Path, files) -> None:
    for f in files:
        target = models_dir / f.path
        target.parent.mkdir(parents=True, exist_ok=True)
        with target.open("wb") as handle:
            handle.truncate(f.size)


# ---- the list --------------------------------------------------------------


def test_the_other_languages_are_german_spanish_portuguese_and_italian_with_every_voice_of_english():
    found = languages(load_manifest())
    assert set(found) == OFFERED
    english = set(voices(load_manifest()))
    for language in found.values():
        assert set(language.voices) == english, language.name


def test_every_language_file_is_pinned_licensed_and_in_its_own_folder():
    for entry in raw("tts-language") + raw("tts-language-voice"):
        assert entry["license"] in ALLOWED_LICENSES, entry["id"]
        assert entry["revision"] == PINNED, entry["id"]
        assert entry["attribution"].endswith("."), entry["id"]
        name = entry["dir"].split("pocket-tts-")[1]
        assert name in OFFERED, entry["id"]
        for f in entry["files"]:
            assert f["path"].startswith("tts/pocket-tts-%s/" % name), entry["id"]
            assert f["url"].startswith(
                "https://huggingface.co/kyutai/pocket-tts-without-voice-cloning/resolve/%s/languages/%s/" % (PINNED, name)
            ), entry["id"]
            assert len(f["sha256"]) == 64 and f["size"] > 10_000, entry["id"]


def test_a_language_voice_keeps_the_license_and_credit_of_the_english_voice():
    english = {m["name"]: m for m in raw("tts-voice")}
    for entry in raw("tts-language-voice"):
        voice = entry["id"].rsplit("-", 1)[1]
        assert entry["license"] == english[voice]["license"], entry["id"]
        assert entry["attribution"] == english[voice]["attribution"], entry["id"]


def test_the_engine_starts_without_any_other_language(tmp_path):
    manifest = load_manifest()
    for entry in manifest.values():
        if entry.role == "tts-voice" and not entry.id.endswith("-alba"):
            continue
        if entry.role.startswith("tts-language"):
            continue
        place(tmp_path, entry.files)
    check_installed(tmp_path, manifest)


# ---- the engine -------------------------------------------------------------


class LanguageTTS(FakeTTS):
    def __init__(self, language: str):
        self.language = language
        self.states: list[str] = []

    def get_state_for_audio_prompt(self, path: str):
        self.states.append(Path(path).stem)
        return {"voice": Path(path).stem, "language": self.language}


def engines_in(tmp_path) -> tuple[Engines, list[str]]:
    loaded: list[str] = []

    def loader(tts_dir: Path, language: str):
        assert tts_dir == tmp_path / ("tts/pocket-tts-%s" % language)
        loaded.append(language)
        return LanguageTTS(language)

    manifest = load_manifest()
    engines = Engines(
        whisper=FakeWhisper(), tts=FakeTTS(), voice_states={"alba": object()}, models_dir=tmp_path,
        voice_files=voices(manifest), languages=languages(manifest), language_loader=loader,
    )
    return engines, loaded


def install_language(tmp_path, name: str, voice: str) -> None:
    language = languages(load_manifest())[name]
    place(tmp_path, [language.model, language.tokenizer, language.voices[voice]])


def test_a_language_speaks_once_its_model_and_the_voice_file_are_there(tmp_path):
    engines, loaded = engines_in(tmp_path)
    assert engines.speaks("english", "alba")
    assert not engines.speaks("german", "alba")
    with pytest.raises(KeyError):
        engines.speech_for("german", "alba")

    install_language(tmp_path, "german", "charles")
    assert engines.speaks("german", "charles") and not engines.speaks("german", "alba")
    model, state = engines.speech_for("german", "charles")
    assert state == {"voice": "charles", "language": "german"}
    engines.speech_for("german", "charles")
    assert loaded == ["german"] and model.states == ["charles"]
    assert not engines.speaks("klingon", "charles")


def test_one_other_language_is_held_at_a_time(tmp_path):
    engines, loaded = engines_in(tmp_path)
    install_language(tmp_path, "german", "alba")
    install_language(tmp_path, "italian", "alba")
    engines.speech_for("german", "alba")
    engines.speech_for("italian", "alba")
    engines.speech_for("italian", "alba")
    engines.speech_for("german", "alba")
    assert loaded == ["german", "italian", "german"]
    # English stays the model of the sessions.
    assert engines.speech_for("english", "alba")[0] is engines.tts


def test_a_cut_short_language_file_does_not_count(tmp_path):
    engines, _ = engines_in(tmp_path)
    install_language(tmp_path, "spanish", "alba")
    model = languages(load_manifest())["spanish"].model
    with (tmp_path / model.path).open("r+b") as handle:
        handle.truncate(100)
    assert not engines.speaks("spanish", "alba")


# ---- POST /speak -----------------------------------------------------------


async def post_speak(harness, body, **header_args) -> httpx.Response:
    async with httpx.AsyncClient() as http:
        if isinstance(body, bytes):
            return await http.post(harness.base + "/speak", content=body, headers=harness.headers(**header_args))
        return await http.post(harness.base + "/speak", json=body, headers=harness.headers(**header_args))


async def test_speak_reads_the_text_it_is_given_as_a_wav_file(harness):
    spoken = []
    stock = harness.voice.engines.tts.generate_audio_stream

    def record(state, text, copy_state=True):
        spoken.append(text)
        return stock(state, text, copy_state=copy_state)

    harness.voice.engines.tts.generate_audio_stream = record
    response = await post_speak(harness, {"voice": "alba", "text": "  The first sentence of the answer.  "})
    assert response.status_code == 200, response.text
    assert response.headers["content-type"] == "audio/wav"
    with wave.open(io.BytesIO(response.content), "rb") as wav:
        assert (wav.getnchannels(), wav.getsampwidth(), wav.getframerate()) == (1, 2, 24000)
    assert spoken == ["The first sentence of the answer."]


async def test_speak_needs_the_launch_token_and_an_allowed_origin(harness):
    body = {"voice": "alba", "text": "Hello."}
    assert (await post_speak(harness, body, token="wrong")).status_code == 401
    assert (await post_speak(harness, body, origin="https://example.org")).status_code == 403


async def test_speak_refuses_what_is_not_a_piece_of_an_answer(harness):
    assert (await post_speak(harness, {"voice": "alba"})).status_code == 422
    assert (await post_speak(harness, {"voice": "alba", "text": "   "})).status_code == 422
    assert (await post_speak(harness, {"voice": "../alba", "text": "Hi."})).status_code == 422
    assert (await post_speak(harness, {"voice": "alba", "text": "Hi.", "language": "../de"})).status_code == 422
    assert (await post_speak(harness, {"voice": "alba", "text": "x" * (MAX_SPEAK_CHARS + 1)})).status_code == 413
    assert (await post_speak(harness, b"{not json")).status_code == 400


async def test_speak_says_when_the_language_is_not_installed(harness):
    response = await post_speak(harness, {"voice": "alba", "text": "Guten Tag.", "language": "german"})
    assert response.status_code == 422
    assert response.json() == {"error": "The voice alba is not installed for German.", "code": "language_missing"}


async def test_speak_waits_for_a_running_session(harness):
    async with harness.session():
        response = await post_speak(harness, {"voice": "alba", "text": "Hello."})
        assert response.status_code == 409
        assert response.json()["code"] == "session"
