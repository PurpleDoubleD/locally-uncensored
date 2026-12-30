"""The int8 pack (GH #400) against a stand-in of torch and ComfyUI.

python3 -m unittest discover -v -s src-tauri/resources/comfy_nodes/tests

The same pack against the real ComfyUI v0.46.0: nachweise/400/amd-int8-400-probe.py.
"""
import importlib.util
import sys
import unittest
from pathlib import Path
from types import ModuleType, SimpleNamespace
from unittest import mock

PACK = Path(__file__).parents[1] / "lu_amd_int8" / "__init__.py"
LINE = "CUDA error: HIPBLAS_STATUS_INVALID_VALUE when calling `hipblasLtMatmulAlgoGetHeuristic(...)`"
INT8 = {"int8_tensorwise", "convrot_w4a4", "asym_w4a8_int8"}


class OutOfMemoryError(RuntimeError):
    pass


def load(int_mm, amd=True, ops=None):
    """Load the pack; returns ComfyUI's two modules and the list of tests the card got."""
    asked = []

    def _int_mm(a, b):
        asked.append(a)
        return int_mm()

    torch = ModuleType("torch")
    torch.int8 = "int8"
    torch.OutOfMemoryError = OutOfMemoryError
    torch._int_mm = _int_mm
    torch.ones = lambda shape, dtype, device: (shape, dtype, str(device))
    torch.cuda = SimpleNamespace(current_device=lambda: 0)

    class Device:
        def __init__(self, kind, index=None):
            if isinstance(kind, Device):
                kind, index = kind.type, kind.index
            elif ":" in kind:
                kind, index = kind.split(":")
            self.type, self.index = kind, index

        def __str__(self):
            return self.type if self.index is None else f"{self.type}:{self.index}"

    torch.device = Device
    mm = ModuleType("comfy.model_management")
    mm.is_amd = lambda: amd
    mm.get_torch_device = lambda: Device("cuda", 0)
    mm.supports_int8_compute = lambda device=None: str(device) != "cpu"
    if ops is None:
        ops = ModuleType("comfy.ops")
        ops._GROUPED_INT8_FORMATS = {"asym_w4a8_int8": 4}

        def mixed_precision_ops(quant_config={}, compute_dtype=None, full_precision_mm=False, disabled=[]):
            return SimpleNamespace(quant=quant_config, dtype=compute_dtype, disabled=set(disabled))

        ops.mixed_precision_ops = mixed_precision_ops
    comfy = ModuleType("comfy")
    comfy.model_management, comfy.ops = mm, ops
    modules = {"torch": torch, "comfy": comfy, "comfy.model_management": mm, "comfy.ops": ops}
    patch = mock.patch.dict(sys.modules, modules)
    patch.start()
    unittest.addModuleCleanup(patch.stop)
    spec = importlib.util.spec_from_file_location("lu_amd_int8", PACK)
    pack = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(pack)
    assert pack.NODE_CLASS_MAPPINGS == {}
    return mm, ops, asked


def fails(error):
    def run():
        raise error

    return run


class Pack(unittest.TestCase):
    def test_a_card_without_int8_math_gets_every_int8_format_converted(self):
        mm, ops, asked = load(fails(RuntimeError(LINE)))
        self.assertFalse(mm.supports_int8_compute())
        self.assertFalse(mm.supports_int8_compute("cuda"))
        # The way comfy/sd.py builds the H3 video decoder: nothing named as disabled.
        self.assertEqual(ops.mixed_precision_ops({"mixed_ops": True}, "fp16").disabled, INT8)
        # And the way of the model itself: what was named stays named.
        made = ops.mixed_precision_ops({"a": 1}, "fp16", disabled={"nvfp4"})
        self.assertEqual((made.quant, made.dtype, made.disabled), ({"a": 1}, "fp16", INT8 | {"nvfp4"}))
        self.assertEqual(len(asked), 1, "the card is asked once")

    def test_a_card_that_can_is_left_alone(self):
        mm, ops, asked = load(lambda: "ok")
        self.assertTrue(mm.supports_int8_compute())
        self.assertEqual(ops.mixed_precision_ops({}, "fp16", disabled={"nvfp4"}).disabled, {"nvfp4"})
        self.assertEqual(len(asked), 1)

    def test_a_full_card_is_asked_again(self):
        answers = [fails(OutOfMemoryError("HIP out of memory")), fails(RuntimeError(LINE))]
        mm, _, _ = load(lambda: answers.pop(0)())
        self.assertTrue(mm.supports_int8_compute())
        self.assertFalse(mm.supports_int8_compute())

    def test_what_comfyui_refuses_itself_stays_refused_unasked(self):
        mm, _, asked = load(lambda: "ok")
        self.assertFalse(mm.supports_int8_compute("cpu"))
        self.assertEqual(asked, [])

    def test_other_vendors_keep_comfyuis_own_functions(self):
        mm, ops, asked = load(fails(RuntimeError(LINE)), amd=False)
        self.assertTrue(mm.supports_int8_compute())
        self.assertEqual(ops.mixed_precision_ops().disabled, set())
        self.assertEqual(asked, [])

    def test_a_comfyui_built_otherwise_still_starts(self):
        old = ModuleType("comfy.ops")
        old.mixed_precision_ops = lambda quant_config, compute_dtype: "own"
        mm, ops, _ = load(fails(RuntimeError(LINE)), ops=old)
        self.assertEqual(ops.mixed_precision_ops({}, None), "own")
        self.assertTrue(mm.supports_int8_compute())
        load(fails(RuntimeError(LINE)), ops=ModuleType("comfy.ops"))  # no such function at all


if __name__ == "__main__":
    unittest.main()
