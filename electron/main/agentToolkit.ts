import { randomUUID } from 'node:crypto'
import { readFile, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { maxCollectedSelections, type AgentCitation, type AgentCitationKind, type AgentSeedContext, type AgentStep, type AgentToolKind } from '../../shared/agent'
import type { Translator } from '../../shared/i18n'
import type { LearningEcho, LearningEvent, PaperLearningRecord } from '../../shared/learning'
import type { DocumentOutlineCache } from '../../shared/outline'
import type { Attachment, Note, Paper, WritingMetadata } from '../../shared/types'
import { citationLabel, type PaperCitation } from '../../shared/writing'
import { atomicWriteFile } from './files'
import { echoTerms } from './learningEchoes'
import { latestRevisions } from './learningRecords'
import { passageIndexVersion, rankedPassageHits, type PassageIndex } from './passageIndex'
import { buildPassageBlocksInWorker, type PassageBlockBuilder } from './passageIndexClient'

// The research agent's read-only tools, a port of native `DefaultResearchAgentToolkit`. They
// never change notes, writings, the library or learning logs; the only thing written is the
// derived passage index under `Agent/passages/`, outside the synced paper folders.

const whitespace = (value: string): string => value.split(/\s+/).filter(Boolean).join(' ')

function clip(text: string, limit: number): string {
  const trimmed = text.trim()
  const characters = Array.from(trimmed)
  return characters.length > limit ? characters.slice(0, limit).join('') + '…' : trimmed
}

/** Hands out `s1`, `s2`, … for what this turn's tools actually read. Only these survive
 * `verifyCitations`, so the answer can link nothing else. */
export class AgentCitationRegistry {
  readonly items: AgentCitation[] = []
  private readonly handles = new Map<string, string>()

  register(kind: AgentCitationKind, label: string, paperTitle: string, citation: PaperCitation, quote?: string, noteText?: string): string {
    const normalizedQuote = quote ? whitespace(quote) : undefined
    const identity = [citationKey(citation), normalizedQuote?.slice(0, 80) ?? '', noteText?.slice(0, 60) ?? ''].join('|')
    const existing = this.handles.get(identity)
    if (existing) return existing
    const handle = `s${this.items.length + 1}`
    const note = noteText?.trim().slice(0, 400)
    this.items.push({
      handle, kind, label, paperTitle, citation,
      ...(normalizedQuote ? { quote: Array.from(normalizedQuote).slice(0, 480).join('') } : {}),
      ...(note ? { noteText: note } : {})
    })
    this.handles.set(identity, handle)
    return handle
  }
}

const citationKey = (citation: PaperCitation): string =>
  [citation.paperId.toLowerCase(), citation.attachmentId ?? '', citation.pageIndex ?? '', citation.htmlSelector ?? ''].join('|')

/** A citation's link title is the start of its quote, as `citationFromSelection` makes it. */
function citationFor(paperId: string, location: { attachmentId?: string; pageIndex?: number; htmlSelector?: string }, quote?: string): PaperCitation {
  const prefix = quote ? whitespace(quote).slice(0, 40) : ''
  return {
    paperId: paperId.toLowerCase(),
    attachmentId: location.attachmentId?.toLowerCase(),
    pageIndex: location.pageIndex,
    htmlSelector: location.htmlSelector || undefined,
    quotePrefix: prefix || undefined
  }
}

const eventCitation = (event: LearningEvent): PaperCitation =>
  citationFor(event.paperID, { attachmentId: event.attachmentID, pageIndex: event.pageIndex, htmlSelector: event.htmlSelector }, event.quote)

const year = (paper?: Paper): number | undefined => paper?.publishedAt ? new Date(paper.publishedAt).getFullYear() : undefined

export function agentCitationLabel(paper: Paper | undefined, fallbackTitle: string, pageIndex?: number): string {
  return citationLabel(paper?.authors ?? [], paper?.title ?? fallbackTitle, year(paper), pageIndex)
}

/** How well `text` covers the query, 0…1: 1 when it contains the whole query, otherwise the
 * share of the query's words it has. A query of several words needs at least half, so one
 * common word such as "model" does not pull in every note. */
export function memoryMatchScore(text: string, query: string): number {
  const haystack = text.toLowerCase()
  const needle = query.trim().toLowerCase()
  if (!needle || !haystack) return 0
  if (haystack.includes(needle)) return 1
  // Single words only; the word pairs would count twice.
  const words = [...echoTerms(query)].filter(([key]) => !key.includes(' '))
  if (!words.length) return 0
  const matched = words.filter(([key, display]) => haystack.includes(key) || haystack.includes(display.toLowerCase())).length
  const coverage = matched / words.length
  return coverage >= (words.length === 1 ? 1 : 0.5) ? coverage : 0
}

// MARK: Passage indexes

export interface PassageIndexSource {
  paperId: string
  attachmentId: string
  kind: 'html' | 'pdf'
  path: string
}

/** Derived passage indexes in `Agent/passages/{paper}.json`, keyed by the source file's size
 * and modification time. */
export class PassageIndexStore {
  constructor(private readonly root: string, private readonly buildBlocks: PassageBlockBuilder = buildPassageBlocksInWorker) {}

  /** HTML when the paper has it, else a scanned PDF's corrected transcription (the scan has no
   * text), else the PDF. */
  async source(paperId: string, attachments: Attachment[], path: (attachment: Attachment) => string): Promise<PassageIndexSource | undefined> {
    const candidates: Array<[Attachment | undefined, 'html' | 'pdf']> = [
      [attachments.find((item) => item.kind === 'html'), 'html'],
      [attachments.filter((item) => item.kind === 'resource' && item.source === 'scanRebuild').sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0], 'pdf'],
      [attachments.find((item) => item.kind === 'pdf'), 'pdf']
    ]
    for (const [attachment, kind] of candidates) {
      if (!attachment) continue
      const file = path(attachment)
      if (await stat(file).then((info) => info.isFile(), () => false)) return { paperId, attachmentId: attachment.id, kind, path: file }
    }
    return undefined
  }

  private indexPath(paperId: string): string {
    if (!/^[0-9a-f-]{36}$/i.test(paperId)) throw new Error('Invalid paper identifier')
    return join(this.root, `${paperId.toLowerCase()}.json`)
  }

  private async fingerprint(source: PassageIndexSource): Promise<string> {
    const info = await stat(source.path)
    return `${source.attachmentId}|${info.size}|${info.mtimeMs}`
  }

  /** The stored index while it is still current for its source. */
  async cached(source: PassageIndexSource): Promise<PassageIndex | undefined> {
    try {
      const index = JSON.parse(await readFile(this.indexPath(source.paperId), 'utf8')) as PassageIndex
      if (index.version !== passageIndexVersion || index.paperId !== source.paperId || !Array.isArray(index.blocks)) return undefined
      return index.fingerprint === await this.fingerprint(source) ? index : undefined
    } catch {
      return undefined
    }
  }

  async build(source: PassageIndexSource, signal: AbortSignal): Promise<PassageIndex> {
    const fingerprint = await this.fingerprint(source)
    const data = await readFile(source.path, { signal })
    const blocks = await this.buildBlocks(source.kind === 'html' ? { kind: 'html', html: data.toString('utf8') } : { kind: 'pdf', pdf: new Uint8Array(data) }, source.attachmentId, signal)
    const index: PassageIndex = { version: passageIndexVersion, paperId: source.paperId, fingerprint, blocks, createdAt: new Date().toISOString() }
    await atomicWriteFile(this.indexPath(source.paperId), JSON.stringify(index))
    return index
  }

  async remove(paperId: string): Promise<void> {
    await rm(this.indexPath(paperId), { force: true })
  }
}

// MARK: Toolkit

export interface AgentToolCall {
  tool: AgentToolKind
  query?: string
  paperId?: string
  writingId?: string
}

export interface AgentToolOutput {
  step: AgentStep
  observation: string
}

export interface AgentToolExecutor {
  bootstrap(seed: AgentSeedContext | undefined, registry: AgentCitationRegistry): string
  execute(call: AgentToolCall, registry: AgentCitationRegistry, signal: AbortSignal): Promise<AgentToolOutput>
}

export interface AgentToolkitDependencies {
  /** Newest modified first. */
  papers: Paper[]
  attachments: Attachment[]
  notes: Note[]
  currentWritingId?: string
  attachmentPath: (attachment: Attachment) => string
  memory: () => Promise<{ events: LearningEvent[]; records: PaperLearningRecord[] }>
  memoryEchoes: (text: string) => Promise<LearningEcho[]>
  outline: (paperId: string, attachmentId: string, signal: AbortSignal) => Promise<DocumentOutlineCache | undefined>
  writings: { loadAll(): Promise<WritingMetadata[]>; loadMarkdown(id: string): Promise<string> }
  passages: PassageIndexStore
  translator: Translator
  /** Papers whose index may be built in one turn: building reads the whole document. */
  maxIndexBuildsPerTurn?: number
}

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** Lives for one turn, so indexes read or built in it are kept in memory. */
export class AgentToolkit implements AgentToolExecutor {
  private readonly papersById = new Map<string, Paper>()
  private readonly indexes = new Map<string, PassageIndex>()
  private readonly unindexable = new Set<string>()
  private storedLoaded = false
  private builds = 0
  private memory?: Promise<{ events: LearningEvent[]; records: PaperLearningRecord[] }>

  constructor(private readonly deps: AgentToolkitDependencies) {
    for (const paper of deps.papers) this.papersById.set(paper.id.toLowerCase(), paper)
  }

  private get t(): Translator { return this.deps.translator }
  private paper(id: string | undefined): Paper | undefined { return id ? this.papersById.get(id.toLowerCase()) : undefined }
  private titleOf(id: string, fallback = 'Deleted Paper'): string { return this.paper(id)?.title ?? fallback }
  private step(tool: AgentToolKind, title: string, querySummary: string, resultSummary: string, registeredHandles: string[] = []): AgentStep {
    return { id: randomUUID(), tool, title, querySummary, resultSummary, registeredHandles, createdAt: new Date().toISOString() }
  }

  bootstrap(seed: AgentSeedContext | undefined, registry: AgentCitationRegistry): string {
    if (!seed) return ''
    const lines: string[] = []
    if (seed.paperId) lines.push(`Active paper (${seed.paperId}): ${seed.paperTitle ?? this.titleOf(seed.paperId, 'Current Paper')}`)
    const quote = seed.selectionQuote?.trim()
    if (quote && seed.selectionCitation) {
      const paper = this.paper(seed.selectionCitation.paperId)
      const title = seed.paperTitle ?? paper?.title ?? 'Selected Paper'
      const handle = registry.register('passage', agentCitationLabel(paper, title, seed.selectionCitation.pageIndex), title, seed.selectionCitation, quote)
      lines.push(`Reader selection [${handle}] (${title}): "${clip(quote, 500)}"`)
      if (seed.selectionLocalContext) lines.push(`Nearby context: ${clip(seed.selectionLocalContext, 700)}`)
    }
    const collected = (seed.collectedSelections ?? []).filter((selection) => selection.quote.trim())
    if (collected.length) {
      lines.push(`Passages the reader collected for this question (${collected.length}):`)
      for (const selection of collected.slice(0, maxCollectedSelections)) {
        const quote = selection.quote.trim()
        const paper = this.paper(selection.paperId)
        const title = paper?.title ?? selection.paperTitle
        const handle = registry.register('passage', agentCitationLabel(paper, title, selection.citation.pageIndex), title, selection.citation, quote)
        lines.push(`Reader selection [${handle}] (${title}): "${clip(quote, 500)}"`)
        if (selection.localContext) lines.push(`Nearby context: ${clip(selection.localContext, 400)}`)
      }
    }
    const excerpt = seed.followUpExcerpt?.trim()
    if (excerpt) lines.push(`The reader is following up on this part of your previous answer — context only, not citable: "${clip(excerpt, 600)}"`)
    const focus = seed.readingFocusText?.trim()
    if (focus) {
      const page = seed.readingFocusPageIndex !== undefined ? ` (p. ${seed.readingFocusPageIndex + 1})` : ''
      lines.push(`On the reader's screen now${page} — context only, not citable; to cite it, search this paper with search_and_read_passages: "${clip(focus, 1500)}"`)
    }
    const question = seed.openQuestion
    if (question) {
      const handle = registry.register('openQuestion', agentCitationLabel(this.paper(question.paperId), question.paperTitle, question.citation.pageIndex), question.paperTitle, question.citation, question.quote, question.question)
      lines.push(`Open question [${handle}] in "${question.paperTitle}" (paper_id: ${question.paperId}): ${question.question}`)
      if (question.quote) lines.push(`  Original passage: "${clip(question.quote, 360)}"`)
    }
    if (seed.echoes.length) {
      lines.push(`Seeded echoes (${seed.echoes.length}):`)
      for (const echo of seed.echoes.slice(0, 6)) {
        const handle = registry.register('memory', agentCitationLabel(this.paper(echo.paperId), echo.paperTitle, echo.citation.pageIndex), echo.paperTitle, echo.citation, echo.quote, echo.userText)
        let line = `- [${handle}] Paper "${echo.paperTitle}" (paper_id: ${echo.paperId})`
        if (echo.conceptName) line += ` [Concept: ${echo.conceptName}]`
        if (echo.userText) line += ` Reader's note/question: "${clip(echo.userText, 280)}"`
        if (echo.quote) line += ` Quoted passage: "${clip(echo.quote, 320)}"`
        lines.push(line)
      }
    }
    if (seed.writingId) {
      lines.push(`Active writing (${seed.writingId}): "${seed.writingTitle ?? 'Untitled Writing'}"`)
      if (seed.writingParagraph) lines.push(`Focused draft paragraph: "${clip(seed.writingParagraph, 500)}"`)
    }
    return lines.join('\n')
  }

  execute(call: AgentToolCall, registry: AgentCitationRegistry, signal: AbortSignal): Promise<AgentToolOutput> {
    switch (call.tool) {
      case 'recall_reader_memory': return this.recallMemory(call.query ?? '', registry)
      case 'find_papers': return Promise.resolve(this.findPapers(call.query ?? ''))
      case 'read_paper_outline': return this.readOutline(call.paperId ?? call.query ?? '', signal)
      case 'search_and_read_passages': return this.searchPassages(call.query ?? '', call.paperId, registry, signal)
      case 'read_writing_context': return this.readWriting(call.writingId, call.query, registry)
    }
  }

  // MARK: recall_reader_memory

  private async recallMemory(query: string, registry: AgentCitationRegistry): Promise<AgentToolOutput> {
    const trimmed = query.trim()
    const { events, records } = await (this.memory ??= this.deps.memory())
    const handles: string[] = []
    const lines: string[] = []
    const add = (handle: string, line: string): void => {
      if (handles.includes(handle)) return
      handles.push(handle)
      lines.push(line)
    }

    // 1. Past highlights, notes, questions and citations related to the query.
    if (trimmed) {
      for (const { event } of await this.deps.memoryEchoes(trimmed)) {
        const paper = this.paper(event.paperID)
        const title = paper?.title ?? 'Deleted Paper'
        const handle = registry.register('memory', agentCitationLabel(paper, title, event.pageIndex), title, eventCitation(event), event.quote, event.text)
        let line = `- [${handle}] (${event.kind}) in "${title}" (paper_id: ${event.paperID.toLowerCase()})`
        if (event.text) line += ` Reader wrote: "${clip(event.text, 240)}"`
        if (event.quote) line += ` Passage: "${clip(event.quote, 260)}"`
        add(handle, line)
      }
    }

    // 2. Organized questions, concepts and takeaways, best covered first; without a query, open questions.
    const latestById = new Map(latestRevisions(events).map((event) => [event.id, event]))
    // Evidence may name an older revision of an event.
    const byId = new Map(events.map((event) => [event.id, event]))
    const matches = records.flatMap((record) => record.items.flatMap((item) => {
      const score = trimmed ? memoryMatchScore(`${item.title} ${item.detail ?? ''}`, trimmed) : item.kind === 'question' && !item.isResolved ? 1 : 0
      const evidence = item.evidence.at(-1)
      const event = evidence ? latestById.get(evidence) ?? byId.get(evidence) : undefined
      return score > 0 && event ? [{ record, item, event, score }] : []
    })).sort((a, b) => b.score - a.score)
    for (const { record, item, event } of matches) {
      if (lines.length >= 10) break
      const paper = this.paper(record.paperID)
      const title = paper?.title ?? 'Deleted Paper'
      const open = item.kind === 'question' && !item.isResolved
      const handle = registry.register(open ? 'openQuestion' : 'memory', agentCitationLabel(paper, title, event.pageIndex), title, eventCitation(event), event.quote, item.detail ?? item.title)
      const status = item.kind === 'question' ? (item.isResolved ? 'resolved question' : 'open question') : item.kind
      add(handle, `- [${handle}] (${status}) in "${title}" (paper_id: ${record.paperID.toLowerCase()}): ${item.title}${item.detail ? ` — ${item.detail}` : ''}`)
    }

    // 3. Notes themselves, for notes the event log has not collected yet.
    if (lines.length < 8 && trimmed) {
      const notes = this.deps.notes
        .map((note) => ({ note, score: memoryMatchScore(`${note.body} ${note.quote}`, trimmed) }))
        .filter(({ score }) => score > 0)
        .sort((a, b) => b.score - a.score || b.note.modifiedAt.localeCompare(a.note.modifiedAt))
      for (const { note } of notes) {
        if (lines.length >= 10) break
        const paper = this.paper(note.paperId)
        const title = paper?.title ?? 'Paper'
        const handle = registry.register('memory', agentCitationLabel(paper, title, note.pageIndex), title, citationFor(note.paperId, note, note.quote), note.quote || undefined, note.body)
        add(handle, `- [${handle}] (note) in "${title}" (paper_id: ${note.paperId}): "${clip(note.body, 240)}"`)
      }
    }

    return {
      step: this.step('recall_reader_memory', this.t('Recalled reader memory & echoes'), trimmed || this.t('Open questions'),
        lines.length ? this.t('Found %lld memory items.', lines.length) : this.t('No matching notes, echoes, or learning records.'), handles),
      observation: lines.length ? `Reader memory matches:\n${lines.join('\n')}` : `No reader memory items matched "${trimmed}".`
    }
  }

  // MARK: find_papers

  private findPapers(query: string): AgentToolOutput {
    const trimmed = query.trim()
    const lower = trimmed.toLowerCase()
    const terms = [...echoTerms(trimmed).keys()]
    const papers = this.deps.papers
    const ranked = !trimmed ? papers.slice(0, 8) : papers.flatMap((paper) => {
      const title = paper.title.toLowerCase()
      const authors = paper.authors.join(' ').toLowerCase()
      const abstract = paper.abstract.toLowerCase()
      const identifiers = [paper.arxivId, paper.doi].filter(Boolean).join(' ').toLowerCase()
      let score = 0
      if (title.includes(lower)) score += 10
      if (authors.includes(lower)) score += 6
      if (identifiers.includes(lower)) score += 12
      if (abstract.includes(lower)) score += 4
      for (const term of terms) {
        if (title.includes(term)) score += 3.5
        if (authors.includes(term)) score += 2
        if (abstract.includes(term)) score += 1.2
      }
      return score > 0 ? [{ paper, score }] : []
    }).sort((a, b) => b.score - a.score || b.paper.modifiedAt.localeCompare(a.paper.modifiedAt)).slice(0, 8).map(({ paper }) => paper)
    const lines = ranked.map((paper) => {
      const abstract = clip(paper.abstract, 240)
      return `- paper_id: ${paper.id} | "${paper.title}" (${paper.authors.slice(0, 3).join(', ')}, ${year(paper) ?? 'n.d.'})${abstract ? ` | Abstract: ${abstract}` : ''}`
    })
    return {
      step: this.step('find_papers', this.t('Searched paper library'), trimmed || this.t('Recent papers'),
        ranked.length ? this.t('Matched %lld papers in library.', ranked.length) : this.t('No matching papers in library.')),
      observation: ranked.length
        ? `Library papers (${ranked.length} shown of ${papers.length}):\n${lines.join('\n')}`
        : `No papers in the library matched "${trimmed}". Total papers in library: ${papers.length}.`
    }
  }

  // MARK: read_paper_outline

  private async readOutline(identifier: string, signal: AbortSignal): Promise<AgentToolOutput> {
    const trimmed = identifier.trim()
    const paper = (uuid.test(trimmed) ? this.paper(trimmed) : undefined) ?? (trimmed ? this.deps.papers.find((item) => item.title.toLowerCase().includes(trimmed.toLowerCase())) : undefined)
    if (!paper) {
      return { step: this.step('read_paper_outline', this.t('Checked paper outline'), trimmed, this.t('Paper not found.')), observation: `No paper found for identifier "${trimmed}".` }
    }
    const found = (count: number, lines: string[]): AgentToolOutput => ({
      step: this.step('read_paper_outline', this.t('Read paper outline'), paper.title, this.t('%lld sections', count)),
      observation: `Outline of "${paper.title}" (paper_id: ${paper.id}):\n${lines.join('\n')}`
    })
    // HTML headings when the paper is indexed from HTML, otherwise the PDF's outline.
    const headings = (await this.index(paper, signal))?.blocks.filter((block) => block.kind === 'heading') ?? []
    if (headings.length) return found(headings.length, headings.slice(0, 40).map((heading) => `${'  '.repeat(Math.max(1, heading.sectionPath.length) - 1)}- ${heading.text}`))
    const pdf = this.deps.attachments.find((item) => item.paperId === paper.id && item.kind === 'pdf')
    if (pdf) {
      const cache = await this.deps.outline(paper.id, pdf.id, signal).catch(() => undefined)
      const variant = cache?.variants.find((item) => item.source === cache.selectedSource)
      if (variant?.entries.length) {
        return found(variant.entries.length, variant.entries.slice(0, 40).map((entry) =>
          `${'  '.repeat(Math.max(0, entry.level - 1))}- ${entry.title}${entry.pageIndex !== undefined ? ` (p. ${entry.pageIndex + 1})` : ''}`))
      }
    }
    return {
      step: this.step('read_paper_outline', this.t('Checked paper outline'), paper.title, this.t('No structured outline available.')),
      observation: `No structured outline available for "${paper.title}"; use search_and_read_passages directly.`
    }
  }

  // MARK: search_and_read_passages

  private async searchPassages(query: string, paperFilter: string | undefined, registry: AgentCitationRegistry, signal: AbortSignal): Promise<AgentToolOutput> {
    const trimmed = query.trim()
    if (!trimmed) {
      return { step: this.step('search_and_read_passages', this.t('Searched paper passages'), '', this.t('Empty search query.')), observation: 'Provide a non-empty query to search_and_read_passages.' }
    }
    let indexes: PassageIndex[] = []
    let searched = 0
    const filter = paperFilter?.trim()
    if (filter) {
      const ids = filter.split(/[\s,;]+/).filter((value) => uuid.test(value))
      const candidates = ids.length ? ids.flatMap((id) => this.paper(id) ?? []) : this.deps.papers.filter((paper) => paper.title.toLowerCase().includes(filter.toLowerCase()))
      searched = candidates.length
      for (const paper of candidates) {
        const index = await this.index(paper, signal)
        if (index) indexes.push(index)
      }
    } else {
      // The whole library: every stored index, plus indexes built now for the papers whose
      // metadata fits best but were never indexed.
      await this.loadStoredIndexes(signal)
      const terms = [...echoTerms(trimmed).keys()]
      const unindexed = this.deps.papers
        .filter((paper) => !this.indexes.has(paper.id) && !this.unindexable.has(paper.id))
        .map((paper) => ({ paper, score: metadataOverlap(paper, terms, trimmed) }))
        .sort((a, b) => b.score - a.score || b.paper.modifiedAt.localeCompare(a.paper.modifiedAt))
      for (const { paper } of unindexed) {
        if (this.builds >= this.maxBuilds) break
        await this.index(paper, signal)
      }
      indexes = this.deps.papers.flatMap((paper) => this.indexes.get(paper.id) ?? [])
      searched = this.deps.papers.length
    }

    const handles: string[] = []
    const lines: string[] = []
    for (const { paperId, hit } of await rankedPassageHits(trimmed, indexes, 6, 3, signal)) {
      const paper = this.paper(paperId)
      if (!paper) continue
      const { block } = hit
      const quote = excerpt(block.text, trimmed)
      const handle = registry.register('passage', agentCitationLabel(paper, paper.title, block.pageIndex), paper.title,
        citationFor(paper.id, { attachmentId: block.attachmentId, pageIndex: block.pageIndex, htmlSelector: block.htmlSelector }, quote), quote)
      handles.push(handle)
      const section = block.sectionPath.length ? ` (§ ${block.sectionPath.join(' > ')})` : ''
      const page = block.pageIndex !== undefined ? ` p. ${block.pageIndex + 1}` : ''
      // Only the hit block is behind the handle; its neighbours are context, so the model does
      // not cite [sN] for a sentence the link would not lead to.
      let line = `[${handle}] "${paper.title}"${page}${section}:\n"${clip(block.text, 600)}"`
      const neighbours = [...hit.previous, ...hit.next].map((item) => item.text).join(' … ')
      if (neighbours) line += `\n  Surrounding context (not covered by [${handle}]): "${clip(neighbours, 300)}"`
      lines.push(line)
    }
    return {
      step: this.step('search_and_read_passages', this.t('Read source passages'), trimmed,
        lines.length ? this.t('Verified %lld source passages.', lines.length) : this.t('No matching passages found.'), handles),
      observation: lines.length
        ? `Verified passages (searched ${indexes.length} indexed of ${searched} papers):\n\n${lines.join('\n\n')}`
        : `No passages matched "${trimmed}" across ${indexes.length} indexed of ${searched} papers.`
    }
  }

  private get maxBuilds(): number { return this.deps.maxIndexBuildsPerTurn ?? 12 }

  private source(paper: Paper) {
    return this.deps.passages.source(paper.id, this.deps.attachments.filter((item) => item.paperId === paper.id), this.deps.attachmentPath)
  }

  /** Every stored, still current index, once per turn. */
  private async loadStoredIndexes(signal: AbortSignal): Promise<void> {
    if (this.storedLoaded) return
    this.storedLoaded = true
    for (const paper of this.deps.papers) {
      signal.throwIfAborted()
      if (this.indexes.has(paper.id)) continue
      const source = await this.source(paper)
      const index = source ? await this.deps.passages.cached(source) : undefined
      if (index) this.indexes.set(paper.id, index)
    }
  }

  /** The paper's index from this turn, from disk, or built now (at most `maxBuilds` per turn). */
  private async index(paper: Paper, signal: AbortSignal): Promise<PassageIndex | undefined> {
    const known = this.indexes.get(paper.id)
    if (known) return known
    if (this.unindexable.has(paper.id)) return undefined
    const source = await this.source(paper)
    if (!source) {
      this.unindexable.add(paper.id)
      return undefined
    }
    const stored = await this.deps.passages.cached(source)
    if (stored) {
      this.indexes.set(paper.id, stored)
      return stored
    }
    if (this.builds >= this.maxBuilds) return undefined
    this.builds += 1
    try {
      const built = await this.deps.passages.build(source, signal)
      this.indexes.set(paper.id, built)
      return built
    } catch (error) {
      signal.throwIfAborted()
      console.warn(`Unable to index paper ${paper.id} for the research agent:`, error instanceof Error ? error.message : error)
      this.unindexable.add(paper.id)
      return undefined
    }
  }

  // MARK: read_writing_context

  private async readWriting(writingId: string | undefined, query: string | undefined, registry: AgentCitationRegistry): Promise<AgentToolOutput> {
    const writings = await this.deps.writings.loadAll()
    const current = writings.find((item) => item.id === this.deps.currentWritingId)
    const id = writingId?.trim()
    const q = query?.trim().toLowerCase()
    const writing = id && uuid.test(id) ? writings.find((item) => item.id.toLowerCase() === id.toLowerCase())
      : q ? writings.find((item) => item.title.toLowerCase().includes(q)) ?? current
        : current ?? writings[0]
    const markdown = writing ? await this.deps.writings.loadMarkdown(writing.id).catch(() => undefined) : undefined
    if (!writing || markdown === undefined) {
      return {
        step: this.step('read_writing_context', this.t('Checked writing draft'), query || this.t('Current writing'), this.t('No open writing draft.')),
        observation: 'No writing draft found.'
      }
    }
    const handles = writing.citations.slice(0, 6).map((cited) => {
      const paper = this.paper(cited.paperId)
      const title = paper?.title ?? 'Cited Paper'
      return registry.register('writing', agentCitationLabel(paper, title, cited.pageIndex), title,
        { paperId: cited.paperId, attachmentId: cited.attachmentId, pageIndex: cited.pageIndex, htmlSelector: cited.htmlSelector, quotePrefix: cited.quotePrefix },
        cited.passage ?? cited.quotePrefix)
    })
    const title = writing.title || 'Untitled Writing'
    return {
      step: this.step('read_writing_context', this.t('Read writing draft'), title, this.t('%lld words · %lld citations', writing.wordCount, writing.citations.length), handles),
      observation: `Writing "${title}" (writing_id: ${writing.id}):\n${clip(markdown, 2400)}`
    }
  }
}

function metadataOverlap(paper: Paper, terms: string[], query: string): number {
  const text = `${paper.title} ${paper.abstract} ${paper.authors.join(' ')}`.toLowerCase()
  let score = query && text.includes(query.toLowerCase()) ? 5 : 0
  for (const term of terms) if (text.includes(term)) score += 1
  return score
}

/** About 260 characters of a block, around the first query term it contains. */
function excerpt(text: string, query: string): string {
  const cleaned = whitespace(text)
  if (cleaned.length <= 260) return cleaned
  const lower = cleaned.toLowerCase()
  const term = [...echoTerms(query).keys()].find((key) => lower.includes(key))
  if (!term) return cleaned.slice(0, 260)
  const start = Math.max(0, lower.indexOf(term) - 80)
  return cleaned.slice(start, start + 260)
}
