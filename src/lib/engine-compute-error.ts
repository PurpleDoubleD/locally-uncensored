/**
 * llama.cpp's "Compute error.": the model is loaded, the engine is alive, and
 * its backend still cannot compute.
 *
 * `tools/server/server-context.cpp` (`decode()`) answers a `llama_process`
 * result below -1 with exactly this sentence, as HTTP 500:
 * `{"error":{"code":500,"message":"Compute error.","type":"server_error"}}`.
 * It is NOT an over-long prompt ("Context size has been exceeded.") and not a
 * malformed batch ("Invalid input batch."): those have their own words. -2 is
 * an allocation that failed (`GGML_STATUS_ALLOC_FAILED`) and -3 a backend
 * compute that failed (`GGML_STATUS_FAILED`); an out-of-memory command buffer
 * and a broken GPU kernel both end here.
 *
 * On Metal it is sticky: one failed command buffer leaves the backend in its
 * error state (llama.cpp issue #32759), `/health` still answers 200, the
 * process is still alive, and EVERY later request gets this same 500 until
 * the process is replaced. A plain retry cannot help - only a restart can.
 *
 * Pure on purpose, apart from the stores and the provider: it is the one
 * reading rule for the response text, and every unit test can call it without
 * a Tauri backend.
 */
export function isBuiltinComputeError(text: string): boolean {
  return /\bcompute error\b/i.test(String(text ?? ''))
}
