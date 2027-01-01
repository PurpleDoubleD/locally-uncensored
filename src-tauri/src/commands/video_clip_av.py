"""Still frames, length and size of a clip, read with ComfyUI's own PyAV.

LU writes this file into a private temp folder and runs it with ComfyUI's
Python (``python -I video_clip_av.py FILE FORMAT OUT PICK``) when the app
window cannot decode a clip and there is no ffmpeg that can (A191). PyAV
(``av``) carries its own decoders, and both it and Pillow are in ComfyUI's
requirements.txt, so a computer that runs ComfyUI has them.

PICK is ``even:N`` (the middle of each of N equal parts), ``at:T`` (seconds),
``last`` or ``probe``. The frames go to OUT as 0.png, 1.png ..., upright as a
player shows them. For ``probe``, OUT/facts.json gets seconds, width, height.
"""

import json
import os
import sys

import av


def turn_of(frame):
    """Degrees a decoded frame is stored turned; 0 on a PyAV that cannot say."""
    return int(round(float(getattr(frame, "rotation", 0) or 0))) % 360


def seconds_of(box, stream):
    if box.duration:
        return box.duration / 1000000.0
    if stream.duration:
        return float(stream.duration * stream.time_base)
    # A browser's recording has no length in its head: count to its end.
    first = last = None
    for packet in box.demux(stream):
        if packet.pts is not None:
            first = packet.pts if first is None else min(first, packet.pts)
            last = packet.pts if last is None else max(last, packet.pts)
    box.seek(0)
    return float((last - first) * stream.time_base) if last is not None else 0.0


def frame_at(box, stream, start, at):
    """The frame on screen `at` seconds into the clip; past the end, the last."""
    box.seek(int(max(0.0, start + at) * 1000000), backward=True)
    shown = None
    for frame in box.decode(stream):
        if shown is not None and frame.time is not None and frame.time > start + at:
            break
        shown = frame
    return shown


def main():
    path, form, out, pick = sys.argv[1:5]
    with av.open(path, format=form) as box:
        stream = box.streams.video[0]
        stream.thread_type = "AUTO"
        start = (box.start_time or 0) / 1000000.0
        if pick == "probe":
            seconds = seconds_of(box, stream)
            frame = frame_at(box, stream, start, 0.0)
            size = (frame.width, frame.height)
            if turn_of(frame) % 180 == 90:
                size = size[::-1]
            with open(os.path.join(out, "facts.json"), "w") as f:
                json.dump({"seconds": seconds, "width": size[0], "height": size[1]}, f)
            return
        kind, _, value = pick.partition(":")
        if kind == "at":
            times = [float(value)]
        else:
            seconds = seconds_of(box, stream)
            if seconds <= 0:
                raise ValueError("no length")
            n = int(value) if kind == "even" else 1
            times = [(i + 0.5) * seconds / n for i in range(n)] if kind == "even" else [seconds]
        for i, at in enumerate(times):
            frame = frame_at(box, stream, start, at)
            picture = frame.to_image()
            turn = turn_of(frame)
            if turn:
                picture = picture.rotate(turn, expand=True)
            picture.save(os.path.join(out, "%d.png" % i), compress_level=1)


main()
