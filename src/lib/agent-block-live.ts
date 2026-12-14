/**
 * The running half of lib/agent-block.ts: note a stopped step for its card,
 * work out what the card may offer, and carry out a grant the user clicked.
 *
 * Hard rules (David, 14.12.2026):
 *  - A grant happens only by a click of the user in the desktop window. The
 *    model, a tool's output and the text of a result never make one: a block
 *    is noted only by LU's own gate code, from the call's arguments and from
 *    structured answers of Rust.
 *  - A turn from the paired phone or a watcher gets the message, no buttons.
 *  - Closed places (keys, tokens, passwords, browser data, LU's own data)
 *    stay closed: message only.
 *  - Both grants go through a window of the system: "Allow this folder" asks
 *    in Rust (`agent_folder_grant`) unless the folder was picked before,
 *    "Work on whole computer" is the sandbox switch with its own question.
 */
import { backendCall } from '../api/backend'
import { isTauri } from '../api/in-tauri'
import { getActiveChatId, getActiveConversationId, type AgentRunContext } from '../api/agent-context'
import { isMobile } from './device-kind'
import { turnCaps } from './remote-turn-caps'
import { noteSandboxStatus, rootsOf, sandboxOn } from './agent-reach-live'
import { readShellSandbox, setShellSandbox } from './agent-core/shell-sandbox'
import { pathKey } from './dev-fs-jail'
import { actionOf, blockResult, continueAfterGrant, type AgentBlock } from './agent-block'
import { useAgentBlockStore, type BlockEntry, type BlockOffer } from '../stores/agentBlockStore'
import { useAgentModeStore } from '../stores/agentModeStore'
import { useSettingsStore } from '../stores/settingsStore'
import { useChatNoticeStore } from '../stores/chatNoticeStore'
import { useSteerStore } from '../stores/steerStore'
import type { AgentWorkspace } from '../types/agent-workspace'

/** The part of a block the gate knows; who keeps the agent in is looked up here. */
export type BlockFacts = Omit<AgentBlock, 'keptBy'>

/** Rust's answer to "which folder would this path open" (`agent_folder_offer`). */
interface RustFolderOffer { folder?: string | null; refused?: string | null }

const NO_ONE_FOLDER = 'Your home folder or the whole disk cannot be allowed as one folder.'

async function offerFor(block: AgentBlock, run: AgentRunContext | undefined, cwd: string | undefined): Promise<BlockOffer | null> {
  if (block.source === 'closed' || block.keptBy === 'remote') return null
  if (isMobile() || !isTauri()) return null
  let computer = false
  try { computer = await sandboxOn() } catch { computer = false }
  const offer: BlockOffer = { computer }
  // The folder is a thing of the agent chat: the Code tab keeps its own folder.
  const agentChat = (run?.mode ?? null) === null
  if (block.source === 'gate' || block.source === 'jail') {
    if (block.where) {
      offer.folderRefused = NO_ONE_FOLDER
    } else if (block.path && agentChat) {
      try {
        const chatId = getActiveChatId(run)
        const answer = await backendCall<RustFolderOffer>('agent_folder_offer', {
          path: block.path,
          ...(chatId ? { chatId } : {}),
          roots: rootsOf(run),
          ...(cwd ? { cwd } : {}),
        })
        if (answer?.folder) offer.folder = answer.folder
        else offer.folderRefused = answer?.refused || 'This folder cannot be allowed.'
      } catch (e) {
        offer.folderRefused = e instanceof Error ? e.message : String(e)
      }
    }
  }
  return offer
}

/**
 * Note a stopped step for its card and return what the model reads as its
 * result. Without a tool call id (a call outside a run) nothing is noted and
 * the model gets the message without the line about buttons.
 */
export async function noteBlock(
  run: AgentRunContext | undefined,
  facts: BlockFacts,
  cwd?: string,
): Promise<{ block: AgentBlock; offered: boolean; text: string }> {
  const convId = getActiveConversationId(run)
  const block: AgentBlock = { ...facts, keptBy: turnCaps(convId ?? undefined) !== undefined ? 'remote' : 'sandbox' }
  const toolCallId = run?.toolCallId
  const offer = toolCallId ? await offerFor(block, run, cwd) : null
  const offered = !!offer && (!!offer.folder || offer.computer)
  if (toolCallId) useAgentBlockStore.getState().note(toolCallId, { block, convId: convId ?? null, offer })
  return { block, offered, text: blockResult(block, offered) }
}

/** The jail's refusal of a path, as Rust words it (commands/filesystem.rs). */
const JAIL = /escapes the allowed workspace/i
/** A run that may leave its folder still never reaches these (`whole_computer_path`). */
const CLOSED_EVEN_OUTSIDE = /Not available, even with the whole computer allowed/i

/**
 * A file tool's call failed in the Rust jail: the error Rust threw, not the
 * output of the tool. Notes the block and returns the text the model reads,
 * with Rust's own words kept below it; null for any other error.
 */
export async function jailRefusalReply(
  toolName: string,
  args: Record<string, unknown> | undefined,
  run: AgentRunContext | undefined,
  err: unknown,
): Promise<string | null> {
  const msg = err instanceof Error ? err.message : String(err)
  const path = typeof args?.path === 'string' ? args.path : undefined
  if (CLOSED_EVEN_OUTSIDE.test(msg)) {
    // The model keeps Rust's sentence; the card says it in its own words.
    await noteBlock(run, { source: 'closed', action: actionOf(toolName), path, holds: 'keys, tokens, passwords, browser data or system files' })
    return null
  }
  if (!JAIL.test(msg)) return null
  const { text } = await noteBlock(run, { source: 'jail', action: actionOf(toolName), path })
  return `${text}\n${msg}`
}

// ── The two buttons ──

/** The workspace this chat really works in: its own pick, else the default, else the sandbox. */
function workspaceOf(convId: string): AgentWorkspace | undefined {
  return useAgentModeStore.getState().workspaces[convId] ?? useSettingsStore.getState().settings.defaultWorkspace ?? undefined
}

/** The chat's place with one more folder. A chat in its own sandbox gets the folder as its folder. */
export function withFolder(ws: AgentWorkspace | undefined, folder: string): AgentWorkspace {
  if (!ws || ws.kind !== 'folder' || !ws.path) return { kind: 'folder', path: folder, extraPaths: [] }
  const key = pathKey(folder)
  const extras = ws.extraPaths ?? []
  if (pathKey(ws.path) === key || extras.some((p) => pathKey(p) === key)) return ws
  return { ...ws, extraPaths: [...extras, folder] }
}

function afterGrant(toolCallId: string, entry: BlockEntry, granted: NonNullable<BlockEntry['granted']>): void {
  useAgentBlockStore.getState().grant(toolCallId, granted)
  // The line above the chat about a refused file has done its job.
  useChatNoticeStore.getState().dismiss('agent-outside-workspace')
  // The agent goes on by itself: the chat's queue sends this after the
  // current step, or as the next message once the run is idle (useSteerQueue).
  if (entry.convId) useSteerStore.getState().add(entry.convId, continueAfterGrant(granted))
}

/** A click on the card is the only way in. A script's click() is not one. */
function isRealClick(trusted: boolean): boolean {
  return trusted === true
}

/**
 * "Allow this folder for this chat". Asks Rust, which asks in a window of
 * the system unless the folder was picked before. Returns the folder, or null
 * when the user said no there.
 */
export async function grantFolder(toolCallId: string, trusted: boolean): Promise<string | null> {
  if (!isRealClick(trusted)) return null
  const entry = useAgentBlockStore.getState().entries[toolCallId]
  const folder = entry?.offer?.folder
  if (!entry || entry.granted || !folder || !entry.convId) return null
  const allowed = await backendCall<string | null>('agent_folder_grant', { path: folder })
  if (!allowed) return null
  useAgentModeStore.getState().setWorkspace(entry.convId, withFolder(workspaceOf(entry.convId), allowed))
  afterGrant(toolCallId, entry, { folder: allowed })
  return allowed
}

/**
 * "Work on whole computer": the agent sandbox off, through the same switch
 * and the same window of the system as in Settings. Returns whether it is off.
 */
export async function grantComputer(toolCallId: string, trusted: boolean): Promise<boolean> {
  if (!isRealClick(trusted)) return false
  const entry = useAgentBlockStore.getState().entries[toolCallId]
  if (!entry || entry.granted || !entry.offer?.computer) return false
  const now = await readShellSandbox()
  const after = await setShellSandbox('off', now?.blockNetwork ?? false)
  noteSandboxStatus(after)
  if (after.mode !== 'off') return false
  afterGrant(toolCallId, entry, { computer: true })
  return true
}
