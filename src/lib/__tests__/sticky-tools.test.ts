import { afterEach, describe, expect, it } from 'vitest'
import { STICKY_TOOLS_FLOOR, forgetStickyTools, stickyAllowed, stickyToolList } from '../sticky-tools'

const t = (name: string) => ({ name })
const names = (list: { name: string }[]) => list.map((x) => x.name)
const pool = ['web_search', 'web_fetch', 'file_read', 'file_write', 'shell_execute', 'image_generate'].map(t)

afterEach(() => forgetStickyTools())

describe('stickyToolList (3.1.7, the tool list in front of the chat stays put)', () => {
  it('keeps the list of the first message when the next one routes to less', () => {
    const first = stickyToolList('c1:agent', [t('web_search'), t('web_fetch'), t('file_read')], pool)
    const second = stickyToolList('c1:agent', [t('file_read')], pool)
    expect(names(second)).toEqual(names(first))
  })

  it('appends a new tool at the end, so the front stays byte for byte the same', () => {
    stickyToolList('c1:agent', [t('web_search'), t('web_fetch')], pool)
    const next = stickyToolList('c1:agent', [t('shell_execute'), t('web_search')], pool)
    expect(names(next)).toEqual(['web_search', 'web_fetch', 'shell_execute'])
  })

  it('drops a kept tool that is no longer allowed (permissions win over the cache)', () => {
    stickyToolList('c1:agent', [t('web_search'), t('shell_execute')], pool)
    const without = pool.filter((x) => x.name !== 'shell_execute')
    expect(names(stickyToolList('c1:agent', [t('web_search')], without))).toEqual(['web_search'])
  })

  it('takes the definition of this step for a tool it chose (a shortened description)', () => {
    stickyToolList('c1:agent', [{ name: 'web_search', d: 'long' }], [{ name: 'web_search', d: 'long' }])
    const next = stickyToolList('c1:agent', [{ name: 'web_search', d: 'brief' }], [{ name: 'web_search', d: 'long' }])
    expect(next[0].d).toBe('brief')
  })

  it('keeps chats and surfaces apart', () => {
    stickyToolList('c1:agent', [t('web_search')], pool)
    expect(names(stickyToolList('c2:agent', [t('file_read')], pool))).toEqual(['file_read'])
    expect(names(stickyToolList('c1:code', [t('file_read')], pool))).toEqual(['file_read'])
  })

  it('starts over when the list grew far past what the router picks', () => {
    const big = Array.from({ length: STICKY_TOOLS_FLOOR + 4 }, (_, i) => t(`tool_${i}`))
    for (const x of big) stickyToolList('c1:agent', [x], big)
    expect(names(stickyToolList('c1:agent', [t('tool_0')], big)).length).toBeLessThanOrEqual(STICKY_TOOLS_FLOOR)
  })

  it('without a chat id it is the router pick as before', () => {
    expect(names(stickyToolList(null, [t('file_read')], pool))).toEqual(['file_read'])
  })
})

describe('stickyAllowed', () => {
  it('stays yes for the chat once it was yes', () => {
    expect(stickyAllowed('c1:plan', false)).toBe(false)
    expect(stickyAllowed('c1:plan', true)).toBe(true)
    expect(stickyAllowed('c1:plan', false)).toBe(true)
    expect(stickyAllowed('c2:plan', false)).toBe(false)
  })
})
