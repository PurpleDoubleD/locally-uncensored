import { useMemo } from 'react'
import { useShallow } from 'zustand/react/shallow'
import type { ChatArtifact, Message } from '../../types/chat'
import type { AgentToolCall } from '../../types/agent-mode'
import { useChatStore } from '../../stores/chatStore'
import { useCreateOrderStore } from '../../stores/createOrderStore'
import { getBlockToolCalls } from '../../api/agents/block-helpers'
import { comfyViewParams, comfyViewUrlFromResult, isInlineVideoUrl, localMediaFilenameFromResult, localMediaUrlFromResult } from '../chat/ToolCallBlock'
import { extensionOf } from '../../lib/file-preview'
import { baseName } from './folder'

/** Something this chat made that is worth finding again. */
export type ChatResult = { id: string; name: string; at: number } & (
  | { kind: 'text'; artifact: ChatArtifact }
  | { kind: 'image' | 'video' | 'audio'; url: string; prompt?: string }
  /** A document on disk, written by the agent. `staged`: only once applied. */
  | { kind: 'file'; path: string; staged?: boolean }
)

/** Files a person asked for, not the source code of a project: those are in
 *  Changes and Files. */
const DOCUMENT_EXT = new Set(['md', 'markdown', 'html', 'htm', 'svg', 'pdf', 'docx', 'xlsx', 'pptx', 'csv', 'tsv', 'txt', 'rtf', 'png', 'jpg', 'jpeg', 'webp', 'gif'])
/** What `file_write` answers when nothing was written, and when it is only
 *  written once the user says yes (hooks/codex/staged-writes.ts). */
const NOT_WRITTEN = /^(The user (declined|rejected)|The approved change|The run was stopped|A later write|file_write:)/
const STAGED = /^Staged for review:/
/** The line the chat gets when a waiting change was written (lib/staged-apply.ts). */
const APPLIED = 'Applied staged change: '
/** Notes for tools and people working on a project, not a result of the chat. */
const PROJECT_FILES = /^(readme|agents|claude|changelog|license|contributing)\b/i

/**
 * One result per finished tool call and per artifact, made once. A streaming
 * answer writes a new message with every token; the list stays the same list
 * then, and the panel is not drawn again. A call that still runs is asked
 * again the next time.
 */
const made = new WeakMap<object, ChatResult>()
function once(from: object, make: () => ChatResult | null): ChatResult | null {
  const seen = made.get(from)
  if (seen) return seen
  const next = make()
  if (next) made.set(from, next)
  return next
}

function mediaResult(call: AgentToolCall): ChatResult | null {
  if (call.status !== 'completed') return null
  const isMedia = call.toolName === 'image_generate' || call.toolName === 'video_generate'
  if (!isMedia) return null
  const url = comfyViewUrlFromResult(call.result) ?? localMediaUrlFromResult(call.result)
  if (!url) return null
  const video = url.startsWith('file:') || url.startsWith('blob:') ? call.toolName === 'video_generate' : isInlineVideoUrl(url)
  const name = comfyViewParams(url)?.filename ?? localMediaFilenameFromResult(call.result) ?? (video ? 'video.mp4' : 'image.png')
  const prompt = typeof call.args?.prompt === 'string' ? call.args.prompt.trim() : ''
  return { id: call.id, name, at: call.completedAt ?? call.timestamp, kind: video ? 'video' : 'image', url, ...(prompt ? { prompt } : {}) }
}

/** A document the agent wrote to disk. */
function fileResult(call: AgentToolCall): ChatResult | null {
  const path = call.toolName === 'file_write' && call.status === 'completed' && typeof call.args?.path === 'string' ? call.args.path : ''
  if (!path || !DOCUMENT_EXT.has(extensionOf(path)) || PROJECT_FILES.test(baseName(path)) || NOT_WRITTEN.test(call.result ?? '')) return null
  return { id: `file:${path}`, name: baseName(path), at: call.completedAt ?? call.timestamp, kind: 'file', path, ...(STAGED.test(call.result ?? '') ? { staged: true } : {}) }
}

/** The results of a conversation, the newest first. A document written three
 *  times is one result, at its last write. One that waits for a yes, or got a
 *  no, is not on the disk and not a result. */
export function resultsOf(messages: readonly Message[]): ChatResult[] {
  const out: ChatResult[] = []
  const files = new Map<string, Extract<ChatResult, { kind: 'file' }>>()
  const applied: string[] = []
  for (const m of messages) {
    if (m.hidden) continue
    if (m.role === 'system' && m.content.startsWith(APPLIED)) applied.push(m.content.slice(APPLIED.length))
    for (const a of m.artifacts ?? []) out.push(once(a, () => ({ id: a.id, name: a.name, at: m.timestamp, kind: 'text', artifact: a }))!)
    for (const b of m.agentBlocks ?? []) {
      for (const call of getBlockToolCalls(b)) {
        const media = once(call, () => mediaResult(call) ?? fileResult(call))
        if (media && media.kind !== 'file') out.push(media)
        // In plain chat a written file never touches the disk; it is an artifact above.
        if (media?.kind === 'file' && !m.artifacts?.length) files.set(media.path, media)
      }
    }
  }
  const onDisk = [...files.values()].filter((f) => !f.staged || applied.some((a) => a === f.path || a.startsWith(`${f.path} (`)))
  return [...out, ...onDisk].sort((a, b) => b.at - a.at)
}

export function useChatResults(conversationId: string | null): ChatResult[] {
  const fromChat = useChatStore(useShallow((s) => resultsOf((conversationId && s.conversations.find((c) => c.id === conversationId)?.messages) || [])))
  const orders = useCreateOrderStore((s) => (conversationId ? s.byConversation[conversationId] : undefined))
  return useMemo(() => {
    // What Create in chat rendered on LU Cloud.
    const cloud: ChatResult[] = (orders ?? []).flatMap((order) => order.items.flatMap((item) => item.runs.flatMap((run) => (
      run.status === 'done' && run.jobId && run.resultUrl
        ? [{ id: `job:${run.jobId}`, name: item.title, at: order.approvedAt ?? order.createdAt, kind: run.kind, url: run.resultUrl }]
        : []
    ))))
    return cloud.length > 0 ? [...fromChat, ...cloud].sort((a, b) => b.at - a.at) : fromChat
  }, [fromChat, orders])
}
