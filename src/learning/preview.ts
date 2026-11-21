import type { LearningEvent, LearningEventKind, LearningRecall, LearningRecordItem } from '../../shared/learning'
import type { Paper } from '../../shared/types'
import { citationDestination, citationLabel, type PaperCitation } from '../../shared/writing'

export interface PreviewRun { text: string; bold?: boolean; italic?: boolean; code?: boolean; strike?: boolean }
export interface PreviewLine { runs: PreviewRun[] }

const inlinePattern = /`([^`]+)`|\*\*(.+?)\*\*|__(.+?)__|~~(.+?)~~|\*([^*\s](?:[^*]*[^*\s])?)\*|(?<![\w])_([^_\s](?:[^_]*[^_\s])?)_(?![\w])|!?\[([^\]]*)\]\([^)]*\)/g

/** Inline Markdown as styled runs: emphasis and code stay, links keep their text only. */
export function inlineRuns(text: string, style: Omit<PreviewRun, 'text'> = {}): PreviewRun[] {
  const runs: PreviewRun[] = []
  let last = 0
  for (const match of text.matchAll(inlinePattern)) {
    const index = match.index ?? 0
    if (index > last) runs.push({ ...style, text: text.slice(last, index) })
    const [, code, bold, boldAlt, strike, italic, italicAlt, link] = match
    if (code !== undefined) runs.push({ ...style, code: true, text: code })
    else if (bold !== undefined || boldAlt !== undefined) runs.push(...inlineRuns(bold ?? boldAlt, { ...style, bold: true }))
    else if (strike !== undefined) runs.push(...inlineRuns(strike, { ...style, strike: true }))
    else if (italic !== undefined || italicAlt !== undefined) runs.push(...inlineRuns(italic ?? italicAlt, { ...style, italic: true }))
    else runs.push(...inlineRuns(link ?? '', style))
    last = index + match[0].length
  }
  if (last < text.length) runs.push({ ...style, text: text.slice(last) })
  return runs.filter((run) => run.text)
}

/** A compact rendering of Markdown, as native `NoteMarkdownRenderer.preview`: blocks become
 * line breaks, headings turn bold, list items keep a bullet, fences drop, emphasis stays. */
export function previewLines(markdown: string): PreviewLine[] {
  const lines: PreviewLine[] = []
  let fence = false
  for (const raw of markdown.split(/\r?\n/)) {
    if (/^\s*(```|~~~)/.test(raw)) { fence = !fence; continue }
    if (fence) {
      if (raw.trim()) lines.push({ runs: [{ text: raw, code: true }] })
      continue
    }
    const heading = /^\s{0,3}#{1,6}\s+(.*?)\s*#*\s*$/.exec(raw)
    if (heading) {
      if (heading[1]) lines.push({ runs: inlineRuns(heading[1], { bold: true }) })
      continue
    }
    const item = /^\s*(?:[-*+]|\d+[.)])\s+(.*)$/.exec(raw)
    const text = (item ? item[1] : raw.replace(/^\s*>\s?/, '')).trim()
    if (!text) continue
    lines.push({ runs: item ? [{ text: '• ' }, ...inlineRuns(text)] : inlineRuns(text) })
  }
  return lines
}

/** The preview as plain text, for tooltips and screen readers. */
export function markdownPreview(markdown: string): string {
  return previewLines(markdown).map((line) => line.runs.map((run) => run.text).join('')).join('\n')
}

export const kindIcon: Record<LearningEventKind, string> = {
  highlight: 'highlighter', note: 'note.text', translation: 'translate', explanation: 'lightbulb', question: 'questionmark.bubble', citation: 'quote.opening'
}

/** What the reader did, for a card's tooltip and screen readers. */
export const kindTitle: Record<LearningEventKind, string> = {
  highlight: 'You highlighted', note: 'You noted', translation: 'You translated', explanation: 'You asked for an explanation', question: 'You asked', citation: 'You quoted'
}

export function relativeTime(date: string, language: string, now = Date.now()): string {
  const seconds = (Date.parse(date) - now) / 1000
  if (!Number.isFinite(seconds)) return ''
  const units: Array<[Intl.RelativeTimeFormatUnit, number]> = [['year', 31_536_000], ['month', 2_592_000], ['week', 604_800], ['day', 86_400], ['hour', 3_600], ['minute', 60], ['second', 1]]
  const [unit, size] = units.find(([, size]) => Math.abs(seconds) >= size) ?? ['second', 1]
  return new Intl.RelativeTimeFormat(language, { numeric: 'auto' }).format(Math.round(seconds / size), unit)
}

export function eventCitation(event: Pick<LearningEvent, 'paperID' | 'attachmentID' | 'pageIndex' | 'htmlSelector' | 'quote'>): PaperCitation {
  return { paperId: event.paperID.toLowerCase(), attachmentId: event.attachmentID?.toLowerCase(), pageIndex: event.pageIndex, htmlSelector: event.htmlSelector, quotePrefix: event.quote?.slice(0, 40) }
}

export function echoCitation(event: LearningEvent): string {
  return citationDestination(eventCitation(event))
}

export function paperLabel(paper: Paper, pageIndex?: number): string {
  const year = paper.publishedAt ? new Date(paper.publishedAt).getFullYear() : undefined
  return citationLabel(paper.authors, paper.title, year, pageIndex)
}

const hasAnchor = (event: LearningEvent): boolean => event.pageIndex !== undefined || Boolean(event.htmlSelector)

/** The passage a record entry came from, or just its paper when no event behind it has a position. */
export function entryDestination(paperID: string, item: LearningRecordItem, events: LearningRecall['events']): { destination: string; quote?: string } {
  const sources = item.evidence.flatMap((id) => events[id] ?? [])
  const target = sources.find(hasAnchor) ?? sources[0]
  return target ? { destination: echoCitation(target), quote: target.quote } : { destination: citationDestination({ paperId: paperID.toLowerCase() }) }
}
