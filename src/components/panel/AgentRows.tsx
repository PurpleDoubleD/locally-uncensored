import { useState } from 'react'
import { Loader2, Square, Check, X, ChevronDown } from 'lucide-react'
import { StatusChip } from '../status/StatusChip'
import { toolFace } from '../status/run-status'
import type { StatusKind } from '../status/glyph-motifs'
import { useAgentTaskStore } from '../../stores/agentTaskStore'
import { isTerminal, taskElapsedSeconds, type AgentTask } from '../../lib/agent-tasks'
import { HINWEIS_TEXT } from '../../lib/hinweis'
import { ICON_SM } from '../ui/icon-size'

// The rows of background agents. They had a column of their own until 3.1.10;
// since 4.0.0 they are a part of the Tasks view of the right panel.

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

function statusIcon(t: AgentTask) {
  // 'queued' (Folgeauftrag, bau/review-w2lane.md Runde 4): ohne einen eigenen
  // Zweig fiel diese Zeile durch bis zum letzten `return`, dem roten X fuer
  // "gescheitert", eine wartende Aufgabe haette also wie eine fehlgeschlagene
  // ausgesehen, obwohl noch gar nichts versucht wurde.
  if (t.status === 'queued') return <Loader2 size={ICON_SM} className="text-gray-400 shrink-0" />
  // A running task shows the status mark in its own line below.
  if (t.status === 'running') return <span className="w-[10px] shrink-0" aria-hidden="true" />
  if (t.status === 'done') return <Check size={ICON_SM} className="text-green-500 shrink-0" />
  if (t.status === 'cancelled') return <Square size={ICON_SM} className="text-gray-500 shrink-0" />
  return <X size={ICON_SM} className="text-red-400 shrink-0" />
}

export function TaskRow({ task, now }: { task: AgentTask; now: number }) {
  const [open, setOpen] = useState(false)
  const cancel = useAgentTaskStore((s) => s.cancel)
  const fertig = isTerminal(task.status)
  const ergebnis = task.status === 'done' ? task.output : task.error

  return (
    <div className="border-b border-gray-100 dark:border-white/[0.04] last:border-b-0">
      <div className="flex items-start gap-1.5 pl-3 pr-1.5 py-1.5">
        {statusIcon(task)}
        <button
          onClick={() => setOpen((o) => !o)}
          className="flex-1 min-w-0 text-left group"
          title={task.goal}
        >
          <div className="t-micro text-gray-800 dark:text-gray-300 truncate">{task.goal}</div>
          <div className="t-mono text-gray-400 dark:text-gray-600">
            {taskElapsedSeconds(task, now)}s
            {task.toolCalls > 0 && ` · ${task.toolCalls} ${task.toolCalls === 1 ? 'call' : 'calls'}`}
            {fertig && task.status !== 'done' && ` · ${task.status}`}
          </div>
          {/* Nur waehrend es laeuft. Nach dem Ende ist "zuletzt read_file"
              keine Auskunft mehr, sondern ein stehengebliebener Zeiger, das
              ERGEBNIS steht dann eine Zeile tiefer und ist das, was zaehlt. */}
          {task.status === 'running' && task.activity && (
            // The same sign as the run status line of the chat: the mark, one
            // word for what the agent does, and the tools by name behind it.
            <div className="-ml-1 min-w-0 overflow-hidden" data-testid="agent-task-activity" data-status={taskFace(task.activity).kind}>
              <StatusChip {...taskFace(task.activity)} />
            </div>
          )}
        </button>
        {task.status === 'running' || task.status === 'queued' ? (
          <button
            onClick={() => cancel(task.id)}
            title="Stop this agent"
            data-testid="agent-task-cancel"
            className="p-1.5 rounded text-gray-400 hover:text-red-400 hover:bg-gray-100 dark:hover:bg-white/5 transition-colors shrink-0"
          >
            <Square size={ICON_SM} />
          </button>
        ) : ergebnis ? (
          <ChevronDown
            size={ICON_SM}
            className={`text-gray-400 shrink-0 mt-0.5 transition-transform ${open ? 'rotate-180' : ''}`}
          />
        ) : null}
      </div>
      {open && ergebnis && (
        <div className="px-3 pb-1.5 t-micro whitespace-pre-wrap text-gray-500 dark:text-gray-400 leading-relaxed max-h-48 overflow-y-auto scrollbar-thin">
          {ergebnis}
        </div>
      )}
    </div>
  )
}

/**
 * B1 (3.0.1, Orchestrator-Entscheid): Unterhaltung wechseln beendet einen
 * Hintergrundauftrag NICHT, der Kunde darf ihn bewusst weiterlaufen lassen.
 * Aber wenn dieses Panel unten nur an `activeConversationId` haengt, zeigt es
 * beim Wechsel in eine andere Unterhaltung GAR NICHTS mehr, obwohl anderswo
 * noch etwas laeuft und Credits kostet. Diese Leiste ist die sichtbare
 * Ausnahme: sie zaehlt laufende Aufgaben in JEDER ANDEREN Unterhaltung und
 * bietet denselben Stop-all-Griff wie das Panel selbst.
 */
export function ElsewhereBar({ byConv, activeConvId }: {
  byConv: Record<string, AgentTask[]>
  activeConvId: string | null
}) {
  const cancelAll = useAgentTaskStore((s) => s.cancelAll)
  const elsewhere = Object.entries(byConv).filter(([id]) => id !== activeConvId)
  const laufend = elsewhere.reduce(
    (n, [, list]) => n + list.filter((t) => t.status === 'running').length,
    0,
  )
  if (laufend === 0) return null
  return (
    <div
      data-testid="agent-panel-elsewhere-bar"
      // Kein Gelb (04.09.2026, Hausregel in lib/hinweis.ts): das ist
      // eine ruhige Auskunft, kein Fehler, also derselbe gedaempfte Ton wie
      // jede andere Hinweiszeile im Haus, nicht eine dritte Farbe.
      className={`flex items-center gap-1.5 pl-3 pr-1.5 py-1 border-b border-gray-200 dark:border-white/[0.04] ${HINWEIS_TEXT.ruhig}`}
    >
      <Loader2 size={ICON_SM} className="animate-spin shrink-0" />
      <span className="t-micro flex-1">
        {laufend} background {laufend === 1 ? 'agent' : 'agents'} running in {elsewhere.length === 1 ? 'another chat' : 'other chats'} · costs credits
      </span>
      <button
        onClick={() => { for (const [id] of elsewhere) cancelAll(id) }}
        title="Stop every running agent in other chats"
        data-testid="agent-panel-elsewhere-stop-all"
        className="p-1.5 rounded hover:bg-gray-100 dark:hover:bg-white/5 transition-colors shrink-0"
      >
        <Square size={ICON_SM} />
      </button>
    </div>
  )
}

