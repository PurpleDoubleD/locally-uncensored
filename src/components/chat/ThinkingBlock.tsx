import { useState, useRef, useEffect, useMemo, useDeferredValue } from 'react'
import { motion, AnimatePresence } from 'framer-motion'
import { ChevronDown, Brain } from 'lucide-react'
import { MarkdownRenderer, ChunkedMarkdownRenderer } from './MarkdownRenderer'
import { stripModelNoise } from '../../lib/strip-model-noise'
import { thinkingPeekTail } from '../../lib/thinking-peek'
import { createThinkingChunker } from '../../lib/thinking-chunks'
import { MOTION_S } from '../ui/motion'

interface Props {
    thinking: string
    /** True while the model is actively producing this turn. While it is,
     *  the COLLAPSED block shows a bounded, self-scrolling live peek of the
     *  reasoning (G14-7, 2026-08-07: thinking stays folded everywhere
     *  and streams inside a 3-4 line window; supersedes the 2026-06-04
     *  auto-expand). The user can still expand for the full text. */
    streaming?: boolean
    /** What the header says once the thought is over. The chat keeps "Thinking";
     *  a surface that knows how long the thought took says so ("Thought for 4 s"). */
    label?: string
}

// Four lines of the 0.65rem / leading-relaxed reasoning text. A fixed
// height, not a cap (David 14.12.2026): the window does not grow line by line
// while the thought starts, nothing below it jumps.
const PREVIEW_H = 'h-[68px]'

export function ThinkingBlock({ thinking, streaming, label = 'Thinking' }: Props) {
    const [open, setOpen] = useState(false)
    const previewRef = useRef<HTMLDivElement>(null)
    // How long this thought has run, shown small behind "Thinking" while it
    // streams. The run line under the transcript steps aside while a thought
    // shows (WorkingAnchor), so the seconds live here (David 14.12.2026).
    const seconds = useThoughtSeconds(!!streaming)

    // Keep the live peek pinned to the newest reasoning. No dep array on
    // purpose: the text grows every streaming frame, so this runs each render
    // and the window tracks the bottom, same pattern as SlashStepsBlock.
    useEffect(() => {
        if (streaming && !open && previewRef.current) {
            previewRef.current.scrollTop = previewRef.current.scrollHeight
        }
    })

    // Strip orchestration out of the reasoning too (2.5.9): Qwen3-32B writes
    // its planned call as a raw <tool_call> tag inside the thought, and that
    // call is already rendered properly as its own block right below. Guard on
    // the CLEANED text so a thought that was nothing but a tag does not leave
    // an empty "Thinking" header behind.
    const cleaned = useMemo(() => stripModelNoise(thinking || ''), [thinking])
    // GH #334: the folded peek renders only the end it can show, and the
    // open block renders at low priority, so a long thought streaming in
    // never holds up a click. The thought itself stays whole.
    const peek = useMemo(() => (streaming && !open ? thinkingPeekTail(cleaned) : ''), [cleaned, streaming, open])
    const full = useDeferredValue(cleaned)
    // 3.1.7 purple follow-up (B1): the open block is rendered in pieces, so a
    // long thought streaming in parses only its growing end per frame, not
    // all of it. The pieces joined are the whole thought (thinking-chunks.ts).
    const [chunker] = useState(createThinkingChunker)
    // Also while folded: the scan picks up at its last cut and costs little,
    // and the closing animation still has the text to show.
    const chunks = useMemo(() => chunker(full), [chunker, full])
    if (!cleaned) return null

    return (
        <div className="mb-0.5">
            <button
                onClick={() => setOpen((o) => !o)}
                className="flex items-center gap-1.5 py-0.5 text-left hover:opacity-80 transition-opacity"
                aria-label="Toggle thinking details"
            >
                <Brain size={10} className="text-blue-400/70 shrink-0" />
                <span className={`t-micro italic pr-0.5 text-blue-400 ${streaming ? 'lu-tool-shimmer' : ''}`}>{streaming ? 'Thinking' : label}</span>
                {streaming && seconds > 0 && (
                    <span className="t-micro tabular-nums text-blue-400/50" aria-hidden="true" data-testid="thinking-seconds">{seconds}s</span>
                )}
                <ChevronDown
                    size={9}
                    className={`text-blue-400/50 transition-transform duration-[var(--motion-base)] ${open ? 'rotate-180' : ''}`}
                />
            </button>

            {!open && streaming && (
                // Collapsed + streaming: bounded live peek. The top fades out
                // over half the window, so the line leaving at the top is never
                // cut hard (paragraph gaps keep lines off a fixed grid); clicks fall through
                // to the header toggle.
                <div
                    ref={previewRef}
                    data-testid="thinking-peek"
                    className={`pl-4 pb-1 pt-0.5 ${PREVIEW_H} overflow-hidden pointer-events-none [mask-image:linear-gradient(to_bottom,transparent,transparent_6px,#000_34px)]`}
                >
                    <div className="t-micro leading-relaxed italic text-blue-200/60">
                        <MarkdownRenderer content={peek} />
                    </div>
                </div>
            )}

            <AnimatePresence>
                {open && (
                    <motion.div
                        initial={{ height: 0, opacity: 0 }}
                        animate={{ height: 'auto', opacity: 1 }}
                        exit={{ height: 0, opacity: 0 }}
                        transition={{ duration: MOTION_S.base }}
                        className="overflow-hidden"
                    >
                        <div className="pl-4 pb-1 pt-0.5">
                            <div className="t-micro leading-relaxed italic text-blue-200/60">
                                <ChunkedMarkdownRenderer chunks={chunks} />
                            </div>
                        </div>
                    </motion.div>
                )}
            </AnimatePresence>
        </div>
    )
}

/** Whole seconds since `running` turned on, one update per second; 0 while off. */
function useThoughtSeconds(running: boolean): number {
    const [seconds, setSeconds] = useState(0)
    const [was, setWas] = useState(running)
    if (was !== running) {
        setWas(running)
        setSeconds(0)
    }
    useEffect(() => {
        if (!running) return
        const start = Date.now()
        let timer: ReturnType<typeof setTimeout>
        const tick = () => {
            const ms = Date.now() - start
            setSeconds(Math.floor(ms / 1000))
            timer = setTimeout(tick, 1000 - (ms % 1000))
        }
        timer = setTimeout(tick, 1000)
        return () => clearTimeout(timer)
    }, [running])
    return seconds
}
