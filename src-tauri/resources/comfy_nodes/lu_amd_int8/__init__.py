"""int8 models on AMD cards without int8 math (GH #400). Handed to ComfyUI by LU.

PyTorch multiplies int8 weights through AMD's hipBLASLt on every AMD card, also
on those hipBLASLt has no kernels for (RX 6000 and older): the first step of
every int8 model ends in HIPBLAS_STATUS_INVALID_VALUE. ComfyUI has a way around
it, the one it takes on a Mac: the weights stay int8 in memory and each layer is
turned into floating point just before it runs. It does not take it on AMD.

This asks the card once whether it can multiply int8, and takes that way when it
cannot. A card that can is left alone, and so is every other vendor. Once
ComfyUI asks for itself, its own answer is "no" already and nothing is asked here.

Two places, because ComfyUI builds some parts without asking
`supports_int8_compute`: the video decoder of MiniMax H3 in comfy/sd.py and two
music text encoders. Those only get past this through `mixed_precision_ops`.

No nodes: a pack is how code reaches ComfyUI without a change to its files.
"""
import functools
import inspect
import logging

NODE_CLASS_MAPPINGS = {}

_works = {}


def _card_multiplies_int8(device=None):
    import torch
    import comfy.model_management as mm

    device = torch.device(mm.get_torch_device() if device is None else device)
    if device.type == "cuda" and device.index is None:
        device = torch.device("cuda", torch.cuda.current_device())
    key = str(device)
    if key not in _works:
        a = torch.ones((32, 32), dtype=torch.int8, device=device)
        try:
            torch._int_mm(a, a)
            _works[key] = True
        except torch.OutOfMemoryError:
            return True  # says nothing about int8, so it is asked again
        except RuntimeError as e:
            _works[key] = False
            logging.info("LU: %s cannot multiply int8 (%s). int8 models run converted, layer by layer.", key, str(e).splitlines()[0][:80])
    return _works[key]


def _install():
    import comfy.model_management as mm
    import comfy.ops as ops

    if not mm.is_amd():
        return
    supports = mm.supports_int8_compute
    build = ops.mixed_precision_ops
    signature = inspect.signature(build)
    if "disabled" not in signature.parameters:
        return
    int8_formats = {"int8_tensorwise", "convrot_w4a4"} | set(getattr(ops, "_GROUPED_INT8_FORMATS", ()))

    @functools.wraps(supports)
    def supports_int8_compute(device=None):
        return supports(device) and _card_multiplies_int8(device)

    @functools.wraps(build)
    def mixed_precision_ops(*args, **kwargs):
        call = signature.bind(*args, **kwargs)
        if not _card_multiplies_int8():
            call.arguments["disabled"] = set(call.arguments.get("disabled", ())) | int8_formats
        return build(*call.args, **call.kwargs)

    mm.supports_int8_compute = supports_int8_compute
    ops.mixed_precision_ops = mixed_precision_ops


try:
    _install()
except Exception as e:  # never in the way of ComfyUI, whatever release it is
    logging.info("LU: int8 on AMD is left as ComfyUI has it (%s: %s).", type(e).__name__, e)
