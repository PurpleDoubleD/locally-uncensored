/**
 * Tasks: what is being worked on in this chat. The plan with its ticks, a plan
 * that waits for a yes, background agents, commands that go on in the
 * background and renders that do.
 *
 * The plan stays pinned under the newest message too (PlanBar, David
 * 14.11.2026). Here it stands next to the rest of the work and in full.
 */
import { useEffect, useState } from 'react'
import { ChevronDown, ChevronRight, ListTodo, Loader2, Square } from 'lucide-react'
import { useChatStore } from '../../stores/chatStore'
import { useTodoStore } from '../../stores/todoStore'
import { useCodexStore } from '../../stores/codexStore'
import { useAgentTaskStore } from '../../stores/agentTaskStore'
import { useBackgroundJobStore } from '../../stores/backgroundJobStore'
import { bgKill, bgStatus, shellTasksOf, type BgTaskStatus } from '../../api/agents/bg-tasks'
import { stripAnsi } from '../../lib/tool-call-title'
import { PlanApprovalBar } from '../chat/PlanApprovalBar'
import { PlanSteps, planRowStates, useRunActive } from '../chat/PlanBar'
import { ICON_SM } from '../ui/icon-size'
import { ElsewhereBar, TaskRow } from './AgentRows'
import { PanelEmpty, PanelHeading, PanelIconButton } from './parts'

export function TasksView({ onApprovePlan }: { onApprovePlan?: (instruction: string) => void }) {
  const conversationId = useChatStore((s) => s.activeConversationId)
  const todos = useTodoStore((s) => (conversationId ? s.byConversation[conversationId] : undefined))
  const runActive = useRunActive(conversationId)
  const planWaiting = useCodexStore((s) => !!conversationId && !!s.planApprovalByConversation[conversationId])
  const byConv = useAgentTaskStore((s) => s.byConv)
  const cancelAll = useAgentTaskStore((s) => s.cancelAll)
  const agents = conversationId ? byConv[conversationId] ?? [] : []
  const running = agents.filter((t) => t.status === 'running').length
  const elsewhere = Object.entries(byConv).some(([id, list]) => id !== conversationId && list.some((t) => t.status === 'running'))
  const jobs = Object.values(useBackgroundJobStore((s) => s.jobs)).filter((j) => j.convId === conversationId && j.state === 'running')
  const commands = useShellTasks(conversationId)
  const now = useNow(running > 0 || jobs.length > 0 || commands.some((c) => c.running))

  const nothing = !todos?.length && !planWaiting && agents.length === 0 && jobs.length === 0 && commands.length === 0
  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto scrollbar-thin" data-testid="tasks-view">
      <ElsewhereBar byConv={byConv} activeConvId={conversationId} />
      {onApprovePlan && <PlanApprovalBar onApprove={onApprovePlan} />}
      {nothing && !elsewhere && (
        <PanelEmpty icon={ListTodo} title="Nothing running" testid="tasks-empty">
          The plan of a longer run, background agents and commands that keep running are listed here.
        </PanelEmpty>
      )}
      {!!todos?.length && (
        <section data-testid="tasks-plan" className="t-control pb-2">
          <PanelHeading>Plan</PanelHeading>
          <div className="px-3"><PlanSteps todos={todos} states={planRowStates(todos, runActive)} runActive={runActive} full /></div>
        </section>
      )}
      {agents.length > 0 && (
        <section data-testid="agent-panel">
          <PanelHeading right={running > 0 && conversationId ? (
            <PanelIconButton icon={Square} label="Stop every running agent" onClick={() => cancelAll(conversationId)} data-testid="agent-panel-stop-all" />
          ) : undefined}>
            Agents
          </PanelHeading>
          {/* Newest first: the question is what runs now. */}
          {[...agents].reverse().map((t) => <TaskRow key={t.id} task={t} now={now} />)}
        </section>
      )}
      {commands.length > 0 && (
        <section data-testid="tasks-commands">
          <PanelHeading>Commands</PanelHeading>
          {commands.map((c) => <CommandRow key={c.id} task={c} now={now} />)}
        </section>
      )}
      {jobs.length > 0 && (
        <section data-testid="tasks-renders">
          <PanelHeading>Renders</PanelHeading>
          {jobs.map((j) => (
            <div key={j.jobId} className="flex items-center gap-2 py-1 pl-3 pr-1.5">
              <Loader2 size={ICON_SM} className="shrink-0 animate-spin text-gray-500" />
              <span className="t-micro min-w-0 flex-1 truncate text-gray-800 dark:text-gray-300">{j.toolName === 'video_generate' ? 'Video' : 'Picture'}</span>
              <span className="t-mono text-gray-500 dark:text-gray-400">{seconds(now - j.startedAt)}</span>
              <PanelIconButton icon={Square} label="Stop this render" onClick={() => useBackgroundJobStore.getState().cancel(j.jobId)} />
            </div>
          ))}
        </section>
      )}
    </div>
  )
}

function seconds(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`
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

const POLL_MS = 1500

/** The commands this chat left running, asked for while the view is open. */
export function useShellTasks(conversationId: string | null): BgTaskStatus[] {
  const [state, setState] = useState<{ id: string | null; tasks: BgTaskStatus[] }>({ id: null, tasks: [] })
  useEffect(() => {
    let live = true
    let timer: ReturnType<typeof setTimeout> | undefined
    const read = async () => {
      const ids = shellTasksOf(conversationId)
      const all = await Promise.all(ids.map((id) => bgStatus(id).catch(() => null)))
      if (!live) return
      setState({ id: conversationId, tasks: all.filter((t): t is BgTaskStatus => !!t?.id).reverse() })
      timer = setTimeout(() => void read(), POLL_MS)
    }
    void read()
    return () => { live = false; clearTimeout(timer) }
  }, [conversationId])
  return state.id === conversationId ? state.tasks : []
}

function CommandRow({ task, now }: { task: BgTaskStatus; now: number }) {
  const [open, setOpen] = useState(false)
  const Fold = open ? ChevronDown : ChevronRight
  const took = (task.finished_at ?? now / 1000) - task.started_at
  const end = task.running ? null : task.cancelled ? 'stopped' : task.exit_code === 0 ? 'done' : `exit ${task.exit_code ?? '?'}`
  return (
    <div className="border-b border-gray-100 last:border-b-0 dark:border-white/[0.04]" data-testid="command-row">
      <div className="flex items-center gap-1 pr-1.5">
        <button type="button" onClick={() => setOpen((v) => !v)} aria-expanded={open} title={task.command} className="flex min-w-0 flex-1 items-center gap-1.5 py-1.5 pl-3 text-left">
          <Fold size={ICON_SM} className="shrink-0 text-gray-500" />
          <span className="t-mono min-w-0 flex-1 truncate text-gray-800 dark:text-gray-200">{task.command}</span>
          <span className={`t-mono shrink-0 ${end?.startsWith('exit') ? 'text-red-600 dark:text-red-400' : 'text-gray-500 dark:text-gray-400'}`}>
            {end ? `${end} · ` : ''}{seconds(took * 1000)}
          </span>
        </button>
        {task.running && <PanelIconButton icon={Square} label="Stop this command" onClick={() => void bgKill(task.id)} />}
      </div>
      {open && (
        <pre className="t-mono max-h-64 overflow-auto whitespace-pre-wrap break-words px-3 pb-2 leading-5 text-gray-500 scrollbar-thin dark:text-gray-400">
          {stripAnsi(task.output_tail || '').trim() || 'No output yet.'}
        </pre>
      )}
    </div>
  )
}
