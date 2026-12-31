/** A201: a nested object of an external tool must not lose keys, or fill with rubbish, on LU's own engine. */
import { describe, expect, it } from 'vitest'
import { engineToolSchemas } from '../engine-tool-schema'
import { toolRegistry } from '../../api/mcp'

const tool = (properties: Record<string, unknown>) => ({ type: 'function' as const, function: { name: 'notes_search', description: 'd', parameters: { type: 'object' as const, properties, required: ['query'] } } })
const sent = (properties: Record<string, unknown>) => engineToolSchemas([tool(properties)])[0].function.parameters

describe('engineToolSchemas', () => {
  it('several optional keys become an open object that names them', () => {
    expect(sent({
      query: { type: 'string' },
      filters: { type: 'object', description: 'Filters', additionalProperties: true, required: ['folder'], properties: { folder: { type: 'string' }, limit: { type: 'number', description: 'at most 50' }, sort: { enum: ['new', 'old'] } } },
    })).toEqual({
      type: 'object', required: ['query'], properties: {
        query: { type: 'string' },
        filters: { type: 'object', additionalProperties: true, description: 'Filters. Keys: folder (required, string); limit (number, at most 50); sort (one of "new", "old").' },
      },
    })
  })

  it('inside a list and inside another object too', () => {
    const out = JSON.stringify(sent({ list: { type: 'array', items: { type: 'object', properties: { a: { type: 'string' }, b: { type: 'object', properties: { c: { type: 'number' } } } } } } }))
    expect(out).toContain('Keys: a (string); b (object, with c (number)).')
  })

  it('NEGATIVE CONTROL: required keys only, one optional key, and the top level stay as they are', () => {
    const same = { q: { type: 'string' }, z: { type: 'number' }, item: { type: 'object', required: ['a', 'b'], properties: { a: { type: 'string' }, b: { type: 'string' } } }, one: { type: 'object', properties: { a: { type: 'string' } } } }
    expect(sent(same).properties).toEqual(same)
  })

  it('of LU\'s own tools only the rights of a watcher change', () => {
    const own = toolRegistry.getAll().map((t) => ({ type: 'function' as const, function: { name: t.name, description: t.description, parameters: t.inputSchema } }))
    const out = engineToolSchemas(own as never)
    expect(out.filter((t, i) => JSON.stringify(t) !== JSON.stringify(own[i])).map((t) => t.function.name)).toEqual(['watcher_create', 'watcher_update'])
  })
})
