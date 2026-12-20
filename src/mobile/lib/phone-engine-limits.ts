// The phone engine (llama-cpp-2 0.1.154) is older than these models and cannot
// load them. The name stops a download before gigabytes arrive. An imported file
// with another name is refused by its GGUF head in engine_inproc.rs, with the
// same sentence.

const REMOTE_ONLY: ReadonlyArray<{ label: string; test: RegExp }> = [
  { label: 'Inkling 2 Mini', test: /inkling[-_ ]?2/i },
  { label: 'Muse Glimmer', test: /muse[-_ ]?glimmer/i },
]

/** The sentence for a model that runs only through Remote, or null when the phone may try it. */
export function remoteOnlyReason(...names: Array<string | null | undefined>): string | null {
  const hit = REMOTE_ONLY.find(({ test }) => names.some((name) => !!name && test.test(name)))
  return hit ? `${hit.label} does not run on this phone. Use it through Remote from your computer.` : null
}
