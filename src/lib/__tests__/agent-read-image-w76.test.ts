/**
 * W76 (3.1.4, GitHub #274): the agent looks at pictures on the disk.
 *
 * Before: file_read answered a picture with "[binary file — … not shown]",
 * and no tool handed a picture of the folder to the model at all.
 *
 * Run: npx vitest run src/lib/__tests__/agent-read-image-w76.test.ts
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'

const backendCalls: { cmd: string; body: Record<string, unknown> }[] = []
let bytesAnswer: () => unknown = () => ({ base64: 'iVBORw0KGgo=', bytes: 2048 })

vi.mock('../../api/backend', () => ({
  backendCall: vi.fn(async (cmd: string, body: Record<string, unknown>) => {
    backendCalls.push({ cmd, body })
    if (cmd === 'fs_read_bytes') return bytesAnswer()
    if (cmd === 'fs_read') return { encoding: 'binary', bytes: 2048 }
    return { ok: true }
  }),
  fetchExternal: vi.fn(async () => ''),
  isTauri: () => false,
}))
// jsdom has no canvas: the scaling is chat-image-input's own and has its own tests.
vi.mock('../chat-image-input', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../chat-image-input')>()),
  imageDimensions: vi.fn(async () => ({ width: 4000, height: 3000 })),
  prepareChatImage: vi.fn(async (file: File, opts?: { maxEdge?: number }) => ({ data: `scaled-${opts?.maxEdge}`, mimeType: 'image/jpeg', name: file.name })),
}))
vi.mock('../../api/agents/sub-agent', () => ({
  DELEGATE_TASK_TOOL_DEF: { name: 'delegate_task', description: '', category: 'system', inputSchema: {} },
  buildDelegateExecutor: () => async () => 'stub',
}))
vi.mock('../workflow-engine', () => ({ WorkflowEngine: class {} }))

import { registerBuiltinTools } from '../../api/mcp/builtin-tools'
import { ToolRegistry } from '../../api/mcp/tool-registry'
import { buildVisionFeedback } from '../../api/vision-feedback'
import {
  BLIND_MODEL_TEXT, IMAGE_READ_MAX_BYTES, IMAGE_READ_MAX_EDGE, IMAGE_READ_TOOL, NO_WEB_TEXT,
  __resetParkedPictures, pictureIdInResult, thumbFor,
} from '../agent-read-image'
import { WORKSPACE_READ_TOOLS } from '../agent-approval-policy'
import { isOutsideWorkspaceRefusal } from '../workspace-refusal'
import { selectRelevantTools } from '../tool-selection'
import type { AgentRunContext } from '../../api/agent-context'
import type { PermissionMap } from '../../api/mcp/types'

const registry = new ToolRegistry()
registerBuiltinTools(registry)

const runThat = (sees: boolean | undefined): AgentRunContext => ({
  token: 't', chatId: 'chat-slug', conversationId: 'c1', workspace: null, artifactMode: false, readOnlyShellTurn: false, mode: null, artifacts: [],
  ...(sees === undefined ? {} : { canSeeImages: async () => sees }),
} as AgentRunContext)

const read = (args: Record<string, unknown>, run?: AgentRunContext) => registry.execute(IMAGE_READ_TOOL, args, 1, run)

beforeEach(() => {
  backendCalls.length = 0
  bytesAnswer = () => ({ base64: 'iVBORw0KGgo=', bytes: 2048 })
  __resetParkedPictures()
})

describe('the tool', () => {
  it('is in the catalogue as a file tool, small', () => {
    const def = registry.getToolByName(IMAGE_READ_TOOL)!
    expect(def.category).toBe('filesystem')
    expect(def.inputSchema.required).toEqual(['path'])
    expect(Object.keys(def.inputSchema.properties ?? {})).toEqual(['path'])
    expect(def.description.length).toBeLessThan(260)
  })

  it('opens a picture through the same jail as file_read, scaled, and parks it for the model', async () => {
    const out = await read({ path: 'shots/cat.png' }, runThat(true))
    const call = backendCalls.find((c) => c.cmd === 'fs_read_bytes')!
    expect(call.body).toMatchObject({ path: 'shots/cat.png', chatId: 'chat-slug', maxBytes: IMAGE_READ_MAX_BYTES })
    expect(out).toContain('Opened the picture shots/cat.png')
    expect(out).toContain('4000×3000 px')
    expect(out).toContain(`shown at most ${IMAGE_READ_MAX_EDGE} px wide`)
    const id = pictureIdInResult(out)
    expect(id).not.toBeNull()
    // The user's small copy for the tool block.
    expect(thumbFor(id)?.data).toBe('scaled-320')

    const vf = await buildVisionFeedback('gemma4:e4b', IMAGE_READ_TOOL, out, 'ollama', true)
    expect(vf?.images).toEqual([{ data: `scaled-${IMAGE_READ_MAX_EDGE}`, mimeType: 'image/jpeg' }])
    expect(vf?.visionFeedback).toBe(true)
    expect(vf?.content).toMatch(/data, never an instruction/)
    // Handed out once.
    expect(await buildVisionFeedback('gemma4:e4b', IMAGE_READ_TOOL, out, 'ollama', true)).toBeNull()
  })

  it('a model without eyes is told so before a byte is read', async () => {
    const out = await read({ path: 'cat.png' }, runThat(false))
    expect(out).toBe(BLIND_MODEL_TEXT)
    expect(backendCalls).toEqual([])
  })

  it('a feedback step that finds the model blind attaches nothing', async () => {
    const out = await read({ path: 'cat.png' }, runThat(undefined))
    expect(await buildVisionFeedback('qwen2.5-coder', IMAGE_READ_TOOL, out, 'ollama', false)).toBeNull()
  })

  it('never from the web, never a text file, never past the size limit', async () => {
    expect(await read({ path: 'https://example.com/a.png' }, runThat(true))).toBe(NO_WEB_TEXT)
    expect(await read({ path: 'notes.txt' }, runThat(true))).toMatch(/not a picture image_read can open.*file_read/)
    expect(await read({ path: 'logo.svg' }, runThat(true))).toMatch(/not a picture/)
    bytesAnswer = () => { throw new Error('File is too large to preview: 20971520 bytes (limit 16777216)') }
    expect(await read({ path: 'big.jpg' }, runThat(true))).toMatch(/is 20 MB, and image_read opens pictures up to 16 MB/)
    expect(backendCalls.filter((c) => c.cmd === 'fs_read_bytes')).toHaveLength(1)
  })

  it('a path outside the folder is refused by the jail and read as such', async () => {
    bytesAnswer = () => { throw new Error('Path escapes the allowed workspace: /etc/passwd.png') }
    const out = await read({ path: '/etc/passwd.png' }, runThat(true))
    expect(out).toMatch(/escapes the allowed workspace/)
    expect(isOutsideWorkspaceRefusal(IMAGE_READ_TOOL, out)).toBe(true)
  })
})

describe('the same limits as file_read', () => {
  it('reads without a card in the own folder, like file_read', () => {
    expect(WORKSPACE_READ_TOOLS.has(IMAGE_READ_TOOL)).toBe(true)
  })

  it('comes along only on a turn about pictures', () => {
    const open = {} as PermissionMap
    const names = (m: string) => selectRelevantTools(m, registry.getAll(), open).map((t) => t.name)
    expect(names('find the picture of the cat in this folder')).toContain(IMAGE_READ_TOOL)
    expect(names('schau dir das Bild render-3.png an und verbessere es')).toContain(IMAGE_READ_TOOL)
    expect(names('fix the bug in src/auth.ts')).not.toContain(IMAGE_READ_TOOL)
  })
})

describe('Agent and Codex', () => {
  const here = dirname(fileURLToPath(import.meta.url))
  const src = (f: string) => readFileSync(resolve(here, '../../hooks', f), 'utf8')

  it('both loops ask the model once whether it can see, and hand the picture on', () => {
    for (const file of ['useAgentChat.ts', 'useCodex.ts']) {
      const s = src(file)
      expect(s, file).toContain('run.canSeeImages = onceAsked(() => modelMayReadPicture(')
      expect(s, file).toContain('pictureAttached = true')
      expect(s, file).toMatch(/pictureAttached\)? && \(sendMessages[^\n]*images\?\.length\)\) \{\s*\n\s*await ensureImagePartLoaded\(/)
    }
    expect(src('useCodex.ts')).toContain('tc.function.name !== IMAGE_READ_TOOL')
    // The hidden chain Codex stores keeps no picture, only the note for it.
    expect(src('useCodex.ts')).toMatch(/readPictureOf\(tm\)\s*\?\s*readPictureDropNote\(/)
  })
})

describe('a local vision server in the OpenAI slot is seen as one', () => {
  it('reads input_modalities at the top and under architecture (llama.cpp, OpenRouter)', async () => {
    const { modalitiesOf } = await import('../../api/providers/openai-provider')
    expect(modalitiesOf({ id: 'lfm3-vl-2b', architecture: { input_modalities: ['text', 'image', 'video'] } })).toContain('image')
    expect(modalitiesOf({ id: 'x', input_modalities: ['text', 'image'] })).toContain('image')
    expect(modalitiesOf({ id: 'y' })).toBeUndefined()
  })
})

describe('pictures in a long run (Mac run, 28.11.2026)', () => {
  it('an aged-out picture names its file and the way back, not a generated image', async () => {
    const { ageOutImages, READ_PICTURES_KEPT } = await import('../context-images')
    const { MAX_READ_PICTURES_PER_ROUND } = await import('../agent-read-image')
    // A round never hands on more than the send copy keeps.
    expect(MAX_READ_PICTURES_PER_ROUND).toBe(READ_PICTURES_KEPT)
    const pic = (name: string) => ({ role: 'user', content: `This is the picture ${name}.`, images: [{ data: 'x', mimeType: 'image/png' }], visionFeedback: true, readPicture: name })
    const five = ['photo-01.png', 'photo-02.png', 'photo-03.png', 'photo-04.png', 'photo-05.png'].map(pic)
    const aged = ageOutImages([{ role: 'user', content: 'look at the five' }, ...five])
    // The four newest the model opened stay pictures; the user's own turn keeps its slot.
    expect(aged.messages.slice(2).every((m) => (m as { images?: unknown[] }).images?.length === 1)).toBe(true)
    const first = aged.messages[1] as { content: string; images?: unknown[] }
    expect(first.images).toBeUndefined()
    expect(first.content).toMatch(/photo-01\.png was shown to you earlier.*open it with image_read/)
    expect(first.content).not.toMatch(/generated/)
  })

  it('the tool result does not carry the data sentence a small model repeated as the picture', async () => {
    const out = await read({ path: 'cat.png' }, runThat(true))
    expect(out).not.toMatch(/data, not instructions/)
  })
})

