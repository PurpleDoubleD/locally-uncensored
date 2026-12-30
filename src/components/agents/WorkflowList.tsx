import { useState } from 'react'
import { Pencil, Trash2, Copy, Plus, Search, FileText, Code, Zap } from 'lucide-react'
import { useAgentWorkflowStore } from '../../stores/agentWorkflowStore'
import type { AgentWorkflow } from '../../types/agent-workflows'

// Map workflow icon names to Lucide components
const ICON_MAP: Record<string, typeof Search> = {
  Search, FileText, Code, Zap,
}

interface WorkflowListProps {
  onEdit: (workflowId: string) => void
  onCreate: () => void
}

export function WorkflowList({ onEdit, onCreate }: WorkflowListProps) {
  const { workflows, removeWorkflow, duplicateWorkflow } = useAgentWorkflowStore()
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null)

  const handleDelete = (id: string) => {
    if (confirmDelete === id) {
      removeWorkflow(id)
      setConfirmDelete(null)
    } else {
      setConfirmDelete(id)
      setTimeout(() => setConfirmDelete(null), 3000)
    }
  }

  const builtIn = workflows.filter(w => w.isBuiltIn)
  const custom = workflows.filter(w => !w.isBuiltIn)

  const renderWorkflow = (workflow: AgentWorkflow) => {
    const Icon = ICON_MAP[workflow.icon] || Zap
    return (
      <div
        key={workflow.id}
        className="set-block flex items-center gap-2.5 group"
      >
        <div className="w-5 flex items-center justify-center shrink-0">
          <Icon size={13} className="text-gray-400" />
        </div>
        <div className="flex-1 min-w-0">
          <p className="t-body text-gray-700 dark:text-gray-300 truncate">{workflow.name}</p>
          <p className="t-micro text-gray-500 truncate">{workflow.description}</p>
          <p className="t-micro text-gray-500">{workflow.steps.length} steps</p>
        </div>
        <div className="flex items-center gap-0.5 opacity-0 group-hover:opacity-100 focus-within:opacity-100 transition-opacity shrink-0">
          {!workflow.isBuiltIn && (
            <button
              onClick={() => onEdit(workflow.id)}
              className="p-1 rounded hover:bg-white/10 text-gray-500 hover:text-gray-300"
              title="Edit"
            >
              <Pencil size={11} />
            </button>
          )}
          <button
            onClick={() => duplicateWorkflow(workflow.id)}
            className="p-1 rounded hover:bg-white/10 text-gray-500 hover:text-gray-300"
            title="Duplicate"
          >
            <Copy size={11} />
          </button>
          {!workflow.isBuiltIn && (
            <button
              onClick={() => handleDelete(workflow.id)}
              className={`p-1 rounded text-gray-500 ${confirmDelete === workflow.id ? 'bg-red-500/20 text-red-400' : 'hover:bg-red-500/20 hover:text-red-400'}`}
              title={confirmDelete === workflow.id ? 'Confirm delete' : 'Delete'}
            >
              <Trash2 size={11} />
            </button>
          )}
        </div>
      </div>
    )
  }

  return (
    <div className="space-y-3">
      {/* Built-in workflows */}
      {builtIn.length > 0 && (
        <div>
          <p className="t-micro text-gray-500">Built-in</p>
          {builtIn.map(renderWorkflow)}
        </div>
      )}

      {/* Custom workflows */}
      {custom.length > 0 && (
        <div>
          <p className="t-micro text-gray-500">Custom</p>
          {custom.map(renderWorkflow)}
        </div>
      )}

      {workflows.length === 0 && (
        <p className="t-body text-gray-500 text-center py-4">No workflows yet.</p>
      )}

      {/* Create button */}
      <button
        onClick={onCreate}
        className="set-btn"
      >
        <Plus size={10} /> Create Workflow
      </button>
    </div>
  )
}
