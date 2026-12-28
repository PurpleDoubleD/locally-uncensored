// The web search of the chat and the agent (3.0.8): which services Settings
// offers, and the text the model reads after a search.
//
// The search runs in the app on the user's computer, also when the chat runs
// on LU Cloud: the cloud model asks for `web_search`, and `executeWebSearch`
// in api/mcp/builtin-tools.ts runs it through the Rust command
// (src-tauri/src/commands/search_tiers.rs). No server is involved.

import type { SearchProvider } from '../types/settings'
import type { WebSearchResult, WebSearchTry } from '../types/bridge'
import { SOURCES_ARE_NEWER, WEB_DATA_SENTENCE, webDataBlock } from './web-evidence'

export interface SearchProviderOption {
  id: SearchProvider
  /** On the button. Short. */
  label: string
  /** One line under the buttons while it is chosen. */
  hint: string
}

/** In the order Auto asks them; the keyed services last. */
export const SEARCH_PROVIDERS: readonly SearchProviderOption[] = [
  {
    id: 'auto',
    label: 'Auto',
    hint: 'Tries Exa, You.com, SearXNG (when it runs), DuckDuckGo and Wikipedia in turn until one answers. A key below goes first.',
  },
  { id: 'exa', label: 'Exa', hint: 'Exa first, free without a key. Auto takes over when it fails.' },
  { id: 'you', label: 'You.com', hint: 'You.com first, free. Auto takes over when it fails.' },
  { id: 'searxng', label: 'SearXNG', hint: 'Your own SearXNG on localhost:8888 first. Auto takes over when it fails.' },
  { id: 'duckduckgo', label: 'DuckDuckGo', hint: 'DuckDuckGo first. It often blocks apps with a bot check; Auto takes over then.' },
  { id: 'wikipedia', label: 'Wikipedia', hint: 'Wikipedia articles only, then Auto when nothing fits.' },
  { id: 'brave', label: 'Brave', hint: 'Brave Search first. Needs your Brave key below.' },
  { id: 'tavily', label: 'Tavily', hint: 'Tavily first. Needs your Tavily key below.' },
]

const TIER_NAMES: Record<string, string> = {
  exa: 'Exa',
  you: 'You.com',
  searxng: 'SearXNG',
  duckduckgo: 'DuckDuckGo',
  wikipedia: 'Wikipedia',
  brave: 'Brave',
  tavily: 'Tavily',
}

export function searchProviderLabel(id: string | undefined): string {
  return SEARCH_PROVIDERS.find((p) => p.id === id)?.label ?? TIER_NAMES[id ?? ''] ?? 'Auto'
}

/** A stored value this build does not know (an older or newer store) is Auto. */
export function normalizeSearchProvider(id: string | undefined): SearchProvider {
  return SEARCH_PROVIDERS.some((p) => p.id === id) ? (id as SearchProvider) : 'auto'
}

/** Word for word the sentence of `search_tiers::UNAVAILABLE`. */
export const WEB_SEARCH_UNAVAILABLE =
  'Web search is unavailable right now. Do not repeat the same search. Answer from what you know and say that you could not search.'

/** `Exa: HTTP 429 (rate limit); DuckDuckGo: bot check (HTTP 202)` */
export function triedLine(tried: WebSearchTry[] | undefined): string {
  if (!Array.isArray(tried) || tried.length === 0) return ''
  return tried
    .filter((t) => t.outcome !== 'results')
    .map((t) => {
      const name = TIER_NAMES[t.tier] ?? t.tier
      if (t.outcome === 'empty') return `${name}: nothing found`
      if (t.outcome === 'skipped') return `${name}: not asked, out of time`
      return `${name}: ${t.detail || 'failed'}`
    })
    .join('; ')
}

/** One line of plain text, without the brackets that end the line below. */
const oneLine = (s: string) => s.replace(/[[\]\s]+/g, ' ').trim().replace(/\.+$/, '')

/**
 * Who answered a search, as the first line of the tool result: "[Searched with
 * Tavily.]", or "[Searched with Exa. Tavily did not answer: HTTP 401 (check
 * the API key).]". GH #294: a user with a Tavily key saw no call in their
 * Tavily account and nothing in LU said that another service had answered. The
 * chat shows the line under the call (`searchedWith`), the model reads it too.
 */
export function searchedWithLine(data: Pick<WebSearchResult, 'provider' | 'providerError' | 'providerAsked'>): string {
  const by = TIER_NAMES[data.provider ?? '']
  if (!by) return ''
  const why = typeof data.providerError === 'string' ? oneLine(data.providerError) : ''
  if (!why) return `[Searched with ${by}.]`
  const asked = TIER_NAMES[data.providerAsked ?? ''] ?? 'The chosen search service'
  const failed = /found nothing$/i.test(why) ? `${asked} found nothing` : `${asked} did not answer: ${why}`
  return `[Searched with ${by}. ${failed}.]`
}

/** The line of `searchedWithLine` for the chat, read from the first line only: page text cannot fake it. */
export function searchedWith(result: string | undefined): string | null {
  return /^\[(Searched with [^\]\n]+)\](?:\n|$)/.exec(result ?? '')?.[1] ?? null
}

/** The line under a finished search call, null for every other call. */
export function searchedWithOfCall(call: { toolName: string; status: string; result?: string }): string | null {
  const isSearch = call.toolName === 'web_search' || call.toolName === 'web_research'
  return isSearch && call.status === 'completed' ? searchedWith(call.result) : null
}

/**
 * What the model reads after `web_search`. A failure starts with `Error:`, as
 * every tool failure here does (lib/tool-result-failure.ts), so a workflow step
 * and the step list see it as one.
 *
 * No limit on how often the model may search: long research needs many
 * searches. Only when no tier could be asked at all does the text tell the
 * model to stop searching and answer from what it knows.
 */
export function webSearchResultText(data: WebSearchResult, query: string): string {
  if (Array.isArray(data.results) && data.results.length > 0) {
    const lines = data.results
      .map((r, i) => `${i + 1}. ${r.title}\n   ${r.url}\n   ${r.snippet}`)
      .join('\n\n')
    const by = searchedWithLine(data)
    // P-L: snippets are text of foreign pages too, so they come as data.
    return `${by ? `${by}\n` : ''}${SOURCES_ARE_NEWER}\n${WEB_DATA_SENTENCE}\n${webDataBlock(lines)}`
  }
  if (data.noResults) {
    return `No results for "${query}". Try other words or a broader query, or answer from what you know.`
  }
  if (data.unavailable || (typeof data.error === 'string' && data.error)) {
    const sentence = data.unavailable ? WEB_SEARCH_UNAVAILABLE : `Web search failed: ${data.error}`
    const tried = triedLine(data.tried)
    return `Error: ${sentence}${tried ? `\n[Tried: ${tried}]` : ''}`
  }
  return JSON.stringify(data)
}
