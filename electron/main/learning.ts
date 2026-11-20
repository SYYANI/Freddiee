import { createHash } from 'node:crypto'
import { readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import type { LearningConcept, LearningEcho, LearningEvent, LearningQuery } from '../../shared/learning'
import type { AssistantConversation, Note, PdfAnnotationRecord, WritingMetadata } from '../../shared/types'
import { atomicWriteFile } from './files'
import { conceptKey, echoTerms, LearningEchoIndex, mentionsConcept } from './learningEchoes'
import type { AnnotationStore } from './annotations'
import type { AssistantService } from './assistant'
import type { FreddieStore } from './store'
import type { WritingStore } from './writings'

type Deletion = { deletedSubjects: string[]; deletedAt: string }
type EventLine = LearningEvent | Deletion
type EventAnchor = Pick<LearningEvent, 'attachmentID' | 'htmlSelector' | 'pageIndex'>
type Log = { lines: EventLine[]; contents: string; known: Set<string> }
type ConceptName = { name: string; aliases: string[] }

const uuid = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i
const kinds = new Set(['highlight', 'note', 'translation', 'explanation', 'question', 'citation'])
const quoteText = (value?: string): string | undefined => value?.replace(/\s+/g, ' ').trim() || undefined
const asSwiftDate = (value: string): string => value.replace(/\.\d+Z$/, 'Z')
const digest = (...parts: Array<string | undefined>): string => createHash('sha256').update(parts.join('\x1f')).digest('hex').slice(0, 16)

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

const cjk = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u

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
        return joined + (joined && text && !joined.endsWith('-') && !cjk.test(joined.slice(-1) + text[0]) ? ' ' : '') + text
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

export function latestLearningEvents(lines: EventLine[]): LearningEvent[] {
  const latest = new Map<string, LearningEvent>()
  for (const line of lines) {
    if ('deletedSubjects' in line) {
      line.deletedSubjects.forEach((subject) => latest.delete(subject))
    } else {
      latest.set(line.subject, line.kind === 'translation' || line.kind === 'explanation' ? { ...line, text: undefined } : line)
    }
  }
  const replaced = new Set([...latest.values()].flatMap((event) => (event.replaces ?? []).filter((subject) => subject !== event.subject)))
  return [...latest.values()].filter((event) => !replaced.has(event.subject))
}

function parseLog(contents: string, paperID: string): Log {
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
  return { lines, contents, known }
}

async function readOptional(path: string, fallback: string): Promise<string> {
  try { return await readFile(path, 'utf8') }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return fallback
    throw error
  }
}

export class LearningService {
  private readonly root: string
  private queue: Promise<unknown> = Promise.resolve()
  private readonly logs = new Map<string, Log>()
  private conceptNames: ConceptName[] = []
  private dismissals = new Map<string, Set<string>>()
  private index?: LearningEchoIndex
  private concepts: LearningConcept[] = []
  private initialized = false
  private ready?: Promise<void>

  constructor(private readonly store: FreddieStore, private readonly annotations: AnnotationStore,
    private readonly assistant: AssistantService, private readonly writings: WritingStore, private readonly onChange: () => void) {
    this.root = join(store.root, 'Learning')
  }

  private serialize<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.queue.then(operation)
    this.queue = next.catch(() => {})
    return next
  }

  initialize(): Promise<void> {
    if (this.initialized) return Promise.resolve()
    return this.ready ??= this.serialize(async () => {
      const dir = join(this.root, 'events')
      const files = await readdir(dir).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return []
        throw error
      })
      for (const file of files) {
        if (!file.endsWith('.jsonl') || !uuid.test(file.slice(0, -6))) continue
        const paperID = file.slice(0, -6).toUpperCase()
        this.logs.set(paperID, parseLog(await readFile(join(dir, file), 'utf8'), paperID))
      }
      const dismissalFile = JSON.parse(await readOptional(join(this.root, 'echo-dismissals.json'), '{}')) as { dismissed?: Record<string, string[]> }
      this.dismissals = new Map(Object.entries(dismissalFile.dismissed ?? {}).filter(([, values]) => Array.isArray(values)).map(([key, values]) => [key, new Set(values)]))
      this.conceptNames = JSON.parse(await readOptional(join(this.root, 'concept-names.json'), '[]')) as ConceptName[]
      for (const paper of this.store.database.papers) await this.collectPaper(paper.id)
      await this.appendEvents((await this.writings.loadAll()).flatMap(writingEvents))
      this.initialized = true
    }).finally(() => { this.ready = undefined })
  }

  private logPath(paperID: string): string { return join(this.root, 'events', `${paperID}.jsonl`) }

  private async appendEvents(events: LearningEvent[]): Promise<void> {
    const grouped = new Map<string, LearningEvent[]>()
    for (const event of events) {
      const existing = grouped.get(event.paperID)
      if (existing) existing.push(event)
      else grouped.set(event.paperID, [event])
    }
    for (const [paperID, records] of grouped) {
      const log = this.logs.get(paperID) ?? parseLog('', paperID)
      const known = new Set(log.known)
      const additions = records.filter((event) => !known.has(event.id) && known.add(event.id)).map((event) => ({ ...event, isBackfilled: !log.contents }))
      if (!additions.length) continue
      await this.writeLines(paperID, log, additions, known)
    }
  }

  private async writeLines(paperID: string, log: Log, lines: EventLine[], known = log.known): Promise<void> {
    const original = log.contents && !log.contents.endsWith('\n') ? log.contents + '\n' : log.contents
    const contents = original + lines.map((line) => JSON.stringify(line)).join('\n') + '\n'
    await atomicWriteFile(this.logPath(paperID), contents)
    this.logs.set(paperID, { lines: [...log.lines, ...lines], contents, known })
    this.index = undefined
    if (this.initialized) this.onChange()
  }

  private async collectPaper(paperId: string): Promise<void> {
    if (!this.store.database.papers.some((paper) => paper.id === paperId)) return
    const notes = this.store.notes(paperId).flatMap((note) => noteEvent(note) ?? [])
    const conversations = (await this.assistant.readConversations(paperId)).flatMap((conversation) => conversationEvents(paperId, conversation))
    const annotations: LearningEvent[] = []
    for (const attachment of this.store.attachments(paperId).filter((item) => item.kind !== 'html')) {
      annotations.push(...annotationEvents(paperId, attachment.id, await this.annotations.list(paperId, attachment.id)))
    }
    await this.appendEvents([...notes, ...conversations, ...annotations])
  }

  async record(events: LearningEvent[]): Promise<void> {
    if (!events.length) return
    await this.initialize()
    await this.serialize(() => this.appendEvents(events))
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

  private ensureIndex(): LearningEchoIndex {
    if (this.index) return this.index
    const events = [...this.logs.values()].flatMap((log) => latestLearningEvents(log.lines))
    const names = new Map(this.conceptNames.flatMap((entry) => [entry.name, ...entry.aliases].map((name) => [conceptKey(name), entry] as const)))
    const grouped = new Map<string, LearningConcept>()
    for (const event of events) {
      // Short explain/ask selections are evidence of a looked-up term.
      if (event.kind !== 'explanation' && event.kind !== 'question') continue
      const name = event.quote
      if (!name || name.length > 60 || /[.!?。！？\n]/u.test(name) || name.split(/\s+/).length > 6 || !echoTerms(name).size) continue
      const named = names.get(conceptKey(name)) ?? { name, aliases: [] }
      const key = conceptKey(named.name)
      const existing = grouped.get(key)
      if (existing) existing.events.push(event)
      else grouped.set(key, { ...named, events: [event] })
    }
    this.concepts = [...grouped.values()]
    return this.index = new LearningEchoIndex(events, this.concepts)
  }

  async echoes(query: LearningQuery): Promise<LearningEcho[]> {
    await this.initialize()
    const context = 'paperId' in query ? `paper/${query.paperId.toUpperCase()}` : `writing/${query.writingId.toUpperCase()}`
    return this.ensureIndex().match(query, this.dismissals.get(context) ?? new Set())
  }

  async recall(quote: string): Promise<LearningConcept[]> {
    if (!quote.trim() || quote.length > 240) return []
    await this.initialize()
    this.ensureIndex()
    return this.concepts.filter((concept) => mentionsConcept(quote, concept)).slice(0, 5)
      .map((concept) => ({ ...concept, events: concept.events.slice(-3).reverse() }))
  }

  async rename(name: string, target: string): Promise<void> {
    await this.initialize()
    await this.serialize(async () => {
      this.ensureIndex()
      const source = this.concepts.find((entry) => conceptKey(entry.name) === conceptKey(name))
      const destination = this.concepts.find((entry) => [entry.name, ...entry.aliases].some((alias) => conceptKey(alias) === conceptKey(target)))
      if (!source || !conceptKey(target)) return
      const renamed = destination && destination !== source ? destination.name : target
      const aliases = [...new Set([source.name, ...source.aliases, ...(destination?.aliases ?? [])])].filter((alias) => conceptKey(alias) !== conceptKey(renamed))
      const removed = [source.name, destination?.name].map((value) => conceptKey(value ?? ''))
      const names = [...this.conceptNames.filter((entry) => !removed.includes(conceptKey(entry.name))), { name: renamed, aliases }]
      await atomicWriteFile(join(this.root, 'concept-names.json'), JSON.stringify(names) + '\n')
      this.conceptNames = names
      this.index = undefined
      this.onChange()
    })
  }

  async dismiss(context: string, paperId: string, id: string): Promise<void> {
    await this.initialize()
    await this.serialize(async () => {
      const event = latestLearningEvents(this.logs.get(paperId.toUpperCase())?.lines ?? []).find((item) => item.id === id)
      if (!event) return
      const dismissed = new Map(this.dismissals).set(context, new Set([...(this.dismissals.get(context) ?? []), event.subject]))
      const stored = Object.fromEntries([...dismissed].map(([key, subjects]) => [key, [...subjects]]))
      await atomicWriteFile(join(this.root, 'echo-dismissals.json'), JSON.stringify({ version: 1, dismissed: stored }) + '\n')
      this.dismissals = dismissed
      this.onChange()
    })
  }

  async forget(paperId: string, id: string): Promise<void> {
    await this.initialize()
    await this.serialize(async () => {
      const paperID = paperId.toUpperCase()
      const log = this.logs.get(paperID)
      if (!log) return
      const event = latestLearningEvents(log.lines).find((item) => item.id === id)
      if (!event) return
      await this.writeLines(paperID, log, [{ deletedSubjects: [event.subject, ...(event.replaces ?? [])], deletedAt: asSwiftDate(new Date().toISOString()) }])
    })
  }
}
