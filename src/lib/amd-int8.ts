/**
 * An int8 model on an AMD card that has no int8 math (GH #400).
 *
 * An RX 6650 XT on Fedora ended every MiniMax H3 run in "CUDA error:
 * HIPBLAS_STATUS_INVALID_VALUE when calling hipblasLtMatmulAlgoGetHeuristic".
 * PyTorch multiplies int8 weights through AMD's hipBLASLt on every AMD card,
 * also on the ones hipBLASLt has no kernels for: RDNA 2 (gfx103x, see
 * torch_wheels.rs) and older. ComfyUI v0.46.0, the release LU installs, only
 * turns its int8 math off on the processor, on Apple, on Intel and on iXuCA
 * (comfy/model_management.py, supports_int8_compute), so the run fails at its
 * first step. The fault is upstream: pytorch/pytorch#204634.
 *
 * A ComfyUI that LU starts runs these models all the same: LU hands it a pack
 * that turns the weights into floating point layer by layer
 * (src-tauri/src/commands/comfy_int8.rs). So this text is for a ComfyUI that
 * did not get the pack: started by the user, on another machine, or before
 * the update.
 *
 * ComfyUI says nothing about int8, so the raw line never goes out. "Most
 * likely" stays in the text: the same status has other causes on a card that
 * does have the kernels.
 */

export function isAmdInt8Error(message: string | null | undefined): boolean {
  const m = String(message ?? '').toLowerCase()
  return m.includes('hipblas_status_invalid_value') && m.includes('hipblaslt')
}

export type AmdInt8Kind = 'image' | 'video' | 'other'

/** Models LU offers whose files are all in another format than int8, by the
 *  start of their name under Models. The test holds them against the bundles. */
export const NO_INT8_MODELS: Record<Exclude<AmdInt8Kind, 'other'>, readonly string[]> = {
  image: ['Juggernaut XL', 'Z-Image Turbo'],
  video: ['FramePack F1', 'Wan 2.2 · TI2V 5B'],
}

export function amdInt8FailureText(kind: AmdInt8Kind): string {
  const examples = kind === 'other' ? '' : `, for example ${NO_INT8_MODELS[kind].join(' or ')}`
  return 'This ComfyUI cannot run the model on your AMD card. The model, or a part it loads, is an int8 file, and AMD\'s software has no int8 support for some cards, the RX 6000 series among them. '
    + 'A ComfyUI that LU starts itself gets around that, so this one was most likely started outside LU. Close it and start ComfyUI from Create in LU. '
    + `If that is not possible, pick a model without int8 in its file names${examples}. `
    + 'Or set Settings, Hardware, ComfyUI GPU to Force CPU: much slower, and only for models that fit into the system memory.'
}
