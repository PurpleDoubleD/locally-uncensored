"""Camera and screen in a voice session (GitHub #237): one still per turn,
to the chat model of the session and to nothing else."""

import base64
import io
import json
import logging

from conftest import quiet_test_logging
from lu_voice_loop.log import setup_logging
from lu_voice_loop.sight import EARLIER, MAX_IMAGE_CHARS, SAYS, Sight
from wire import client_message, message_frame, rtvi

# A real 1x1 JPEG is not needed: the model server of the test only looks at the text.
STILL = "data:image/jpeg;base64," + base64.b64encode(b"\xff\xd8\xff\xe0 still of the test \xff\xd9").decode()
OTHER = "data:image/jpeg;base64," + base64.b64encode(b"\xff\xd8\xff\xe0 a later still \xff\xd9").decode()


def say(text: str) -> bytes:
    return message_frame(rtvi("send-text", {"content": text, "options": {"run_immediately": True, "audio_response": True}}))


def pictures(body: dict) -> list[str]:
    return [
        part["image_url"]["url"]
        for message in body["messages"] if isinstance(message.get("content"), list)
        for part in message["content"] if part.get("type") == "image_url"
    ]


# ---- the still and the context, without a session -----------------------

def test_the_still_goes_with_the_words_the_user_just_said():
    sight = Sight()
    sight.set({"kind": "screen", "image": STILL})
    out = sight.apply([{"role": "system", "content": "Be brief."}, {"role": "user", "content": "What is this error?"}])
    assert out[0] == {"role": "system", "content": "Be brief."}
    assert out[1]["content"] == [
        {"type": "text", "text": "What is this error?\n\n" + SAYS["screen"]},
        {"type": "image_url", "image_url": {"url": STILL}},
    ]


def test_the_picture_of_an_earlier_turn_leaves_the_context():
    sight = Sight()
    sight.set({"kind": "camera", "image": STILL})
    first = sight.apply([{"role": "user", "content": "What do you see?"}])
    sight.set({"kind": "camera", "image": OTHER})
    second = sight.apply([*first, {"role": "assistant", "content": "A mug."}, {"role": "user", "content": "And now?"}])
    assert second[0] == {"role": "user", "content": "What do you see?\n\n" + SAYS["camera"] + " " + EARLIER}
    assert pictures({"messages": second}) == [OTHER]


def test_after_a_tool_call_the_turn_keeps_its_picture_and_gets_no_newer_one():
    sight = Sight()
    sight.set({"kind": "screen", "image": STILL})
    turn = sight.apply([{"role": "user", "content": "Search for this error."}])
    sight.set({"kind": "screen", "image": OTHER})
    follow_up = [*turn, {"role": "assistant", "content": "", "tool_calls": [{"id": "c1"}]}, {"role": "tool", "tool_call_id": "c1", "content": "found"}]
    assert sight.apply(follow_up) is None


def test_nothing_is_shown_once_the_user_switched_it_off_or_the_message_is_odd():
    sight = Sight()
    sight.set({"kind": "camera", "image": STILL})
    sight.set({"kind": "camera", "image": None})
    assert not sight.showing
    assert sight.apply([{"role": "user", "content": "Hello"}]) is None
    for odd in (
        {"kind": "camera", "image": "https://example.com/a.jpg"},
        {"kind": "camera", "image": "data:text/html;base64,PGgxPg=="},
        {"kind": "microphone", "image": STILL},
        {"kind": "camera", "image": "data:image/jpeg;base64," + "A" * MAX_IMAGE_CHARS},
        "not a dict",
    ):
        sight.set({"kind": "camera", "image": STILL})
        sight.set(odd)
        assert not sight.showing, odd


# ---- a real session ----------------------------------------------------

async def test_the_still_reaches_the_chat_model_and_nothing_else(harness):
    # The log of the process as the app runs it.
    log = io.StringIO()
    root = logging.getLogger()
    handlers, level = root.handlers[:], root.level
    setup_logging(log)
    async with harness.session() as s:
        await s.send(client_message("sight", {"kind": "camera", "image": STILL}))
        await s.send(say("What am I holding?"))
        await s.wait_for("bot-stopped-speaking")
        sent_back = json.dumps(s.messages)
    quiet_test_logging()
    root.handlers[:], root.level = handlers, level

    # The model server of the session, the place the user chose, has it.
    assert pictures(harness.llm.requests[-1]) == [STILL]
    # The app hears nothing of it again, and no log line carries it.
    assert STILL not in sent_back
    assert "still of the test" not in sent_back
    assert log.getvalue() and STILL[23:63] not in log.getvalue()


async def test_a_session_without_a_still_sends_text_only(harness):
    async with harness.session() as s:
        await s.send(client_message("sight", {"kind": "screen", "image": STILL}))
        await s.send(client_message("sight", {"kind": "screen", "image": None}))
        await s.send(say("Hello"))
        await s.wait_for("bot-stopped-speaking")
    assert all(pictures(body) == [] for body in harness.llm.requests)


async def test_each_turn_carries_only_its_own_still(harness):
    async with harness.session() as s:
        await s.send(client_message("sight", {"kind": "screen", "image": STILL}))
        await s.send(say("What is on my screen?"))
        await s.wait_for("bot-stopped-speaking")
        await s.send(client_message("sight", {"kind": "screen", "image": OTHER}))
        await s.send(say("And now?"))
        await s.wait_for("bot-stopped-speaking", count=2)
    first, second = harness.llm.requests[0], harness.llm.requests[-1]
    assert pictures(first) == [STILL]
    assert pictures(second) == [OTHER]


async def test_a_model_on_ollama_gets_the_still_on_its_own_chat_api(harness):
    config = harness.config(llm={"base_url": harness.llm_url, "model": "fake", "ollama_num_ctx": 8192})
    async with harness.session(config) as s:
        await s.send(client_message("sight", {"kind": "camera", "image": STILL}))
        await s.send(say("What do you see?"))
        await s.wait_for("bot-stopped-speaking")
    sent = [image for message in harness.llm.native_requests[-1]["messages"] for image in message.get("images", [])]
    assert sent == [STILL.split(",", 1)[1]]
