"""GH #400 gegen das unveraenderte ComfyUI v0.46.0, mit nachgestellter Karte.

python -I -B amd-int8-400-probe.py <ComfyUI> <__init__.py des LU-Pakets> <ohne|sampler|mit|kann>

Nachgestellt ist nur die Karte: PyTorch gilt als ROCm-Bau, und `torch._int_mm`
bricht mit der Zeile des Melders ab. Alles andere ist ComfyUIs eigener Code.
  ohne     ComfyUI, wie es ist
  sampler  nur supports_int8_compute abgeschaltet (Vorschlag im Issue)
  mit      das Paket von LU
  kann     das Paket von LU auf einer Karte, die int8 kann
"""
import importlib.util
import json
import logging
import sys
from types import SimpleNamespace

comfy_dir, pack, mode = sys.argv[1:4]
sys.argv = ["main.py", "--cpu"]
sys.path.insert(0, comfy_dir)
logging.basicConfig(level=logging.WARNING, format="  log: %(message)s")

import torch
import comfy.options
comfy.options.enable_args_parsing()
import comfy.model_management as mm
import comfy.ops
import comfy.sd
from comfy.ldm.minimax.vae import MiniMaxH3VideoVAE
from comfy.quant_ops import QuantizedTensor

LINE = "CUDA error: HIPBLAS_STATUS_INVALID_VALUE when calling `hipblasLtMatmulAlgoGetHeuristic( ltHandle, ...)`"
torch.version.hip = "7.2"
mm.cpu_state = mm.CPUState.GPU
mm.get_torch_device = lambda: torch.device("cpu")
real, calls = torch._int_mm, []


def int_mm(a, b):
    calls.append(1)
    if mode != "kann":
        raise RuntimeError(LINE)
    return real(a, b)


torch._int_mm = int_mm
if hasattr(torch, "int8_mm"):
    torch.int8_mm = int_mm
logging.getLogger().setLevel(logging.INFO)
if mode == "sampler":
    mm.supports_int8_compute = lambda device=None: False
elif mode in ("mit", "kann"):
    spec = importlib.util.spec_from_file_location("lu_amd_int8", pack)
    spec.loader.exec_module(importlib.util.module_from_spec(spec))
torch.manual_seed(0)


def quantized(sd, wanted):
    """Every wanted 2-D weight as the int8 ConvRot files carry it."""
    out = {}
    for k, v in sd.items():
        name = k[: -len(".weight")]
        if k.endswith(".weight") and v.ndim == 2 and wanted(name):
            q = QuantizedTensor.from_float(v.float(), "TensorWiseINT8Layout", per_channel=True, convrot=True, convrot_groupsize=256)
            out[k] = q._qdata
            out[name + ".weight_scale"] = q._params.scale
            conf = {"format": "int8_tensorwise", "convrot": True, "convrot_groupsize": 256}
            out[name + ".comfy_quant"] = torch.tensor(list(json.dumps(conf).encode()), dtype=torch.uint8)
        else:
            out[k] = v
    return out


def show(what, run):
    calls.clear()
    try:
        got, want = run()
        err = ((got - want).norm() / want.norm()).item()
        print(f"{what}: laeuft, Abweichung zu Gleitkomma {err:.4f}, int8-Aufrufe {len(calls)}")
    except RuntimeError as e:
        print(f"{what}: BRICHT AB, {str(e)[:60]}")


def sampler():
    w = torch.randn(1024, 1024) / 32
    ops = comfy.ops.pick_operations(torch.float32, torch.float32, model_config=SimpleNamespace(quant_config={"mixed_ops": True}))
    layer = ops.Linear(1024, 1024, bias=False)
    layer.load_state_dict({k[2:]: v for k, v in quantized({"l.weight": w}, lambda n: True).items()})
    x = torch.randn(2, 16, 1024)
    return layer(x), x @ w.T


def decoder():
    plain = MiniMaxH3VideoVAE(num_layers=1, encoder=False)
    for p in plain.parameters():
        torch.nn.init.normal_(p, std=0.02)
    sd = {k: v.clone() for k, v in plain.state_dict().items()}
    latent = torch.randn(1, 24, 2, 4, 4)
    out = []
    for d in (sd, quantized(sd, lambda n: ".transformer_blocks." in n)):
        vae = comfy.sd.VAE(sd={k: v.clone() for k, v in d.items()}, device=torch.device("cpu"), dtype=torch.float32)
        out.append(vae.decode(latent).float())
    return out[1], out[0]


with torch.no_grad():
    show("Sampling (pick_operations)", sampler)
    show("Video-Decoder von MiniMax H3", decoder)
