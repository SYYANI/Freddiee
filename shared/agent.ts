import type { PaperCitation } from './writing'
import { citationDestination, inlineCitationMarkdown, parseCitation } from './writing'

// The research agent, a port of native Freddie's `ResearchAgent*` types: a read-only
// assistant that answers across the library and cites only passages its tools read.

export type AgentEntryPoint = 'agentPane' | 'homeOmnibar' | 'homeOpenQuestion' | 'readerEchoes' | 'readerSelection' | 'writingCompanion'
export const agentEntryPoints: readonly AgentEntryPoint[] = ['agentPane', 'homeOmnibar', 'homeOpenQuestion', 'readerEchoes', 'readerSelection', 'writingCompanion']

export interface AgentEchoSeed {
  eventId: string
  paperId: string
  paperTitle: string
  quote?: string
  userText?: string
  conceptName?: string
  citation: PaperCitation
}

export interface AgentOpenQuestionRef {
  paperId: string
  paperTitle: string
  itemId: string
  question: string
  citation: PaperCitation
  quote?: string
}

/** A passage the reader set aside for the agent (Option-click Ask Agent in the selection bar).
 * Several can be collected, from different papers, before asking one question. */
export interface AgentSelectionSeed {
  id: string
  paperId: string
  paperTitle: string
  quote: string
  localContext?: string
  citation: PaperCitation
}

/** Collected passages beyond this many are left out; collecting stops at the same number. */
export const maxCollectedSelections = 8
/** The longest part of an earlier answer a follow-up carries. */
export const followUpExcerptLimit = 600

/** What the surface that started a run hands over. */
export interface AgentSeedContext {
  entryPoint: AgentEntryPoint
  paperId?: string
  paperTitle?: string
  selectionQuote?: string
  selectionLocalContext?: string
  selectionCitation?: PaperCitation
  /** The reader's screen when the run started; context only, never a citable handle. */
  readingFocusText?: string
  /** Zero-based page of `readingFocusText`; absent for HTML. */
  readingFocusPageIndex?: number
  echoes: AgentEchoSeed[]
  openQuestion?: AgentOpenQuestionRef
  writingId?: string
  writingTitle?: string
  writingParagraph?: string
  /** Passages collected from the reader before asking; each becomes a citable passage. */
  collectedSelections?: AgentSelectionSeed[]
  /** The part of an earlier answer the reader follows up on; context only, never a citable handle. */
  followUpExcerpt?: string
}

/** A seed with nothing left to hand over. */
export function isEmptySeed(seed: AgentSeedContext): boolean {
  return !seed.paperId && !seed.selectionQuote && !seed.readingFocusText && !seed.echoes.length && !seed.openQuestion &&
    !seed.writingId && !seed.collectedSelections?.length && !seed.followUpExcerpt
}

export type AgentToolKind = 'recall_reader_memory' | 'find_papers' | 'read_paper_outline' | 'search_and_read_passages' | 'read_writing_context'
export const agentToolKinds: readonly AgentToolKind[] = ['recall_reader_memory', 'find_papers', 'read_paper_outline', 'search_and_read_passages', 'read_writing_context']

export interface AgentStep {
  id: string
  tool: AgentToolKind
  title: string
  querySummary: string
  resultSummary: string
  registeredHandles: string[]
  createdAt: string
}

export type AgentCitationKind = 'passage' | 'memory' | 'openQuestion' | 'writing'

export interface AgentCitation {
  /** `s1`, `s2`, … valid in its own turn only. */
  handle: string
  kind: AgentCitationKind
  label: string
  paperTitle: string
  citation: PaperCitation
  quote?: string
  noteText?: string
}

export interface AgentWebSource {
  url: string
  title?: string
}

export interface AgentTurn {
  id: string
  prompt: string
  seed?: AgentSeedContext
  steps: AgentStep[]
  rawAnswer: string
  answerMarkdown: string
  /** The citations the answer references, in order of appearance, then the rest gathered in the turn. */
  citations: AgentCitation[]
  citedHandles: string[]
  externalSources: AgentWebSource[]
  warnings: string[]
  openQuestionRef?: AgentOpenQuestionRef
  createdAt: string
}

export interface AgentThreadSummary {
  id: string
  title: string
  isTitleEditedByUser: boolean
  preview: string
  turnCount: number
  entryPoint: AgentEntryPoint
  createdAt: string
  updatedAt: string
  /** The paper or writing the conversation started from, for grouping the list. */
  paperId?: string
  paperTitle?: string
  writingId?: string
  writingTitle?: string
}

export const agentThreadVersion = 1

export interface AgentThread {
  version: number
  id: string
  title: string
  isTitleEditedByUser: boolean
  seedContext?: AgentSeedContext
  turns: AgentTurn[]
  createdAt: string
  updatedAt: string
}

export type AgentProgress =
  | { kind: 'preparing' }
  | { kind: 'planning'; step: number; maxSteps: number }
  | { kind: 'tool'; step: number; maxSteps: number; tool: AgentToolKind; detail: string }
  | { kind: 'synthesizing'; citationCount: number; webSearch: boolean }

/** Everything a pane shows, sent to every window whenever it changes. The streamed answer
 * arrives separately (`onPartial`), so a long thread is not resent for every delta. */
export interface AgentState {
  threads: AgentThreadSummary[]
  currentThread: AgentThread | null
  running: boolean
  progress?: AgentProgress
  liveSteps: AgentStep[]
  partialMarkdown: string
  pendingPrompt: string
  pendingSeed?: AgentSeedContext
  /** The context sent with the running prompt (collected passages, follow-up excerpt), so the
   * live turn shows it before the answer arrives (native `runningSeed`). */
  runningSeed?: AgentSeedContext
  error?: string
  /** The error is fixed in Settings (no usable model, rejected key). */
  errorSuggestsSetup: boolean
  /** Increases when a surface wants the composer focused. */
  focusToken: number
  windowOpen: boolean
}

export interface AgentLaunchRequest {
  prompt: string
  seed: AgentSeedContext
  /** Continues the current thread when false and there is one. */
  startsNewThread?: boolean
}

export function threadSummary(thread: AgentThread): AgentThreadSummary {
  const latest = thread.turns.at(-1)?.answerMarkdown.split(/\s+/).filter(Boolean).join(' ') ?? ''
  return {
    id: thread.id,
    title: thread.title,
    isTitleEditedByUser: thread.isTitleEditedByUser,
    preview: Array.from(latest).slice(0, 120).join(''),
    turnCount: thread.turns.length,
    entryPoint: thread.seedContext?.entryPoint ?? 'agentPane',
    createdAt: thread.createdAt,
    updatedAt: thread.updatedAt,
    ...(thread.seedContext?.paperId ? { paperId: thread.seedContext.paperId } : {}),
    ...(thread.seedContext?.paperTitle ? { paperTitle: thread.seedContext.paperTitle } : {}),
    ...(thread.seedContext?.writingId ? { writingId: thread.seedContext.writingId } : {}),
    ...(thread.seedContext?.writingTitle ? { writingTitle: thread.seedContext.writingTitle } : {})
  }
}

export type AgentThreadGroupKind = 'library' | 'paper' | 'writing'

export interface AgentThreadGroup {
  /** `library`, `paper:<id>` or `writing:<id>`. */
  key: string
  kind: AgentThreadGroupKind
  /** The stored title of the paper or writing; absent for the library group. */
  title?: string
  threads: AgentThreadSummary[]
}

/** Conversations grouped by what they started from, like projects (native
 * `ResearchAgentThreadGroup`): one group per paper, one per writing, one for the whole
 * library, ordered by their newest conversation; conversations keep the list's order. */
export function agentThreadGroups(summaries: AgentThreadSummary[]): AgentThreadGroup[] {
  const groups = new Map<string, AgentThreadGroup>()
  for (const summary of summaries) {
    const [kind, key, title]: [AgentThreadGroupKind, string, string | undefined] = summary.paperId
      ? ['paper', `paper:${summary.paperId.toLowerCase()}`, summary.paperTitle]
      : summary.writingId
        ? ['writing', `writing:${summary.writingId.toLowerCase()}`, summary.writingTitle]
        : ['library', 'library', undefined]
    let group = groups.get(key)
    if (!group) {
      group = { key, kind, threads: [] }
      groups.set(key, group)
    }
    group.threads.push(summary)
    // The first non-empty title wins: the list is newest first.
    if (!group.title && title?.trim()) group.title = title
  }
  const newest = (group: AgentThreadGroup): number => Math.max(...group.threads.map((thread) => Date.parse(thread.updatedAt) || 0))
  return [...groups.values()].sort((left, right) => newest(right) - newest(left))
}

/** The first 48 characters of the prompt on one line. */
export function defaultThreadTitle(prompt: string): string {
  const line = prompt.split(/\s+/).filter(Boolean).join(' ')
  const characters = Array.from(line)
  if (characters.length <= 48) return line
  return characters.slice(0, 48).join('').trim() + '…'
}

/** Whether the reader explicitly asks to look beyond the library. Only phrases about searching
 * the web count: words like "外部" also occur in research terms ("外部效度"). */
export function hasExplicitExternalIntent(prompt: string): boolean {
  const lower = prompt.toLowerCase()
  return [
    '联网', '上网', '网上', '网络搜索', '搜索网络', '库外', '库以外', '最新论文',
    'search online', 'search the web', 'web search', 'look online', 'online search',
    'latest papers', 'outside my library', 'beyond my library'
  ].some((term) => lower.includes(term))
}

// MARK: Citation grounding

export interface VerifiedAnswer {
  markdown: string
  citedHandles: string[]
  strippedHandles: string[]
  orderedCitations: AgentCitation[]
  /** `readpaper://` links in the raw text that did not come from a handle. */
  strippedLinkCount: number
}

/** `[text](readpaper://…)`, optionally with a link title. */
const paperInlineLink = String.raw`\[((?:[^\[\]\\]|\\.)*)\]\(\s*<?\s*readpaper://[^\s)>]*\s*>?(?:\s+(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|\((?:[^()\\]|\\.)*\)))?\s*\)`
/** Reference definitions such as `[1]: readpaper://…`, on their own line. */
const paperReferenceDefinition = String.raw`^[ \t]{0,3}\[[^\]]+\]:[ \t]*<?readpaper://.*$\n?`
/** Autolinks `<readpaper://…>` and bare `readpaper://…` URLs. */
const paperBareLink = String.raw`<readpaper://[^>\s]*>|readpaper://[^\s)\]>]*`
/** Bracketed handle lists such as `[s1]`, `[s1, s2]`, `[s1; s2]`. */
const handleGroup = /\[(\s*s\d+(?:\s*[,;，、]\s*s\d+)*\s*)\]/gi
const closingPunctuation = new Set(['.', ',', ';', ':', '!', '?', '。', '，', '；', '：', '！', '？'])

/** Removes every `readpaper://` link, keeping inline links' text. */
export function stripPaperLinks(text: string): { text: string; count: number } {
  let result = text
  let count = 0
  for (const [pattern, flags, replacement] of [
    [paperInlineLink, 'gi', '$1'],
    [paperReferenceDefinition, 'gim', ''],
    [paperBareLink, 'gi', '']
  ] as const) {
    const expression = new RegExp(pattern, flags)
    count += [...result.matchAll(expression)].length
    result = result.replace(expression, replacement)
  }
  return { text: result, count }
}

/**
 * Grounds an answer in this turn's registry, as native `ResearchAgentCitationVerifier`:
 * links the model wrote itself are reduced to their text first, then known handles become
 * citation links and unknown ones are removed, so the only clickable paper links in an
 * answer are the ones made here.
 */
export function verifyCitations(rawText: string, registry: AgentCitation[]): VerifiedAnswer {
  const byHandle = new Map<string, AgentCitation>()
  for (const entry of registry) if (!byHandle.has(entry.handle.toLowerCase())) byHandle.set(entry.handle.toLowerCase(), entry)
  const { text, count: strippedLinkCount } = stripPaperLinks(rawText)
  const matches = [...text.matchAll(handleGroup)]
  if (!matches.length) return { markdown: text.trim(), citedHandles: [], strippedHandles: [], orderedCitations: registry, strippedLinkCount }

  let result = ''
  let cursor = 0
  const cited: string[] = []
  const stripped: string[] = []
  for (const match of matches) {
    const start = match.index ?? 0
    const end = start + match[0].length
    result += text.slice(cursor, start)
    cursor = end
    // `[s1](…)` is already a link.
    if (text[end] === '(') {
      result += match[0]
      continue
    }
    const links: string[] = []
    for (const [raw] of match[1].matchAll(/s\d+/gi)) {
      const handle = raw.toLowerCase()
      const entry = byHandle.get(handle)
      if (entry) {
        if (!cited.includes(entry.handle)) cited.push(entry.handle)
        links.push(inlineCitationMarkdown(entry.label, entry.citation))
      } else if (!stripped.includes(handle)) {
        stripped.push(handle)
      }
    }
    if (links.length) result += links.join(' ')
    // `foo [s99].` becomes `foo.`
    else if (result.endsWith(' ') && end < text.length && closingPunctuation.has(text[end])) result = result.slice(0, -1)
  }
  result += text.slice(cursor)
  const citedSet = new Set(cited)
  return {
    markdown: result.trim(),
    citedHandles: cited,
    strippedHandles: stripped,
    orderedCitations: [...cited.map((handle) => byHandle.get(handle.toLowerCase())!), ...registry.filter((entry) => !citedSet.has(entry.handle))],
    strippedLinkCount
  }
}

/** Query item that marks a display-only citation chip link (see `renderCitationChips`). */
export const citationChipQueryItem = 'rpCite'

export interface RenderedCitationChips {
  markdown: string
  /** Chip number by `citationDestination`. */
  numbers: Map<string, number>
}

/** `[label](readpaper://… "title")`: group 1 is the label, group 2 the destination. */
const chipSourceLink = String.raw`\[((?:[^\[\]\\]|\\.)*)\]\(\s*<?(readpaper://[^\s)>]*)>?(?:\s+"(?:[^"\\]|\\.)*")?\s*\)`

/**
 * How an answer's citations are shown, as native `ResearchAgentCitationChips`: each
 * `[Author, p. 4](readpaper://…)` link from `verifyCitations` becomes a small numbered chip,
 * so a sentence carries "1" instead of a full author and page label that wraps across lines.
 * The stored answer keeps the label links (they read well when copied or shown to the model
 * again); this runs only for display.
 *
 * Numbers go by place in the library: links to the same paper, attachment, page and anchor
 * share a number, and repeats of one number with only spaces between them collapse to one
 * chip. The source cards under the answer use the same numbers. A chip is
 * `[N](destination&rpCite=N "label")`; the label becomes its tooltip.
 */
export function renderCitationChips(markdown: string): RenderedCitationChips {
  const numbers = new Map<string, number>()
  let result = ''
  let cursor = 0
  let previousChip: number | undefined
  for (const match of markdown.matchAll(new RegExp(chipSourceLink, 'gi'))) {
    const start = match.index ?? 0
    const between = markdown.slice(cursor, start)
    cursor = start + match[0].length
    const citation = parseCitation(match[2])
    if (!citation) {
      result += between + match[0]
      previousChip = undefined
      continue
    }
    const key = citationDestination(citation)
    let number = numbers.get(key)
    if (number === undefined) {
      number = numbers.size + 1
      numbers.set(key, number)
    }
    if (previousChip === number && /^[ \t]*$/.test(between)) continue
    const label = match[1].replace(/\\(.)/g, '$1')
    const separator = key.includes('?') ? '&' : '?'
    const title = label.replace(/(["\\])/g, '\\$1')
    result += `${between}[${number}](${key}${separator}${citationChipQueryItem}=${number} "${title}")`
    previousChip = number
  }
  if (!numbers.size) return { markdown, numbers }
  return { markdown: result + markdown.slice(cursor), numbers }
}

/** An earlier turn's answer as the model may see it again: its handles belonged to that turn
 * and would name other passages now, so each becomes its label in parentheses. */
export function neutralizeHandles(rawAnswer: string, citations: AgentCitation[]): string {
  const { markdown } = verifyCitations(rawAnswer, citations)
  return stripPaperLinks(markdown.replace(new RegExp(paperInlineLink, 'gi'), '($1)')).text
}
