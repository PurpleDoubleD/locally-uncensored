import { useMemo } from 'react'
import type { ChatArtifact, Message } from '../../types/chat'
import type { AgentToolCall } from '../../types/agent-mode'
import { useChatStore } from '../../stores/chatStore'
import { useCreateOrderStore } from '../../stores/createOrderStore'
import { getBlockToolCalls } from '../../api/agents/block-helpers'
import { comfyViewParams, comfyViewUrlFromResult, isInlineVideoUrl, localMediaFilenameFromResult, localMediaUrlFromResult } from '../chat/ToolCallBlock'
import { extensionOf } from '../../lib/file-preview'
import { baseName } from './parts'

/** Something this chat made that is worth finding again. */
export type ChatResult = { id: string; name: string; at: number } & (
  | { kind: 'text'; artifact: ChatArtifact }
  | { kind: 'image' | 'video' | 'audio'; url: string; prompt?: string }
  /** A document on disk, written by the agent. */
  | { kind: 'file'; path: string }
)

/** Files a person asked for, not the source code of a project: those are in
 *  Changes and Files. */
const DOCUMENT_EXT = new Set(['md', 'markdown', 'html', 'htm', 'svg', 'pdf', 'docx', 'xlsx', 'pptx', 'csv', 'tsv', 'txt', 'rtf', 'png', 'jpg', 'jpeg', 'webp', 'gif'])
/** Notes for tools and people working on a project, not a result of the chat. */
const PROJECT_FILES = /^(readme|agents|claude|changelog|license|contributing)\b/i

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

/** The results of a conversation, the newest first. A document written three
 *  times is one result, at its last write. */
export function resultsOf(messages: readonly Message[]): ChatResult[] {
  const out: ChatResult[] = []
  const files = new Map<string, ChatResult>()
  for (const m of messages) {
    if (m.hidden) continue
    for (const a of m.artifacts ?? []) out.push({ id: a.id, name: a.name, at: m.timestamp, kind: 'text', artifact: a })
    for (const b of m.agentBlocks ?? []) {
      for (const call of getBlockToolCalls(b)) {
        const media = mediaResult(call)
        if (media) out.push(media)
        const path = call.toolName === 'file_write' && call.status === 'completed' && typeof call.args?.path === 'string' ? call.args.path : ''
        // In plain chat a written file never touches the disk; it is an artifact above.
        if (path && !m.artifacts?.length && DOCUMENT_EXT.has(extensionOf(path)) && !PROJECT_FILES.test(baseName(path))) {
          files.set(path, { id: `file:${path}`, name: baseName(path), at: call.completedAt ?? call.timestamp, kind: 'file', path })
        }
      }
    }
  }
  return [...out, ...files.values()].sort((a, b) => b.at - a.at)
}

export function useChatResults(conversationId: string | null): ChatResult[] {
  const messages = useChatStore((s) => (conversationId ? s.conversations.find((c) => c.id === conversationId)?.messages : undefined))
  const orders = useCreateOrderStore((s) => (conversationId ? s.byConversation[conversationId] : undefined))
  return useMemo(() => {
    // What Create in chat rendered on LU Cloud.
    const cloud: ChatResult[] = (orders ?? []).flatMap((order) => order.items.flatMap((item) => item.runs.flatMap((run) => (
      run.status === 'done' && run.jobId && run.resultUrl
        ? [{ id: `job:${run.jobId}`, name: item.title, at: order.approvedAt ?? order.createdAt, kind: run.kind, url: run.resultUrl }]
        : []
    ))))
    return [...resultsOf(messages ?? []), ...cloud].sort((a, b) => b.at - a.at)
  }, [messages, orders])
}
