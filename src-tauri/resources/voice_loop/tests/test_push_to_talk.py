"""Push to talk (W52, 3.1.4): the turn ends when the key comes up.

Hands-free, Smart Turn decides when a sentence is over. With push to talk a
pause while the key is held never ends the turn, and letting go ends it as
soon as the words are in."""

from dataclasses import dataclass

from pipecat.frames.frames import (
    DataFrame,
    LLMContextFrame,
    TranscriptionFrame,
    VADUserStartedSpeakingFrame,
    VADUserStoppedSpeakingFrame,
)
from pipecat.pipeline.pipeline import Pipeline
from pipecat.processors.aggregators.llm_context import LLMContext
from pipecat.processors.aggregators.llm_response_universal import LLMContextAggregatorPair
from pipecat.processors.frame_processor import FrameDirection, FrameProcessor
from pipecat.tests.utils import SleepFrame, run_test

from lu_voice_loop.commands import VoiceCommandGate
from lu_voice_loop.config import SessionConfig
from lu_voice_loop.pipeline import PushToTalkStopStrategy, SessionControl, turn_strategies, user_turn_params

STEP = SleepFrame(0.05)


@dataclass
class KeyFrame(DataFrame):
    """The app's "talk" message, as a frame so it can sit between the others."""

    held: bool = False


@dataclass
class MarkFrame(DataFrame):
    """Passes through: what comes after it came after the test's last step."""


class Key(FrameProcessor):
    def __init__(self, stop: PushToTalkStopStrategy):
        super().__init__()
        self._stop = stop

    async def process_frame(self, frame, direction: FrameDirection):
        await super().process_frame(frame, direction)
        if isinstance(frame, KeyFrame):
            await self._stop.set_held(frame.held)
            return
        await self.push_frame(frame, direction)


def heard(text: str) -> TranscriptionFrame:
    return TranscriptionFrame(text, "user", "2026-11-27T00:00:00Z", finalized=True)


def config(**extra) -> SessionConfig:
    return SessionConfig(llm={"base_url": "http://127.0.0.1:1/v1", "model": "m"}, **extra)


async def asked_after(frames) -> list:
    async def notify(_data):
        pass

    strategies, stop = turn_strategies(config(push_to_talk=True))
    gate = VoiceCommandGate(notify)
    params = user_turn_params(gate, user_turn_strategies=strategies, user_turn_stop_timeout=5.0)
    user = LLMContextAggregatorPair(LLMContext(), user_params=params).user()
    down, _ = await run_test(Pipeline([Key(stop), gate, user]), frames_to_send=[*frames, MarkFrame()])
    # Only what was asked before the end of the test: the pipeline's own
    # shutdown hands over an open turn, which is not the key's doing.
    before = down[: next(i for i, f in enumerate(down) if isinstance(f, MarkFrame))]
    return [f for f in before if isinstance(f, LLMContextFrame)]


async def test_a_pause_while_the_key_is_held_does_not_end_the_turn():
    asked = await asked_after([
        KeyFrame(held=True), VADUserStartedSpeakingFrame(), STEP, heard("Tell me"), VADUserStoppedSpeakingFrame(),
        # A long pause, the key still down.
        SleepFrame(0.8),
    ])
    assert asked == []
    # The same pause with the key up ends the turn: it is the key that held it.
    asked = await asked_after([
        VADUserStartedSpeakingFrame(), STEP, heard("Tell me"), VADUserStoppedSpeakingFrame(), SleepFrame(0.8),
    ])
    assert len(asked) == 1


async def test_letting_go_ends_the_turn_at_once():
    asked = await asked_after([
        KeyFrame(held=True), VADUserStartedSpeakingFrame(), STEP, heard("Tell me a joke."), VADUserStoppedSpeakingFrame(),
        SleepFrame(0.5), KeyFrame(held=False), SleepFrame(0.1),
    ])
    assert len(asked) == 1


async def test_let_go_before_the_words_are_in_the_turn_ends_with_them():
    asked = await asked_after([
        KeyFrame(held=True), VADUserStartedSpeakingFrame(), STEP, VADUserStoppedSpeakingFrame(), KeyFrame(held=False),
        SleepFrame(0.4),
    ])
    assert asked == []
    asked = await asked_after([
        KeyFrame(held=True), VADUserStartedSpeakingFrame(), STEP, VADUserStoppedSpeakingFrame(), KeyFrame(held=False),
        SleepFrame(0.3), heard("Hello."), SleepFrame(0.4),
    ])
    assert len(asked) == 1


def test_hands_free_keeps_pipecats_own_turn_detection():
    assert config().push_to_talk is False
    assert turn_strategies(config()) == (None, None)
    strategies, stop = turn_strategies(config(push_to_talk=True))
    assert strategies.stop == [stop]
    assert isinstance(stop, PushToTalkStopStrategy)


async def test_the_talk_message_reaches_the_strategy_and_nothing_else_does():
    _, stop = turn_strategies(config(push_to_talk=True))
    control = SessionControl(worker=None, llm=None, gate=None, push_to_talk=stop)
    await control.handle("talk", {"held": True})
    assert stop.held is True
    await control.handle("talk", {"held": "yes"})
    assert stop.held is True
    await control.handle("talk", {"held": False})
    assert stop.held is False
    # Hands-free the message changes nothing.
    await SessionControl(worker=None, llm=None, gate=None).handle("talk", {"held": True})
