// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { LearningEcho, LearningEvent } from '../shared/learning'
import { conceptMarkdown, quoteCitationMarkdown } from '../shared/writing'
import { EchoFan, EchoesPane, handSpacing } from '../src/learning/Echoes'
import { entryDestination, markdownPreview, previewLines, relativeTime } from '../src/learning/preview'
import { valueStore } from '../src/learning/stores'
import { bubbleFrame, nearbySelectionContext, quickTranslationEligible } from '../src/overlays/quickTranslation'
import { echoMarkLeft } from '../src/readers/pdfReadingFocus'
import { pdfSelectedLines } from '../src/readers/pdfSelection'
import { insertCitationText } from '../src/writing/writingBus'

const paperID = 'AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA'
const snapshot = { papers: [{ id: paperID.toLowerCase(), title: 'Saddles', authors: ['Ada Lovelace'], publishedAt: '2020-01-01T00:00:00Z' }] }
vi.mock('../src/app/context', () => {
  const t = (key: string, ...args: unknown[]) => args.length ? `${key}:${args.join(',')}` : key
  return { useApp: () => ({ snapshot, t, language: 'en' }), useLanguage: () => ({ t, language: 'en' }), formatDate: (value: string) => value }
})
vi.mock('../src/app/native', () => ({ popupMenu: vi.fn(async () => null), alertError: vi.fn(), errorText: String }))

function event(id: string, overrides: Partial<LearningEvent> = {}): LearningEvent {
  return { id, subject: id, paperID, kind: 'note', occurredAt: '2026-10-01T00:00:00Z', isBackfilled: false, quote: `Quote ${id}`, text: `Words ${id}`, pageIndex: 1, ...overrides }
}
const echo = (id: string, overrides: Partial<LearningEvent> = {}): LearningEcho => ({ event: event(id, overrides), score: 0.5, sharedTerms: ['saddle', 'curvature'] })

describe('quick translation', () => {
  it('only translates selections not already in the target language', () => {
    expect(quickTranslationEligible({ quote: 'Gradient descent finds a minimum of the loss.' }, 'zh-CN')).toBe(true)
    expect(quickTranslationEligible({ quote: '梯度下降可以找到损失函数的最小值。' }, 'zh-CN')).toBe(false)
    expect(quickTranslationEligible({ quote: 'The model is trained on the data and then it is evaluated.' }, 'EN')).toBe(false)
    expect(quickTranslationEligible({ quote: 'a' }, 'zh-CN')).toBe(false)
    expect(quickTranslationEligible({ quote: 'x'.repeat(2_001) }, 'zh-CN')).toBe(false)
    expect(quickTranslationEligible({ quote: 'Some text', translated: true }, 'zh-CN')).toBe(false)
  })

  it('keeps about 500 characters around the selection', () => {
    const context = `${'a'.repeat(900)} the selected passage ${'b'.repeat(900)}`
    const nearby = nearbySelectionContext('the selected passage', context)!
    expect(nearby).toContain('the selected passage')
    expect(nearby.length).toBeLessThanOrEqual(500 * 2 + 'the selected passage'.length)
  })

  it('places the bubble as native Freddie does', () => {
    const container = { width: 800, height: 600 }
    const measure = (maximumWidth: number, maximumHeight?: number) => ({ width: Math.min(120, maximumWidth), height: Math.min(40, maximumHeight ?? 40) })
    // A word: the bubble shrinks to its text and centres under the selection.
    expect(bubbleFrame({ x: 300, y: 100, width: 200, height: 20 }, container, measure)).toEqual({ x: 340, y: 126, width: 120, height: 40 })
    // No room below: above.
    expect(bubbleFrame({ x: 300, y: 520, width: 200, height: 20 }, container, measure)).toEqual({ x: 340, y: 474, width: 120, height: 40 })
    // Wider than the selection: from its leading edge, never outside the container.
    expect(bubbleFrame({ x: 760, y: 100, width: 20, height: 20 }, container, measure).x).toBe(800 - 12 - 120)
    // A paragraph gets a bubble as wide as itself, up to 560.
    const wide = bubbleFrame({ x: 20, y: 100, width: 700, height: 60 }, container, (maximumWidth) => ({ width: maximumWidth, height: 80 }))
    expect(wide.width).toBe(560)
  })
})

describe('writing', () => {
  it('writes a concept as its name and the passage it came from', () => {
    const citation = { paperId: paperID.toLowerCase(), pageIndex: 1 }
    expect(conceptMarkdown('Saddle  *point*', 'Gradients vanish.', { label: 'Lovelace, 2020, p. 2', citation }))
      .toBe(`**Saddle \\*point\\***\n\n${quoteCitationMarkdown('Gradients vanish.', 'Lovelace, 2020, p. 2', citation)}`)
    expect(conceptMarkdown('Hessian', undefined, { label: 'L', citation })).toMatch(/^\*\*Hessian\*\* \(\[L\]\(/)
    expect(conceptMarkdown('Hessian', 'q', undefined)).toBe('**Hessian**')
    expect(insertCitationText('First line\nSecond', '**Hessian**', 3, true).text).toBe('First line\n\n**Hessian**\n\nSecond')
  })

  it('previews Markdown as plain text and finds where a record entry came from', () => {
    expect(markdownPreview('## Title\n- **bold** and [link](https://x)\n```\ncode\n```')).toBe('Title\n• bold and link\ncode')
    // As native `NoteMarkdownRenderer.preview`: headings bold, emphasis and code kept, links as text.
    expect(previewLines('## Title\nA *word*, `x` and ~~old~~.')).toEqual([
      { runs: [{ text: 'Title', bold: true }] },
      { runs: [{ text: 'A ' }, { text: 'word', italic: true }, { text: ', ' }, { text: 'x', code: true }, { text: ' and ' }, { text: 'old', strike: true }, { text: '.' }] }
    ])
    expect(previewLines('snake_case_name stays')).toEqual([{ runs: [{ text: 'snake_case_name stays' }] }])
    expect(relativeTime('2026-10-01T00:00:00Z', 'en', Date.parse('2026-10-03T00:00:00Z'))).toBe('2 days ago')
    const item = { id: 'i1', kind: 'concept' as const, title: 'T', isResolved: false, isResolvedByUser: false, evidence: ['a', 'b'], createdAt: '', updatedAt: '' }
    const events = { a: event('a', { pageIndex: undefined }), b: event('b', { pageIndex: 4 }) }
    expect(entryDestination(paperID, item, events).destination).toContain('p=5')
    expect(entryDestination(paperID, { ...item, evidence: [] }, events).destination).toBe(`readpaper://paper/${paperID}`)
  })
})

describe('reader marks and stores', () => {
  it('puts a right-hand column’s mark in the outer margin', () => {
    expect(echoMarkLeft({ left: 320, width: 220 }, 600, 1)).toBe(320 + 220 + 6)
    expect(echoMarkLeft({ left: 60, width: 220 }, 600, 1)).toBe(60 - 6 - 18)
    expect(echoMarkLeft({ left: 4, width: 580 }, 600, 2)).toBe(2)
    expect(handSpacing(5)).toBeCloseTo((340 - 28 - 74) / 4)
  })

  it('notifies only on real changes', () => {
    const store = valueStore<{ a: number } | null>(null, (a, b) => JSON.stringify(a) === JSON.stringify(b))
    const seen: unknown[] = []
    store.subscribe((value) => seen.push(value))
    store.set({ a: 1 }); store.set({ a: 1 }); store.set(null)
    expect(seen).toEqual([{ a: 1 }, null])
  })

  it('recovers PDF selection lines and word gaps from span geometry', () => {
    const host = document.createElement('div')
    const root = host.attachShadow({ mode: 'open' })
    root.innerHTML = '<div data-page-index="0"><div class="textLayer"><span data-r="0,0,50,10">Gradient</span><span data-r="54,0,40,10">descent</span><span data-r="0,14,30,10">escapes</span></div></div>'
    document.body.append(host)
    const rect = (node: Node): DOMRect => {
      const [x, y, width, height] = ((node.parentElement ?? node as Element).getAttribute('data-r') ?? '0,0,0,0').split(',').map(Number)
      return new DOMRect(x, y, width, height)
    }
    const original = Range.prototype.getBoundingClientRect
    Range.prototype.getBoundingClientRect = function (this: Range) { return rect(this.startContainer) }
    try {
      const spans = root.querySelectorAll('span')
      const range = document.createRange()
      range.setStart(spans[0].firstChild!, 0)
      range.setEnd(spans[2].firstChild!, 7)
      expect(pdfSelectedLines(root, range).map((line) => line.text)).toEqual(['Gradient descent', 'escapes'])
    } finally {
      Range.prototype.getBoundingClientRect = original
      host.remove()
    }
  })
})

describe('echo views', () => {
  let root: Root, container: HTMLDivElement
  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    container = document.createElement('div'); document.body.append(container)
    root = createRoot(container)
    Object.defineProperty(window, 'freddie', { configurable: true, value: { learning: { dismiss: vi.fn(), forget: vi.fn() } } })
  })
  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    document.body.innerHTML = ''
  })

  it('shows the reader’s words first, the footer line, a seen pile and a quiet mark when empty', async () => {
    await act(async () => root.render(createElement(EchoesPane, { echoes: [echo('a'), echo('b', { paperID: 'CCCCCCCC-CCCC-4CCC-8CCC-CCCCCCCCCCCC' })], seen: new Set(['b']), paperId: paperID.toLowerCase(), onOpenCitation: () => {} })))
    const card = container.querySelector('.echo-card')!
    expect([...card.children].map((child) => child.className.split(' ')[0])).toEqual(['echo-words', 'echo-quote', 'echo-spacer', 'echo-footer'])
    expect(card.querySelector('.echo-paper')?.textContent).toBe('This Paper')
    expect(card.querySelector('.echo-location')?.textContent).toContain('p. %lld:2')
    expect(card.getAttribute('title')).toContain('Both mention %@:saddle, curvature')
    expect(container.textContent).not.toContain('saddle, curvature')
    expect(container.querySelectorAll('.echo-card')).toHaveLength(1)
    await act(async () => (container.querySelector('.echo-seen-pile') as HTMLButtonElement).click())
    expect(container.querySelector('.echo-card.faded .echo-paper')?.textContent).toBe('Deleted Paper')
    await act(async () => root.render(createElement(EchoesPane, { echoes: [], seen: new Set<string>(), paperId: paperID, onOpenCitation: () => {} })))
    expect(container.querySelector('.echoes-quiet')?.getAttribute('title')).toContain('As you read')
  })

  it('counts only the card on top of the hand as seen', async () => {
    const opened: string[][] = []
    const onOpened = (subjects: string[]): void => { opened.push(subjects) }
    await act(async () => root.render(createElement(EchoFan, { echoes: [echo('a'), echo('b'), echo('c')], anchor: new DOMRect(10, 100, 18, 18), paperId: paperID, onClose: () => {}, onOpenCitation: () => {}, onOpened })))
    expect(opened).toEqual([['a']])
    const minis = document.querySelectorAll<HTMLButtonElement>('.echo-mini')
    expect(minis).toHaveLength(3)
    await act(async () => minis[2].click())
    expect(opened).toEqual([['a'], ['c']])
    expect(document.querySelector('.echo-top-card .echo-words')?.textContent).toBe('Words c')
  })
})
