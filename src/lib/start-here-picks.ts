// Which catalogue entries may stand under "Start here".
//
// The three picks are scored from the catalogue's own flags and the fit to
// this machine. Nothing in the score asked how an entry is fetched, so on a
// machine that runs the LU Engine alone the first row recommended "Qwen 3.8
// 27B (Ollama)": an entry only Ollama can pull, whose Get answers that Ollama
// is not set up (persona walk, 09.10.2026, Fund 18). A first recommendation
// has to be one the machine can act on.
//
// "Ollama is not there" is one question on every platform: is the Ollama
// provider on. It is off on a fresh install, the start-up detector turns it
// on when it finds Ollama, and the user's own No keeps it off. It is the
// very condition under which Get refuses such an entry
// (lib/text-download-target ollamaOnlyDownloadBlock).
//
// The entry stays in the list below, with its name saying what it needs.
//
// An entry can also be held back by the catalogue. Picks tie often and the
// newest release wins a tie, so a brand-new model would take the first place
// without anyone having chosen it. Inkling 2 Mini is held back this way while
// its runs on Windows and the standing of its usage policy are open.
//
// Qwen 4 35B-A3B is held back from that race too, but David wants it under
// "Start here" (07.12.2026), plain and uncensored. It comes as one extra entry
// after the scored picks, so it pushes none of them out (the Ollama entry
// among them, e2e mac-persona-walk). It is shown only where its default size
// runs: within the memory a model may take on a Mac, or on a PC in the
// graphics card plus a share of the RAM, since only 3B of it is active per
// token. Not when the machine is unknown, and not once it is installed.

/** An entry that is pulled by its Ollama tag and has no file of its own. */
export function needsOllama(model: { ollamaModel?: string }): boolean {
  return !!model.ollamaModel
}

/** Whether this entry may be a "Start here" pick. */
export function mayBeStartHerePick(model: { ollamaModel?: string; notFirstPick?: boolean }, host: { ollamaEnabled: boolean }): boolean {
  if (model.notFirstPick) return false
  return !(needsOllama(model) && !host.ollamaEnabled)
}

/** Part of RAM a PC lends to a mixture-of-experts model beside its card. */
export const EXTRA_PICK_RAM_SHARE = 0.6

/** Whether an entry the catalogue features stands under "Start here" as an
 *  extra entry after the scored picks. `footprintGb` is the default size with
 *  its image part, `budgetGb` the memory a model may take (the card on a PC). */
export function isExtraStartHerePick(
  model: { startHereExtra?: boolean },
  footprintGb: number | undefined,
  host: { shared: boolean; budgetGb: number | null; ramGb: number | null; installed: boolean },
): boolean {
  if (!model.startHereExtra || host.installed || !footprintGb || !host.budgetGb) return false
  if (footprintGb <= host.budgetGb * 1.15) return true
  // B1 (07.12.2026): beyond the card only where the tile can say "Partly on
  // the GPU". A pick whose tile says "Runs on CPU, slower" and offers LU
  // Cloud under it recommended and discouraged in the same field.
  return runsPartlyOnCard(footprintGb, host.budgetGb, host.ramGb, host.shared)
}

/**
 * At most this many times the card: at least half of the model sits on it.
 * Past that the CPU carries most of every token, and "Runs on CPU, slower"
 * is the honest verdict.
 */
export const PARTLY_CARD_MAX = 2

/**
 * A chat model on a PC that is bigger than the card (verdict "big") and still
 * runs well: at least half of it on the card, the rest in RAM, inside the
 * same RAM share the extra pick counts with (B1, 07.12.2026, measured on
 * purple: Qwen 4 35B-A3B IQ1_M at 21.1 GB on a 16 GB card with 31 GB RAM
 * answered in 15 s with the model load). Its tile says "Partly on the GPU"
 * and names no cloud. Never on a Mac: one memory pool has no card to split
 * across.
 */
export function runsPartlyOnCard(
  footprintGb: number | undefined,
  cardGb: number | null,
  ramGb: number | null,
  shared: boolean,
): boolean {
  if (shared || !footprintGb || !cardGb || !ramGb) return false
  if (footprintGb <= cardGb * 1.15) return false
  return footprintGb <= cardGb * PARTLY_CARD_MAX && footprintGb <= (cardGb + ramGb) * EXTRA_PICK_RAM_SHARE
}

/**
 * A120 (Discussion #356): the mainstream Qwen 4 refuses what its uncensored
 * build answers, and "Start here" on the Mainstream tab showed only the first.
 * A user who pasted the link of the uncensored repo into the search found
 * nothing and did not know the build was one tab away. Mainstream pick group
 * to its build without filters under Unfiltered.
 */
export const UNFILTERED_TWIN: Readonly<Record<string, string>> = {
  'Qwen 4 35B-A3B': 'Qwen 4 35B-A3B Uncensored',
}

/** A pick on the Mainstream tab with its unfiltered build, to name under "Start here", or null. */
export function unfilteredTwinOf(tab: 'mainstream' | 'uncensored', pickGroups: readonly string[]): { pick: string; twin: string } | null {
  if (tab !== 'mainstream') return null
  for (const g of pickGroups) if (UNFILTERED_TWIN[g]) return { pick: g, twin: UNFILTERED_TWIN[g] }
  return null
}
