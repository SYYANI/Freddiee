// @vitest-environment jsdom
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AnnotationStore } from '../electron/main/annotations'
import { AssistantService } from '../electron/main/assistant'
import { LearningService, type LearningOrganizerDependencies } from '../electron/main/learning'
import { emptyRecord } from '../electron/main/learningRecords'
import type { SecretStore } from '../electron/main/secrets'
import { defaultSettings, FreddieStore } from '../electron/main/store'
import { WritingStore } from '../electron/main/writings'
import {
  buildContinueReading,
  buildRecentlyAdded,
  canContinueItemTranslation,
  cardHandContains,
  cardHandPlacement,
  classifyHomeInput,
  continueReadFraction,
  continueTranslatedFraction,
  hasUsableTranslationRoute,
  homeHandLimit,
  homeResumeEntryLimit,
  initialPaperSelection,
  resolveLaunchDestination,
  resumeFromSentenceStart,
  resumeSnippetFromBlocks,
  searchHome,
  selectLatestOpenQuestion,
  writingExcerpt
} from '../shared/home'
import { createTranslator } from '../shared/i18n'
import type { LearningEvent, PaperLearningRecord } from '../shared/learning'
import type { Attachment, ImportProgress, LibrarySnapshot, NoteNavigationRequest, Paper, ReadingState, WritingMetadata } from '../shared/types'

let mockSnapshot: LibrarySnapshot
const mockReload = vi.fn(async () => {})

vi.mock('../src/app/context', () => ({
  useApp: () => ({
    snapshot: mockSnapshot,
    reload: mockReload,
    t: createTranslator(mockSnapshot.settings.appLanguage === 'zh-Hans' ? 'zh-Hans' : 'en'),
    language: mockSnapshot.settings.appLanguage === 'zh-Hans' ? 'zh-Hans' : 'en'
  }),
  useT: () => createTranslator(mockSnapshot.settings.appLanguage === 'zh-Hans' ? 'zh-Hans' : 'en'),
  formatDate: (value: string) => value
}))

vi.mock('../src/app/native', () => ({
  popupMenu: vi.fn(async () => null),
  alertError: vi.fn(async () => {}),
  confirmDestructive: vi.fn(async () => false),
  messageBox: vi.fn(async () => 0),
  errorText: (error: unknown) => (error instanceof Error ? error.message : String(error))
}))

vi.mock('../src/readers/PdfView', async () => ({
  PdfView: (await import('react')).forwardRef(() => createElement('div', { className: 'mock-pdf-view' }))
}))
vi.mock('../src/readers/DualPdfView', async () => ({
  DualPdfView: (await import('react')).forwardRef(() => createElement('div', { className: 'mock-dual-pdf-view' }))
}))
vi.mock('../src/readers/HtmlView', async () => ({
  HtmlView: (await import('react')).forwardRef(() => createElement('div', { className: 'mock-html-view' }))
}))

import { AddPaperSheet } from '../src/main-window/AddPaperSheet'
import { HomePane } from '../src/main-window/HomePane'
import { columnWidths } from '../src/main-window/columnWidths'
import { MainWindow } from '../src/main-window/MainWindow'
import { ReadingResumeStore } from '../src/main-window/readingResumeStore'

const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

const makePaper = (id: string, overrides: Partial<Paper> = {}): Paper => ({
  id,
  title: `Paper ${id.slice(0, 4)}`,
  abstract: '',
  authors: ['Ashish Vaswani', 'Noam Shazeer'],
  categories: [],
  tags: [],
  isFavorite: false,
  createdAt: '2026-10-01T00:00:00.000Z',
  modifiedAt: '2026-10-01T00:00:00.000Z',
  ...overrides
})

const makeAttachment = (id: string, paperId: string, overrides: Partial<Attachment> = {}): Attachment => ({
  id,
  paperId,
  kind: 'pdf',
  source: 'localImport',
  filename: 'paper.pdf',
  createdAt: '2026-10-01T00:00:00.000Z',
  ...overrides
})

const makeState = (paperId: string, overrides: Partial<ReadingState> = {}): ReadingState => ({
  paperId,
  readerMode: 'pdf',
  pageIndex: 0,
  scrollRatio: 0,
  zoomScale: 1,
  modifiedAt: '2026-10-02T00:00:00.000Z',
  ...overrides
})

const makeWriting = (id: string, overrides: Partial<WritingMetadata> = {}): WritingMetadata => ({
  id,
  title: `Writing ${id.slice(0, 4)}`,
  createdAt: '2026-10-01T00:00:00.000Z',
  modifiedAt: '2026-10-03T00:00:00.000Z',
  citedPaperIds: [],
  wordCount: 120,
  citations: [],
  ...overrides
})

const paperIds = {
  one: '11111111-1111-4111-8111-111111111111',
  two: '22222222-2222-4222-8222-222222222222',
  three: '33333333-3333-4333-8333-333333333333',
  four: '44444444-4444-4444-8444-444444444444',
  five: '55555555-5555-4555-8555-555555555555'
}

const writingIds = {
  one: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  two: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
}

describe('shared/home pure domain logic', () => {
  it('resolves launch destination and initial paper selection', () => {
    const papers = [makePaper(paperIds.one), makePaper(paperIds.two)]
    expect(resolveLaunchDestination(undefined)).toBe('home')
    expect(resolveLaunchDestination('unknown')).toBe('home')
    expect(resolveLaunchDestination('lastOpenedPaper')).toBe('lastOpenedPaper')

    expect(initialPaperSelection('home', paperIds.two, papers)).toBeUndefined()
    expect(initialPaperSelection(undefined, paperIds.two, papers)).toBeUndefined()
    expect(initialPaperSelection('lastOpenedPaper', paperIds.two, papers)).toBe(paperIds.two)
    expect(initialPaperSelection('lastOpenedPaper', paperIds.three, papers)).toBe(paperIds.one)
    expect(initialPaperSelection('lastOpenedPaper', undefined, [])).toBeUndefined()
  })

  it('classifies omnibar input into empty, arxiv, webPage, and search without misclassifying bare words', () => {
    expect(classifyHomeInput('')).toEqual({ kind: 'empty' })
    expect(classifyHomeInput('   \n  ')).toEqual({ kind: 'empty' })

    expect(classifyHomeInput('2303.08774')).toEqual({
      kind: 'arxiv',
      identifier: { baseId: '2303.08774' },
      queryId: '2303.08774',
      rawInput: '2303.08774'
    })
    expect(classifyHomeInput('  arXiv:2303.08774v2 ')).toEqual({
      kind: 'arxiv',
      identifier: { baseId: '2303.08774', version: 'v2' },
      queryId: '2303.08774v2',
      rawInput: 'arXiv:2303.08774v2'
    })
    expect(classifyHomeInput('cs/0601001')).toEqual({
      kind: 'arxiv',
      identifier: { baseId: 'cs/0601001' },
      queryId: 'cs/0601001',
      rawInput: 'cs/0601001'
    })
    expect(classifyHomeInput('https://arxiv.org/pdf/2303.08774v1.pdf')).toMatchObject({
      kind: 'arxiv',
      queryId: '2303.08774v1'
    })
    expect(classifyHomeInput('https://ar5iv.labs.arxiv.org/html/hep-th/9901001')).toMatchObject({
      kind: 'arxiv',
      queryId: 'hep-th/9901001'
    })
    expect(classifyHomeInput('https://ar5iv.org/abs/2401.08807')).toMatchObject({
      kind: 'arxiv',
      queryId: '2401.08807'
    })

    expect(classifyHomeInput('https://distill.pub/2020/circuits/#intro')).toEqual({
      kind: 'webPage',
      url: 'https://distill.pub/2020/circuits/',
      rawInput: 'https://distill.pub/2020/circuits/#intro'
    })
    expect(classifyHomeInput('http://example.com/article?id=42')).toEqual({
      kind: 'webPage',
      url: 'http://example.com/article?id=42',
      rawInput: 'http://example.com/article?id=42'
    })

    // Bare words, filenames, DOIs, and multi-word queries must remain search queries.
    expect(classifyHomeInput('transformer')).toEqual({ kind: 'search', query: 'transformer' })
    expect(classifyHomeInput('attention.pdf')).toEqual({ kind: 'search', query: 'attention.pdf' })
    expect(classifyHomeInput('example.com/article')).toEqual({ kind: 'search', query: 'example.com/article' })
    expect(classifyHomeInput('10.1145/3290605')).toEqual({ kind: 'search', query: '10.1145/3290605' })
    expect(classifyHomeInput('ftp://example.com/paper.pdf')).toEqual({ kind: 'search', query: 'ftp://example.com/paper.pdf' })
    expect(classifyHomeInput('  sparse attention 2024  ')).toEqual({ kind: 'search', query: 'sparse attention 2024' })
  })

  it('builds Continue Reading ordered by ReadingState.modifiedAt with lastOpenedPaperId fallback and bookmark metadata', () => {
    const papers = [
      makePaper(paperIds.one, { title: 'One', modifiedAt: '2026-10-01T00:00:00.000Z' }),
      makePaper(paperIds.two, { title: 'Two', modifiedAt: '2026-10-05T00:00:00.000Z' }),
      makePaper(paperIds.three, { title: 'Three', modifiedAt: '2026-10-03T00:00:00.000Z' }),
      makePaper(paperIds.four, { title: 'Four', modifiedAt: '2026-10-04T00:00:00.000Z' })
    ]
    const attachments: Attachment[] = [
      makeAttachment('a1', paperIds.one, { kind: 'pdf' }),
      makeAttachment('a1-tr', paperIds.one, { kind: 'translatedPDF', source: 'babeldoc', translatedLastPage: 10 }),
      makeAttachment('a2', paperIds.two, { kind: 'html', source: 'webPage', filename: 'paper.html' }),
      makeAttachment('a3', paperIds.three, { kind: 'pdf' })
    ]
    const states: ReadingState[] = [
      makeState(paperIds.one, { readerMode: 'bilingualPDF', pageIndex: 7, modifiedAt: '2026-10-10T10:00:00.000Z' }),
      makeState(paperIds.two, { readerMode: 'html', pageIndex: 0, modifiedAt: '2026-10-12T10:00:00.000Z' })
    ]

    const items = buildContinueReading({
      papers,
      readingStates: states,
      attachments,
      htmlTranslatedPaperIds: [paperIds.two],
      lastOpenedPaperId: paperIds.three
    })

    expect(items.map((item) => item.paper.id)).toEqual([paperIds.two, paperIds.one, paperIds.three])
    expect(items[0]).toMatchObject({ readerMode: 'html', pageNumber: 1, hasHTMLTranslation: true, hasTranslatedPDF: false })
    expect(items[1]).toMatchObject({ readerMode: 'bilingualPDF', pageIndex: 7, pageNumber: 8, translatedLastPage: 10, hasTranslatedPDF: true })
    expect(items[2]).toMatchObject({ readerMode: 'pdf', pageNumber: 1 })
  })

  it('builds Recently Added ordered by createdAt descending excluding Continue Reading and infers source kinds', () => {
    const papers = [
      makePaper(paperIds.one, { createdAt: '2026-10-05T00:00:00.000Z', arxivId: '2303.08774' }),
      makePaper(paperIds.two, { createdAt: '2026-10-04T00:00:00.000Z', arxivId: '2401.00001' }),
      makePaper(paperIds.three, { createdAt: '2026-10-03T00:00:00.000Z' }),
      makePaper(paperIds.four, { createdAt: '2026-10-02T00:00:00.000Z' }),
      makePaper(paperIds.five, { createdAt: '2026-10-01T00:00:00.000Z' })
    ]
    const attachments: Attachment[] = [
      makeAttachment('w3', paperIds.three, { kind: 'html', source: 'webPage', filename: 'paper.html' }),
      makeAttachment('p4', paperIds.four, { kind: 'pdf', source: 'localImport' })
    ]

    const recent = buildRecentlyAdded({
      papers,
      attachments,
      excludePaperIds: [paperIds.one],
      limit: 3
    })

    expect(recent.map((item) => [item.paper.id, item.sourceKind])).toEqual([
      [paperIds.two, 'arxiv'],
      [paperIds.three, 'webPage'],
      [paperIds.four, 'pdf']
    ])
  })

  it('searches across papers and writings (including cited paper titles) with multi-token matching', () => {
    const papers = [
      makePaper(paperIds.one, {
        title: 'Attention Is All You Need',
        authors: ['Ashish Vaswani'],
        arxivId: '1706.03762',
        tags: ['transformers', 'nlp'],
        modifiedAt: '2026-10-05T00:00:00.000Z'
      }),
      makePaper(paperIds.two, {
        title: 'Saddle Points in Deep Networks',
        authors: ['Yann Dauphin'],
        doi: '10.5555/saddle.2014',
        tags: ['optimization'],
        modifiedAt: '2026-10-04T00:00:00.000Z'
      })
    ]
    const writings = [
      makeWriting(writingIds.one, {
        title: 'Notes on Inductive Biases',
        citedPaperIds: [paperIds.one],
        modifiedAt: '2026-10-06T00:00:00.000Z'
      }),
      makeWriting(writingIds.two, {
        title: 'Unrelated Draft',
        citedPaperIds: [],
        modifiedAt: '2026-10-02T00:00:00.000Z'
      })
    ]

    const transformerSearch = searchHome('vaswani nlp', papers, writings)
    expect(transformerSearch.papers.map((paper) => paper.id)).toEqual([paperIds.one])
    expect(transformerSearch.writings).toEqual([])

    // Writing matches via cited paper title ("Attention") combined with its own title ("Biases").
    const citedSearch = searchHome('attention biases', papers, writings)
    expect(citedSearch.papers).toEqual([])
    expect(citedSearch.writings.map((writing) => writing.id)).toEqual([writingIds.one])

    expect(searchHome('10.5555/saddle', papers, writings).papers.map((paper) => paper.id)).toEqual([paperIds.two])
    expect(searchHome('nonexistent token', papers, writings).isEmpty).toBe(true)
  })

  it('extracts clean 1-line writing excerpts without title headings, code fences, or citation URLs', () => {
    const markdown = [
      '# Attention Draft',
      '',
      '```python',
      'scores = q @ k.T',
      '```',
      '',
      '> Multi-head **attention** aligns [Vaswani et al., 2017](readpaper://paper/11111111-1111-4111-8111-111111111111?p=4 "Scaled Dot-Product") across subspaces.'
    ].join('\n')

    expect(writingExcerpt(markdown)).toBe('Multi-head attention aligns Vaswani et al., 2017 across subspaces.')
    expect(writingExcerpt('# Title Only\n\n')).toBeUndefined()
    expect(writingExcerpt('# Title\n\n' + 'a'.repeat(120), 20)).toBe(`${'a'.repeat(19)}…`)
  })

  it('detects usable translation routes accurately', () => {
    const providers = [{ id: 'p1', isEnabled: true, apiKeyConfigured: true }]
    const models = [{ id: 'm1', providerId: 'p1', isEnabled: true }]
    expect(hasUsableTranslationRoute({ htmlModelId: 'm1', pdfModelId: undefined }, models, providers)).toBe(true)
    expect(hasUsableTranslationRoute({ htmlModelId: undefined, pdfModelId: undefined }, models, providers)).toBe(false)
    expect(hasUsableTranslationRoute({ htmlModelId: 'm1', pdfModelId: undefined }, models, [{ id: 'p1', isEnabled: true, apiKeyConfigured: false }])).toBe(false)
  })

  it('selects the newest unresolved open question without suppressing reader OpenQuestionNotice', async () => {
    const recordA: PaperLearningRecord = {
      ...emptyRecord(paperIds.one),
      items: [
        {
          id: 'i1',
          kind: 'question',
          title: 'Older open question?',
          isResolved: false,
          isResolvedByUser: false,
          evidence: ['e1'],
          createdAt: '2026-10-01T00:00:00Z',
          updatedAt: '2026-10-02T00:00:00Z'
        }
      ]
    }
    const recordB: PaperLearningRecord = {
      ...emptyRecord(paperIds.two),
      items: [
        {
          id: 'i1',
          kind: 'question',
          title: 'Settled question?',
          isResolved: true,
          isResolvedByUser: false,
          evidence: ['e2'],
          createdAt: '2026-10-01T00:00:00Z',
          updatedAt: '2026-10-09T00:00:00Z'
        },
        {
          id: 'i2',
          kind: 'question',
          title: 'Why does negative curvature accelerate escape?',
          isResolved: false,
          isResolvedByUser: false,
          evidence: ['e2'],
          createdAt: '2026-10-01T00:00:00Z',
          updatedAt: '2026-10-08T00:00:00Z'
        }
      ]
    }
    const eventOne: LearningEvent = {
      id: 'e1',
      subject: 's1',
      paperID: paperIds.one.toUpperCase(),
      kind: 'question',
      occurredAt: '2026-10-01T00:00:00Z',
      isBackfilled: false,
      pageIndex: 1,
      quote: 'First quote'
    }
    const eventTwo: LearningEvent = {
      id: 'e2',
      subject: 's2',
      paperID: paperIds.two.toUpperCase(),
      kind: 'question',
      occurredAt: '2026-10-08T00:00:00Z',
      isBackfilled: false,
      pageIndex: 4,
      quote: 'Negative curvature near the saddle.'
    }

    const picked = selectLatestOpenQuestion([
      { paperId: paperIds.one, record: recordA, events: [eventOne] },
      { paperId: paperIds.two, record: recordB, events: [eventTwo] }
    ])
    expect(picked).toMatchObject({
      paperId: paperIds.two,
      itemId: 'i2',
      question: 'Why does negative curvature accelerate escape?',
      pageNumber: 5,
      quote: 'Negative curvature near the saddle.',
      citation: { paperId: paperIds.two, pageIndex: 4 }
    })

    // Verify LearningService.latestOpenQuestion is read-only and never suppresses openQuestions(paperId).
    const root = await mkdtemp(join(tmpdir(), 'freddie-home-learning-'))
    roots.push(root)
    const store = new FreddieStore(root)
    await store.initialize()
    await store.addPaper(makePaper(paperIds.two, { title: 'Saddles' }), [])
    const organizer: LearningOrganizerDependencies = {
      resolveRoute: async () => ({
        providerId: 'p',
        providerName: 'P',
        modelId: 'm',
        modelName: 'model-x',
        baseURL: 'https://example.org',
        apiStyle: 'chat-completions',
        apiKey: 'k'
      }),
      complete: async () => ({
        text: JSON.stringify({
          items: [{ ref: null, kind: 'question', title: 'Why does negative curvature accelerate escape?', resolved: false, evidence: ['e1'] }]
        }),
        sources: []
      }),
      translator: () => (key) => key,
      allowAutomatic: true
    }
    const assistant = new AssistantService(store, {} as SecretStore, () => {}, () => (key) => key)
    const service = new LearningService(store, new AnnotationStore(store), assistant, new WritingStore(store.writingsRoot), () => {}, organizer)
    await service.initialize()
    await service.backfilled
    await service.record([
      { ...eventTwo, id: 'ev1', subject: 'sub1' },
      { ...eventTwo, id: 'ev2', subject: 'sub2', kind: 'highlight' },
      { ...eventTwo, id: 'ev3', subject: 'sub3', kind: 'note', text: 'Check proof' }
    ])
    expect(await service.organize(paperIds.two, 'automatic')).toBe(1)

    const peeked = await service.latestOpenQuestion([paperIds.two])
    expect(peeked?.question).toBe('Why does negative curvature accelerate escape?')
    expect(peeked?.pageNumber).toBe(5)

    // Opening the paper in the reader immediately afterward still offers OpenQuestionNotice!
    const offeredOnOpen = await service.openQuestions(paperIds.two, 10_000)
    expect(offeredOnOpen).toHaveLength(1)
    expect(offeredOnOpen[0].item.title).toBe('Why does negative curvature accelerate escape?')
  })

  it('translates every gentle Home string in English and Simplified Chinese without heavy metaphors', async () => {
    const en = createTranslator('en')
    const zh = createTranslator('zh-Hans')

    const expectedPairs: Array<[string, Array<string | number>, string, string]> = [
      ['Home', [], 'Home', '主页'],
      ['Go to Home', [], 'Go to Home', '前往主页'],
      ['Open at Launch', [], 'Open at Launch', '启动时打开'],
      ['Last Opened Paper', [], 'Last Opened Paper', '上次打开的论文'],
      ['Search papers and writings, or paste a link to add…', [], 'Search papers and writings, or paste a link to add…', '搜索论文与写作稿，或粘贴链接添加…'],
      ['Include HTML', [], 'Include HTML', '同时保存 HTML'],
      ['Save Page', [], 'Save Page', '保存网页'],
      ['When you are ready to translate, connect a model in Settings.', [], 'When you are ready to translate, connect a model in Settings.', '需要对照阅读译文时，可以先在设置里连接一个模型。'],
      ['Set Up Translation…', [], 'Set Up Translation…', '设置翻译…'],
      ['Continue Reading', [], 'Continue Reading', '继续阅读'],
      ['Recently Added', [], 'Recently Added', '最近添加'],
      ['Page %lld', [8], 'Page 8', '读到第 8 页'],
      ['Page %1$lld of %2$lld', [8, 15], 'Page 8 of 15', '第 8 / 15 页'],
      ['%lld pages translated', [10], '10 pages translated', '已译 10 页'],
      ['%lld%% read', [45], '45% read', '已读 45%'],
      ['Fully translated', [], 'Fully translated', '已全部翻译'],
      ['Continue Translation', [], 'Continue Translation', '继续翻译'],
      ['Page %1$lld · %2$@', [8, zh('Bilingual PDF')], 'Page 8 · 双语 PDF', '读到第 8 页 · 双语 PDF'],
      ['Translated through p. %lld', [10], 'Translated through p. 10', '已译前 10 页'],
      ['Bilingual PDF', [], 'Bilingual PDF', '双语 PDF'],
      ['Translated PDF', [], 'Translated PDF', '译文 PDF'],
      ['Bilingual HTML', [], 'Bilingual HTML', '双语 HTML'],
      ['Web page', [], 'Web page', '来自网页'],
      ['From “%1$@” · p. %2$lld', ['Attention', 4], 'From “Attention” · p. 4', '来自《Attention》· 第 4 页'],
      ['From “%@”', ['Attention'], 'From “Attention”', '来自《Attention》'],
      ['%1$lld words · %2$lld citations', [320, 2], '320 words · 2 citations', '320 字 · 引用了 2 篇论文'],
      ['No matching papers or writings', [], 'No matching papers or writings', '没有匹配的论文或写作稿'],
      ['Paste an arXiv link or web address above, drop a PDF anywhere, or start a new writing.', [], 'Paste an arXiv link or web address above, drop a PDF anywhere, or start a new writing.', '在上方粘贴 arXiv 或网页链接、拖入 PDF 文件，或新建一篇写作稿。']
    ]

    for (const [key, args, expectedEn, expectedZh] of expectedPairs) {
      expect(en(key, ...args)).toBe(expectedEn)
      expect(zh(key, ...args)).toBe(expectedZh)
    }

    const forbidden = ['书桌', 'Desk', '学者', '案头', '未竟', '手稿', '待读', '可续翻', '悬而未决']
    const homePaneSource = await readFile(join(process.cwd(), 'src/main-window/HomePane.tsx'), 'utf8')
    const homeDomainSource = await readFile(join(process.cwd(), 'shared/home.ts'), 'utf8')
    for (const word of forbidden) {
      expect(homePaneSource).not.toContain(word)
      expect(homeDomainSource).not.toContain(word)
    }
  })

  it('computes card hand geometry, rotated hit-testing, resume snippets, and openedAt ordering', () => {
    const place = (index: number, isSelected = false, isHovered = false) =>
      cardHandPlacement({
        index,
        count: 5,
        spacing: 40,
        degreesPerCard: 8,
        arc: 7,
        lift: 30,
        hoverLift: 12,
        isSelected,
        isHovered
      })

    expect(place(2).rotationDegrees).toBe(0)
    expect(place(0).rotationDegrees).toBe(-place(4).rotationDegrees)
    expect(place(0).offsetX).toBe(-80)
    expect(place(0).offsetY).toBe(place(4).offsetY)
    expect(place(1).zIndex).toBeLessThan(place(3).zIndex)
    expect(place(1, true).offsetY).toBe(place(1).offsetY - 30)
    expect(place(1, true).zIndex).toBeGreaterThan(place(4, false, true).zIndex)

    const card = { width: 100, height: 140 }
    const hand = { width: 300, height: 200 }
    const anchor = { x: 0.5, y: 1.3 }
    expect(cardHandContains({ offsetX: 40, offsetY: -10 }, { x: 145, y: 25 }, card, hand, 0, anchor)).toBe(true)
    expect(cardHandContains({ offsetX: 40, offsetY: -10 }, { x: 135, y: 25 }, card, hand, 0, anchor)).toBe(false)

    const pivotX = 150
    const pivotY = 30 + 1.3 * 140
    const angle = (15 * Math.PI) / 180
    const dx = 195 - pivotX
    const dy = 35 - pivotY
    const turnedTopRight = {
      x: dx * Math.cos(angle) - dy * Math.sin(angle) + pivotX,
      y: dx * Math.sin(angle) + dy * Math.cos(angle) + pivotY
    }
    expect(turnedTopRight.x).toBeGreaterThan(200)
    expect(cardHandContains({ offsetX: 0, offsetY: 0 }, turnedTopRight, card, hand, 15, anchor)).toBe(true)
    expect(cardHandContains({ offsetX: 0, offsetY: 0 }, { x: 102, y: 33 }, card, hand, 15, anchor)).toBe(false)

    expect(
      resumeSnippetFromBlocks([
        { text: 'on AdamW, where weight decay is decoupled. Next we evaluate scaling behavior across model sizes from 125M to 13B parameters.' }
      ])
    ).toBe('Next we evaluate scaling behavior across model sizes from 125M to 13B parameters.')
    expect(resumeFromSentenceStart('on AdamW alone.')).toBe('…on AdamW alone.')

    const memory = new Map<string, string>()
    const fakeStorage = {
      getItem: (key: string) => memory.get(key) ?? null,
      setItem: (key: string, value: string) => { memory.set(key, value) }
    }
    const store = new ReadingResumeStore(fakeStorage, 'test.resume')
    for (let index = 0; index < homeResumeEntryLimit + 3; index += 1) {
      store.noteFocus(
        {
          paperId: `paper-${index}`,
          attachmentId: 'att',
          pageIndices: [0],
          blocks: [{ id: 'p0-0', text: `Paragraph number ${index} with enough characters to serve as a clean resume passage.` }]
        },
        new Date(index * 1000).toISOString()
      )
    }
    store.flush()
    const reloaded = new ReadingResumeStore(fakeStorage, 'test.resume')
    expect(reloaded.text('paper-0')).toBeUndefined()
    expect(reloaded.text(`paper-${homeResumeEntryLimit + 2}`)).toContain(`Paragraph number ${homeResumeEntryLimit + 2}`)

    const p1 = makePaper(paperIds.one)
    const p2 = makePaper(paperIds.two)
    const items = buildContinueReading({
      papers: [p1, p2],
      readingStates: [
        makeState(p1.id, { pageIndex: 2, modifiedAt: '2026-10-01T00:00:00.000Z' }),
        makeState(p2.id, { readerMode: 'html', scrollRatio: 0.4, modifiedAt: '2026-10-05T00:00:00.000Z' })
      ],
      attachments: [
        makeAttachment('a1', p1.id, { kind: 'pdf' }),
        makeAttachment('a1-tr', p1.id, { kind: 'translatedPDF', source: 'babeldoc', translatedLastPage: 5 }),
        makeAttachment('a2', p2.id, { kind: 'html', source: 'webPage' })
      ],
      htmlTranslatedPaperIds: [p2.id],
      openedAt: { [p1.id]: '2026-10-09T00:00:00.000Z' },
      limit: homeHandLimit
    })
    expect(items.map((item) => item.paper.id)).toEqual([p1.id, p2.id])
    expect(continueReadFraction(items[0], 10)).toBeCloseTo(0.3)
    expect(continueTranslatedFraction(items[0], 10)).toBeCloseTo(0.5)
    expect(canContinueItemTranslation(items[0], 10)).toBe(true)
    expect(canContinueItemTranslation(items[0], 5)).toBe(false)
    expect(continueReadFraction(items[1])).toBeCloseTo(0.4)
    expect(continueTranslatedFraction(items[1])).toBe(1)
  })
})

describe('HomePane and MainWindow integration', () => {
  let root: Root
  let container: HTMLDivElement
  let openCitationListener: ((request: NoteNavigationRequest) => void) | undefined
  let importProgressListener: ((progress: ImportProgress) => void) | undefined

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.stubGlobal('ResizeObserver', class {
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    })
    Element.prototype.scrollIntoView ??= () => {}
    localStorage.clear()
    openCitationListener = undefined
    importProgressListener = undefined
    container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)

    mockSnapshot = {
      papers: [
        makePaper(paperIds.one, { title: 'Attention Is All You Need', arxivId: '1706.03762', createdAt: '2026-10-01T00:00:00.000Z', modifiedAt: '2026-10-10T00:00:00.000Z' }),
        makePaper(paperIds.two, { title: 'Distill Circuits', createdAt: '2026-10-05T00:00:00.000Z', modifiedAt: '2026-10-05T00:00:00.000Z' })
      ],
      attachments: [
        makeAttachment('att-1', paperIds.one, { kind: 'pdf' }),
        makeAttachment('att-1-tr', paperIds.one, { kind: 'translatedPDF', source: 'babeldoc', translatedLastPage: 10 }),
        makeAttachment('att-2', paperIds.two, { kind: 'html', source: 'webPage', filename: 'paper.html' })
      ],
      notes: [],
      folders: [],
      memberships: [],
      itemTypeAssignments: [],
      readingStates: [
        makeState(paperIds.one, { readerMode: 'bilingualPDF', pageIndex: 7, modifiedAt: '2026-10-10T00:00:00.000Z' })
      ],
      providers: [],
      models: [],
      settings: {
        ...defaultSettings(),
        openAtLaunch: 'home',
        inspectorCollapsed: false,
        lastOpenedPaperId: paperIds.one
      },
      writings: [
        makeWriting(writingIds.one, { title: 'Scaling Notes', wordCount: 250, citedPaperIds: [paperIds.one] })
      ],
      htmlTranslatedPaperIds: [],
      platform: 'darwin',
      systemDarkMode: false
    }

    Object.defineProperty(window, 'freddie', {
      configurable: true,
      value: {
        platform: 'darwin',
        backdrop: 'material',
        reducedEffects: false,
        route: { kind: 'main' },
        library: {
          importPaper: vi.fn(async () => null),
          cancelImport: vi.fn(async () => {}),
          onImportProgress: vi.fn((listener: (progress: ImportProgress) => void) => {
            importProgressListener = listener
            return () => { importProgressListener = undefined }
          }),
          onNativeImportEvent: vi.fn(() => () => {}),
          selectPaper: vi.fn(async () => {}),
          saveReadingState: vi.fn(async () => {}),
          pageCount: vi.fn(async () => ({ pageCount: 15, hasText: true })),
          readHTML: vi.fn(async () => '<p>Hello</p>')
        },
        folders: {
          setCollapsed: vi.fn(async () => {}),
          move: vi.fn(async () => {})
        },
        settings: {
          save: vi.fn(async () => {}),
          openSettings: vi.fn(async () => {})
        },
        outline: {
          load: vi.fn(async () => ({ selectedSource: 'pdf', variants: [] })),
          select: vi.fn(async () => ({ selectedSource: 'pdf', variants: [] })),
          organize: vi.fn(async () => ({ selectedSource: 'pdf', variants: [] })),
          cancel: vi.fn(async () => {})
        },
        translation: {
          abstractContent: vi.fn(async () => ({ kind: 'hidden' })),
          cancelAbstractContent: vi.fn(async () => {}),
          onEvent: vi.fn(() => () => {})
        },
        learning: {
          echoes: vi.fn(async () => []),
          collect: vi.fn(async () => {}),
          openQuestions: vi.fn(async () => []),
          latestOpenQuestion: vi.fn(async () => ({
            id: `${paperIds.one}:i1`,
            paperId: paperIds.one,
            itemId: 'i1',
            question: 'How do attention heads specialize across layers?',
            citation: { paperId: paperIds.one, pageIndex: 3 },
            quote: 'Multi-head attention allows the model to jointly attend.',
            pageNumber: 4,
            updatedAt: '2026-10-10T00:00:00Z'
          })),
          onChange: vi.fn(() => () => {})
        },
        assistant: {
          historyAnchors: vi.fn(async () => [])
        },
        writings: {
          create: vi.fn(async () => makeWriting(writingIds.two)),
          select: vi.fn(async () => {}),
          load: vi.fn(async () => '# Scaling Notes\n\n Empirical scaling laws govern compute-optimal training.'),
          save: vi.fn(async () => {}),
          openWindow: vi.fn(async () => {}),
          closeWindow: vi.fn(async () => {}),
          isWindowOpen: vi.fn(async () => false),
          onWindowState: vi.fn(() => () => {}),
          onCommand: vi.fn(() => () => {}),
          sendCommand: vi.fn(async () => {})
        },
        sync: {
          setReaderActivity: vi.fn(),
          setNoteEditing: vi.fn(),
          setWritingDirty: vi.fn(),
          onApplied: vi.fn(() => () => {})
        },
        shell: {
          setWindowTitle: vi.fn(),
          onOpenCitation: vi.fn((listener: (request: NoteNavigationRequest) => void) => {
            openCitationListener = listener
            return () => { openCitationListener = undefined }
          }),
          onMenuAction: vi.fn(() => () => {}),
          assetURL: (paperId: string, attachmentId: string) => `freddie://paper/${paperId}/a/${attachmentId}`,
          paperBaseURL: (paperId: string) => `freddie://paper/${paperId}/`
        }
      }
    })
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    document.body.innerHTML = ''
  })

  it('renders Continue Reading, Recently Added, Writing excerpt, Open Question card, and omnibar intents', async () => {
    const selected: string[] = []
    const continued: string[] = []
    const citations: Array<[string, string | undefined]> = []

    mockSnapshot.readingStates.push(
      makeState(paperIds.two, { readerMode: 'html', scrollRatio: 0.5, modifiedAt: '2026-10-06T00:00:00.000Z' })
    )
    mockSnapshot.papers.push(
      makePaper(paperIds.four, { title: 'Fresh Web Clip', createdAt: '2026-10-08T00:00:00.000Z', modifiedAt: '2026-10-08T00:00:00.000Z' })
    )
    mockSnapshot.attachments.push(
      makeAttachment('att-4', paperIds.four, { kind: 'html', source: 'webPage', filename: 'paper.html' })
    )

    await act(async () => {
      root.render(createElement(HomePane, {
        onSelectPaper: (id) => selected.push(id),
        onContinueTranslation: (id) => continued.push(id),
        onOpenCitation: (destination, _title, quote) => citations.push([destination, quote])
      }))
    })
    await act(async () => { await Promise.resolve() })

    expect(container.textContent).toContain('Continue Reading')
    expect(container.querySelectorAll('.home-hand-card')).toHaveLength(2)
    expect(container.querySelectorAll('.home-page-tick')).toHaveLength(15)
    expect(container.textContent).toContain('Page 8 of 15 · 53% read · 10 pages translated')
    expect(container.textContent).toContain('Continue Translation')
    expect(container.textContent).toContain('Recently Added')
    expect(container.textContent).toContain('Web page')
    expect(container.textContent).toContain('Empirical scaling laws govern compute-optimal training.')
    expect(container.textContent).toContain('250 words · 1 citations')
    expect(container.textContent).toContain('How do attention heads specialize across layers?')
    expect(container.textContent).toContain('From “Attention Is All You Need” · p. 4')
    expect(container.querySelector('.progress-bar')).toBeNull()
    expect(document.activeElement).not.toBe(container.querySelector('.home-omnibar-input'))
    expect(container.querySelector('.home-omnibar-actions .home-omnibar-inline-action')?.textContent).toBe('Choose PDF…')
    expect(container.querySelector('.home-omnibar-actions .button')).toBeNull()
    for (const list of container.querySelectorAll('.home-list')) {
      expect(list.classList.contains('home-surface')).toBe(false)
    }

    // Keyboard navigation on the fanned hand selects the older card on the left, then back to the right.
    const handFan = container.querySelector<HTMLDivElement>('.home-hand-fan')!
    await act(async () => {
      handFan.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }))
    })
    expect(container.querySelector('.home-hand-detail-title')?.textContent).toBe('Distill Circuits')
    expect(container.textContent).toContain('50% read')
    await act(async () => {
      handFan.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))
    })
    expect(container.querySelector('.home-hand-detail-title')?.textContent).toBe('Attention Is All You Need')

    await act(async () => {
      container.querySelector<HTMLButtonElement>('.home-hand-continue-btn')!.click()
    })
    expect(continued).toEqual([paperIds.one])

    // Translation setup belongs to the reader, even for an unconfigured library.
    expect(container.querySelector('.home-setup-notice')).toBeNull()

    // Clicking a writing selects it and opens the Writing Window without opening a paper.
    await act(async () => {
      const writingRow = [...container.querySelectorAll<HTMLButtonElement>('.home-list-row')].find((row) => row.textContent?.includes('Scaling Notes'))!
      writingRow.click()
    })
    expect(window.freddie.writings.select).toHaveBeenCalledWith(writingIds.one)
    expect(window.freddie.writings.openWindow).toHaveBeenCalledTimes(1)
    expect(selected).toEqual([])

    // Clicking the open question card navigates directly to its citation.
    await act(async () => {
      container.querySelector<HTMLElement>('.home-question-card')!.click()
    })
    expect(citations).toEqual([[`readpaper://paper/${paperIds.one.toUpperCase()}?p=4`, 'Multi-head attention allows the model to jointly attend.']])

    // Typing an arXiv ID switches the omnibar to Include HTML + Add Paper and shows deterministic progress.
    const input = container.querySelector<HTMLInputElement>('.home-omnibar-input')!
    const setNativeValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
    await act(async () => {
      setNativeValue.call(input, '2303.08774')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(container.textContent).toContain('Include HTML')
    expect(container.textContent).toContain('Add Paper')

    let resolveImport!: (paper: Paper | null) => void
    vi.mocked(window.freddie.library.importPaper).mockImplementationOnce(() => new Promise((resolve) => { resolveImport = resolve }))
    await act(async () => {
      const addButton = [...container.querySelectorAll<HTMLButtonElement>('.home-omnibar-actions button')].find((button) => button.textContent === 'Add Paper')!
      addButton.click()
    })
    expect(container.querySelector('.home-import-status .progress-bar')).not.toBeNull()
    await act(async () => {
      importProgressListener?.({
        operationId: vi.mocked(window.freddie.library.importPaper).mock.calls[0][0].operationId,
        stepLabel: 'Downloading PDF',
        fraction: 0.6,
        title: '2303.08774'
      })
    })
    expect(container.textContent).toContain('60%')
    await act(async () => {
      resolveImport(makePaper(paperIds.three))
    })
    expect(selected).toEqual([paperIds.three])
  })

  it('keeps at least 520px for reading even after restoring wide side panes', () => {
    expect(columnWidths(1040, 340, 640, true, true)).toEqual({ sidebar: 240, inspector: 280 })
    expect(columnWidths(1040, 260, 640, false, true).inspector).toBe(520)
    expect(columnWidths(1600, 340, 640, true, true)).toEqual({ sidebar: 340, inspector: 640 })
  })

  it('keeps search selection across reading and only submits explicit agent requests', async () => {
    const onAskAgent = vi.fn()
    const onSelectPaper = vi.fn()
    const session = { query: '', index: 0, scroll: 0 }
    const render = () => createElement(HomePane, { session, onSelectPaper, onAskAgent, onOpenCitation: () => {} })
    await act(async () => root.render(render()))
    const field = () => container.querySelector<HTMLInputElement>('.home-omnibar-input')!
    const press = async (key: string, metaKey = false) => act(async () => {
      field().dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key, metaKey }))
    })
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field(), 'attention')
      field().dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(container.textContent).toContain('Cites “Attention Is All You Need”')
    await press('ArrowDown')
    expect(container.querySelector('.home-list-row[aria-selected=true]')?.textContent).toContain('Scaling Notes')
    await act(async () => root.render(null))
    await act(async () => root.render(render()))
    expect(field().value).toBe('attention')
    await press('Enter')
    expect(window.freddie.writings.select).toHaveBeenCalledWith(writingIds.one)
    await press('ArrowUp')
    await press('Enter')
    expect(onSelectPaper).toHaveBeenCalledWith(paperIds.one)
    expect(onAskAgent).not.toHaveBeenCalled()
    await press('Enter', true)
    expect(onAskAgent).toHaveBeenCalledWith('attention', expect.objectContaining({ entryPoint: 'homeOmnibar' }))
    expect(field().value).toBe('')
  })

  it('hides the Inspector for bilingual papers and the library only when switching to bilingual', async () => {
    await act(async () => root.render(createElement(MainWindow)))
    await act(async () => { openCitationListener?.({ id: 'dual', paperId: paperIds.one }) })
    const main = container.querySelector('.main-window')!
    expect(container.querySelector('.mock-dual-pdf-view')).not.toBeNull()
    // Opening a paper that is already bilingual leaves the library open.
    expect(main.classList.contains('sidebar-hidden')).toBe(false)
    expect(main.classList.contains('inspector-hidden')).toBe(true)
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Show Inspector"]')!.click())
    expect(main.classList.contains('inspector-hidden')).toBe(false)
    expect(window.freddie.settings.save).not.toHaveBeenCalled()

    const display = (title: string) => [...container.querySelectorAll<HTMLButtonElement>('[role="radio"]')].find((button) => button.textContent === title)!
    await act(async () => display('Original').click())
    expect(main.classList.contains('sidebar-hidden')).toBe(false)
    await act(async () => display('Bilingual').click())
    expect(main.classList.contains('sidebar-hidden')).toBe(true)
    await act(async () => display('Original').click())
    expect(main.classList.contains('sidebar-hidden')).toBe(false)
    // A library the reader closed stays closed when leaving bilingual.
    await act(async () => display('Bilingual').click())
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Show Sidebar"]')!.click())
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Hide Sidebar"]')!.click())
    await act(async () => display('Original').click())
    expect(main.classList.contains('sidebar-hidden')).toBe(true)
  })

  it('opens on Home by default, hides Inspector without overwriting settings, preserves lastOpenedPaperId, and honors deep links', async () => {
    await act(async () => {
      root.render(createElement(MainWindow))
    })
    await act(async () => { await Promise.resolve() })

    const mainWindow = container.querySelector('.main-window')!
    // On Home: Inspector is visually hidden without saving inspectorCollapsed: true.
    expect(mainWindow.classList.contains('inspector-hidden')).toBe(true)
    expect(window.freddie.settings.save).not.toHaveBeenCalled()
    expect(container.querySelector('.sidebar-home-row.selected')).not.toBeNull()
    expect(container.querySelector('.home-scroll')).not.toBeNull()

    // External deep link (`freddie-general://` -> `shell:open-citation`) bypasses Home and opens the cited paper.
    await act(async () => {
      openCitationListener?.({ id: 'req-1', paperId: paperIds.two })
    })
    expect(window.freddie.library.selectPaper).toHaveBeenCalledWith(paperIds.two)
    expect(mainWindow.classList.contains('inspector-hidden')).toBe(false)

    // Opening a paper never closes the library, even on a narrow window.
    expect(mainWindow.classList.contains('sidebar-hidden')).toBe(false)
    expect(container.querySelector('.setup-notice')).not.toBeNull()
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Focus Reading"]')!.click())
    expect(mainWindow.classList.contains('inspector-hidden')).toBe(true)
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Exit Focus Reading"]')!.click())
    expect(mainWindow.classList.contains('inspector-hidden')).toBe(false)
    const search = container.querySelector<HTMLInputElement>('.library-search input')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(search, 'attention')
      search.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(container.querySelectorAll('.paper-row')).toHaveLength(1)
    expect(container.querySelector('.paper-row')?.getAttribute('title')).toBe('Attention Is All You Need')
    expect(container.querySelector('.mock-html-view')).not.toBeNull()

    // Returning to Home via Shift+Cmd+H hides Inspector again and does NOT overwrite lastOpenedPaperId with undefined.
    vi.mocked(window.freddie.library.selectPaper).mockClear()
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'H', metaKey: true, shiftKey: true, bubbles: true }))
    })
    expect(container.querySelector('.sidebar-home-row.selected')).not.toBeNull()
    expect(mainWindow.classList.contains('inspector-hidden')).toBe(true)
    expect(window.freddie.library.selectPaper).not.toHaveBeenCalled()
    expect(window.freddie.settings.save).not.toHaveBeenCalled()
  })

  it('renders the open-space empty library hero and routes unified AddPaperSheet inputs cleanly', async () => {
    mockSnapshot.papers = []
    mockSnapshot.writings = []
    mockSnapshot.attachments = []
    mockSnapshot.readingStates = []

    await act(async () => {
      root.render(createElement(HomePane, {
        onSelectPaper: () => {},
        onOpenCitation: () => {}
      }))
    })

    const emptySection = container.querySelector('.home-empty-library')!
    expect(emptySection.classList.contains('home-surface')).toBe(false)
    expect(emptySection.classList.contains('empty-state')).toBe(true)
    expect(emptySection.querySelector('h2')?.textContent).toBe('Add Your First Paper')

    // With papers but no writings yet, the Writing column keeps the quiet header action and a single aligned placeholder line.
    mockSnapshot.papers = [makePaper(paperIds.one, { title: 'Fresh Paper' })]
    await act(async () => {
      root.render(createElement(HomePane, {
        onSelectPaper: () => {},
        onOpenCitation: () => {}
      }))
    })
    const emptyWriting = container.querySelector('.home-writing-empty')!
    expect(emptyWriting.classList.contains('home-surface')).toBe(false)
    expect(emptyWriting.textContent).toBe('No Writings Yet')
    const writingSection = emptyWriting.closest('.home-section')!
    expect(writingSection.querySelector('.home-header-action')?.textContent).toContain('New Writing')

    const imported: string[] = []
    await act(async () => {
      root.render(createElement(AddPaperSheet, {
        onClose: () => {},
        onImported: (paper) => imported.push(paper.id)
      }))
    })

    expect(container.querySelector('.import-html-option')).toBeNull()
    const input = container.querySelector<HTMLInputElement>('.add-paper-input')!
    const setNativeValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!

    await act(async () => {
      setNativeValue.call(input, '2303.08774')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(container.querySelector('.import-html-option')).not.toBeNull()
    expect(container.querySelector('.add-paper-actions .button.prominent')?.textContent).toBe('Add Paper')

    await act(async () => {
      setNativeValue.call(input, 'https://distill.pub/2020/circuits')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(container.querySelector('.import-html-option')).toBeNull()
    expect(container.querySelector('.add-paper-actions .button.prominent')?.textContent).toBe('Save Page')

    vi.mocked(window.freddie.library.importPaper).mockResolvedValueOnce(makePaper(paperIds.three))
    await act(async () => {
      container.querySelector<HTMLButtonElement>('.add-paper-actions .button.prominent')!.click()
    })
    expect(window.freddie.library.importPaper).toHaveBeenCalledWith(expect.objectContaining({
      type: 'web',
      url: 'https://distill.pub/2020/circuits'
    }))
    expect(imported).toEqual([paperIds.three])
  })
})
