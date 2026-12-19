"""What the user shows Voice: a still of the camera or of the shared screen.

The webview owns the camera and the screen share, as it owns the microphone.
While the user has one of them switched on, the app sends the newest still
with a client message ("sight") when the user starts and when they stop
speaking. This process keeps only that one still, in memory, and hands it to
the chat model with the user's next words. Nothing else ever sees it: it is
not logged, not sent back to the app, and not kept on disk. When the model is
on this machine the picture never leaves it; when the user picked a cloud
model, that model is the only place it goes.

One picture per turn is enough for a model to answer "what do you see" or
"what is this error on my screen", and a context full of pictures would fill
the window of a local model within a few turns. So the picture of an earlier
turn is taken out again before the next request, and a short note stands in
its place.
"""

from typing import Any

# The app sends a JPEG of at most 1280 pixels on its long edge, well under
# a megabyte. Anything larger is not a still of ours.
MAX_IMAGE_CHARS = 3_000_000

IMAGE_PREFIXES = ("data:image/jpeg;base64,", "data:image/png;base64,", "data:image/webp;base64,")

KINDS = ("camera", "screen")

# Said with the picture, in the user's voice, so the model knows what it looks at.
SAYS = {
    "camera": "(My camera shows this right now.)",
    "screen": "(This is my screen right now.)",
}

# Stands where the picture of an earlier turn was.
EARLIER = "(I showed a picture here.)"


def _is_picture(part: Any) -> bool:
    return isinstance(part, dict) and part.get("type") == "image_url"


def _has_picture(message: Any) -> bool:
    return isinstance(message, dict) and isinstance(message.get("content"), list) and any(_is_picture(p) for p in message["content"])


def _without_picture(message: dict) -> dict:
    texts = [p.get("text", "") for p in message["content"] if isinstance(p, dict) and p.get("type") == "text"]
    text = " ".join(t for t in texts if t).strip()
    return {**message, "content": (text + " " + EARLIER).strip()}


class Sight:
    """The newest still the app sent, or nothing."""

    def __init__(self) -> None:
        self._image: str | None = None
        self._kind: str = "camera"

    @property
    def showing(self) -> bool:
        return self._image is not None

    def set(self, data: Any) -> None:
        """A new still, or None when the user switched the camera or the screen off.

        A malformed message clears what was kept: a picture the user meant
        to take away must not go out because the message that said so was odd.
        """
        data = data if isinstance(data, dict) else {}
        image, kind = data.get("image"), data.get("kind")
        if (
            isinstance(image, str)
            and len(image) <= MAX_IMAGE_CHARS
            and image.startswith(IMAGE_PREFIXES)
            and kind in KINDS
        ):
            self._image, self._kind = image, kind
        else:
            self._image = None

    def apply(self, messages: list) -> list | None:
        """The messages of the next request, with at most one picture in them.

        The picture of an earlier turn leaves the context. The newest still
        goes with the user's words when they are the last message, that is
        when the user just spoke. The follow-up request after a tool call
        keeps the picture of its turn and gets no newer one.

        Returns the new list, or None when nothing had to change.
        """
        last_user = max((i for i, m in enumerate(messages) if isinstance(m, dict) and m.get("role") == "user"), default=None)
        changed = False
        out = list(messages)
        for i, message in enumerate(out):
            if i != last_user and isinstance(message, dict) and message.get("role") == "user" and _has_picture(message):
                out[i] = _without_picture(message)
                changed = True
        if self._image is not None and last_user is not None and last_user == len(out) - 1:
            message = out[last_user]
            words = message.get("content")
            if isinstance(words, str) and words.strip() and not _has_picture(message):
                out[last_user] = {
                    **message,
                    "content": [
                        {"type": "text", "text": words.strip() + "\n\n" + SAYS[self._kind]},
                        {"type": "image_url", "image_url": {"url": self._image}},
                    ],
                }
                changed = True
        return out if changed else None
