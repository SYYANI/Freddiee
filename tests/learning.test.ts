import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, expect, it } from 'vitest'
import type { LearningEvent, LearningQuery } from '../shared/learning'
import type { AssistantConversation, PdfAnnotationRecord } from '../shared/types'
import { citationRecords } from '../shared/writing'
import { AnnotationStore } from '../electron/main/annotations'
import { assistantMessages, AssistantService } from '../electron/main/assistant'
import { annotationEvents, conversationEvents, LearningService, noteEvent } from '../electron/main/learning'
import { echoTerms, LearningEchoIndex } from '../electron/main/learningEchoes'
import type { SecretStore } from '../electron/main/secrets'
import { FreddieStore, migrateDatabase } from '../electron/main/store'
import { WritingStore } from '../electron/main/writings'
import { writingEchoFocus } from '../src/writing/writingEchoFocus'

const ids = {
  past: '11111111-1111-4111-8111-111111111111',
  current: '22222222-2222-4222-8222-222222222222',
  attachment: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  writing: '33333333-3333-4333-8333-333333333333'
}
const date = '2026-10-01T00:00:00Z'
const roots: string[] = []
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))) })

function event(quote: string, overrides: Partial<LearningEvent> = {}): LearningEvent {
  return { id: 'e', subject: 'e', paperID: ids.past, kind: 'highlight', occurredAt: date, isBackfilled: false, quote, ...overrides }
}
const passage = 'Curvature near a saddle determines how gradient trajectories escape the basin.'
const blocks = [
  { id: 'unrelated', text: 'The method trains models on a range of datasets and tasks.' },
  { id: 'related', text: 'Gradient trajectories near a saddle escape the basin when the curvature is negative.' }
]
const reading: LearningQuery = { paperId: ids.current, attachmentId: ids.attachment, pageIndices: [0], blocks }

it('matches distinctive words in the right paragraph and suppresses copies, generic terms and the current page', async () => {
  const note = event(passage, { id: 'note', subject: 'note', kind: 'note', text: '复习这个推导。' })
  const index = new LearningEchoIndex([
    event(passage), note, event('Language models are trained on diverse datasets.', { id: 'generic', subject: 'generic' }),
    event('Gradient trajectories escape a saddle in opposing directions.', { id: 'same-page', subject: 'same-page', paperID: ids.current, pageIndex: 0 })
  ])
  expect(await index.match(reading, new Set())).toEqual([expect.objectContaining({ event: note, blockId: 'related' })])
  expect(await index.match({ ...reading, blocks: [{ id: 'copy', text: passage }] }, new Set(['same-page']))).toEqual([])
  expect(await index.match({ ...reading, blocks: [{ id: 'phrase', text: 'Gradient trajectories describe a simulation.' }] }, new Set())).toEqual([])
  expect([...echoTerms('梯度下降可以降低损失函数')].length).toBeGreaterThanOrEqual(2)
})

it('keeps an existing citation out of writing echoes and preserves the full quoted block', async () => {
  const own = event(passage, { id: 'own', subject: 'own', kind: 'citation', writingID: ids.writing })
  expect(await new LearningEchoIndex([own]).match({ writingId: ids.writing, paragraph: blocks[1].text, fullText: blocks[1].text }, new Set())).toEqual([])
  // A passage the writing already has anywhere, quoted or not, is not news.
  expect(await new LearningEchoIndex([event(passage)]).match({ writingId: ids.writing, paragraph: blocks[1].text, fullText: `${blocks[1].text}\n\nAs noted, ${passage}` }, new Set())).toEqual([])
  expect(await new LearningEchoIndex([event(passage)]).match({ writingId: ids.writing, paragraph: blocks[1].text, fullText: blocks[1].text }, new Set())).toHaveLength(1)
  const markdown = `> ${passage}\n>\n> — [Example](readpaper://paper/${ids.past}?p=2 "${passage.slice(0, 40)}")`
  expect(citationRecords(markdown)).toEqual([{ paperId: ids.past, pageIndex: 1, quotePrefix: passage.slice(0, 40).trim(), passage }])
  expect(citationRecords(`\`\`\`\n${markdown}\n\`\`\``)).toEqual([])
  const writing = 'Curvature changes gradient trajectories.\n\n[A note](https://example.org) and the saddle.'
  // Native `WritingEchoFocus`: the line at the caret, with the line before it when short.
  expect(writingEchoFocus(writing, writing.length)).toBe('\n[A note] and the saddle.')
  const heading = '# Saddle points\nGradient flow slows near a saddle.\n'
  expect(writingEchoFocus(heading, heading.indexOf('slows'))).toBe(heading)
  const long = `${'A long first paragraph about curvature and saddles. '.repeat(2)}\nNext.`
  expect(writingEchoFocus(long, 3)).toBe(long.slice(0, long.indexOf('\n') + 1))
})

it('combines line records and hides app instructions in the learning log', () => {
  const mark = (suffix: string, quote: string, y: number): PdfAnnotationRecord => ({
    id: `00000000-0000-4000-8000-00000000000${suffix}`, pageIndex: 4, kind: 'highlight',
    bounds: { x: 16, y, width: 120, height: 11 }, color: { red: 1, blue: 0, green: 1, alpha: 1 }, lineWidth: 1,
    quote, quadrilateralPoints: [], inkPaths: [], createdAt: date, modifiedAt: date
  })
  const lineOne = mark('1', 'Gradient trajectories', 600)
  const lineTwo = mark('2', 'escape the basin.', 586)
  const [combined] = annotationEvents(ids.past, ids.attachment, [lineTwo, lineOne])
  expect(annotationEvents(ids.past, ids.attachment, [lineOne, lineTwo])).toEqual([combined])
  expect(combined).toMatchObject({ pageIndex: 4, quote: 'Gradient trajectories escape the basin.', replaces: [expect.stringContaining('annotation/')] })
  const conversation: AssistantConversation = {
    action: 'explain', selectionIdentity: 's', selection: { quote: 'Curvature', pageIndex: 4 }, modifiedAt: date,
    turns: [{ question: 'Explain the selected text.', answer: 'Explanation', sources: [] }, { question: 'Why?', answer: 'Reason', sources: [] }]
  }
  expect(conversationEvents(ids.past, conversation)).toEqual([
    expect.objectContaining({ kind: 'explanation', text: undefined, response: 'Explanation' }),
    expect.objectContaining({ kind: 'question', text: 'Why?' })
  ])
})

it('remembers dismissals by context and logs deletions without resurrecting collected revisions', async () => {
  const root = await mkdtemp(join(tmpdir(), 'freddie-learning-'))
  roots.push(root)
  const store = new FreddieStore(root)
  await store.initialize()
  for (const id of [ids.past, ids.current]) {
    await store.addPaper({ id, title: id, authors: [], categories: [], tags: [], abstract: '', isFavorite: false, createdAt: date, modifiedAt: date }, [])
  }
  const assistant = new AssistantService(store, {} as SecretStore, () => {}, () => (message) => message)
  const create = () => new LearningService(store, new AnnotationStore(store), assistant, new WritingStore(store.writingsRoot), () => {})
  const note = await store.createNote(ids.past, { quote: passage, pageIndex: 0 }, 'Read this again.')
  const initial = create()
  await initial.initialize()
  await initial.backfilled
  const [echo] = await initial.echoes(reading)
  expect(echo.event.isBackfilled).toBe(true)
  await initial.dismiss(`paper/${ids.current}`, ids.past, echo.event.id)
  const reopened = create()
  expect(await reopened.echoes(reading)).toEqual([])
  const writing: LearningQuery = { writingId: ids.writing, paragraph: blocks[1].text, fullText: blocks[1].text }
  expect(await reopened.echoes(writing)).toHaveLength(1)
  await reopened.forget(ids.past, echo.event.id)
  await reopened.record([noteEvent(note)!])
  expect(await create().echoes(writing)).toEqual([])
  await store.updateNote(note.id, 'Revised notes about curvature.')
  await create().record([noteEvent(store.database.notes.find((item) => item.id === note.id)!)!])
  const [updated] = await create().echoes(writing)
  expect(updated.event.text).toBe('Revised notes about curvature.')
  const log = await readFile(join(root, 'Learning', 'events', `${ids.past.toUpperCase()}.jsonl`), 'utf8')
  expect(log.trim().split('\n').map((line) => JSON.parse(line))).toEqual([
    expect.objectContaining({ id: echo.event.id }),
    expect.objectContaining({ deletedSubjects: [echo.event.subject] }),
    expect.objectContaining({ id: updated.event.id })
  ])
})

it('collects a paper without a log once, creating an empty log so later events are observed', async () => {
  const root = await mkdtemp(join(tmpdir(), 'freddie-backfill-'))
  roots.push(root)
  const store = new FreddieStore(root)
  await store.initialize()
  await store.addPaper({ id: ids.current, title: 'Empty', authors: [], categories: [], tags: [], abstract: '', isFavorite: false, createdAt: date, modifiedAt: date }, [])
  const assistant = new AssistantService(store, {} as SecretStore, () => {}, () => (message) => message)
  const service = new LearningService(store, new AnnotationStore(store), assistant, new WritingStore(store.writingsRoot), () => {})
  await service.initialize()
  await service.backfilled
  const path = join(root, 'Learning', 'events', `${ids.current.toUpperCase()}.jsonl`)
  expect(await readFile(path, 'utf8')).toBe('')
  const note = await store.createNote(ids.current, { quote: passage, pageIndex: 0 }, 'A new note.')
  await service.record([noteEvent(note)!])
  expect(JSON.parse((await readFile(path, 'utf8')).trim())).toMatchObject({ isBackfilled: false, kind: 'note' })
})

it('migrates selection actions off and builds a distinct quick gloss prompt', () => {
  expect(migrateDatabase({ schemaVersion: 8, settings: { assistantWebSearch: true } }).database.settings)
    .toMatchObject({ selectionAutoAction: 'off', assistantWebSearch: true, learningAutoOrganize: true })
  expect(migrateDatabase({ schemaVersion: 9, settings: { selectionAutoAction: 'gloss' } }).database.settings)
    .toMatchObject({ selectionAutoAction: 'gloss', learningAutoOrganize: true })
  const [system, input] = assistantMessages({
    paperId: ids.current, requestId: ids.writing, action: 'explain', selectionMode: 'gloss',
    selection: { quote: passage }, conversation: []
  }, 'Paper', 'Simplified Chinese', '', '', [], false)
  expect(system.content).toContain('In plain words')
  expect(system.content).toContain('at most four sentences')
  expect(system.content).toContain('one concrete example or analogy')
  expect(input.content).toContain(passage)
})
