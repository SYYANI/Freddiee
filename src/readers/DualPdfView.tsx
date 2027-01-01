import type { ReaderEchoProps } from './readingFocus'
import type { TextMarkupMenu } from './textMarkupMenu'
import { forwardRef, useCallback, useImperativeHandle, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react'
import type { AssistantHistoryAnchor, NoteSelectionContext } from '../../shared/types'
import { PdfView, type AnnotationState, type AnnotationTool, type PdfViewHandle } from './PdfView'
import type { FindRequest, FindStatus } from './find'
import { clampedSplitFraction } from './pdfScaling'
import { useSettledWidth } from './useSettledWidth'
import type { PageIndicator } from './pageIndicator'

export type DualSide = 'original' | 'translated'

/**
 * The original and translated PDFs side by side. Only the pane the reader scrolls leads; the
 * other follows to the same place within the page, so differently scaled panes never pull
 * each other back and forth. Both panes fit their width until the reader zooms one.
 */
export const DualPdfView = forwardRef<{ active(): PdfViewHandle | null }, {
  paperId: string
  original: { url: string; attachmentId: string; label: ReactNode }
  translated: { url: string; attachmentId: string; label: ReactNode; maxPage?: number }
  pageIndex: number
  onPageChange: (pageIndex: number) => void
  onOutlineLocation?: (page: number, fraction: number) => void
  appearance: 'default' | 'paper'
  find?: FindRequest | null
  findTarget: DualSide
  onFindStatus?: (status: FindStatus) => void
  navigation?: { id: string; pageIndex?: number; quote?: string; attachmentId?: string; outlineFraction?: number } | null
  onSelection?: (selection: NoteSelectionContext | null) => void
  onSelectionGesture?: (held: boolean) => void
  onSelectionPosition?: (attachmentId: string, rect: NoteSelectionContext['rect']) => void
  assistantHistory?: AssistantHistoryAnchor[]
  onAssistantHistoryActivated?: (anchor: AssistantHistoryAnchor, selection: NoteSelectionContext) => void
  heldSelection?: NoteSelectionContext | null
  tool?: AnnotationTool
  onAnnotationState?: (state: AnnotationState) => void
  onRequestTextNote?: (side: DualSide, pageIndex: number, point: { x: number; y: number }) => void
  onLinkActivated?: (url: string) => void
  textMarkupMenu?: TextMarkupMenu
  handToolEnabled?: boolean
  /** Briefly outlines the pane that the shared zoom controls will affect. */
  highlightActivePane?: boolean
  /**
   * Fed by the original pane (the shared reading position) and drawn in the corner of the
   * whole reader, so the two panes do not each flash a number.
   */
  pageIndicator?: PageIndicator
} & ReaderEchoProps>(function DualPdfView(props, ref) {
  const originalRef = useRef<PdfViewHandle>(null)
  const translatedRef = useRef<PdfViewHandle>(null)
  const leader = useRef<DualSide | null>(null)
  const following = useRef(false)
  const lastActive = useRef<DualSide>('original')
  const selectionOwner = useRef<DualSide | null>(null)
  const [activeSide, setActiveSide] = useState<DualSide>('original')
  const [split, setSplit] = useState(0.5)
  const [scalingRestoreToken, setScalingRestoreToken] = useState(0)
  const container = useRef<HTMLDivElement>(null)
  const width = useSettledWidth(container)

  // The divider column is one pixel wide; both panes keep at least the native minimum width.
  const fraction = clampedSplitFraction(split, width - 1)

  useImperativeHandle(ref, () => ({
    active: () => (lastActive.current === 'translated' ? translatedRef.current : originalRef.current)
  }))

  // Each shadow tree reports selection changes independently. An inactive pane clearing its
  // selection must not dismiss the active selection or overwrite that pane's undo state.
  const reportSelection = useCallback((side: DualSide, selection: NoteSelectionContext | null) => {
    if (selection) {
      lastActive.current = side
      selectionOwner.current = side
      setActiveSide(side)
    }
    if (selectionOwner.current === side) {
      if (!selection) selectionOwner.current = null
      props.onSelection?.(selection)
    }
  }, [props.onSelection])
  const selectPane = (side: DualSide): void => {
    lastActive.current = side
    setActiveSide(side)
    if (selectionOwner.current && selectionOwner.current !== side) {
      selectionOwner.current = null
      props.onSelection?.(null)
    }
  }
  const reportAnnotationState = useCallback((side: DualSide, state: AnnotationState) => {
    if (lastActive.current === side) props.onAnnotationState?.(state)
  }, [props.onAnnotationState])
  const originalSelection = useCallback((selection: NoteSelectionContext | null) => reportSelection('original', selection), [reportSelection])
  const translatedSelection = useCallback((selection: NoteSelectionContext | null) => reportSelection('translated', selection), [reportSelection])
  const originalAnnotationState = useCallback((state: AnnotationState) => reportAnnotationState('original', state), [reportAnnotationState])
  const translatedAnnotationState = useCallback((state: AnnotationState) => reportAnnotationState('translated', state), [reportAnnotationState])

  const follow = useCallback((side: DualSide) => {
    if (following.current) return
    leader.current = side
    lastActive.current = side
    setActiveSide(side)
    const source = side === 'original' ? originalRef.current : translatedRef.current
    const target = side === 'original' ? translatedRef.current : originalRef.current
    const anchor = source?.scrollAnchor()
    if (!anchor || !target) return
    following.current = true
    target.scrollToAnchor(anchor)
    requestAnimationFrame(() => {
      following.current = false
    })
  }, [])

  // The divider follows the drag from where it was grabbed. Starting a drag lets a pane zoomed
  // close to its fitted scale fit its width again, so it keeps fitting while the panes resize.
  const beginResize = (event: ReactPointerEvent<HTMLDivElement>): void => {
    if (event.button !== 0) return
    event.preventDefault()
    const available = (container.current?.clientWidth ?? 0) - 1
    if (available <= 0) return
    const startX = event.clientX
    const startWidth = available * clampedSplitFraction(split, available)
    setScalingRestoreToken((token) => token + 1)
    const move = (pointer: PointerEvent): void => setSplit(clampedSplitFraction((startWidth + pointer.clientX - startX) / available, available))
    const stop = (): void => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', stop)
      document.body.classList.remove('resizing-columns')
    }
    document.body.classList.add('resizing-columns')
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', stop)
  }

  const navigationFor = (side: DualSide): typeof props.navigation => {
    if (!props.navigation) return null
    const targetSide = props.navigation.attachmentId === props.translated.attachmentId ? 'translated' : 'original'
    return targetSide === side ? props.navigation : { ...props.navigation, quote: undefined }
  }

  return (
    <div ref={container} className="dual-pdf" style={{ gridTemplateColumns: `${fraction}fr 1px ${1 - fraction}fr` }}>
      <div className={`dual-pane ${props.highlightActivePane && activeSide === 'original' ? 'zoom-preview' : ''}`} onPointerDown={() => selectPane('original')}>
        <PdfView
          ref={originalRef}
          paperId={props.paperId}
          attachmentId={props.original.attachmentId}
          url={props.original.url}
          pageIndex={props.pageIndex}
          onPageChange={(page) => {
            if (leader.current !== 'translated') props.onPageChange(page)
          }}
          appearance={props.appearance}
          find={props.findTarget === 'original' ? props.find : null}
          onFindStatus={props.findTarget === 'original' ? props.onFindStatus : undefined}
          navigation={navigationFor('original')}
          onSelection={originalSelection}
          onSelectionGesture={props.onSelectionGesture}
          onSelectionPosition={props.onSelectionPosition}
          onReadingFocus={props.onReadingFocus}
          echoMarks={props.echoMarks}
          onEchoMark={props.onEchoMark}
          onReaderMotion={props.onReaderMotion}
          assistantHistory={props.assistantHistory}
          onAssistantHistoryActivated={(anchor, selection) => {
            selectionOwner.current = 'original'
            props.onAssistantHistoryActivated?.(anchor, selection)
          }}
          heldSelection={props.heldSelection}
          tool={props.tool}
          onAnnotationState={originalAnnotationState}
          onRequestTextNote={(page, point) => props.onRequestTextNote?.('original', page, point)}
          onOutlineLocation={props.onOutlineLocation}
          pageIndicator={props.pageIndicator}
          onUserScroll={() => follow('original')}
          onLinkActivated={props.onLinkActivated}
          textMarkupMenu={props.textMarkupMenu}
          label={props.original.label}
          automaticScaling
          scalingRestoreToken={scalingRestoreToken}
          handToolEnabled={props.handToolEnabled}
        />
      </div>
      <div className="dual-divider" onPointerDown={beginResize} role="separator" aria-orientation="vertical" />
      <div className={`dual-pane ${props.highlightActivePane && activeSide === 'translated' ? 'zoom-preview' : ''}`} onPointerDown={() => selectPane('translated')}>
        <PdfView
          ref={translatedRef}
          paperId={props.paperId}
          attachmentId={props.translated.attachmentId}
          url={props.translated.url}
          pageIndex={props.pageIndex}
          onPageChange={(page) => {
            if (leader.current === 'translated') props.onPageChange(page)
          }}
          appearance={props.appearance}
          find={props.findTarget === 'translated' ? props.find : null}
          onFindStatus={props.findTarget === 'translated' ? props.onFindStatus : undefined}
          navigation={navigationFor('translated')}
          onSelection={translatedSelection}
          onSelectionGesture={props.onSelectionGesture}
          onReaderMotion={props.onReaderMotion}
          assistantHistory={props.assistantHistory}
          onAssistantHistoryActivated={(anchor, selection) => {
            selectionOwner.current = 'translated'
            props.onAssistantHistoryActivated?.(anchor, selection)
          }}
          heldSelection={props.heldSelection}
          tool={props.tool}
          onAnnotationState={translatedAnnotationState}
          onRequestTextNote={(page, point) => props.onRequestTextNote?.('translated', page, point)}
          pageIndicatorDisplay={props.pageIndicator}
          onUserScroll={() => {
            // The original pane follows by program, so tell the indicator the reader is moving.
            props.pageIndicator?.moving()
            follow('translated')
          }}
          onLinkActivated={props.onLinkActivated}
          textMarkupMenu={props.textMarkupMenu}
          label={props.translated.label}
          maxPage={props.translated.maxPage}
          automaticScaling
          scalingRestoreToken={scalingRestoreToken}
          handToolEnabled={props.handToolEnabled}
        />
      </div>
    </div>
  )
})
