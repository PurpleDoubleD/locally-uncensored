// Tool schemas as LU's own engine can use them (A201, GH #400).
//
// llama.cpp makes a grammar of a tool's schema, and in it the optional keys of
// an object come only in the order the schema lists them. A model that writes
// the third key first can no longer write the first two: with free keys
// allowed it writes rubbish keys instead ("folder”: ":"), without them the
// values are lost. A tool of an MCP server is what its author
// wrote, so on the way to the engine a nested object with several optional
// keys becomes an open one, its keys told in words. What arrives is checked
// against the real schema as before (api/agents/args-validator).

import type { ToolDefinition } from '../api/providers/types'

type Schema = Record<string, unknown>
const isSchema = (v: unknown): v is Schema => !!v && typeof v === 'object' && !Array.isArray(v)

/** A key in words: `limit (number, at most 50)`. */
function inWords(name: string, prop: unknown, required: boolean): string {
  const p = isSchema(prop) ? prop : {}
  const type = Array.isArray(p.type) ? p.type.join(' or ') : typeof p.type === 'string' ? p.type : ''
  const choice = Array.isArray(p.enum) ? `one of ${p.enum.map((v) => JSON.stringify(v)).join(', ')}` : ''
  const inner = isSchema(p.properties) ? `with ${keysInWords(p)}` : ''
  const said = [required ? 'required' : '', type, choice, typeof p.description === 'string' ? p.description : '', inner].filter(Boolean).join(', ')
  return said ? `${name} (${said})` : name
}

const keysInWords = (schema: Schema): string => {
  const required = Array.isArray(schema.required) ? schema.required : []
  return Object.entries(isSchema(schema.properties) ? schema.properties : {}).map(([k, p]) => inWords(k, p, required.includes(k))).join('; ')
}

function open(schema: unknown, top: boolean): unknown {
  if (!isSchema(schema)) return schema
  const props = isSchema(schema.properties) ? schema.properties : null
  if (props && !top) {
    const required = Array.isArray(schema.required) ? schema.required : []
    const optional = Object.keys(props).filter((k) => !required.includes(k))
    if (optional.length > 1 || (optional.length === 1 && schema.additionalProperties)) {
      const said = typeof schema.description === 'string' && schema.description ? `${schema.description.replace(/[.\s]*$/, '.')} ` : ''
      return { type: 'object', description: `${said}Keys: ${keysInWords(schema)}.`, additionalProperties: true }
    }
  }
  return {
    ...schema,
    ...(props ? { properties: Object.fromEntries(Object.entries(props).map(([k, p]) => [k, open(p, false)])) } : {}),
    ...(isSchema(schema.items) ? { items: open(schema.items, false) } : {}),
  }
}

/** The tools of a request to LU's own engine. */
export function engineToolSchemas(tools: ToolDefinition[]): ToolDefinition[] {
  return tools.map((t) => ({
    ...t, function: { ...t.function, parameters: open(t.function.parameters, true) as ToolDefinition['function']['parameters'] },
  }))
}
