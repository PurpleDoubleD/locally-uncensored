import { useState, useCallback, useEffect, useRef, type ReactNode } from 'react'
import { motion } from 'framer-motion'
import { AlertCircle, AlertTriangle, ChevronRight, Eraser, FileText, Loader2, Plus, Trash2 } from 'lucide-react'
import { useShallow } from 'zustand/react/shallow'
import { Hinweis } from '../ui/Hinweis'
import { useRAG } from '../../hooks/useRAG'
import { useRAGStore } from '../../stores/ragStore'
import { useSettingsStore } from '../../stores/settingsStore'
import { useEmbedLane } from '../../hooks/useEmbedLane'
import { laneIsOnThisMachine } from '../../api/embed-availability'
import { formatBytes } from '../../lib/formatters'
import { ICON_SM } from '../ui/icon-size'
import { MOTION_S } from '../ui/motion'
import { ToggleSwitch } from '../ui/ToggleSwitch'
import { LINE, NAME, NOTE, PanelEmpty, PanelIconButton, PanelRow, SheetHead, TITLE } from '../panel/parts'

interface Props {
  conversationId: string | null
}

const ACCEPT = '.pdf,.docx,.txt'

// Die mittlere Stufe war Gelb, und ein mittelguter Treffer ist keine Warnung,
// sondern der Normalfall: die meisten Passagen liegen dort. Grau sagt genau
// das, ohne die Farbe zu verbrauchen, die im Panel dem echten Fehler gehoert.
function Score({ score }: { score: number }) {
  const color = score > 0.8 ? 'text-emerald-700 dark:text-emerald-400' : score > 0.6 ? NOTE : 'text-red-600 dark:text-red-400'
  return <span className={`t-mono shrink-0 ${color}`} title="How well it fits the question, 1 is a full match">{score.toFixed(2)}</span>
}

/** A thin bar for something that takes a while. Without `part` nobody knows
 *  how long, and it runs along. */
function Bar({ part }: { part?: number }) {
  return (
    <div className="mt-1.5 h-1 w-full overflow-hidden rounded-full bg-gray-200 dark:bg-white/10">
      {part === undefined ? (
        <motion.div className="h-full w-1/3 rounded-full bg-gray-500 dark:bg-gray-300" animate={{ x: ['-100%', '300%'] }} transition={{ duration: 1.5, repeat: Infinity, ease: 'linear' }} />
      ) : (
        <motion.div className="h-full rounded-full bg-gray-500 dark:bg-gray-300" initial={{ width: 0 }} animate={{ width: `${Math.min(100, part * 100)}%` }} transition={{ duration: MOTION_S.base }} />
      )}
    </div>
  )
}

/** Something that is being worked on, in the words of a row. */
function Working({ children, count, part, testid }: { children: ReactNode; count?: string; part?: number; testid?: string }) {
  return (
    <div className="px-3.5 pb-2 pt-1.5" data-testid={testid}>
      <p className={`t-micro flex items-center gap-2 leading-normal ${NOTE}`}>
        <Loader2 size={ICON_SM} className="shrink-0 animate-spin" />
        <span className="min-w-0 flex-1 truncate">{children}</span>
        {count && <span className="t-mono shrink-0">{count}</span>}
      </p>
      <Bar part={part} />
    </div>
  )
}

/** The documents a chat answers from: the Documents sheet of the right panel. */
export function RAGPanel({ conversationId }: Props) {
  if (!conversationId) {
    return (
      <>
        <SheetHead title="Documents" />
        <PanelEmpty title="No chat open" testid="documents-empty">
          Start a chat first, then add the documents it should answer from.
        </PanelEmpty>
      </>
    )
  }
  return <RAGPanelInner conversationId={conversationId} />
}

function RAGPanelInner({ conversationId }: { conversationId: string }) {
  const cloudMode = useSettingsStore((s) => s.settings.appMode) === 'cloud'
  // Same one measurement the composer's Docs button reads (hooks/useEmbedLane),
  // so the button's tooltip and this paragraph can never say different things.
  const lane = useEmbedLane(cloudMode)
  const rag = useRAG(conversationId)
  const documents = rag.documents ?? []
  const isEnabled = rag.isEnabled ?? false
  const isIndexing = rag.isIndexing ?? false
  const indexingProgress = rag.indexingProgress ?? null
  const contextWarning = rag.contextWarning ?? null
  const pullingEmbeddingModel = rag.pullingEmbeddingModel ?? false
  const chunksLoaded = rag.chunksLoaded ?? false
  const uploadDocument = rag.uploadDocument
  const removeDocument = rag.removeDocument
  const toggleRAG = rag.toggleRAG
  const clearAll = rag.clearAll
  const installEmbeddingAndDrainQueue = rag.installEmbeddingAndDrainQueue
  const cancelEmbeddingInstall = rag.cancelEmbeddingInstall
  const ensureEmbeddingModel = rag.ensureEmbeddingModel

  // Proactively probe for nomic-embed-text the first time the user opens the
  // Document Chat panel. If it's missing we flip embeddingInstallPrompt right
  // here so the install card shows before any upload attempt — user clicks
  // the Docs button, sees the offer, can install or cancel. This is the path
  // the user explicitly asked for over a global top-of-app banner. The probe
  // runs only when the prompt isn't already up and we aren't mid-pull, so
  // re-opening the panel doesn't fight an in-flight install.
  useEffect(() => {
    let cancelled = false
    if (embeddingInstallPrompt || pullingEmbeddingModel) return
    ;(async () => {
      try {
        const has = await ensureEmbeddingModel()
        if (cancelled) return
        if (!has) {
          useRAGStore.getState().setEmbeddingInstallPrompt(true)
        }
      } catch {
        /* ollama probe failed — silent; user can still drop a file later */
      }
    })()
    return () => { cancelled = true }
    // intentionally NOT depending on prompt/pulling flags — we want a single
    // mount-time probe per panel open, not a re-fire on every flag change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ensureEmbeddingModel])

  const { embeddingModelReactive, lastRetrievedChunksReactive, embeddingPullProgress, embeddingInstallPrompt, embeddingQueuedCount, retrievalError } = useRAGStore(
    useShallow((s) => ({
      embeddingModelReactive: s.embeddingModel,
      lastRetrievedChunksReactive: s.lastRetrievedChunks,
      embeddingPullProgress: s.embeddingPullProgress,
      embeddingInstallPrompt: s.embeddingInstallPrompt,
      embeddingQueuedCount: s.embeddingQueuedFiles.length,
      retrievalError: s.retrievalError,
    }))
  )

  const [isDragging, setIsDragging] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [chunksExpanded, setChunksExpanded] = useState(false)
  const fileInputRef = useRef<HTMLInputElement>(null)

  const handleFiles = useCallback(
    async (files: FileList | File[]) => {
      setError(null)
      const fileArray = Array.from(files)

      for (const file of fileArray) {
        const ext = file.name.split('.').pop()?.toLowerCase()
        if (!ext || !['pdf', 'docx', 'txt'].includes(ext)) {
          setError('Unsupported file type: .' + ext)
          continue
        }
        try {
          await uploadDocument(file)
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err)
          setError(msg)
        }
      }
    },
    [uploadDocument]
  )

  const handleDragOver = useCallback((e: React.DragEvent) => {
    e.preventDefault()
    e.stopPropagation()
    setIsDragging(true)
  }, [])

  const handleDragLeave = useCallback((e: React.DragEvent) => {
    e.preventDefault()
    e.stopPropagation()
    // On to a row of this sheet is not out of it.
    if (!(e.relatedTarget instanceof Node && e.currentTarget.contains(e.relatedTarget))) setIsDragging(false)
  }, [])

  const handleDrop = useCallback(
    (e: React.DragEvent) => {
      e.preventDefault()
      e.stopPropagation()
      setIsDragging(false)
      if (e.dataTransfer.files.length > 0) {
        handleFiles(e.dataTransfer.files)
      }
    },
    [handleFiles]
  )

  const handleFileSelect = useCallback(
    (e: React.ChangeEvent<HTMLInputElement>) => {
      if (e.target.files && e.target.files.length > 0) {
        handleFiles(e.target.files)
        e.target.value = ''
      }
    },
    [handleFiles]
  )

  const getDocName = (documentId: string): string => {
    for (const doc of documents) {
      if (doc.id === documentId) return doc.name
    }
    return 'Unknown'
  }

  const safeChunks = Array.isArray(lastRetrievedChunksReactive) ? lastRetrievedChunksReactive : []

  const pick = () => fileInputRef.current?.click()
  const pull = embeddingPullProgress
  const pulling = pull?.status?.startsWith('downloading')
    ? 'Downloading nomic-embed-text'
    : pull?.status === 'success' ? 'Almost done' : pull?.status || 'Preparing the download'
  const empty = documents.length === 0 && !isIndexing

  return (
    <div
      className={`flex min-h-0 flex-1 flex-col ${isDragging ? 'bg-lu-accent/10' : ''}`}
      data-testid="documents-view"
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      <SheetHead title="Documents" note={documents.length > 0 ? (isEnabled ? 'answers draw on them' : 'switched off') : undefined}>
        {documents.length > 0 && (
          <PanelIconButton
            icon={Eraser}
            label="Clear all documents"
            title="Clear all documents from this chat"
            onClick={() => {
              if (confirm(`Remove all ${documents.length} document${documents.length === 1 ? '' : 's'} from this chat? This cannot be undone.`)) {
                clearAll()
              }
            }}
          />
        )}
        <span className="flex px-1" title={isEnabled ? 'Off (keeps the files)' : 'On'}>
          <ToggleSwitch enabled={isEnabled} onChange={toggleRAG} ariaLabel={isEnabled ? 'Disable RAG' : 'Enable RAG'} />
        </span>
      </SheetHead>

      <div className="min-h-0 flex-1 overflow-y-auto pb-3 scrollbar-thin">
        {/* The last turn went out without the documents (review S4). Rot und
            eine Zeile: der Abruf ist wirklich gescheitert (`lib/hinweis.ts`). */}
        {retrievalError && (
          <Hinweis ton="fehler" icon={<AlertTriangle size={ICON_SM} className="mt-0.5 shrink-0" />} className="px-3.5 pt-2.5">
            <span data-testid="rag-retrieval-error">{retrievalError}</span>
          </Hinweis>
        )}

        {/* Ruhig, denn ein kleines Kontextfenster ist eine Eigenschaft des
            gewaehlten Modells und kein Zwischenfall. */}
        {contextWarning && <Hinweis className="px-3.5 pt-2.5">{contextWarning}</Hinweis>}

        {/* In-app install prompt (Bug F45-followup), so the user stays in the
            app. It is up when the sheet opens without the model (the probe
            above), or when a file is dropped without it: uploadDocument keeps
            that file and reads it after the download. */}
        {embeddingInstallPrompt && !pullingEmbeddingModel && (
          <div className="pb-2 pt-1.5" data-testid="documents-install">
            <div className="flex items-center gap-1 pl-3.5 pr-2">
              <span className={`t-control min-w-0 flex-1 truncate py-1 ${TITLE}`}>Embedding model needed</span>
              <button type="button" onClick={() => cancelEmbeddingInstall()} className="lu-control">Cancel</button>
              <button type="button" onClick={() => installEmbeddingAndDrainQueue()} className="lu-control lu-primary">Download</button>
            </div>
            <p className={`t-micro px-3.5 pt-0.5 leading-relaxed ${NOTE}`}>
              Documents are read with {embeddingModelReactive ?? 'nomic-embed-text'} (274 MB). It is downloaded once.
              {embeddingQueuedCount > 0 && ` ${embeddingQueuedCount} file${embeddingQueuedCount === 1 ? '' : 's'} queued, they will index after install.`}
            </p>
          </div>
        )}

        {/* Real progress in bytes; useRAG.pullEmbeddingModel fills it from
            each chunk of the Ollama stream. */}
        {pullingEmbeddingModel && (
          <Working
            testid="documents-pull"
            count={pull && pull.total > 0 ? `${formatBytes(pull.completed)} / ${formatBytes(pull.total)}` : undefined}
            part={pull && pull.total > 0 ? pull.completed / pull.total : undefined}
          >
            {pulling}
          </Working>
        )}

        {empty ? (
          <PanelEmpty
            title="No documents in this chat"
            testid="documents-none"
            action={<button type="button" onClick={pick} className="lu-tonal">Add documents...</button>}
          >
            Add a PDF, DOCX or TXT file here or drop it on this page. Switched on, the answers draw on what is in it.
          </PanelEmpty>
        ) : (
          <div className="pt-1.5">
            {documents.map((doc) => (
              <PanelRow
                key={doc.id}
                testid="document-row"
                lead={<FileText size={ICON_SM} />}
                name={doc.name}
                title={doc.name}
                quiet={!isEnabled}
                meta={<span className="t-micro font-sans">{doc.chunkCount} {doc.chunkCount === 1 ? 'passage' : 'passages'}</span>}
                actions={<PanelIconButton icon={Trash2} label={`Remove ${doc.name}`} title="Remove this document from the chat context" onClick={() => removeDocument(doc.id)} />}
              />
            ))}
            <PanelRow lead={<Plus size={ICON_SM} />} name="Add documents" note={isDragging ? 'drop to add' : 'PDF, DOCX or TXT, or drop them here'} quiet onClick={pick} />
          </div>
        )}
        <input ref={fileInputRef} type="file" accept={ACCEPT} multiple className="hidden" onChange={handleFileSelect} />

        {isIndexing && indexingProgress && (
          <Working testid="documents-indexing" count={`${indexingProgress.current}/${indexingProgress.total}`} part={indexingProgress.current / indexingProgress.total}>Reading</Working>
        )}
        {documents.length > 0 && !chunksLoaded && (
          <p className={`t-micro flex items-center gap-2 px-3.5 py-1.5 ${NOTE}`}><Loader2 size={ICON_SM} className="shrink-0 animate-spin" /> Loading what was read before</p>
        )}
        {error && <Hinweis ton="fehler" icon={<AlertCircle size={ICON_SM} className="mt-0.5 shrink-0" />} className="px-3.5 py-1.5">{error}</Hinweis>}

        {/* Where the text actually goes, said in Cloud mode because in Cloud mode
            it is a fair question (A9). The sentence follows the measured lane:
            promising "stays on this computer" while indexing ships every chunk to
            a LAN Ollama would be a comfortable lie (review B2). */}
        {cloudMode && lane && lane.lane !== 'none' && (
          laneIsOnThisMachine(lane.lane) ? (
            <p data-testid="rag-cloud-privacy" className={`t-micro px-3.5 pt-2.5 leading-relaxed ${NOTE}`}>
              Your documents are indexed on this computer and stay here. Only the passages
              that match your question are sent to the cloud model as context.
            </p>
          ) : (
            // Derselbe Satz im selben Ton, nur mit dem anderen Ziel. Zwei
            // Auskuenfte, die der Nutzer vergleichen soll, muessen gleich
            // aussehen (`lib/hinweis.ts`).
            <p data-testid="rag-cloud-privacy-remote" className={`t-micro px-3.5 pt-2.5 leading-relaxed ${NOTE}`}>
              Indexing runs on {lane.endpoint ?? 'your configured Ollama host'}, so the full
              text of every document you add is sent there. The passages that match your
              question are then sent to the cloud model as context.
            </p>
          )
        )}

        {safeChunks.length > 0 && isEnabled && (
          <div className={`mt-3 border-t pt-1.5 ${LINE}`} data-testid="documents-passages">
            <PanelRow
              lead={<ChevronRight size={ICON_SM} className={`transition-transform ${chunksExpanded ? 'rotate-90' : ''}`} />}
              name="Used for the last answer"
              meta={<span className="t-micro font-sans">{safeChunks.length} {safeChunks.length === 1 ? 'passage' : 'passages'}</span>}
              expanded={chunksExpanded}
              onClick={() => setChunksExpanded((v) => !v)}
            />
            {chunksExpanded && safeChunks.map((result, idx) => (
              <div key={(result?.chunk?.id ?? idx) + '-' + idx} className="pb-2.5 pl-8.5 pr-3.5 pt-0.5">
                <p className="t-micro flex items-baseline gap-2 leading-normal">
                  <span className={`min-w-0 flex-1 truncate ${NAME}`}>{getDocName(result?.chunk?.documentId ?? '')}</span>
                  <Score score={result?.score ?? 0} />
                </p>
                <p className={`t-micro line-clamp-3 select-text leading-relaxed ${NOTE}`}>{result?.chunk?.content ?? ''}</p>
              </div>
            ))}
          </div>
        )}
        {documents.length > 0 && <p className={`t-micro truncate px-3.5 pt-2.5 ${NOTE}`}>Read with {embeddingModelReactive ?? 'nomic-embed-text'}</p>}
      </div>
    </div>
  )
}
