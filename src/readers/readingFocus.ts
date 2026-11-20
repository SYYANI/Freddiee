import type { LearningEcho, LearningQuery, ReadingBlock } from '../../shared/learning'

export type ReadingFocus = Extract<LearningQuery, { paperId: string }>
export interface EchoMark { id: string; label: string; seen: boolean }

export interface ReaderEchoProps {
  onReadingFocus?: (focus: ReadingFocus) => void
  echoMarks?: ReadonlyMap<string, EchoMark>
  onEchoMark?: (id: string, rect: DOMRect) => void
  onReaderMotion?: () => void
}

export function limitedReadingBlocks(blocks: ReadingBlock[]): ReadingBlock[] {
  let remaining = 4_000
  const visible: ReadingBlock[] = []
  for (const block of blocks) {
    if (remaining <= 0 || visible.length >= 80) break
    const text = block.text.slice(0, remaining)
    if (text) visible.push({ id: block.id, text })
    remaining -= text.length
  }
  return visible
}

export function groupEchoesByBlock(echoes: LearningEcho[]): Map<string, LearningEcho[]> {
  const groups = new Map<string, LearningEcho[]>()
  for (const echo of echoes) {
    if (!echo.blockId) continue
    const group = groups.get(echo.blockId)
    if (group) group.push(echo)
    else groups.set(echo.blockId, [echo])
  }
  return groups
}
