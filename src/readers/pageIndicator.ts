/**
 * The page a PDF pane shows, counted the way Freddie counts pages everywhere else (from 1 in
 * the file), not the number printed on the page or the PDF's own page labels: a journal
 * article that starts at page 245 is still page 1 here, and its citations, outline and
 * passage anchors say so. Native `PDFPageIndicatorModel`.
 *
 * It only appears while the reader moves through the document and fades shortly after:
 * opening a paper, restoring its position or a translation writing a new file stays quiet.
 * The PDF view reports to it; only `PdfPageIndicator` subscribes, so scrolling does not
 * re-render the reader.
 */
export interface PageIndicatorState {
  /** From 1, or null before a document reports. */
  pageNumber: number | null
  pageCount: number
  visible: boolean
}

export interface PageIndicatorReport {
  /** The pane reporting; another pane takes over quietly. */
  owner: object
  /** The document on screen; a new one (another paper, a longer translation) is taken over quietly. */
  document: object
  pageIndex: number
  pageCount: number
  /** The reader is scrolling, which shows the page even while it does not change. */
  scrolling: boolean
}

export interface PageIndicator {
  report(report: PageIndicatorReport): void
  /** The reader is scrolling the pane that the reporting one follows, side by side. */
  moving(): void
  /** The pane went away. Ignored when another pane already took over. */
  clear(owner: object): void
  subscribe(listener: () => void): () => void
  snapshot(): PageIndicatorState
}

export interface PageIndicatorOptions {
  /** How long it stays after the last movement, in milliseconds. */
  linger?: number
  /** How long after a document arrives that movement is still layout or the restored position. */
  settle?: number
  now?: () => number
}

export function createPageIndicator({ linger = 1200, settle = 600, now = () => performance.now() }: PageIndicatorOptions = {}): PageIndicator {
  let state: PageIndicatorState = { pageNumber: null, pageCount: 0, visible: false }
  let owner: object | null = null
  let document: object | null = null
  let adoptedAt = 0
  let hideAt = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  const listeners = new Set<() => void>()

  const update = (next: Partial<PageIndicatorState>): void => {
    const merged = { ...state, ...next }
    if (merged.pageNumber === state.pageNumber && merged.pageCount === state.pageCount && merged.visible === state.visible) return
    state = merged
    for (const listener of listeners) listener()
  }
  const hide = (): void => {
    clearTimeout(timer)
    timer = undefined
    update({ visible: false })
  }
  // One timer per appearance, not per scroll event: it waits until the latest deadline.
  const check = (): void => {
    const remaining = hideAt - now()
    if (remaining > 0) timer = setTimeout(check, remaining)
    else hide()
  }
  const reveal = (): void => {
    if (owner === null || now() - adoptedAt < settle) return
    hideAt = now() + linger
    update({ visible: true })
    timer ??= setTimeout(check, linger)
  }

  return {
    report(report) {
      const pageNumber = report.pageIndex + 1
      if (report.owner !== owner || report.document !== document) {
        owner = report.owner
        document = report.document
        adoptedAt = now()
        hide()
        update({ pageNumber, pageCount: report.pageCount })
        return
      }
      const changed = pageNumber !== state.pageNumber
      update({ pageNumber, pageCount: report.pageCount })
      if (changed || report.scrolling) reveal()
    },
    moving: reveal,
    clear(from) {
      if (from !== owner) return
      owner = null
      document = null
      hide()
      update({ pageNumber: null, pageCount: 0 })
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    snapshot: () => state
  }
}
