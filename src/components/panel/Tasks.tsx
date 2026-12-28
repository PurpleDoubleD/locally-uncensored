/**
 * What is being worked on in this chat: the plan with its ticks, background
 * agents, commands that go on in the background and renders that do. What
 * runs stands first, what is over steps back below it.
 *
 * The plan stays pinned under the newest message too (PlanBar, David
 * 14.11.2026), without a count here either.
 */
import { useEffect, useState, type ReactNode } from 'react'
import { Check, Circle, Loader2, X } from 'lucide-react'
import { useTodoStore } from '../../stores/todoStore'
import { useAgentTaskStore } from '../../stores/agentTaskStore'
import { useBackgroundJobStore, type BackgroundJob } from '../../stores/backgroundJobStore'
import { bgKill, type BgTaskStatus } from '../../api/agents/bg-tasks'
import { isTerminal, taskElapsedSeconds, type AgentTask } from '../../lib/agent-tasks'
import { formatElapsed } from '../../lib/format-elapsed'
import { serversIn } from '../../lib/local-server-url'
import { stripAnsi } from '../../lib/tool-call-title'
import { PlanSteps, planRowStates, useRunActive } from '../chat/PlanBar'
import { StatusGlyph } from '../status/StatusGlyph'
import { toolFace } from '../status/run-status'
import type { StatusKind } from '../status/glyph-motifs'
import { ICON_SM } from '../ui/icon-size'
import { NOTE, PanelIconButton, PanelRow, PanelSectionBox, StopIcon } from './parts'
import { shortAddress, useShellTasks } from './shell-tasks'
import { useT, type MessageKey } from '../../i18n'

export function PlanSection({ conversationId }: { conversationId: string | null }) {
  const tr = useT()
  const todos = useTodoStore((s) => (conversationId ? s.byConversation[conversationId] : undefined))
  const runActive = useRunActive(conversationId)
  if (!todos?.length) return null
  const now = todos.find((t) => t.status === 'in_progress') ?? todos.find((t) => t.status !== 'completed')
  return (
    <PanelSectionBox section="plan" title={tr('panel.plan')} brief={now ? now.content : <Check size={ICON_SM} />} data-testid="tasks-plan">
      <div className="t-control px-3.5 pb-1"><PlanSteps todos={todos} states={planRowStates(todos, runActive)} runActive={runActive} full /></div>
    </PanelSectionBox>
  )
}

export function TasksSection({ conversationId, onServer }: { conversationId: string | null; onServer: (url: string) => void }) {
  const tr = useT()
  const byConv = useAgentTaskStore((s) => s.byConv)
  const cancelAll = useAgentTaskStore((s) => s.cancelAll)
  const agents = [...((conversationId && byConv[conversationId]) || [])].reverse()
  const working = agents.filter((t) => !isTerminal(t.status))
  const elsewhere = Object.entries(byConv).some(([id, list]) => id !== conversationId && list.some((t) => t.status === 'running'))
  const jobs = Object.values(useBackgroundJobStore((s) => s.jobs)).filter((j) => j.convId === conversationId && j.state === 'running')
  const commands = useShellTasks(conversationId)
  const now = useNow(working.length > 0 || jobs.length > 0 || commands.some((c) => c.running))

  if (agents.length + jobs.length + commands.length === 0 && !elsewhere) return null
  // What went wrong stays in sight, then the newest.
  const over = [
    ...agents.filter((t) => isTerminal(t.status)).map((t) => ({ id: t.id, failed: t.status === 'failed', at: t.endedAt ?? 0, row: <TaskRow key={t.id} task={t} now={now} /> })),
    ...commands.filter((c) => !c.running).map((c) => ({ id: c.id, failed: commandFailed(c), at: (c.finished_at ?? 0) * 1000, row: <CommandRow key={c.id} task={c} now={now} onServer={onServer} /> })),
  ].sort((a, b) => Number(b.failed) - Number(a.failed) || b.at - a.at)
  return (
    <PanelSectionBox
      section="tasks"
      title={tr('panel.tasks')}
      data-testid="overview-tasks"
      actions={working.length > 1 && conversationId ? (
        <PanelIconButton icon={StopIcon} label={tr('panel.stopAllAgents')} onClick={() => cancelAll(conversationId)} data-testid="agent-panel-stop-all" />
      ) : undefined}
    >
      <div data-testid={agents.length > 0 ? 'agent-panel' : undefined}>
        {working.map((t) => <TaskRow key={t.id} task={t} now={now} />)}
        {jobs.map((j) => <RenderRow key={j.jobId} job={j} now={now} />)}
        {commands.filter((c) => c.running).map((c) => <CommandRow key={c.id} task={c} now={now} onServer={onServer} />)}
        <ElsewhereBar byConv={byConv} activeConvId={conversationId} />
        <Over key={conversationId} rows={over.map((o) => o.row)} />
      </div>
    </PanelSectionBox>
  )
}

/** Finished rows before "more": in a long chat they would push the changes and
 *  the files out of sight. */
const OVER = 4

function Over({ rows }: { rows: ReactNode[] }) {
  const tr = useT()
  const [all, setAll] = useState(false)
  const more = rows.length - OVER
  return (
    <>
      {all ? rows : rows.slice(0, OVER)}
      {more > 0 && !all && <PanelRow name={tr('panel.moreFinished', { n: more })} quiet onClick={() => setAll(true)} testid="tasks-more" />}
    </>
  )
}

/** The clock of the rows, only while one of them needs it. */
function useNow(on: boolean): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!on) return
    const id = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(id)
  }, [on])
  return now
}

/** What a row says when it is opened: an answer, an error, the last output. */
function Detail({ children, mono }: { children: ReactNode; mono?: boolean }) {
  return (
    <div className={`${mono ? 't-mono leading-5' : 't-micro leading-relaxed'} mx-1.5 mb-1.5 max-h-56 select-text overflow-auto whitespace-pre-wrap break-words pl-7 pr-2 scrollbar-thin ${NOTE}`}>{children}</div>
  )
}

/**
 * A task's activity line ("thinking", "working", or the tools of its current
 * step by name) as a state of the status mark.
 */
export function taskFace(activity: string): { kind: StatusKind; word: string; detail?: string } {
  if (activity === 'thinking') return { kind: 'thinking', word: 'Thinking' }
  if (activity === 'working') return { kind: 'working', word: 'Working' }
  const first = activity.split(',')[0].replace(/\s\+\d+$/, '').trim()
  return { ...toolFace(first), detail: activity }
}

/** The words of the status line of the chat (status/run-status.ts), as the
 *  panel says them. */
const DOES: Record<string, MessageKey> = {
  Thinking: 'panel.does.thinking', Working: 'panel.does.working', Reading: 'panel.does.reading', Writing: 'panel.does.writing', Running: 'panel.does.running', Searching: 'panel.does.searching',
  'Working in the browser': 'panel.does.browser', Looking: 'panel.does.looking', 'Working on the screen': 'panel.does.screen', Creating: 'panel.does.creating', Delegating: 'panel.does.delegating', 'Using tool': 'panel.does.tool',
}

/** The end of an agent as a sign. One that still waits for its turn is neither
 *  over nor failed. */
const AGENT_SIGN: Record<AgentTask['status'], ReactNode> = {
  queued: <Circle size={ICON_SM} />,
  // The status mark stands there, larger than the column.
  running: null,
  done: <Check size={ICON_SM} />,
  cancelled: <StopIcon size={ICON_SM} />,
  failed: <X size={ICON_SM} className="text-red-600 dark:text-red-400" />,
}

function TaskRow({ task, now }: { task: AgentTask; now: number }) {
  const [open, setOpen] = useState(false)
  const tr = useT()
  const cancel = useAgentTaskStore((s) => s.cancel)
  const over = isTerminal(task.status)
  const running = task.status === 'running'
  const answer = task.status === 'done' ? task.output : task.error
  const calls = task.toolCalls > 0 ? tr(task.toolCalls === 1 ? 'panel.oneCall' : 'panel.calls', { n: task.toolCalls }) : ''
  const state = task.status === 'queued' ? tr('panel.waitsTurn') : task.status === 'cancelled' ? tr('panel.stopped') : task.status === 'failed' ? tr('panel.failed') : ''
  const row = (
    <PanelRow
      lead={AGENT_SIGN[task.status]}
      name={task.goal}
      title={task.goal}
      quiet={over}
      meta={[state, task.status === 'queued' ? '' : formatElapsed(taskElapsedSeconds(task, now))].filter(Boolean).join(' · ')}
      expanded={over && answer ? open : undefined}
      onClick={over && answer ? () => setOpen((o) => !o) : undefined}
      actions={over ? undefined : <PanelIconButton icon={StopIcon} label={tr('panel.stopAgent')} onClick={() => cancel(task.id)} data-testid="agent-task-cancel" />}
    />
  )
  if (!running) return <>{row}{open && answer && <Detail>{answer}</Detail>}</>
  // The same sign as the run status line of the chat: the mark, one word for
  // what the agent does, and the tools by name behind it. Only while it runs:
  // afterwards "last file_read" is a hand that stopped, the answer counts.
  const face = taskFace(task.activity || 'working')
  const word = face.word in DOES ? tr(DOES[face.word]) : face.word
  return (
    <div className="relative pb-1" data-testid="agent-task-activity" data-status={face.kind}>
      <span className="absolute left-3 top-1.5"><StatusGlyph kind={face.kind} size={16} /></span>
      {row}
      <p className={`t-micro truncate pl-8.5 pr-3 leading-normal ${NOTE}`}>
        <span className="lu-tool-shimmer">{word}</span>
        {[face.detail, calls].filter(Boolean).map((t) => ` · ${t}`)}
      </p>
    </div>
  )
}

/** Something that is on. A command that serves a page runs for hours, and a
 *  spinner for hours is noise. */
function Dot() {
  return <span className="h-1.5 w-1.5 rounded-full bg-emerald-600 dark:bg-emerald-400" />
}

const commandFailed = (task: BgTaskStatus) => !task.running && !task.cancelled && task.exit_code !== 0

function CommandRow({ task, now, onServer }: { task: BgTaskStatus; now: number; onServer: (url: string) => void }) {
  const [open, setOpen] = useState(false)
  const tr = useT()
  const took = formatElapsed((task.finished_at ?? now / 1000) - task.started_at)
  const failed = commandFailed(task)
  const end = task.running ? '' : task.cancelled ? tr('panel.stopped') : task.exit_code === 0 ? '' : tr('panel.exitCode', { code: task.exit_code ?? '?' })
  const server = task.running ? serversIn(task.output_tail || '').at(-1) : undefined
  return (
    <div data-testid="command-row">
      <PanelRow
        mono
        lead={task.running ? <Dot /> : task.cancelled ? <StopIcon size={ICON_SM} /> : failed ? <X size={ICON_SM} className="text-red-600 dark:text-red-400" /> : <Check size={ICON_SM} />}
        name={task.command}
        title={task.command}
        quiet={!task.running}
        meta={[end, took].filter(Boolean).join(' · ')}
        expanded={open}
        onClick={() => setOpen((v) => !v)}
        actions={task.running ? (
          <>
            {server && (
              <button type="button" onClick={() => onServer(server)} title={tr('panel.showAddress', { what: server })} data-testid="command-server" className="t-mono rounded-md px-1.5 py-1 text-lu-accent-ink transition-colors hover:bg-gray-200/70 dark:text-lu-accent dark:hover:bg-white/[0.08]">{shortAddress(server).replace(/^localhost/, '')}</button>
            )}
            <PanelIconButton icon={StopIcon} label={tr('panel.stopCommand')} onClick={() => void bgKill(task.id)} />
          </>
        ) : undefined}
      />
      {open && <Detail mono>{stripAnsi(task.output_tail || '').trim() || tr('panel.noOutput')}</Detail>}
    </div>
  )
}

function RenderRow({ job, now }: { job: BackgroundJob; now: number }) {
  const tr = useT()
  return (
    <PanelRow
      testid="tasks-render"
      lead={<Loader2 size={ICON_SM} className="animate-spin" />}
      name={tr(job.toolName === 'video_generate' ? 'panel.rendersVideo' : 'panel.rendersPicture')}
      meta={formatElapsed((now - job.startedAt) / 1000)}
      actions={<PanelIconButton icon={StopIcon} label={tr('panel.stopRender')} onClick={() => useBackgroundJobStore.getState().cancel(job.jobId)} />}
    />
  )
}

/**
 * B1 (3.0.1): a change of the conversation does not end a background agent,
 * the user may let it go on. It still costs credits, so every other chat with
 * a running agent is named here, with the same Stop.
 */
function ElsewhereBar({ byConv, activeConvId }: { byConv: Record<string, AgentTask[]>; activeConvId: string | null }) {
  const tr = useT()
  const cancelAll = useAgentTaskStore((s) => s.cancelAll)
  const elsewhere = Object.entries(byConv).filter(([id, list]) => id !== activeConvId && list.some((t) => t.status === 'running'))
  const running = elsewhere.reduce((n, [, list]) => n + list.filter((t) => t.status === 'running').length, 0)
  if (running === 0) return null
  const where = tr(running === 1 ? 'panel.agentInOtherChat' : elsewhere.length === 1 ? 'panel.agentsInOtherChat' : 'panel.agentsInOtherChats', { n: running })
  return (
    <PanelRow
      testid="agent-panel-elsewhere-bar"
      lead={<Dot />}
      name={where}
      note={tr('panel.costsCredits')}
      title={`${where}, ${tr('panel.costsCredits')}`}
      actions={<PanelIconButton icon={StopIcon} label={tr('panel.stopElsewhere')} onClick={() => { for (const [id] of elsewhere) cancelAll(id) }} data-testid="agent-panel-elsewhere-stop-all" />}
    />
  )
}
