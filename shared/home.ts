import { arxivQueryId, normalizeArxivIdentifier, normalizeWebPageURL, type ArxivIdentifier } from './identifiers'
import type { LearningEvent, LearningRecordItem, PaperLearningRecord } from './learning'
import { firstAttachment, latestAttachment, resolvedReaderMode } from './library'
import type { AppSettings, Attachment, LaunchDestination, ModelProfile, Paper, ProviderProfile, ReaderMode, ReadingState, WritingMetadata } from './types'
import type { PaperCitation } from './writing'

export type { LaunchDestination }

export const defaultLaunchDestination: LaunchDestination = 'home'
export const homeDismissedSetupNoticeKey = 'freddie.home.dismissedSetupNotice'
export const homeResumeSnippetsKey = 'freddie.home.resumeSnippets'
export const homeHandLimit = 6
export const homeResumeEntryLimit = 40
export const homeResumeSnippetLimit = 280

export function resolveLaunchDestination(value: unknown): LaunchDestination {
  return value === 'lastOpenedPaper' ? 'lastOpenedPaper' : 'home'
}

export function initialPaperSelection(
  launchDestination: LaunchDestination | undefined,
  lastOpenedPaperId: string | undefined,
  papers: ReadonlyArray<Pick<Paper, 'id'>>
): string | undefined {
  if (resolveLaunchDestination(launchDestination) === 'home') return undefined
  if (lastOpenedPaperId && papers.some((paper) => paper.id === lastOpenedPaperId)) return lastOpenedPaperId
  return papers[0]?.id
}

export type HomeInputIntent =
  | { kind: 'empty' }
  | { kind: 'arxiv'; identifier: ArxivIdentifier; queryId: string; rawInput: string }
  | { kind: 'webPage'; url: string; rawInput: string }
  | { kind: 'search'; query: string }

function parseExplicitHttpURL(value: string): URL | undefined {
  if (/\s/.test(value) || !/^https?:\/\//i.test(value)) return undefined
  try {
    const parsed = new URL(value)
    if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.hostname) return undefined
    return parsed
  } catch {
    return undefined
  }
}

function isArxivHost(hostname: string): boolean {
  const host = hostname.toLowerCase()
  return host === 'arxiv.org' || host.endsWith('.arxiv.org') || host === 'ar5iv.org' || host.endsWith('.ar5iv.org')
}

function parseArxivURLIdentifier(url: URL): ArxivIdentifier | undefined {
  if (!isArxivHost(url.hostname)) return undefined
  try {
    if (url.hostname.toLowerCase() === 'ar5iv.org' || url.hostname.toLowerCase().endsWith('.ar5iv.org')) {
      const rewritten = new URL(url.toString())
      rewritten.hostname = 'ar5iv.labs.arxiv.org'
      return normalizeArxivIdentifier(rewritten.toString())
    }
    return normalizeArxivIdentifier(url.toString())
  } catch {
    return undefined
  }
}

/**
 * Classifies omnibar input into empty, arXiv import, web page save, or library search.
 * Bare words without `http://` or `https://` stay search queries rather than web URLs.
 */
export function classifyHomeInput(input: string): HomeInputIntent {
  const trimmed = input.trim()
  if (!trimmed) return { kind: 'empty' }

  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) {
    const url = parseExplicitHttpURL(trimmed)
    if (!url) return { kind: 'search', query: trimmed }
    const arxiv = parseArxivURLIdentifier(url)
    if (arxiv) return { kind: 'arxiv', identifier: arxiv, queryId: arxivQueryId(arxiv), rawInput: trimmed }
    try {
      return { kind: 'webPage', url: normalizeWebPageURL(trimmed).toString(), rawInput: trimmed }
    } catch {
      return { kind: 'search', query: trimmed }
    }
  }

  if (!/\s/.test(trimmed)) {
    try {
      const identifier = normalizeArxivIdentifier(trimmed)
      return { kind: 'arxiv', identifier, queryId: arxivQueryId(identifier), rawInput: trimmed }
    } catch {
      // Not a bare arXiv ID; treat as search text.
    }
  }

  return { kind: 'search', query: trimmed }
}

const agentQuestionCues = [
  '如何', '怎么', '为什么', '为何', '哪些', '哪篇', '区别', '对比', '比较', '总结', '关系', '冲突', '假设', '反例',
  'how ', 'why ', 'what ', 'which ', 'compare ', 'difference ', 'summarize ', 'across ', 'papers '
]

/** Whether search input reads as a research question for the agent rather than a title or keyword. */
export function looksLikeAgentQuestion(query: string): boolean {
  const trimmed = query.trim()
  if (Array.from(trimmed).length < 4) return false
  if (trimmed.includes('?') || trimmed.includes('？')) return true
  const lower = trimmed.toLowerCase()
  return agentQuestionCues.some((cue) => lower.includes(cue))
}

/** Whether Return should start an agent run (a paid request) rather than open a search result:
 * only for a question that is not part of a paper title already in the library, so pasting a
 * title never starts a run. */
export function submitsToAgent(query: string, libraryTitles: Iterable<string>): boolean {
  if (!looksLikeAgentQuestion(query)) return false
  const core = query.trim().replace(/^[?？.。!！]+|[?？.。!！]+$/g, '').trim().toLowerCase()
  if (!core) return false
  for (const title of libraryTitles) if (title.toLowerCase().includes(core)) return false
  return true
}

export type HomePaperSourceKind = 'arxiv' | 'webPage' | 'pdf'

export interface HomeContinueReadingItem {
  paper: Paper
  readerMode: ReaderMode
  pageIndex: number
  /** 1-based page number (`pageIndex + 1`). */
  pageNumber: number
  scrollRatio: number
  pdfAttachment?: Attachment
  translatedLastPage?: number
  hasTranslatedPDF: boolean
  canContinuePDFTranslation: boolean
  hasHTMLTranslation: boolean
  lastReadAt: string
}

export interface CardHandPlacement {
  rotationDegrees: number
  offsetX: number
  offsetY: number
  zIndex: number
}

export interface HomeRecentPaperItem {
  paper: Paper
  sourceKind: HomePaperSourceKind
}

export interface HomeSearchResults {
  matchedCitations: Map<string, string>
  papers: Paper[]
  writings: WritingMetadata[]
  isEmpty: boolean
}

export interface HomeOpenQuestion {
  id: string
  paperId: string
  itemId: string
  question: string
  citation: PaperCitation
  quote?: string
  /** 1-based page number when the underlying learning event has a PDF page. */
  pageNumber?: number
  updatedAt: string
}

export function inferPaperSourceKind(
  paper: Pick<Paper, 'id' | 'arxivId'>,
  attachments: ReadonlyArray<Pick<Attachment, 'paperId' | 'source'>>
): HomePaperSourceKind {
  if (paper.arxivId) return 'arxiv'
  if (attachments.some((attachment) => attachment.paperId === paper.id && attachment.source === 'webPage')) return 'webPage'
  return 'pdf'
}

function buildContinueItem(
  paper: Paper,
  state: Pick<ReadingState, 'readerMode' | 'pageIndex' | 'scrollRatio' | 'modifiedAt'> | undefined,
  paperAttachments: Attachment[],
  hasHTMLTranslation: boolean,
  lastReadAtOverride?: string
): HomeContinueReadingItem {
  const hasHTML = Boolean(firstAttachment(paperAttachments, 'html'))
  const pdfAttachment = firstAttachment(paperAttachments, 'pdf')
  const hasPDF = Boolean(pdfAttachment)
  const translated = latestAttachment(paperAttachments, 'translatedPDF')
  const hasTranslatedPDF = Boolean(translated)
  const canContinuePDFTranslation = Boolean(translated && (translated.source === 'babeldoc' || translated.source === 'scanRebuild'))

  let readerMode: ReaderMode
  if (state) {
    readerMode = resolvedReaderMode(state.readerMode, hasHTML, hasPDF, hasTranslatedPDF)
  } else if (hasTranslatedPDF) {
    readerMode = hasPDF ? 'bilingualPDF' : 'translatedPDF'
  } else if (hasHTML && (!hasPDF || hasHTMLTranslation)) {
    readerMode = 'html'
  } else {
    readerMode = resolvedReaderMode(undefined, hasHTML, hasPDF, hasTranslatedPDF)
  }

  const pageIndex = Math.max(0, state?.pageIndex ?? 0)
  return {
    paper,
    readerMode,
    pageIndex,
    pageNumber: pageIndex + 1,
    scrollRatio: state?.scrollRatio ?? 0,
    pdfAttachment,
    translatedLastPage: translated?.translatedLastPage,
    hasTranslatedPDF,
    canContinuePDFTranslation,
    hasHTMLTranslation,
    lastReadAt: lastReadAtOverride ?? state?.modifiedAt ?? paper.modifiedAt
  }
}

export function continueReadFraction(item: HomeContinueReadingItem, pageCount?: number): number | undefined {
  if (item.readerMode === 'html') {
    return Math.min(Math.max(item.scrollRatio, 0), 1)
  }
  if (pageCount === undefined || pageCount <= 0) return undefined
  return Math.min((item.pageIndex + 1) / pageCount, 1)
}

export function continueTranslatedFraction(item: HomeContinueReadingItem, pageCount?: number): number | undefined {
  if (item.readerMode === 'html') {
    return item.hasHTMLTranslation ? 1 : 0
  }
  if (!item.hasTranslatedPDF) return 0
  if (item.translatedLastPage === undefined) return 1
  if (pageCount === undefined || pageCount <= 0) return undefined
  return Math.min(item.translatedLastPage / pageCount, 1)
}

export function canContinueItemTranslation(item: HomeContinueReadingItem, pageCount?: number): boolean {
  if (!item.hasTranslatedPDF || !item.canContinuePDFTranslation) return false
  if (item.translatedLastPage === undefined || pageCount === undefined || pageCount <= 0) return false
  return item.translatedLastPage < pageCount
}

export function buildContinueReading(input: {
  papers: Paper[]
  readingStates: ReadingState[]
  attachments: Attachment[]
  htmlTranslatedPaperIds: Iterable<string>
  lastOpenedPaperId?: string
  openedAt?: Readonly<Record<string, string>>
  limit?: number
}): HomeContinueReadingItem[] {
  const limit = input.limit ?? 3
  if (limit <= 0 || input.papers.length === 0) return []

  const paperById = new Map(input.papers.map((paper) => [paper.id, paper]))
  const attachmentsByPaperId = new Map<string, Attachment[]>()
  for (const attachment of input.attachments) {
    const existing = attachmentsByPaperId.get(attachment.paperId)
    if (existing) existing.push(attachment)
    else attachmentsByPaperId.set(attachment.paperId, [attachment])
  }
  const htmlTranslated = new Set(input.htmlTranslatedPaperIds)
  const openedAt = input.openedAt ?? {}

  const latestStateByPaperId = new Map<string, ReadingState>()
  for (const state of input.readingStates) {
    if (!paperById.has(state.paperId)) continue
    const previous = latestStateByPaperId.get(state.paperId)
    if (!previous || state.modifiedAt.localeCompare(previous.modifiedAt) > 0) {
      latestStateByPaperId.set(state.paperId, state)
    }
  }

  interface Candidate {
    paperId: string
    state?: ReadingState
    lastReadAt: string
  }

  const candidatesByPaperId = new Map<string, Candidate>()
  for (const [paperId, state] of latestStateByPaperId) {
    const opened = openedAt[paperId]
    const lastReadAt = opened && opened.localeCompare(state.modifiedAt) > 0 ? opened : state.modifiedAt
    candidatesByPaperId.set(paperId, { paperId, state, lastReadAt })
  }
  for (const [paperId, opened] of Object.entries(openedAt)) {
    if (paperById.has(paperId) && !candidatesByPaperId.has(paperId)) {
      candidatesByPaperId.set(paperId, { paperId, lastReadAt: opened })
    }
  }

  const orderedCandidates = [...candidatesByPaperId.values()].sort((lhs, rhs) =>
    rhs.lastReadAt.localeCompare(lhs.lastReadAt) || lhs.paperId.localeCompare(rhs.paperId)
  )

  const results: HomeContinueReadingItem[] = []
  const includedIds = new Set<string>()

  for (const candidate of orderedCandidates) {
    if (results.length >= limit) break
    const paper = paperById.get(candidate.paperId)
    if (!paper) continue
    includedIds.add(paper.id)
    results.push(buildContinueItem(paper, candidate.state, attachmentsByPaperId.get(paper.id) ?? [], htmlTranslated.has(paper.id), candidate.lastReadAt))
  }

  if (results.length < limit && input.lastOpenedPaperId && !includedIds.has(input.lastOpenedPaperId)) {
    const fallbackPaper = paperById.get(input.lastOpenedPaperId)
    if (fallbackPaper) {
      results.push(buildContinueItem(fallbackPaper, undefined, attachmentsByPaperId.get(fallbackPaper.id) ?? [], htmlTranslated.has(fallbackPaper.id)))
    }
  }

  return results
}

export function buildRecentlyAdded(input: {
  papers: Paper[]
  attachments: Attachment[]
  excludePaperIds?: Iterable<string>
  limit?: number
}): HomeRecentPaperItem[] {
  const limit = input.limit ?? 3
  if (limit <= 0 || input.papers.length === 0) return []
  const excluded = new Set(input.excludePaperIds ?? [])
  const attachmentsByPaperId = new Map<string, Attachment[]>()
  for (const attachment of input.attachments) {
    const existing = attachmentsByPaperId.get(attachment.paperId)
    if (existing) existing.push(attachment)
    else attachmentsByPaperId.set(attachment.paperId, [attachment])
  }

  return [...input.papers]
    .filter((paper) => !excluded.has(paper.id))
    .sort((lhs, rhs) => rhs.createdAt.localeCompare(lhs.createdAt) || rhs.modifiedAt.localeCompare(lhs.modifiedAt) || lhs.id.localeCompare(rhs.id))
    .slice(0, limit)
    .map((paper) => ({
      paper,
      sourceKind: inferPaperSourceKind(paper, attachmentsByPaperId.get(paper.id) ?? [])
    }))
}

function normalizeSearchText(value: string): string {
  return value.normalize('NFKD').replace(/\p{M}/gu, '').normalize('NFKC').toLowerCase()
}

export function paperSearchPredicate(query: string): (paper: Paper) => boolean {
  const tokens = normalizeSearchText(query).split(/\s+/).filter(Boolean)
  if (!tokens.length) return () => true
  return (paper) => {
    const versionedArxiv = paper.arxivId && paper.arxivVersion ? `${paper.arxivId}${paper.arxivVersion}` : ''
    const haystack = normalizeSearchText([
      paper.title,
      paper.authors.join(' '),
      paper.arxivId ?? '',
      versionedArxiv,
      paper.doi ?? '',
      paper.tags.join(' ')
    ].join(' '))
    return tokens.every((token) => haystack.includes(token))
  }
}

export function searchHome(
  query: string,
  papers: Paper[],
  writings: WritingMetadata[],
  options?: { paperLimit?: number; writingLimit?: number }
): HomeSearchResults {
  const tokens = normalizeSearchText(query).split(/\s+/).filter(Boolean)
  const matchedCitations = new Map<string, string>()
  if (tokens.length === 0) return { papers: [], writings: [], matchedCitations, isEmpty: true }

  const paperLimit = options?.paperLimit ?? 6
  const writingLimit = options?.writingLimit ?? 4
  const paperTitleByLowerId = new Map(papers.map((paper) => [paper.id.toLowerCase(), paper.title]))

  const matchedPapers = [...papers]
    .filter(paperSearchPredicate(query))
    .sort((lhs, rhs) => rhs.modifiedAt.localeCompare(lhs.modifiedAt) || lhs.id.localeCompare(rhs.id))
    .slice(0, Math.max(0, paperLimit))

  const matchedWritings = [...writings]
    .filter((writing) => {
      const citedTitles = writing.citedPaperIds
        .map((id) => paperTitleByLowerId.get(id.toLowerCase()) ?? '')
        .filter(Boolean)
      const haystack = normalizeSearchText([writing.title, ...citedTitles].join(' '))
      if (!tokens.every((token) => haystack.includes(token))) return false
      const title = normalizeSearchText(writing.title)
      const missing = tokens.find((token) => !title.includes(token))
      const citation = missing && citedTitles.find((name) => normalizeSearchText(name).includes(missing))
      if (citation) matchedCitations.set(writing.id, citation)
      return true
    })
    .sort((lhs, rhs) => rhs.modifiedAt.localeCompare(lhs.modifiedAt) || lhs.id.localeCompare(rhs.id))
    .slice(0, Math.max(0, writingLimit))

  return {
    papers: matchedPapers,
    writings: matchedWritings,
    matchedCitations,
    isEmpty: matchedPapers.length === 0 && matchedWritings.length === 0
  }
}

function cleanMarkdownLine(line: string): string {
  return line
    .replace(/^\s{0,3}(#{1,6}\s+|>\s*|[-*+]\s+(\[[ xX]\]\s+)?|\d+[.)]\s+)+/, '')
    .replace(/!\[((?:[^\]\\]|\\.)*)\]\([^)]*\)/g, '$1')
    .replace(/\[((?:[^\]\\]|\\.)*)\]\((?:[^)\\]|\\.)*\)/g, '$1')
    .replace(/(\*\*|__|\*|_|~~|`)/g, '')
    .replace(/\\([\\`*_{}[\]<>#|])/g, '$1')
    .replace(/\s+#+\s*$/, '')
    .replace(/\s+/g, ' ')
    .trim()
}

const isThematicBreak = (line: string): boolean => /^\s{0,3}([-*_])(\s*\1){2,}\s*$/.test(line)

/**
 * Extracts a calm single-line prose preview from a writing's Markdown body,
 * skipping the first content line (the title) and fenced code blocks.
 */
export function writingExcerpt(markdown?: string, maxLength = 96): string | undefined {
  if (!markdown || maxLength <= 0) return undefined
  let inFence = false
  let fenceMarker = ''
  let skippedTitle = false

  for (const raw of markdown.split(/\r?\n/)) {
    const fenceMatch = /^\s{0,3}(`{3,}|~{3,})/.exec(raw)
    if (fenceMatch) {
      if (!inFence) {
        inFence = true
        fenceMarker = fenceMatch[1][0]
      } else if (fenceMatch[1][0] === fenceMarker) {
        inFence = false
        fenceMarker = ''
      }
      continue
    }
    if (inFence || !raw.trim() || isThematicBreak(raw)) continue
    const cleaned = cleanMarkdownLine(raw)
    if (!cleaned) continue
    if (!skippedTitle) {
      skippedTitle = true
      continue
    }
    if (/^[—–-]\s*$/.test(cleaned)) continue
    const characters = Array.from(cleaned)
    if (characters.length <= maxLength) return cleaned
    return `${characters.slice(0, Math.max(1, maxLength - 1)).join('').trimEnd()}…`
  }

  return undefined
}

export function hasUsableTranslationRoute(
  settings: Pick<AppSettings, 'htmlModelId' | 'pdfModelId'>,
  models: ReadonlyArray<Pick<ModelProfile, 'id' | 'providerId' | 'isEnabled'>>,
  providers: ReadonlyArray<Pick<ProviderProfile, 'id' | 'isEnabled' | 'apiKeyConfigured'>>
): boolean {
  return models.some((model) =>
    (model.id === settings.htmlModelId || model.id === settings.pdfModelId) &&
    model.isEnabled &&
    providers.some((provider) => provider.id === model.providerId && provider.isEnabled && provider.apiKeyConfigured)
  )
}

function resolveQuestionTarget(item: LearningRecordItem, events: LearningEvent[]): LearningEvent | undefined {
  const replaced = new Set(events.flatMap((event) => (event.replaces ?? []).filter((subject) => subject !== event.subject)))
  const latestBySubject = new Map<string, LearningEvent>()
  const eventsById = new Map<string, LearningEvent>()
  for (const event of events) {
    eventsById.set(event.id, event)
    if (!replaced.has(event.subject)) latestBySubject.set(event.subject, event)
  }
  const sources = item.evidence.flatMap((id) => {
    const exact = eventsById.get(id)
    if (!exact) return []
    return [latestBySubject.get(exact.subject) ?? exact]
  })
  return sources.find((event) => event.pageIndex !== undefined || Boolean(event.htmlSelector)) ?? sources[0]
}

export function selectLatestOpenQuestion(
  candidates: ReadonlyArray<{ paperId: string; record: PaperLearningRecord; events: LearningEvent[] }>
): HomeOpenQuestion | null {
  let best: HomeOpenQuestion | null = null
  for (const { paperId, record, events } of candidates) {
    const normalizedPaperId = paperId.toLowerCase()
    for (const item of record.items) {
      if (item.kind !== 'question' || item.isResolved) continue
      const question = item.title.trim()
      if (!question) continue
      const target = resolveQuestionTarget(item, events)
      if (!target) continue
      const quote = target.quote?.replace(/\s+/g, ' ').trim() || undefined
      const citation: PaperCitation = {
        paperId: normalizedPaperId,
        attachmentId: target.attachmentID?.toLowerCase(),
        pageIndex: target.pageIndex,
        htmlSelector: target.htmlSelector,
        quotePrefix: quote?.slice(0, 40)
      }
      const candidate: HomeOpenQuestion = {
        id: `${normalizedPaperId}:${item.id}`,
        paperId: normalizedPaperId,
        itemId: item.id,
        question,
        citation,
        quote,
        pageNumber: target.pageIndex !== undefined ? target.pageIndex + 1 : undefined,
        updatedAt: item.updatedAt
      }
      if (!best || candidate.updatedAt.localeCompare(best.updatedAt) > 0) {
        best = candidate
      }
    }
  }
  return best
}

/**
 * Computes where each card in a fanned hand sits: rotated around its lower pivot,
 * later cards stacked over earlier ones, and the chosen card raised out of the arc.
 */
export function cardHandPlacement(params: {
  index: number
  count: number
  spacing: number
  degreesPerCard: number
  arc: number
  lift: number
  hoverLift: number
  isSelected: boolean
  isHovered: boolean
}): CardHandPlacement {
  const position = params.index - (params.count - 1) / 2
  const raise = params.isSelected ? params.lift : params.isHovered ? params.hoverLift : 0
  return {
    rotationDegrees: position * params.degreesPerCard,
    offsetX: position * params.spacing,
    offsetY: position * position * params.arc - raise,
    zIndex: params.isSelected ? 100 : params.isHovered ? 50 : params.index
  }
}

/**
 * Hit-tests `point` (in the hand container's coordinates) against a card centered in `handSize`,
 * rotated clockwise by `rotationDegrees` about `anchor` (fractions of `cardSize`), then offset.
 */
export function cardHandContains(
  placement: Pick<CardHandPlacement, 'offsetX' | 'offsetY'>,
  point: { x: number; y: number },
  cardSize: { width: number; height: number },
  handSize: { width: number; height: number },
  rotationDegrees: number,
  anchor: { x: number; y: number }
): boolean {
  const originX = (handSize.width - cardSize.width) / 2
  const originY = (handSize.height - cardSize.height) / 2
  const pivotX = originX + anchor.x * cardSize.width
  const pivotY = originY + anchor.y * cardSize.height
  const dx = point.x - placement.offsetX - pivotX
  const dy = point.y - placement.offsetY - pivotY
  const angle = (-rotationDegrees * Math.PI) / 180
  const x = dx * Math.cos(angle) - dy * Math.sin(angle) + pivotX
  const y = dx * Math.sin(angle) + dy * Math.cos(angle) + pivotY
  return x >= originX && x <= originX + cardSize.width && y >= originY && y <= originY + cardSize.height
}

/**
 * When a paragraph carried over from the previous page begins mid-sentence ("on AdamW, where…"),
 * advances to the next sentence if long enough, or prefixes an ellipsis otherwise.
 */
export function resumeFromSentenceStart(text: string): string {
  if (!text) return text
  const first = text[0]
  const isLowercase = first.toLowerCase() === first && first.toUpperCase() !== first
  if (!isLowercase && !',;:)]'.includes(first)) return text

  let nextStart: number | undefined
  if (typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function') {
    const segmenter = new Intl.Segmenter(undefined, { granularity: 'sentence' })
    for (const segment of segmenter.segment(text)) {
      if (segment.index > 0) {
        nextStart = segment.index
        break
      }
    }
  } else {
    const match = /[.!?。！？]["')\]]*\s+\S/.exec(text)
    if (match) nextStart = match.index + match[0].length - 1
  }

  if (nextStart !== undefined) {
    const rest = text.slice(nextStart).trim()
    if (Array.from(rest).length >= 40) return rest
  }
  return `…${text}`
}

export function resumeSnippetFromBlocks(
  blocks: ReadonlyArray<{ text: string }>,
  snippetLimit = homeResumeSnippetLimit
): string | undefined {
  const candidates = blocks
    .map((block) => block.text.trim().replace(/\s+/g, ' '))
    .filter(Boolean)
  const paragraph = candidates.find((candidate) => Array.from(candidate).length >= 40) ?? candidates[0]
  if (!paragraph) return undefined
  const text = resumeFromSentenceStart(paragraph)
  const chars = Array.from(text)
  if (chars.length <= snippetLimit) return text
  const cut = chars.slice(0, snippetLimit).join('')
  const lastSpace = cut.lastIndexOf(' ')
  const prefix = lastSpace > 0 ? cut.slice(0, lastSpace) : cut
  return `${prefix.replace(/[\s\p{P}]+$/u, '')}…`
}
