import { useCodexStore } from '../../stores/codexStore'
import { useAnyAgentLoopActive } from '../../stores/agentLoopStore'
import { useGenerationStore } from '../../stores/generationStore'
import { useAgentModeStore } from '../../stores/agentModeStore'
import { useSettingsStore } from '../../stores/settingsStore'
import { useChatStore } from '../../stores/chatStore'
import type { PanelSurface } from '../../stores/sidePanelStore'
import { codexBusyReason, codexFallbackLabel } from '../../lib/codex-workdir'
import { resolveWorkspacePath } from '../../api/agents/workspace-resolve'
import { useMentionRoot } from '../../hooks/useMentionRoot'
import { useT } from '../../i18n'

/** The root of a chat without a real folder: its own sandbox, which only the
 *  Rust side knows the place of. */
const SANDBOX_ROOT = '.'

/** The folder a chat works in, as every view of the panel needs it. */
export interface PanelFolder {
  isCode: boolean
  /** The folder the user picked for Code, or ''. */
  picked: string
  /** The real folder of the run, or '' while it is the sandbox. */
  path: string
  /** The sandbox this chat writes into, when there is no real folder. */
  sandboxChat?: string
  /** What the file commands get as the root. '' when there is nothing yet. */
  root: string
  /** Another root is another tree, and every sandbox has the same root. */
  key: string
  /** Where the agent works until a folder is picked. */
  fallbackLabel: string
  /** Why the folder cannot be changed right now. */
  lockTitle: string | null
}

export function usePanelFolder(surface: PanelSurface): PanelFolder {
  const conversationId = useChatStore((s) => s.activeConversationId)
  const tr = useT()
  const isCode = surface === 'code'
  const picked = useCodexStore((s) => s.workingDirectory)

  // The Code tab shows the picked folder; without one, and in an Agent chat,
  // the folder the run really works in (the same answer the @ list gets).
  const runRoot = useMentionRoot(isCode ? 'code' : 'agent')
  const path = isCode ? picked || runRoot?.workingDirectory || '' : runRoot?.workingDirectory ?? ''
  const sandboxChat = path ? undefined : runRoot?.chatId

  // A8 (2.6.8): the folder of the Code tab is global, so it is held while a
  // coding turn or a loop runs, with the reason in words.
  const sendsInFlight = useCodexStore((s) => s.sendsInFlight)
  const threads = useCodexStore((s) => s.threads)
  const generating = useGenerationStore((s) => s.generating)
  const loop = useAnyAgentLoopActive()
  const lockReason = isCode ? codexBusyReason({ sendsInFlight, threads, generating, loop }) : null

  const perChatWorkspace = useAgentModeStore((s) => (conversationId ? s.workspaces[conversationId] : undefined))
  const sandboxSlug = useAgentModeStore((s) => (conversationId ? s.workspaceSlugs?.[conversationId] : undefined))
  const defaultWorkspace = useSettingsStore((s) => s.settings.defaultWorkspace)

  return {
    isCode,
    picked: isCode ? picked : '',
    path,
    sandboxChat,
    root: path || (sandboxChat ? SANDBOX_ROOT : ''),
    key: `${path}|${sandboxChat ?? ''}`,
    fallbackLabel: codexFallbackLabel(resolveWorkspacePath({ perChat: perChatWorkspace, defaultWorkspace }), sandboxSlug),
    lockTitle: lockReason ? tr(lockReason === 'loop' ? 'panel.heldByLoop' : 'panel.heldByRun') : null,
  }
}

const parts = (path: string) => path.split(/[\\/]/).filter(Boolean)

/** The last part of a path, whatever its separator. */
export function baseName(path: string): string {
  return parts(path).pop() ?? path
}

/** The folder a file lies in, seen from the folder of the chat: '' for a file
 *  right in it. A path outside keeps its last two parts. */
export function dirName(path: string, folder?: Pick<PanelFolder, 'path' | 'sandboxChat'>): string {
  const dir = parts(path).slice(0, -1)
  const root = parts(folder?.path ?? '')
  if (root.length && root.every((p, i) => p === dir[i])) return dir.slice(root.length).join('/')
  const sandbox = folder?.sandboxChat ? dir.indexOf(folder.sandboxChat) : -1
  if (sandbox >= 0) return dir.slice(sandbox + 1).join('/')
  return dir.slice(-2).join('/')
}

/** A path from the conversation as the file tools take it: a relative one
 *  stands under the root of the run. */
export function absoluteIn(folder: string, path: string): string {
  if (!folder || /^([a-zA-Z]:[\\/]|[\\/])/.test(path)) return path
  const sep = folder.includes('\\') && !folder.includes('/') ? '\\' : '/'
  return `${folder.replace(/[\\/]+$/, '')}${sep}${path.replace(/^\.[\\/]/, '')}`
}

type Root = Pick<PanelFolder, 'path' | 'sandboxChat'>
const slashes = (path: string) => path.replace(/\\/g, '/').replace(/^\.\//, '')

/** A path seen from the folder of the chat; one outside of it stays whole. */
function inside(folder: Root, path: string): string {
  const whole = slashes(path)
  const root = slashes(folder.path).replace(/\/+$/, '')
  if (root && whole.startsWith(`${root}/`)) return whole.slice(root.length + 1)
  const sandbox = folder.sandboxChat ? whole.indexOf(`/${folder.sandboxChat}/`) : -1
  return sandbox >= 0 ? whole.slice(sandbox + folder.sandboxChat!.length + 2) : whole
}

/** The same file of this folder. A tool call names a path the way the model
 *  wrote it, a list the way the backend answered: `index.html` is the one right
 *  in the folder, and not `public/index.html`. */
export function sameFile(folder: Root, a: string, b: string): boolean {
  return inside(folder, a) === inside(folder, b)
}

/** Whether one path can be the end of the other: for a file of a folder the
 *  chat has left since. */
export function samePath(a: string, b: string): boolean {
  const x = slashes(a)
  const y = slashes(b)
  return x === y || y.endsWith(`/${x}`) || x.endsWith(`/${y}`)
}
