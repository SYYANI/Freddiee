// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PdfView, type PdfViewProps } from '../src/readers/PdfView'
import { createPageIndicator } from '../src/readers/pageIndicator'

// Freddie's own page number, shown only while the reader moves (native PDFPageIndicatorTests).

vi.mock('../src/readers/pdfjs', () => ({
  openDocument: () => ({ promise: Promise.resolve({ numPages: 40, getPage: async () => ({
    getViewport: ({ scale }: { scale: number }) => ({ width: 600 * scale, height: 800 * scale,
      convertToViewportPoint: (x: number, y: number) => [x * scale, (800 - y) * scale],
      convertToPdfPoint: (x: number, y: number) => [x / scale, 800 - y / scale] }),
    render: () => ({ promise: Promise.resolve(), cancel() {} }),
    getTextContent: async () => ({ items: [], styles: {} }),
    getAnnotations: async () => []
  }) }), release() {} }),
  pageTexts: async () => [],
  pdfjs: { TextLayer: class { async render() {} cancel() {} } }
}))

beforeEach(() => vi.useFakeTimers())
afterEach(() => vi.useRealTimers())

describe('page indicator', () => {
  const pane = {}, document = {}
  const report = (indicator: ReturnType<typeof createPageIndicator>, pageIndex: number, scrolling = false, owner = pane, doc = document) =>
    indicator.report({ owner, document: doc, pageIndex, pageCount: 12, scrolling })

  it('stays quiet when a document arrives and shows a page turn', () => {
    const indicator = createPageIndicator({ settle: 0, now: Date.now })
    report(indicator, 0)
    expect(indicator.snapshot()).toEqual({ pageNumber: 1, pageCount: 12, visible: false })
    report(indicator, 0)
    expect(indicator.snapshot().visible).toBe(false)
    report(indicator, 4)
    expect(indicator.snapshot()).toEqual({ pageNumber: 5, pageCount: 12, visible: true })
  })

  it('shows scrolling within a page and fades after the reader stops', () => {
    const indicator = createPageIndicator({ settle: 0, linger: 300, now: Date.now })
    report(indicator, 2)
    for (let step = 0; step < 6; step++) {
      report(indicator, 2, true)
      vi.advanceTimersByTime(100)
    }
    expect(indicator.snapshot().visible).toBe(true)
    vi.advanceTimersByTime(300)
    expect(indicator.snapshot()).toEqual({ pageNumber: 3, pageCount: 12, visible: false })
  })

  it('counts movement right after a document arrives as layout, not the reader', () => {
    const indicator = createPageIndicator({ settle: 600, now: Date.now })
    report(indicator, 0)
    report(indicator, 7, true)
    expect(indicator.snapshot()).toMatchObject({ pageNumber: 8, visible: false })
    vi.advanceTimersByTime(600)
    report(indicator, 7, true)
    expect(indicator.snapshot().visible).toBe(true)
  })

  it('takes over quietly for another pane or document and ignores a late clear', () => {
    const indicator = createPageIndicator({ settle: 0, now: Date.now })
    const listener = vi.fn()
    indicator.subscribe(listener)
    report(indicator, 0)
    report(indicator, 3)
    expect(indicator.snapshot().visible).toBe(true)
    report(indicator, 3, true, pane, {})
    expect(indicator.snapshot().visible).toBe(false)
    const translated = {}
    report(indicator, 5, false, translated, {})
    indicator.clear(pane)
    expect(indicator.snapshot().pageNumber).toBe(6)
    indicator.clear(translated)
    expect(indicator.snapshot()).toEqual({ pageNumber: null, pageCount: 0, visible: false })
    const calls = listener.mock.calls.length
    report(indicator, 5, false, translated, {})
    report(indicator, 5, false, translated, indicator)
    expect(listener.mock.calls.length).toBe(calls + 1)
  })

  it('shows the page while the pane it follows is scrolled', () => {
    const indicator = createPageIndicator({ settle: 0, now: Date.now })
    indicator.moving()
    expect(indicator.snapshot().visible).toBe(false)
    report(indicator, 1)
    indicator.moving()
    expect(indicator.snapshot()).toMatchObject({ pageNumber: 2, visible: true })
  })
})

describe('PDF reader', () => {
  let root: Root, container: HTMLDivElement, props: PdfViewProps
  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.stubGlobal('CSS', {})
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(700)
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(500)
    Object.defineProperty(window, 'freddie', { configurable: true, value: { annotations: { list: vi.fn(async () => []), save: vi.fn() } } })
    const indicator = createPageIndicator({ now: Date.now })
    props = { paperId: 'paper', attachmentId: 'pdf', url: 'pdf', pageIndex: 7, onPageChange: vi.fn(),
      appearance: 'default', pageIndicator: indicator, pageIndicatorDisplay: indicator }
    container = window.document.createElement('div'); window.document.body.append(container)
    root = createRoot(container)
  })
  afterEach(async () => {
    await act(async () => root.unmount())
    await vi.runAllTimersAsync()
    container.remove()
    vi.unstubAllGlobals(); vi.restoreAllMocks()
  })
  const render = async (patch: Partial<PdfViewProps> = {}) => {
    props = { ...props, ...patch }
    await act(async () => root.render(createElement(PdfView, props)))
  }
  const tick = async (milliseconds = 50) => {
    await act(async () => { await vi.advanceTimersByTimeAsync(milliseconds) })
  }
  const badge = () => container.querySelector<HTMLElement>('.pdf-page-indicator')
  const scroll = async (by: number) => {
    const scroller = container.querySelector('.pdf-scroller')!
    await act(async () => {
      scroller.scrollTop += by
      scroller.dispatchEvent(new Event('scroll'))
    })
    await tick(20)
  }

  it('opens at the restored page quietly, in the file\'s own numbering', async () => {
    await render()
    await tick()
    expect(badge()?.textContent).toBe('8 / 40')
    expect(badge()?.dataset.visible).toBe('false')
    expect(badge()?.getAttribute('aria-hidden')).toBe('true')
  })

  it('shows while the reader scrolls within a page, then fades', async () => {
    await render()
    await tick(700)
    await scroll(20)
    expect(badge()?.dataset.visible).toBe('true')
    expect(badge()?.textContent).toBe('8 / 40')
    await tick(1300)
    expect(badge()?.dataset.visible).toBe('false')
  })

  it('shows a jump to another page, such as an outline entry', async () => {
    await render()
    await tick(700)
    await render({ pageIndex: 20 })
    await tick()
    expect(badge()?.textContent).toBe('21 / 40')
    expect(badge()?.dataset.visible).toBe('true')
  })

  it('sits clear of the overlay scrollbar', async () => {
    await render()
    await tick()
    expect(badge()?.style.right).toBe('20px')
  })
})
