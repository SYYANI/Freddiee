import { useSyncExternalStore } from 'react'
import type { PageIndicator } from './pageIndicator'

/** “12 / 30” in the bottom trailing corner of a PDF pane, while the reader moves (native `PDFPageIndicatorView`). */
export function PdfPageIndicator({ indicator, right }: { indicator: PageIndicator; right: number }): JSX.Element | null {
  const state = useSyncExternalStore(indicator.subscribe, indicator.snapshot)
  if (state.pageNumber === null || state.pageCount <= 1) return null
  // Transient and not focusable; the pages carry their own text for screen readers.
  return (
    <div className="pdf-page-indicator glass" data-visible={state.visible} style={{ right }} aria-hidden="true">
      {state.pageNumber} / {state.pageCount}
    </div>
  )
}
