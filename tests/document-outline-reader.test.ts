// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ReaderPane, type ReaderPaneProps } from '../src/main-window/ReaderPane'
import { defaultSettings } from '../electron/main/store'
import { createTranslator } from '../shared/i18n'
import type { LibrarySnapshot } from '../shared/types'

const views = vi.hoisted(() => ({
  mounts: [] as string[], page: 0, ratio: 0,
  pageChange: (_page: number) => {}, scroll: (_ratio: number) => {}
}))
const app = vi.hoisted(() => ({ snapshot: {} as LibrarySnapshot }))
vi.mock('../src/app/context', () => ({ useApp: () => ({ snapshot: app.snapshot, t: createTranslator('en'), language: 'en' }), useLanguage: () => ({ t: createTranslator('en'), language: 'en' }) }))
vi.mock('../src/readers/PdfView', async () => {
  const { forwardRef, useEffect } = await import('react')
  return { PdfView: forwardRef((view: { paperId: string; pageIndex: number; onPageChange: typeof views.pageChange }, _ref) => {
    useEffect(() => { views.mounts.push(view.paperId + ':pdf') }, [])
    views.page = view.pageIndex
    views.pageChange = view.onPageChange
    return null
  }) }
})
vi.mock('../src/readers/DualPdfView', async () => ({ DualPdfView: (await import('react')).forwardRef(() => null) }))
vi.mock('../src/readers/HtmlView', async () => {
  const { forwardRef, useEffect } = await import('react')
  return { HtmlView: forwardRef((view: { paperId: string; initialScrollRatio: number; onScrollRatio: typeof views.scroll }, _ref) => {
    useEffect(() => { views.mounts.push(view.paperId + ':html') }, [])
    views.ratio = view.initialScrollRatio
    views.scroll = view.onScrollRatio
    return null
  }) }
})

let root: Root, container: HTMLDivElement
const observers: Array<{ element?: Element; notify(): void }> = []
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class {
    registration = { element: undefined as Element | undefined, notify: () => this.callback([], this as unknown as ResizeObserver) }
    constructor(private callback: ResizeObserverCallback) { observers.push(this.registration) }
    observe(element: Element) { this.registration.element = element }
    disconnect() {}
  })
  Element.prototype.scrollIntoView = vi.fn()
  const settings = { ...defaultSettings(), translationSetupNoticeHandled: true }
  views.mounts.length = 0
  app.snapshot = { settings, htmlTranslatedPaperIds: [], readingStates: [], models: [], providers: [] } as unknown as LibrarySnapshot
  Object.defineProperty(window, 'freddie', { configurable: true, value: {
    library: { pageCount: vi.fn(async () => ({ pageCount: 4, hasText: true })), saveReadingState: vi.fn(async () => {}) },
    translation: { onEvent: () => () => {} },
    sync: { onApplied: () => () => {}, setReaderActivity: vi.fn(), setNoteEditing: vi.fn() },
    assistant: { historyAnchors: vi.fn(async () => []) },
    learning: { openQuestions: vi.fn(async () => []), recall: vi.fn(async () => ({ concepts: [], events: {} })), onChange: () => () => {} },
    outline: { load: vi.fn(async () => ({ algorithmVersion: 2, fingerprint: 'f', variants: [], candidates: [] })), cancel: vi.fn(async () => {}) },
    shell: { assetURL: () => 'freddie://paper/test/a/pdf' }
  } })
  container = document.createElement('div'); document.body.append(container); root = createRoot(container)
})
afterEach(async () => { await act(async () => root.unmount()); container.remove(); observers.splice(0); vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks() })
function props(): ReaderPaneProps {
  const timestamp = '2026-10-27T00:00:00Z'
  return {
    paper: { id: 'paper', title: 'Test', authors: [], abstract: '', categories: [], tags: [], isFavorite: false, createdAt: timestamp, modifiedAt: timestamp },
    attachments: [{ id: 'pdf', paperId: 'paper', kind: 'pdf', source: 'localImport', filename: 'paper.pdf', createdAt: timestamp }],
    notes: [], inspectorCollapsed: false, onToggleInspector: vi.fn(), selection: { quote: 'Selected text', pageIndex: 0 }, onSelection: vi.fn(),
    onReadingFocus: vi.fn(), echoes: [], seenEchoes: new Set(), onEchoesOpened: vi.fn(), onOpenCitation: vi.fn(), onQuoteEcho: vi.fn(),
    onCreateNote: vi.fn(), onSaveAssistantNote: vi.fn(async () => ''), onQuoteInWriting: vi.fn(), navigation: null, onNavigationHandled: vi.fn(),
    sidenoteFocusId: null, onSidenoteFocusHandled: vi.fn(), onAddPaper: vi.fn(), onArxivLink: vi.fn(), findToken: 0, toast: null, showToast: vi.fn(), libraryEmpty: false
  }
}
const click = async (selector: string): Promise<void> => { await act(async () => (container.querySelector(selector)! as HTMLButtonElement).click()) }

describe('reader outline integration', () => {
  it('uses the narrower document width for note placement after pinning Contents', async () => {
    const input = props()
    await act(async () => root.render(createElement(ReaderPane, input)))
    await click('[aria-label="Contents"]')
    await click('[aria-label="Pin Contents"]')
    Object.defineProperty(container.querySelector('.reader-content'), 'clientWidth', { configurable: true, value: 1000 })
    Object.defineProperty(container.querySelector('.reader-document'), 'clientWidth', { configurable: true, value: 684 })
    await act(async () => observers.forEach((observer) => observer.notify()))
    await click('[aria-label="Add Note to Current Selection"]')
    expect(input.onCreateNote).toHaveBeenLastCalledWith(false)
    Object.defineProperty(container.querySelector('.reader-document'), 'clientWidth', { configurable: true, value: 800 })
    await act(async () => observers.forEach((observer) => observer.notify()))
    await click('[aria-label="Add Note to Current Selection"]')
    expect(input.onCreateNote).toHaveBeenLastCalledWith(true)
  })

  it('shows the missing-original explanation without attempting extraction for a translated-only paper', async () => {
    const input = props()
    input.attachments = input.attachments.map((attachment) => ({ ...attachment, kind: 'translatedPDF' }))
    await act(async () => root.render(createElement(ReaderPane, input)))
    await click('[aria-label="Contents"]')
    expect(container.querySelector('.outline-empty')?.textContent).toBe('The original PDF is required to read its contents.')
    expect(window.freddie.outline.load).not.toHaveBeenCalled()
  })
})

it('shows the HTML/PDF format switcher only when both formats exist', async () => {
  const input = props()
  await act(async () => root.render(createElement(ReaderPane, input)))
  expect(container.querySelector('[aria-label="Reader"]')).toBeNull()
  const html = { ...input.attachments[0], id: 'html', kind: 'html' as const, filename: 'article.html' }
  await act(async () => root.render(createElement(ReaderPane, { ...input, attachments: [...input.attachments, html] })))
  expect(container.querySelector('[aria-label="Reader"]')?.textContent).toContain('HTML')
  expect(container.querySelector('[aria-label="Reader"]')?.textContent).toContain('PDF')
})

it('restores before mounting and flushes progress even when switching in under 600ms', async () => {
  vi.useFakeTimers()
  const a = props()
  const b = props()
  b.paper = { ...a.paper!, id: 'B' }
  const pdf = { ...a.attachments[0], paperId: 'B', id: 'Bpdf' }
  b.attachments = [pdf, { ...pdf, id: 'Bhtml', kind: 'html', filename: 'article.html' }]
  app.snapshot.readingStates = [{ paperId: 'B', attachmentId: 'Bhtml', readerMode: 'html', pageIndex: 0, zoomScale: 1, scrollRatio: 0.4, modifiedAt: '' }]
  const show = (input: ReaderPaneProps) => act(async () => root.render(createElement(ReaderPane, input)))
  await show(a)
  await act(async () => views.pageChange(9))
  await act(async () => vi.advanceTimersByTime(150))
  await show(b)
  expect(views.mounts).toEqual(['paper:pdf', 'B:html'])
  expect(views.ratio).toBe(0.4)
  expect(window.freddie.library.saveReadingState).toHaveBeenCalledWith(expect.objectContaining({ paperId: 'paper', pageIndex: 9 }))
  await act(async () => { views.scroll(0.5); views.scroll(0.73) })
  await show(a)
  expect(views.page).toBe(9)
  expect(window.freddie.library.saveReadingState).toHaveBeenLastCalledWith(expect.objectContaining({ paperId: 'B', readerMode: 'html', scrollRatio: 0.73 }))
  await show(b)
  expect(views.ratio).toBe(0.73)
  await act(async () => vi.advanceTimersByTime(1000))
  expect(window.freddie.library.pageCount).not.toHaveBeenCalled()
  expect(window.freddie.library.saveReadingState).toHaveBeenCalledTimes(2)
})

it('keeps the HTML position across a round trip through PDF without a library reload', async () => {
  const input = props()
  input.attachments.push({ ...input.attachments[0], id: 'html', kind: 'html', filename: 'article.html' })
  await act(async () => root.render(createElement(ReaderPane, input)))
  const switchTo = async (label: string) => {
    const buttons = Array.from(container.querySelectorAll<HTMLButtonElement>('[aria-label="Reader"] button'))
    await act(async () => buttons.find((button) => button.textContent === label)!.click())
  }
  await switchTo('HTML')
  await act(async () => views.scroll(0.65))
  await switchTo('PDF')
  await act(async () => views.pageChange(5))
  await switchTo('HTML')
  expect(views.ratio).toBe(0.65)
  await switchTo('PDF')
  expect(views.page).toBe(5)
})
