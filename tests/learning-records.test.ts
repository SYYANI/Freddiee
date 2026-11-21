import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, describe, expect, it } from 'vitest'
import type { LearningEvent, PaperLearningRecord } from '../shared/learning'
import { AnnotationStore } from '../electron/main/annotations'
import { AssistantService } from '../electron/main/assistant'
import { LearningService, openQuestionQuietInterval, type LearningOrganizerDependencies } from '../electron/main/learning'
import {
  applyPatch, conceptRenames, conceptsMentionedIn, conceptStage, editItem, emptyRecord, encodeRecord, knownConceptNames, learningConcepts,
  normalizedName, openQuestions, organizerBatches, organizerMessages, parsePatch, removeItem, restoreItem
} from '../electron/main/learningRecords'
import type { CompletionRequest } from '../electron/main/llm'
import type { SecretStore } from '../electron/main/secrets'
import { FreddieStore } from '../electron/main/store'
import { WritingStore } from '../electron/main/writings'

const paperA = 'AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA'
const paperB = 'BBBBBBBB-BBBB-4BBB-8BBB-BBBBBBBBBBBB'
const date = '2026-10-01T00:00:00Z'
const roots: string[] = []
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))) })

function event(id: string, overrides: Partial<LearningEvent> = {}): LearningEvent {
  return { id, subject: id, paperID: paperA, kind: 'explanation', occurredAt: date, isBackfilled: false, quote: 'saddle point', ...overrides }
}
const aliases = (...pairs: Array<[string, string]>) => new Map(pairs)

describe('applying the organizer patch', () => {
  it('keeps only entries traceable to the given events', () => {
    const record = emptyRecord(paperA)
    const applied = applyPatch(record, [
      { kind: 'concept', title: 'Saddle point', detail: 'A stationary point that is not an extremum.', evidence: ['e1', 'e9'] },
      { kind: 'question', title: 'Untraceable', evidence: ['e7'] },
      { ref: 'i42', title: 'Missing item', evidence: ['e1'] },
      { kind: 'unknown', title: 'Bad kind', evidence: ['e1'] }
    ], aliases(['e1', 'event-1']))
    expect(applied).toBe(1)
    expect(record.items).toEqual([expect.objectContaining({ id: 'i1', kind: 'concept', title: 'Saddle point', evidence: ['event-1'] })])
    expect(record.nextItemNumber).toBe(2)
  })

  it('respects the reader: edited wording, resolutions, removals, renames and merges', () => {
    const record = emptyRecord(paperA)
    applyPatch(record, [
      { kind: 'question', title: 'Why does it escape?', resolved: false, evidence: ['e1'] },
      { kind: 'concept', title: 'Hessian', detail: 'Second derivatives.', evidence: ['e1'] },
      { kind: 'takeaway', title: 'Curvature matters', evidence: ['e1'] }
    ], aliases(['e1', 'one']))
    expect(editItem(record, 'i2', 'Hessian matrix', 'Matrix of second derivatives.')).toBe(true)
    record.items[0].isResolvedByUser = true
    expect(removeItem(record, 'i3')).toBe(true)
    applyPatch(record, [
      { ref: 'i2', title: 'Rewritten', detail: 'Model detail', evidence: ['e1'] },
      { ref: 'i1', resolved: true, evidence: ['e1'] },
      { kind: 'takeaway', title: 'curvature  MATTERS', evidence: ['e1'] },
      { kind: 'concept', title: 'hessian', detail: 'Ignored detail', evidence: ['e2'] },
      { kind: 'concept', title: 'Saddle', evidence: ['e2'] }
    ], aliases(['e1', 'one'], ['e2', 'two']), new Map([['saddle', 'Saddle point']]))
    expect(record.items.find((item) => item.id === 'i2')).toMatchObject({ title: 'Hessian matrix', detail: 'Matrix of second derivatives.', aliases: ['Hessian'], evidence: ['one', 'two'], isEditedByUser: true })
    expect(record.items.find((item) => item.id === 'i1')?.isResolved).toBe(false)
    expect(record.items.some((item) => item.kind === 'takeaway')).toBe(false)
    expect(record.items.find((item) => item.id === 'i4')?.title).toBe('Saddle point')
    expect(restoreItem(record, 'i3')).toBe(true)
    expect(record.removedItems).toBeUndefined()
  })

  it('merges two entries when the reader gives one the other’s name', () => {
    const record = emptyRecord(paperA)
    applyPatch(record, [
      { kind: 'concept', title: 'SGD', evidence: ['e1'] },
      { kind: 'concept', title: 'Stochastic gradient descent', evidence: ['e2'] }
    ], aliases(['e1', 'one'], ['e2', 'two']))
    editItem(record, 'i1', 'Stochastic Gradient Descent')
    expect(record.items).toEqual([expect.objectContaining({ id: 'i1', title: 'Stochastic Gradient Descent', evidence: ['one', 'two'], aliases: ['SGD'] })])
  })

  it('reads JSON wrapped in prose or code fences, and nothing else', () => {
    expect(parsePatch('Here:\n```json\n{"items":[{"ref":null,"kind":"concept","title":"A","evidence":["e1", 3]}]}\n```')).toEqual([
      { ref: undefined, kind: 'concept', title: 'A', detail: undefined, resolved: undefined, evidence: ['e1'] }
    ])
    expect(parsePatch('Sorry, I cannot do that.')).toBeUndefined()
    expect(parsePatch('{"entries": []}')).toBeUndefined()
  })
})

describe('the organizer prompt', () => {
  it('aliases events, splits batches and never sends real event IDs', () => {
    const events = Array.from({ length: 31 }, (_, index) => event(`note/secret-${index}`, { kind: 'note', text: `Note ${index}` }))
    const batches = organizerBatches(events)
    expect(batches.map((batch) => batch.events.length)).toEqual([30, 1])
    expect(batches[1].eventIDsByAlias.get('e1')).toBe('note/secret-30')
    const long = organizerBatches(Array.from({ length: 50 }, (_, index) => event(`x${index}`, { quote: 'word '.repeat(300), text: 'q '.repeat(400), response: 'a '.repeat(400) })))
    expect(long.every((batch) => batch.eventText.length <= 24_000 + 3_000)).toBe(true)
    const record = emptyRecord(paperA)
    applyPatch(record, [{ kind: 'concept', title: 'Hessian', evidence: ['e1'] }, { kind: 'takeaway', title: 'Removed point', evidence: ['e1'] }], aliases(['e1', 'one']))
    editItem(record, 'i1', 'Hessian matrix')
    removeItem(record, 'i2')
    const [system, user] = organizerMessages({ title: 'Paper', abstract: 'Abstract', record, batch: batches[0], languageName: '简体中文', knownConcepts: ['Saddle point'] })
    expect(system.content).toContain('Write titles and details in 简体中文')
    expect(user.content).toContain('[i1] concept (edited by the reader): Hessian matrix')
    expect(user.content).toContain('Removed by the reader:\n- takeaway: Removed point')
    expect(user.content).toContain('Concepts the reader already met in other papers: Saddle point')
    expect(user.content).toContain("[e1] note\npassage: saddle point\nreader's note: Note 0")
    expect(user.content).not.toContain('secret')
  })
})

describe('the concept library', () => {
  const recordWith = (paperID: string, title: string, evidence: string[], overrides = {}): PaperLearningRecord => ({
    ...emptyRecord(paperID),
    items: [{ id: 'i1', kind: 'concept', title, isResolved: false, isResolvedByUser: false, evidence, createdAt: date, updatedAt: date, ...overrides }]
  })

  it('groups concepts across papers, counts lookups and recognizes writing about them', () => {
    const events = new Map([
      ['one', event('one')],
      ['two', event('two', { paperID: paperB, kind: 'question', text: 'What is it?' })],
      ['three', event('three', { kind: 'highlight', quote: 'A saddle  point is unstable.' })],
      ['cite', event('cite', { kind: 'citation', quote: 'A saddle point is unstable.', writingID: 'W' })]
    ])
    const [concept] = learningConcepts([recordWith(paperA, 'Saddle point', ['one', 'three']), recordWith(paperB, 'saddle-point', ['two'], { createdAt: '2026-11-01T00:00:00Z' })], events)
    expect(concept).toMatchObject({ id: 'saddle point', name: 'Saddle point', lookupCount: 2, isWrittenAbout: true })
    expect(conceptStage(concept)).toBe('writtenAbout')
    expect(normalizedName('Ｓａｄｄｌｅ–Pöint')).toBe('saddle point')
  })

  it('matches Latin names as whole words, aliases too, and carries renames', () => {
    const records = [recordWith(paperA, 'RNN', ['one']), recordWith(paperB, 'Stationary point', ['two'], { aliases: ['critical point'] })]
    const concepts = learningConcepts(records, new Map([['one', event('one')], ['two', event('two')]]))
    expect(conceptsMentionedIn('An RNN cell', concepts).map((concept) => concept.name)).toEqual(['RNN'])
    expect(conceptsMentionedIn('learnRNNs', concepts)).toEqual([])
    expect(conceptsMentionedIn('every critical point', concepts).map((concept) => concept.name)).toEqual(['Stationary point'])
    expect(conceptRenames(records).get('critical point')).toBe('Stationary point')
    expect(knownConceptNames(records, paperA)).toEqual(['Stationary point'])
  })

  it('lists open questions with where they were asked', () => {
    const record: PaperLearningRecord = {
      ...emptyRecord(paperA),
      items: [
        { id: 'i1', kind: 'question', title: 'Older', isResolved: false, isResolvedByUser: false, evidence: ['plain', 'anchored'], createdAt: date, updatedAt: date },
        { id: 'i2', kind: 'question', title: 'Settled', isResolved: true, isResolvedByUser: false, evidence: [], createdAt: date, updatedAt: date },
        { id: 'i3', kind: 'question', title: 'Newer', isResolved: false, isResolvedByUser: false, evidence: [], createdAt: date, updatedAt: '2026-11-01T00:00:00Z' }
      ]
    }
    const questions = openQuestions(record, [event('plain', { quote: undefined }), event('anchored', { pageIndex: 3 })])
    expect(questions.map((question) => question.item.title)).toEqual(['Newer', 'Older'])
    expect(questions[1].target?.id).toBe('anchored')
    expect(encodeRecord(record).indexOf('"items"')).toBeLessThan(encodeRecord(record).indexOf('"nextItemNumber"'))
  })
})

describe('organizing in the learning service', () => {
  async function setUp(responses: string[]) {
    const root = await mkdtemp(join(tmpdir(), 'freddie-organizer-'))
    roots.push(root)
    const store = new FreddieStore(root)
    await store.initialize()
    for (const id of [paperA, paperB]) {
      await store.addPaper({ id: id.toLowerCase(), title: `Paper ${id[0]}`, authors: [], categories: [], tags: [], abstract: 'About saddles.', isFavorite: false, createdAt: date, modifiedAt: date }, [])
    }
    const requests: CompletionRequest[] = []
    const organizer: LearningOrganizerDependencies = {
      resolveRoute: async () => ({ providerId: 'p', providerName: 'P', modelId: 'm', modelName: 'model-x', baseURL: 'https://example.org', apiStyle: 'chat-completions', apiKey: 'k' }),
      complete: async (request) => { requests.push(request); return { text: responses.shift() ?? 'not json', sources: [] } },
      translator: () => (key) => key,
      allowAutomatic: true
    }
    const assistant = new AssistantService(store, {} as SecretStore, () => {}, () => (key) => key)
    const service = new LearningService(store, new AnnotationStore(store), assistant, new WritingStore(store.writingsRoot), () => {}, organizer)
    await service.initialize()
    await service.backfilled
    return { root, store, service, requests }
  }

  const events = [
    event('a', { kind: 'explanation', quote: 'saddle point', response: 'A point where the gradient vanishes.', pageIndex: 2 }),
    event('b', { kind: 'question', quote: 'saddle point', text: 'Why is it unstable?', response: 'Negative curvature.', occurredAt: '2026-10-02T00:00:00Z', pageIndex: 2 }),
    event('c', { kind: 'highlight', quote: 'Escaping saddles needs noise.', occurredAt: '2026-10-03T00:00:00Z', pageIndex: 3 })
  ]

  it('organizes after three new events and feeds echoes, recall, the assistant and open questions', async () => {
    const { root, service, requests } = await setUp([
      'not json',
      JSON.stringify({ items: [
        { ref: null, kind: 'concept', title: 'Saddle point', detail: 'Where the gradient vanishes without an extremum.', evidence: ['e1', 'e2'] },
        { ref: null, kind: 'question', title: 'Why is a saddle point unstable?', resolved: false, evidence: ['e2'] }
      ] })
    ])
    await service.record(events.slice(0, 2))
    expect(await service.organize(paperA, 'automatic')).toBe(0)
    await service.record(events.slice(2))
    expect(await service.organize(paperA, 'automatic')).toBe(2)
    expect(requests).toHaveLength(2)
    expect(requests[0].model).toBe('model-x')
    const saved = JSON.parse(await readFile(join(root, 'Learning', 'papers', `${paperA}.json`), 'utf8')) as PaperLearningRecord
    expect(saved).toMatchObject({ modelName: 'model-x', processedEventIDs: ['a', 'b', 'c'], nextItemNumber: 3 })
    expect(await service.organize(paperA, 'automatic')).toBe(0)

    const reading = { paperId: paperB.toLowerCase(), attachmentId: 'CCCCCCCC-CCCC-4CCC-8CCC-CCCCCCCCCCCC', pageIndices: [0], blocks: [{ id: 'p0-0', text: 'Each saddle point slows training.' }] }
    expect(await service.echoes(reading)).toEqual(expect.arrayContaining([expect.objectContaining({ conceptName: 'Saddle point', blockId: 'p0-0' })]))
    const recall = await service.recall('the saddle point')
    expect(recall.concepts).toEqual([expect.objectContaining({ name: 'Saddle point', lookupCount: 2 })])
    expect(Object.keys(recall.events).sort()).toEqual(['a', 'b'])
    expect(await service.recall('x'.repeat(241))).toEqual({ concepts: [], events: {} })
    const [source] = await service.assistantSources('What is a saddle point?', (key, ...args) => key.replace('%@', String(args[0])))
    expect(source).toMatchObject({ id: 'learning-saddle point', kind: 'userNote', title: 'Learning record: Saddle point' })
    expect(source.excerpt).toContain('Paper A')

    expect((await service.openQuestions(paperA, 1_000)).map((question) => question.item.title)).toEqual(['Why is a saddle point unstable?'])
    expect(await service.openQuestions(paperA, 2_000)).toEqual([])
    expect(await service.openQuestions(paperA, 2_000 + openQuestionQuietInterval)).toHaveLength(1)

    await service.renameConcept('saddle point', 'Stationary point')
    expect((await service.recall('every saddle point')).concepts).toEqual([expect.objectContaining({ name: 'Stationary point', aliases: ['saddle point'] })])
  })

  it('does not retry the same events automatically after a failure, but a manual run does', async () => {
    const { service, requests } = await setUp(['nope', 'still nope'])
    await service.record(events)
    expect(await service.organize(paperA, 'automatic')).toBe(0)
    expect(service.failures.get(paperA)).toBe("The model's answer could not be read as a learning record.")
    expect(requests).toHaveLength(2)
    expect(await service.organize(paperA, 'automatic')).toBe(0)
    expect(requests).toHaveLength(2)
    await service.organize(paperA, 'manual')
    expect(requests).toHaveLength(4)
  })

  it('stays off when automatic organizing is turned off', async () => {
    const { store, service, requests } = await setUp([])
    await store.saveSettings({ learningAutoOrganize: false })
    await service.record(events)
    expect(await service.organize(paperA, 'automatic')).toBe(0)
    expect(requests).toHaveLength(0)
  })
})
