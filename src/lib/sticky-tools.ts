/**
 * The tool list of a chat stays the same from message to message (3.1.7).
 *
 * The finding (David 11.12.2026, "Reading the conversation" one or two
 * minutes after the last answer): the tool list rides at the very front of
 * the prompt, in the chat template's system part, in front of every message
 * of the chat. Agent and Code picked it anew for every message from the
 * user's words (relevance router, keyword groups, the compact cap), and
 * tool_search unlocks were cleared with every run. A different word in the
 * new message meant a different list, and a prefix cache matches from the
 * first token and stops at the first difference: the whole chat was read
 * again. Hybrid models (Qwen 3.5 and later) cannot even reuse a part of it.
 *
 * The rule now: a tool the chat was offered once stays in its list, in the
 * place it had. A message that needs a new tool appends it at the end, so the
 * list only changes when it has to, and then only grows. A tool that is no
 * longer allowed (blocked, a read-only run) leaves the list: permissions win
 * over the cache. If the list grew to more than twice what the router picks
 * (and past a floor), it starts over from the router's pick, so a long chat
 * never ends with the whole catalog on a small model.
 *
 * Kept in memory per chat and surface: a restart reads the chat once anyway.
 */

const kept = new Map<string, string[]>()

/** The floor below which a grown list is never cut back. */
export const STICKY_TOOLS_FLOOR = 16

/**
 * The list to send. `chosen` is what the router picked for this step, in its
 * order; `pool` is every tool this step may offer at all (allowed, not
 * blocked), from which a tool kept from earlier messages is taken.
 */
export function stickyToolList<T extends { name: string }>(
  key: string | null | undefined,
  chosen: readonly T[],
  pool: readonly T[],
): T[] {
  if (!key) return [...chosen]
  const byName = new Map<string, T>()
  for (const t of pool) byName.set(t.name, t)
  for (const t of chosen) byName.set(t.name, t)
  const before = (kept.get(key) ?? []).filter((n) => byName.has(n))
  const have = new Set(before)
  const added = chosen.filter((t) => !have.has(t.name)).map((t) => t.name)
  let names = [...before, ...added]
  if (names.length > Math.max(chosen.length * 2, STICKY_TOOLS_FLOOR)) {
    names = chosen.map((t) => t.name)
  }
  kept.set(key, names)
  return names.map((n) => byName.get(n)!)
}

/**
 * A yes that stays yes for the chat: once a run of this chat was allowed
 * something that changes the prompt (the plan tool), the later runs keep it,
 * so the list and the prompt that names it do not flip back.
 */
const latched = new Map<string, boolean>()
export function stickyAllowed(key: string | null | undefined, allowed: boolean): boolean {
  if (!key) return allowed
  if (allowed) latched.set(key, true)
  return allowed || latched.get(key) === true
}

/** For tests, and for a chat that is deleted. */
export function forgetStickyTools(key?: string): void {
  if (key === undefined) {
    kept.clear()
    latched.clear()
    return
  }
  for (const k of [...kept.keys()]) if (k === key || k.startsWith(`${key}:`)) kept.delete(k)
  for (const k of [...latched.keys()]) if (k === key || k.startsWith(`${key}:`)) latched.delete(k)
}
