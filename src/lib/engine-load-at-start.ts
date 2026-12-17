// B3 (3.1.9): LU loads the chosen LU Engine chat model at start
// (hooks/useModels.ts, resumeBuiltinEngines). 3.1.8 on purple held 8.3 GB of
// RAM with no chat open while David played. The load stays the default, as
// it always was; the switch in Settings, AI Backends leaves the memory free
// until the first message, which loads the model as it does after an unload.

/** Absent counts as on: a profile from before the switch loads as it did. */
export function loadsChatModelAtStart(settings: { loadChatModelAtStart?: boolean }): boolean {
  return settings.loadChatModelAtStart !== false
}
