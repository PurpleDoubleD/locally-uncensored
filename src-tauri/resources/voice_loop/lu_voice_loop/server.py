"""The loopback HTTP and WebSocket surface.

    GET  /health    liveness and load state, no secrets
    POST /session   app sends the session config, gets {wsUrl, token}
    POST /sample    one fixed sentence in an installed voice, as a WAV file
    POST /speak     a short piece of a chat answer, read aloud, as a WAV file
    WS   /ws        RTVI over protobuf frames for @pipecat-ai/websocket-transport

POST /session answers in the shape PipecatClient.startBotAndConnect() hands to
the WebSocket transport, so the client needs no glue code.
"""

import asyncio
import io
import json
import re
import time
import wave
from dataclasses import dataclass
from typing import Any

from fastapi import FastAPI, Request, WebSocket
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse, Response
from loguru import logger
from pydantic import ValidationError

from . import __version__
from .auth import TicketStore, bearer_matches, host_allowed, origin_allowed
from .config import VOICE_PATTERN, SessionConfig, describe_validation_error
from .engines import Engines
from .log import safe_error_text

MAX_BODY_BYTES = 1024 * 1024

# What a voice says when the user wants to hear it before choosing. Fixed
# here: this endpoint is not a way to make the engine say arbitrary text.
SAMPLE_TEXT = "Hello. This is how I sound when I answer you."


# Read-aloud sends an answer piece by piece, a sentence or a few, so the first
# one sounds quickly and Stop drops the rest. A piece longer than this is not a
# piece of an answer.
MAX_SPEAK_CHARS = 1200
LANGUAGE_PATTERN = re.compile(r"^[a-z]{2,20}$")


def _wav(model, state, text: str) -> bytes:
    """Blocking. `text` in the voice `state`, mono 16 bit at the model's rate."""
    import torch

    pcm = b"".join(
        (chunk.clamp(-1.0, 1.0) * 32767).to(torch.int16).numpy().tobytes()
        for chunk in model.generate_audio_stream(state, text, copy_state=True)
    )
    out = io.BytesIO()
    with wave.open(out, "wb") as wav:
        wav.setnchannels(1)
        wav.setsampwidth(2)
        wav.setframerate(int(getattr(model, "sample_rate", 24000)))
        wav.writeframes(pcm)
    return out.getvalue()


def sample_wav(engines: Engines, voice: str) -> bytes:
    """Blocking. The sample sentence in `voice`."""
    return _wav(engines.tts, engines.voice_state(voice), SAMPLE_TEXT)


def speak_wav(engines: Engines, language: str, voice: str, text: str) -> bytes:
    """Blocking. `text` in `voice`, spoken by the model of `language`."""
    model, state = engines.speech_for(language, voice)
    return _wav(model, state, text)

# WebSocket close codes in the application range.
WS_FORBIDDEN = 4403
WS_NOT_READY = 4503


@dataclass
class _Active:
    worker: Any
    relay: Any
    task: asyncio.Task


class VoiceServer:
    def __init__(self, *, token: str, origins: tuple[str, ...], port: int):
        self._token = token
        self._origins = origins
        self.port = port
        self.state = "loading"
        self.engines: Engines | None = None
        self._engines_ready = asyncio.Event()
        self._tickets = TicketStore()
        self._active: _Active | None = None
        self._closing = False
        # The speech model serves one caller at a time: a sample and a session
        # never synthesize side by side.
        self._sampling = asyncio.Lock()
        self.app = self._build_app()

    # ---- lifecycle -------------------------------------------------------

    def set_engines(self, engines: Engines) -> None:
        self.engines = engines
        self.state = "ready"
        self._engines_ready.set()

    def set_failed(self) -> None:
        self.state = "error"
        self._engines_ready.set()

    async def shutdown(self) -> None:
        """End the running session. Safe to call more than once."""
        self._closing = True
        await self._stop_active()

    async def _stop_active(self) -> None:
        active, self._active = self._active, None
        if active is None:
            return
        active.relay.cancel_all()
        try:
            await active.worker.cancel()
        except Exception as e:
            logger.warning("Session did not cancel cleanly (%s)." % safe_error_text(e))
        try:
            await asyncio.wait_for(asyncio.shield(active.task), timeout=3.0)
        except (asyncio.TimeoutError, asyncio.CancelledError, Exception):
            active.task.cancel()

    # ---- guards ----------------------------------------------------------

    def _request_refusal(self, headers) -> tuple[int, str] | None:
        """Host and Origin checks shared by HTTP and WebSocket."""
        if not host_allowed(headers.get("host"), self.port):
            return 403, "This service only answers on its loopback address."
        if not origin_allowed(headers.get("origin"), self._origins):
            return 403, "This origin is not allowed to use the voice loop."
        return None

    # ---- app -------------------------------------------------------------

    def _build_app(self) -> FastAPI:
        app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None)
        app.add_middleware(
            CORSMiddleware,
            allow_origins=list(self._origins),
            allow_methods=["GET", "POST"],
            allow_headers=["authorization", "content-type"],
            max_age=600,
        )

        @app.get("/health")
        async def health():
            return {"status": "ok", "state": self.state, "version": __version__, "session_active": self._active is not None}

        @app.post("/session")
        async def create_session(request: Request):
            refusal = self._request_refusal(request.headers)
            if refusal:
                return JSONResponse({"error": refusal[1]}, status_code=refusal[0])
            if not bearer_matches(request.headers.get("authorization"), self._token):
                return JSONResponse({"error": "Missing or wrong voice loop token."}, status_code=401)
            if self._closing:
                return JSONResponse({"error": "The voice loop is shutting down."}, status_code=503)

            body = await request.body()
            if len(body) > MAX_BODY_BYTES:
                return JSONResponse({"error": "Session configuration is too large."}, status_code=413)
            try:
                config = SessionConfig.model_validate(json.loads(body))
            except ValidationError as e:
                return JSONResponse({"error": describe_validation_error(e)}, status_code=422)
            except (ValueError, UnicodeDecodeError):
                return JSONResponse({"error": "Session configuration is not valid JSON."}, status_code=400)

            if self.state == "error":
                return JSONResponse({"error": "The voice models failed to load."}, status_code=503)
            if self.engines is not None and not self.engines.has_voice(config.voice):
                return JSONResponse({"error": "The voice %s is not installed." % config.voice}, status_code=422)

            ticket = self._tickets.issue(config)
            return {"wsUrl": "ws://127.0.0.1:%d/ws" % self.port, "token": ticket}

        @app.post("/sample")
        async def sample(request: Request):
            refusal = self._request_refusal(request.headers)
            if refusal:
                return JSONResponse({"error": refusal[1]}, status_code=refusal[0])
            if not bearer_matches(request.headers.get("authorization"), self._token):
                return JSONResponse({"error": "Missing or wrong voice loop token."}, status_code=401)
            if self._closing:
                return JSONResponse({"error": "The voice loop is shutting down."}, status_code=503)
            body = await request.body()
            if len(body) > MAX_BODY_BYTES:
                return JSONResponse({"error": "The request is too large."}, status_code=413)
            try:
                voice = json.loads(body).get("voice")
            except (ValueError, UnicodeDecodeError, AttributeError):
                return JSONResponse({"error": "The request is not valid JSON."}, status_code=400)
            if not isinstance(voice, str) or not VOICE_PATTERN.fullmatch(voice):
                return JSONResponse({"error": "The request names no voice."}, status_code=422)
            if self.state == "error":
                return JSONResponse({"error": "The voice models failed to load."}, status_code=503)
            if self.engines is None:
                return JSONResponse({"error": "The voice models are still loading."}, status_code=503)
            if not self.engines.has_voice(voice):
                return JSONResponse({"error": "The voice %s is not installed." % voice}, status_code=422)
            if self._active is not None:
                return JSONResponse({"error": "A voice session is running. Stop it to listen to a voice."}, status_code=409)
            async with self._sampling:
                try:
                    audio = await asyncio.to_thread(sample_wav, self.engines, voice)
                except Exception as e:
                    logger.error("The voice sample failed (%s)." % safe_error_text(e))
                    return JSONResponse({"error": "The voice sample could not be made (%s)." % type(e).__name__}, status_code=500)
            return Response(content=audio, media_type="audio/wav", headers={"cache-control": "no-store"})

        @app.post("/speak")
        async def speak(request: Request):
            refusal = self._request_refusal(request.headers)
            if refusal:
                return JSONResponse({"error": refusal[1]}, status_code=refusal[0])
            if not bearer_matches(request.headers.get("authorization"), self._token):
                return JSONResponse({"error": "Missing or wrong voice loop token."}, status_code=401)
            if self._closing:
                return JSONResponse({"error": "The voice loop is shutting down."}, status_code=503)
            body = await request.body()
            if len(body) > MAX_BODY_BYTES:
                return JSONResponse({"error": "The request is too large."}, status_code=413)
            try:
                raw = json.loads(body)
                voice, text, language = raw.get("voice"), raw.get("text"), raw.get("language", "english")
            except (ValueError, UnicodeDecodeError, AttributeError):
                return JSONResponse({"error": "The request is not valid JSON."}, status_code=400)
            if not isinstance(voice, str) or not VOICE_PATTERN.fullmatch(voice):
                return JSONResponse({"error": "The request names no voice."}, status_code=422)
            if not isinstance(language, str) or not LANGUAGE_PATTERN.fullmatch(language):
                return JSONResponse({"error": "The request names no language."}, status_code=422)
            if not isinstance(text, str) or not text.strip():
                return JSONResponse({"error": "The request has no text to read."}, status_code=422)
            if len(text) > MAX_SPEAK_CHARS:
                return JSONResponse({"error": "The text is too long for one piece."}, status_code=413)
            if self.state == "error":
                return JSONResponse({"error": "The voice models failed to load."}, status_code=503)
            if self.engines is None:
                return JSONResponse({"error": "The voice models are still loading."}, status_code=503)
            if not self.engines.speaks(language, voice):
                code = "voice_missing" if language == "english" else "language_missing"
                return JSONResponse(
                    {"error": "The voice %s is not installed for %s." % (voice, language.capitalize()), "code": code},
                    status_code=422,
                )
            if self._active is not None:
                return JSONResponse({"error": "A voice session is running. Read-aloud waits until it ends.", "code": "session"}, status_code=409)
            async with self._sampling:
                if await request.is_disconnected():
                    # Stop was pressed while this piece waited for the model.
                    return Response(status_code=204)
                started = time.monotonic()
                try:
                    audio = await asyncio.to_thread(speak_wav, self.engines, language, voice, text.strip())
                    # Sizes and times only, never the text.
                    logger.info("Read-aloud piece: %d chars in %s, %d ms." % (len(text.strip()), language, (time.monotonic() - started) * 1000))
                except Exception as e:
                    logger.error("Read-aloud failed (%s)." % safe_error_text(e))
                    return JSONResponse({"error": "The text could not be read aloud (%s)." % type(e).__name__}, status_code=500)
            return Response(content=audio, media_type="audio/wav", headers={"cache-control": "no-store"})

        @app.websocket("/ws")
        async def session_socket(websocket: WebSocket):
            # Closing before accept answers the handshake with HTTP 403.
            if self._closing or self._request_refusal(websocket.headers):
                await websocket.close(code=WS_FORBIDDEN)
                return
            config = self._tickets.redeem(websocket.query_params.get("token"))
            if config is None:
                await websocket.close(code=WS_FORBIDDEN)
                return
            await websocket.accept()
            await self._run_session(websocket, config)

        return app

    async def _run_session(self, websocket: WebSocket, config: SessionConfig) -> None:
        from .pipeline import build_worker, run_worker

        await self._engines_ready.wait()
        if self.engines is None or not self.engines.has_voice(config.voice) or self._closing:
            await websocket.close(code=WS_NOT_READY)
            return
        # A voice that was installed after this process started is loaded now,
        # off the event loop, and after a running sample has finished.
        async with self._sampling:
            try:
                await asyncio.to_thread(self.engines.voice_state, config.voice)
            except Exception as e:
                logger.error("The voice %s could not be loaded (%s)." % (config.voice, safe_error_text(e)))
                await websocket.close(code=WS_NOT_READY)
                return

        # One conversation at a time. A new session (for example after a
        # webview reload) replaces the old one.
        await self._stop_active()

        worker, relay = build_worker(websocket, config, self.engines)
        task = asyncio.current_task()
        assert task is not None
        active = _Active(worker=worker, relay=relay, task=task)
        self._active = active
        # What the model is shown, not what is registered: with the agent
        # switched off the app registers its tools and shows none of them.
        shown = len(config.tools) if config.active_tools is None else len(config.active_tools)
        logger.info("Session started (%d tools offered)." % shown)
        try:
            await run_worker(worker)
        except asyncio.CancelledError:
            raise
        except Exception as e:
            logger.error("Session ended with an error (%s)." % safe_error_text(e))
        finally:
            relay.cancel_all()
            if self._active is active:
                self._active = None
            logger.info("Session ended.")
