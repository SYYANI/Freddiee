import { createHash } from 'node:crypto'
import { appendFile, readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import type { LearningEcho, LearningEvent, LearningOpenQuestion, LearningQuery, LearningRecall, PaperLearningRecord } from '../../shared/learning'
import { selectLatestOpenQuestion, type HomeOpenQuestion } from '../../shared/home'
import type { AssistantConversation, AssistantSource, HtmlAnnotationRecord, Note, PdfAnnotationRecord, WritingMetadata } from '../../shared/types'
import type { Translator } from '../../shared/i18n'
import { atomicWriteFile } from './files'
import { LearningEchoIndex } from './learningEchoes'
import {
  applyPatch, conceptRenames, conceptsMentionedIn, editItem, emptyRecord, encodeRecord, knownConceptNames, latestRevisions, learningConcepts,
  openQuestions, organizerBatches, organizerMessages, parsePatch, parseRecord, pendingEvents, setResolved, swiftDate
} from './learningRecords'
import { requestFor, type CompletionRequest, type CompletionResponse, type ResolvedRoute } from './llm'
import type { AnnotationStore } from './annotations'
import { HtmlAnnotationStore } from './htmlAnnotations'
import type { AssistantService } from './assistant'
import type { SentenceSimilarity } from './sentenceSimilarity'
import type { FreddieStore } from './store'
import type { WritingStore } from './writings'

type Deletion = { deletedSubjects: string[]; deletedAt: string }
type EventLine = LearningEvent | Deletion
type EventAnchor = Pick<LearningEvent, 'attachmentID' | 'htmlSelector' | 'pageIndex'>
type Log = { lines: EventLine[]; known: Set<string>; exists: boolean; endsWithNewline: boolean }
type Library = { index: LearningEchoIndex; concepts: ReturnType<typeof learningConcepts>; eventsByID: Map<string, LearningEvent> }

const uuid = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i
const kinds = new Set(['highlight', 'note', 'translation', 'explanation', 'question', 'citation'])
const quoteText = (value?: string): string | undefined => value?.replace(/\s+/g, ' ').trim() || undefined
const asSwiftDate = (value: string): string => value.replace(/\.\d+Z$/, 'Z')
const digest = (...parts: Array<string | undefined>): string => createHash('sha256').update(parts.join('\x1f')).digest('hex').slice(0, 16)

/** New events needed before the organizer runs by itself. */
export const automaticEventThreshold = 3
/** A paper opened again within this time is still the same reading. */
export const openQuestionQuietInterval = 6 * 3600 * 1000
export const learningSourcePrefix = 'learning-'
export const selectionRecallLimit = 240

function makeEvent(paperId: string, subject: string, revision: string, kind: LearningEvent['kind'], date: string, anchor: EventAnchor): LearningEvent {
  return { id: `${subject}/${revision}`, subject, paperID: paperId.toUpperCase(), kind, occurredAt: asSwiftDate(date), isBackfilled: false, ...anchor }
}

function anchorOf(value: { attachmentId?: string; htmlSelector?: string; pageIndex?: number }): EventAnchor {
  return {
    attachmentID: typeof value.attachmentId === 'string' && uuid.test(value.attachmentId) ? value.attachmentId.toUpperCase() : undefined,
    htmlSelector: typeof value.htmlSelector === 'string' ? value.htmlSelector.trim() || undefined : undefined,
    pageIndex: value.pageIndex
  }
}

export function noteEvent(note: Note): LearningEvent | undefined {
  const quote = quoteText(note.quote), text = note.body.trim() || undefined
  if (!quote && !text) return undefined
  const event = makeEvent(note.paperId, `note/${note.id.toUpperCase()}`, digest(quote, text), text ? 'note' : 'highlight', text ? note.modifiedAt : note.createdAt, anchorOf(note))
  return { ...event, quote, text }
}

export function conversationEvents(paperId: string, conversation: AssistantConversation): LearningEvent[] {
  return conversation.turns.flatMap((turn, index) => {
    const response = typeof turn?.answer === 'string' ? turn.answer.trim() : ''
    if (!response) return []
    const question = typeof turn.question === 'string' ? turn.question.trim() || undefined : undefined
    const kind = index > 0 || conversation.action === 'ask' ? 'question' : conversation.action === 'translate' ? 'translation' : 'explanation'
    const subject = `assistant/${digest(conversation.selectionIdentity)}/${index}`
    const event = makeEvent(paperId, subject, digest(question), kind, conversation.modifiedAt, anchorOf(conversation.selection))
    return [{ ...event, quote: quoteText(conversation.selection.quote), text: kind === 'question' ? question : undefined, response }]
  })
}

// The same ranges as native `LearningEventCollector.isCJK`, CJK punctuation and full-width forms included.
const cjk = /[⺀-鿿豈-﫿︰-﹏＀-￯\u{20000}-\u{2FA1F}]/u

/** Native `htmlAnnotationEvent`: a web page highlight is one record however many lines it covers. */
export function htmlAnnotationEvents(paperId: string, attachmentId: string, records: HtmlAnnotationRecord[]): LearningEvent[] {
  return records.flatMap((record) => {
    const quote = quoteText(record.quote)
    if (!quote) return []
    const event = makeEvent(paperId, `html-annotation/${record.id.toUpperCase()}`, digest(quote, undefined), 'highlight', record.createdAt,
      anchorOf({ attachmentId, htmlSelector: record.htmlSelector }))
    return [{ ...event, quote }]
  })
}

export function annotationEvents(paperId: string, attachmentId: string, records: PdfAnnotationRecord[]): LearningEvent[] {
  const events: LearningEvent[] = []
  let group: PdfAnnotationRecord[] = []
  const flush = (): void => {
    const lines = group
    group = []
    const first = lines[0]
    if (!first) return
    const quote = [...lines].sort((a, b) => a.pageIndex - b.pageIndex || b.bounds.y - a.bounds.y || a.bounds.x - b.bounds.x)
      .reduce((joined, line) => {
        const text = quoteText(line.quote) ?? ''
        return joined + (joined && text && !joined.endsWith('-') && !cjk.test(joined.slice(-1)) && !cjk.test(text[0]) ? ' ' : '') + text
      }, '')
    const event = makeEvent(paperId, `annotation/${first.id.toUpperCase()}`, digest(quote, undefined), 'highlight', first.createdAt, anchorOf({ attachmentId, pageIndex: first.pageIndex }))
    events.push({ ...event, quote, replaces: lines.length > 1 ? lines.slice(1).map((line) => `annotation/${line.id.toUpperCase()}`) : undefined })
  }
  // Annotation storage can reorder records with the same timestamp. Keep the same
  // subject and absorbed IDs when rebuilding after a restart or sync.
  const ordered = [...records].sort((a, b) => a.createdAt.localeCompare(b.createdAt) ||
    a.pageIndex - b.pageIndex || b.bounds.y - a.bounds.y || a.bounds.x - b.bounds.x || a.id.localeCompare(b.id))
  for (const record of ordered) {
    if (record.kind === 'ink') continue
    if (record.kind === 'text') {
      flush()
      const text = record.contents?.trim()
      if (text) events.push({ ...makeEvent(paperId, `annotation/${record.id.toUpperCase()}`, digest(undefined, text), 'note', record.modifiedAt, anchorOf({ attachmentId, pageIndex: record.pageIndex })), text })
      continue
    }
    if (!quoteText(record.quote)) continue
    const previous = group[0]
    if (previous && (previous.kind !== record.kind || JSON.stringify(previous.color) !== JSON.stringify(record.color) ||
      Math.abs(Date.parse(record.createdAt) - Date.parse(previous.createdAt)) > 1_000 || Math.abs(previous.pageIndex - record.pageIndex) > 1)) flush()
    group.push(record)
  }
  flush()
  return events
}

export function writingEvents(writing: WritingMetadata): LearningEvent[] {
  return writing.citations.filter((citation) => uuid.test(citation.paperId)).map((citation) => {
    const quote = quoteText(citation.passage) ?? quoteText(citation.quotePrefix)
    const anchor = anchorOf(citation)
    const writingID = writing.id.toUpperCase()
    const id = `citation/${writingID}/${digest(anchor.attachmentID, anchor.pageIndex?.toString(), anchor.htmlSelector, quote)}`
    return { id, subject: id, paperID: citation.paperId.toUpperCase(), kind: 'citation', occurredAt: asSwiftDate(writing.modifiedAt), isBackfilled: false, ...anchor, writingID, quote }
  })
}

/** Translations and explanations carry the app's instruction as their question: it is not shown. */
const withoutInstruction = (event: LearningEvent): LearningEvent =>
  event.kind === 'translation' || event.kind === 'explanation' ? { ...event, text: undefined } : event

/** A paper's events once deletions apply: each removes the events of its subjects appended before it. */
export function logEvents(lines: EventLine[]): LearningEvent[] {
  let events: LearningEvent[] = []
  for (const line of lines) {
    if ('deletedSubjects' in line) {
      const subjects = new Set(line.deletedSubjects)
      events = events.filter((event) => !subjects.has(event.subject))
    } else {
      events.push(withoutInstruction(line))
    }
  }
  return events
}

export function latestLearningEvents(lines: EventLine[]): LearningEvent[] {
  return latestRevisions(logEvents(lines))
}

function parseLog(contents: string, paperID: string, exists: boolean): Log {
  const lines: EventLine[] = []
  const known = new Set<string>()
  for (const raw of contents.split('\n')) {
    if (!raw.trim()) continue
    try {
      const line = JSON.parse(raw) as EventLine
      if (!line || typeof line !== 'object') continue
      if ('deletedSubjects' in line) {
        if (Array.isArray(line.deletedSubjects) && line.deletedSubjects.every((subject) => typeof subject === 'string')) lines.push(line)
      } else if (typeof line.id === 'string' && typeof line.subject === 'string' && line.paperID?.toUpperCase() === paperID &&
        kinds.has(line.kind) && typeof line.occurredAt === 'string' && !known.has(line.id)) {
        known.add(line.id)
        lines.push(line)
      }
    } catch {
      // Leave unreadable and newer lines intact on disk.
    }
  }
  return { lines, known, exists, endsWithNewline: !contents || contents.endsWith('\n') }
}

async function readOptional(path: string): Promise<string | undefined> {
  try { return await readFile(path, 'utf8') }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

async function readJSON<T>(path: string, fallback: T): Promise<T> {
  try {
    const contents = await readOptional(path)
    return contents === undefined ? fallback : JSON.parse(contents) as T
  } catch {
    return fallback
  }
}

async function listDirectory(path: string): Promise<string[]> {
  return readdir(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return []
    throw error
  })
}

export interface LearningOrganizerDependencies {
  /** The learning route: the learning model, else the assistant's, else the HTML model. Undefined when none works. */
  resolveRoute: () => Promise<ResolvedRoute | undefined>
  complete: (request: CompletionRequest) => Promise<CompletionResponse>
  translator: () => Translator
  /** Automatic runs are off in tests, so no request is sent with a real key. */
  allowAutomatic: boolean
}

export class LearningService {
  private readonly root: string
  private queue: Promise<unknown> = Promise.resolve()
  private readonly logs = new Map<string, Log>()
  /** Readable records; `null` marks a record written by a newer version, never organized or overwritten. */
  private readonly records = new Map<string, PaperLearningRecord | null>()
  private dismissals = new Map<string, Set<string>>()
  private library?: Library
  private initialized = false
  private ready?: Promise<void>
  private quiet = 0
  private readonly running = new Set<string>()
  /** The last run's error per paper, cleared by the next successful run. Not shown in the interface. */
  readonly failures = new Map<string, string>()
  /** Pending events an automatic run failed on; not retried automatically until the app restarts. */
  private readonly failedDigests = new Map<string, string>()
  private readonly lastOpened = new Map<string, number>()
  backfilled?: Promise<void>

  constructor(private readonly store: FreddieStore, private readonly annotations: AnnotationStore,
    private readonly assistant: AssistantService, private readonly writings: WritingStore, private readonly onChange: () => void,
    private readonly organizer?: LearningOrganizerDependencies,
    /** Native Freddie's on-device sentence embedding, where the platform has it. */
    private readonly similarity?: SentenceSimilarity) {
    this.root = join(store.root, 'Learning')
  }

  private serialize<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.queue.then(operation)
    this.queue = next.catch(() => {})
    return next
  }

  private changed(): void {
    this.library = undefined
    if (this.initialized && !this.quiet) this.onChange()
  }

  initialize(): Promise<void> {
    if (this.initialized) return Promise.resolve()
    return this.ready ??= this.serialize(async () => {
      const events = join(this.root, 'events')
      for (const file of await listDirectory(events)) {
        if (!file.endsWith('.jsonl') || !uuid.test(file.slice(0, -6))) continue
        const paperID = file.slice(0, -6).toUpperCase()
        this.logs.set(paperID, parseLog(await readFile(join(events, file), 'utf8'), paperID, true))
      }
      const papers = join(this.root, 'papers')
      for (const file of await listDirectory(papers)) {
        if (!file.endsWith('.json') || !uuid.test(file.slice(0, -5))) continue
        const paperID = file.slice(0, -5).toUpperCase()
        this.records.set(paperID, parseRecord(await readJSON<unknown>(join(papers, file), undefined), paperID) ?? null)
      }
      const dismissalFile = await readJSON<{ dismissed?: Record<string, unknown> }>(join(this.root, 'echo-dismissals.json'), {})
      this.dismissals = new Map(Object.entries(dismissalFile.dismissed ?? {}).flatMap(([key, values]) =>
        Array.isArray(values) ? [[key, new Set(values.filter((value): value is string => typeof value === 'string'))] as const] : []))
      this.initialized = true
      // Papers collected by no earlier run are collected once, in the background.
      this.backfilled = this.backfill().catch((error: unknown) => console.error('Unable to collect learning records', error))
    }).finally(() => { this.ready = undefined })
  }

  private async backfill(): Promise<void> {
    const missing = this.store.database.papers.map((paper) => paper.id).filter((id) => !this.logs.has(id.toUpperCase()))
    let changed = false
    this.quiet += 1
    try {
      for (const paperId of missing) {
        changed = await this.serialize(() => this.collectPaper(paperId)) || changed
      }
      const writings = await this.writings.loadAll()
      changed = await this.serialize(() => this.appendEvents(writings.flatMap(writingEvents))) || changed
    } finally {
      this.quiet -= 1
    }
    if (changed) this.changed()
  }

  private logPath(paperID: string): string { return join(this.root, 'events', `${paperID}.jsonl`) }
  private recordPath(paperID: string): string { return join(this.root, 'papers', `${paperID}.json`) }

  /** Appends the events the log does not have yet. A paper's first collection creates its
   * file even when empty: later events are then observed rather than backfilled. */
  private async appendEvents(events: LearningEvent[], createFor: string[] = []): Promise<boolean> {
    const grouped = new Map<string, LearningEvent[]>(createFor.map((id) => [id.toUpperCase(), []]))
    for (const event of events) grouped.set(event.paperID, [...(grouped.get(event.paperID) ?? []), event])
    let changed = false
    for (const [paperID, records] of grouped) {
      const log = this.logs.get(paperID) ?? parseLog('', paperID, false)
      const known = new Set(log.known)
      const additions = records.filter((event) => !known.has(event.id) && known.add(event.id))
        .map((event) => ({ ...event, isBackfilled: !log.exists }))
        .sort((a, b) => a.occurredAt.localeCompare(b.occurredAt))
      if (!additions.length && log.exists) continue
      await this.writeLines(paperID, log, additions, known)
      changed ||= additions.length > 0
    }
    return changed
  }

  private async writeLines(paperID: string, log: Log, lines: EventLine[], known = log.known): Promise<void> {
    const data = lines.map((line) => JSON.stringify(line) + '\n').join('')
    if (!log.exists) await atomicWriteFile(this.logPath(paperID), data)
    else if (data) await appendFile(this.logPath(paperID), (log.endsWithNewline ? '' : '\n') + data, 'utf8')
    this.logs.set(paperID, { lines: [...log.lines, ...lines], known, exists: true, endsWithNewline: true })
    if (lines.length) this.changed()
  }

  private async collectPaper(paperId: string): Promise<boolean> {
    if (!this.store.database.papers.some((paper) => paper.id === paperId)) return false
    const notes = this.store.notes(paperId).flatMap((note) => noteEvent(note) ?? [])
    const conversations = (await this.assistant.readConversations(paperId)).flatMap((conversation) => conversationEvents(paperId, conversation))
    const annotations: LearningEvent[] = []
    for (const attachment of this.store.attachments(paperId).filter((item) => item.kind !== 'html')) {
      annotations.push(...annotationEvents(paperId, attachment.id, await this.annotations.list(paperId, attachment.id)))
    }
    const htmlAnnotations = new HtmlAnnotationStore(this.store)
    for (const attachment of this.store.attachments(paperId).filter((item) => item.kind === 'html')) {
      annotations.push(...htmlAnnotationEvents(paperId, attachment.id, (await htmlAnnotations.list(paperId, attachment.id)).records))
    }
    return this.appendEvents([...notes, ...conversations, ...annotations], [paperId])
  }

  /** Records events as they are saved. A paper without a log is collected first, so its
   * earlier records are the backfill and these are observed. */
  async record(events: LearningEvent[]): Promise<void> {
    if (!events.length) return
    await this.initialize()
    await this.serialize(async () => {
      for (const paperID of new Set(events.map((event) => event.paperID))) {
        const paper = this.store.database.papers.find((item) => item.id.toUpperCase() === paperID)
        if (paper && !this.logs.has(paperID)) await this.collectPaper(paper.id)
      }
      await this.appendEvents(events)
    })
  }

  async refresh(paperIds: string[], writingIds: string[]): Promise<void> {
    await this.initialize()
    await this.serialize(async () => {
      for (const paperId of paperIds) await this.collectPaper(paperId)
      if (writingIds.length) await this.appendEvents((await this.writings.loadAll()).filter((writing) => writingIds.includes(writing.id)).flatMap(writingEvents))
    })
  }

  async syncSources(): Promise<void> {
    await this.refresh(this.store.database.papers.map((paper) => paper.id), (await this.writings.loadAll()).map((writing) => writing.id))
  }

  /** A natural pause (leaving the paper, the window losing focus, opening Echoes): collect, then organize. */
  async collect(paperId: string): Promise<void> {
    await this.refresh([paperId], [])
    void this.organize(paperId, 'automatic')
  }

  private ensureLibrary(): Library {
    if (this.library) return this.library
    const events = [...this.logs.values()].map((log) => logEvents(log.lines))
    const eventsByID = new Map(events.flat().map((event) => [event.id, event]))
    const concepts = learningConcepts(this.readableRecords(), eventsByID)
    const conceptsByEvent = new Map<string, Set<string>>()
    for (const concept of concepts) {
      for (const id of concept.entries.flatMap((entry) => entry.item.evidence)) conceptsByEvent.set(id, new Set([...(conceptsByEvent.get(id) ?? []), concept.id]))
    }
    // Concepts cite the revision the organizer saw; later revisions share its subject.
    const conceptsBySubject = new Map<string, Set<string>>()
    for (const event of eventsByID.values()) {
      const ids = conceptsByEvent.get(event.id)
      if (ids) conceptsBySubject.set(event.subject, new Set([...(conceptsBySubject.get(event.subject) ?? []), ...ids]))
    }
    const index = new LearningEchoIndex(events.flatMap(latestRevisions), concepts, conceptsBySubject)
    return this.library = { index, concepts, eventsByID }
  }

  private readableRecords(): PaperLearningRecord[] {
    return [...this.records.values()].filter((record): record is PaperLearningRecord => Boolean(record))
  }

  async echoes(query: LearningQuery): Promise<LearningEcho[]> {
    await this.initialize()
    const context = 'paperId' in query ? `paper/${query.paperId.toUpperCase()}` : `writing/${query.writingId.toUpperCase()}`
    return this.ensureLibrary().index.match(query, this.dismissals.get(context) ?? new Set(), this.similarity)
  }

  /** Concepts named in a short selection, without asking a model. */
  async recall(quote: string): Promise<LearningRecall> {
    const text = quote.trim()
    if (!text || Array.from(text).length > selectionRecallLimit) return { concepts: [], events: {} }
    await this.initialize()
    const { concepts, eventsByID } = this.ensureLibrary()
    const found = conceptsMentionedIn(text, concepts, 3)
    const evidence = new Set(found.flatMap((concept) => concept.entries.flatMap((entry) => entry.item.evidence)))
    return { concepts: found, events: Object.fromEntries([...eventsByID].filter(([id]) => evidence.has(id))) }
  }

  /** What the reader learned about the terms in a passage, as reading-assistant sources. */
  async assistantSources(text: string, t: Translator, limit = 3): Promise<AssistantSource[]> {
    await this.initialize()
    const { concepts } = this.ensureLibrary()
    const titles = new Map(this.store.database.papers.map((paper) => [paper.id.toUpperCase(), paper.title]))
    return conceptsMentionedIn(text, concepts, limit).map((concept) => ({
      id: learningSourcePrefix + concept.id,
      // The note kind: conversations are stored with their sources, and older versions cannot decode a new kind.
      kind: 'userNote',
      title: t('Learning record: %@', concept.name),
      excerpt: concept.entries.slice(0, 3).map((entry) => {
        const title = titles.get(entry.paperID)
        return (entry.item.detail ?? entry.item.title) + (title ? ` ${t('(from the reader\'s record for “%@”)', title)}` : '')
      }).join('\n')
    }))
  }

  /** Renames a concept in every paper that has it; the name of another concept merges the two. */
  async renameConcept(conceptId: string, name: string): Promise<void> {
    await this.initialize()
    await this.serialize(async () => {
      const concept = this.ensureLibrary().concepts.find((item) => item.id === conceptId)
      if (!concept || !name.trim()) return
      let changed = false
      for (const entry of concept.entries) {
        const record = this.records.get(entry.paperID)
        if (!record) continue
        const next = structuredClone(record)
        if (editItem(next, entry.item.id, name, entry.item.detail)) {
          await this.saveRecord(next)
          changed = true
        }
      }
      if (changed) this.changed()
    })
  }

  private async saveRecord(record: PaperLearningRecord): Promise<void> {
    await atomicWriteFile(this.recordPath(record.paperID), encodeRecord(record))
    this.records.set(record.paperID, record)
  }

  /** Unresolved questions from a paper's record, offered once when it is opened again after a while. */
  async openQuestions(paperId: string, now = Date.now()): Promise<LearningOpenQuestion[]> {
    const paperID = paperId.toUpperCase()
    const last = this.lastOpened.get(paperID)
    this.lastOpened.set(paperID, now)
    if (last !== undefined && now - last < openQuestionQuietInterval) return []
    await this.initialize()
    const record = this.records.get(paperID)
    return record ? openQuestions(record, logEvents(this.logs.get(paperID)?.lines ?? [])) : []
  }

  /** For the research agent: every event (older revisions included, for organized entries
   * that cite them) and the readable records. Read-only. */
  async agentMemory(): Promise<{ events: LearningEvent[]; records: PaperLearningRecord[] }> {
    await this.initialize()
    return { events: [...this.logs.values()].flatMap((log) => logEvents(log.lines)), records: this.readableRecords() }
  }

  /** Past actions related to free text, as native `LearningEchoIndex.echoes(for:limit:)`; no
   * echo dismissals apply, since the reader asked. */
  async memoryEchoes(text: string, limit = 6): Promise<LearningEcho[]> {
    await this.initialize()
    return this.ensureLibrary().index.match({ text, limit }, new Set(), this.similarity)
  }

  /** Marks a question resolved (or not) by the reader; the organizer no longer changes it. */
  async setResolved(paperId: string, itemId: string, resolved: boolean): Promise<void> {
    await this.initialize()
    await this.serialize(async () => {
      const record = this.records.get(paperId.toUpperCase())
      if (!record) return
      const next = structuredClone(record)
      if (!setResolved(next, itemId, resolved)) return
      await this.saveRecord(next)
      this.changed()
    })
  }

  /** Read-only lookup for Home: returns the newest unresolved question across `paperIds` without marking any paper opened. */
  async latestOpenQuestion(paperIds: string[]): Promise<HomeOpenQuestion | null> {
    if (!paperIds.length) return null
    await this.initialize()
    return selectLatestOpenQuestion(
      paperIds.slice(0, 10).flatMap((paperId) => {
        const paperID = paperId.toUpperCase()
        const record = this.records.get(paperID)
        if (!record) return []
        return [{ paperId: paperId.toLowerCase(), record, events: logEvents(this.logs.get(paperID)?.lines ?? []) }]
      })
    )
  }

  /** Builds the paper's organized record from events it has not seen. Returns how many entries were applied. */
  async organize(paperId: string, trigger: 'automatic' | 'manual'): Promise<number> {
    const organizer = this.organizer
    if (!organizer) return 0
    const paperID = paperId.toUpperCase()
    if (trigger === 'automatic' && (!organizer.allowAutomatic || this.store.database.settings.learningAutoOrganize === false)) return 0
    if (this.running.has(paperID)) return 0
    this.running.add(paperID)
    const t = organizer.translator()
    try {
      await this.initialize()
      const stored = this.records.get(paperID)
      if (stored === null) throw new Error(t('This learning record was written by a newer version of Freddie.'))
      const events = logEvents(this.logs.get(paperID)?.lines ?? [])
      const pending = pendingEvents(stored ?? emptyRecord(paperID), events)
      const pendingDigest = createHash('sha256').update(pending.map((event) => event.id).join('\n')).digest('hex')
      if (trigger === 'automatic' ? pending.length < automaticEventThreshold || this.failedDigests.get(paperID) === pendingDigest : !pending.length) return 0
      // No configured model is not an error of this run.
      const route = await organizer.resolveRoute()
      if (!route) return 0
      const paper = this.store.database.papers.find((item) => item.id.toUpperCase() === paperID)
      const languageName = this.store.database.settings.targetLanguage === 'EN' ? 'English' : '简体中文'
      const all = this.readableRecords()
      const known = knownConceptNames(all, paperID)
      const renames = conceptRenames(all)
      try {
        let applied = 0
        for (const batch of organizerBatches(pending)) {
          // Earlier revisions of a subject, and the events it replaces, are covered by its latest one.
          const subjects = new Set(batch.events.flatMap((event) => [event.subject, ...(event.replaces ?? [])]))
          const covered = events.filter((event) => subjects.has(event.subject)).map((event) => event.id)
          // Read again for each batch: earlier batches added items this one may refer to.
          const current = this.records.get(paperID) ?? emptyRecord(paperID)
          const request = requestFor(route, organizerMessages({ title: paper?.title ?? '', abstract: paper?.abstract ?? '', record: current, batch, languageName, knownConcepts: known }), { defaultTemperature: 0.2 })
          let patch: ReturnType<typeof parsePatch>
          // One more try for an answer that is not the requested JSON.
          for (let attempt = 0; attempt < 2 && !patch; attempt += 1) patch = parsePatch((await organizer.complete(request)).text)
          if (!patch) throw new Error(t('The model\'s answer could not be read as a learning record.'))
          const result = patch
          await this.serialize(async () => {
            const next = structuredClone(this.records.get(paperID) ?? emptyRecord(paperID))
            const now = swiftDate()
            applied += applyPatch(next, result, batch.eventIDsByAlias, renames, now)
            next.processedEventIDs = [...new Set([...next.processedEventIDs, ...covered])].sort()
            next.organizedAt = now
            next.modelName = route.modelName
            await this.saveRecord(next)
            this.changed()
          })
        }
        this.failures.delete(paperID)
        this.failedDigests.delete(paperID)
        return applied
      } catch (error) {
        this.failedDigests.set(paperID, pendingDigest)
        throw error
      }
    } catch (error) {
      this.failures.set(paperID, error instanceof Error ? error.message : String(error))
      return 0
    } finally {
      this.running.delete(paperID)
    }
  }

  async dismiss(context: string, paperId: string, id: string): Promise<void> {
    await this.initialize()
    await this.serialize(async () => {
      const event = latestLearningEvents(this.logs.get(paperId.toUpperCase())?.lines ?? []).find((item) => item.id === id)
      if (!event) return
      const dismissed = new Map(this.dismissals).set(context, new Set([...(this.dismissals.get(context) ?? []), event.subject]))
      const stored = Object.fromEntries([...dismissed].map(([key, subjects]) => [key, [...subjects]]))
      await atomicWriteFile(join(this.root, 'echo-dismissals.json'), JSON.stringify({ dismissed: stored, version: 1 }) + '\n')
      this.dismissals = dismissed
      this.changed()
    })
  }

  /** Deletion appends a line, so the sources do not add the event back; organized entries stay. */
  async forget(paperId: string, id: string): Promise<void> {
    await this.initialize()
    await this.serialize(async () => {
      const paperID = paperId.toUpperCase()
      const log = this.logs.get(paperID)
      if (!log) return
      const event = latestLearningEvents(log.lines).find((item) => item.id === id)
      if (!event) return
      const subjects = [event.subject, ...(event.replaces ?? []).filter((subject) => subject !== event.subject)]
      await this.writeLines(paperID, log, [{ deletedSubjects: subjects, deletedAt: asSwiftDate(new Date().toISOString()) }])
    })
  }
}
