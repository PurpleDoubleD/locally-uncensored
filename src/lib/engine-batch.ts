// GH #292: the batch size of the LU Engine, the one number for `-b` and `-ub`
// (src-tauri/src/commands/engine.rs, BATCH_SIZES). Bigger reads a long prompt
// faster and takes more memory; 0 leaves llama.cpp its own choice.

/** The sizes Settings offers. Rust passes only these and treats any other as auto. */
export const ENGINE_BATCH_SIZES = [128, 256, 512, 1024, 2048, 4096] as const

/** A stored value as the engine will use it: one of the list, else 0 (auto). */
export function engineBatchSize(v: unknown): number {
  return typeof v === 'number' && (ENGINE_BATCH_SIZES as readonly number[]).includes(v) ? v : 0
}

/** The threads choice as a list: auto, then 1 up to the processor's threads (and a stored larger value). */
export function engineThreadChoices(cores: number, stored: number): number[] {
  const top = Math.max(1, Math.min(256, Math.floor(cores) || 1))
  const list = [-1, ...Array.from({ length: top }, (_, i) => i + 1)]
  if (stored > top) list.push(stored)
  return list
}
