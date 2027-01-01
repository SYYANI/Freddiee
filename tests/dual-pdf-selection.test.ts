// @vitest-environment jsdom
import { act, createElement, createRef } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { DualPdfView } from '../src/readers/DualPdfView'
import type { PdfViewHandle, PdfViewProps } from '../src/readers/PdfView'
import { createPageIndicator } from '../src/readers/pageIndicator'

const readers = vi.hoisted(() => new Map<string, PdfViewProps>())
vi.mock('../src/readers/PdfView', async () => {
  const { forwardRef, createElement, useImperativeHandle } = await import('react')
  return { PdfView: forwardRef((props: PdfViewProps, ref) => {
    readers.set(props.attachmentId, props)
    useImperativeHandle(ref, () => ({ attachment: props.attachmentId, scrollAnchor: () => null, scrollToAnchor() {} }))
    return createElement('div', { 'data-reader': props.attachmentId })
  }) }
})

let root: Root, container: HTMLDivElement
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  container = document.createElement('div'); document.body.append(container)
  root = createRoot(container)
})
afterEach(async () => {
  await act(async () => root.unmount())
  container.remove(); readers.clear(); vi.unstubAllGlobals()
})

it('keeps selection and undo controls owned by the active PDF pane when the other shadow tree reports late changes', async () => {
  const onSelection = vi.fn(), onAnnotationState = vi.fn()
  const ref = createRef<{ active(): PdfViewHandle | null }>()
  await act(async () => root.render(createElement(DualPdfView, {
    ref, paperId: 'paper', original: { url: 'original', attachmentId: 'original', label: 'Original' },
    translated: { url: 'translated', attachmentId: 'translated', label: 'Translation' },
    pageIndex: 0, onPageChange: vi.fn(), appearance: 'default', findTarget: 'original', onSelection, onAnnotationState
  })))
  const undo = { canUndo: true, canRedo: false, hasTextSelection: false }
  const empty = { canUndo: false, canRedo: false, hasTextSelection: false }
  const selection = { quote: 'Selected translation', attachmentId: 'translated', pageIndex: 0 }
  await act(async () => {
    readers.get('translated')!.onSelection!(selection)
    readers.get('translated')!.onAnnotationState!(undo)
    readers.get('original')!.onSelection!(null)
    readers.get('original')!.onAnnotationState!(empty)
  })
  expect(ref.current!.active()).toMatchObject({ attachment: 'translated' })
  expect(onSelection).toHaveBeenCalledExactlyOnceWith(selection)
  expect(onAnnotationState).toHaveBeenCalledExactlyOnceWith(undo)

  await act(async () => { container.querySelector('[data-reader="original"]')!.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true })) })
  await act(async () => {
    readers.get('original')!.onSelection!(null)
    readers.get('original')!.onAnnotationState!(empty)
    readers.get('translated')!.onAnnotationState!(undo)
  })
  expect(ref.current!.active()).toMatchObject({ attachment: 'original' })
  expect(onSelection.mock.lastCall).toEqual([null])
  expect(onAnnotationState.mock.lastCall).toEqual([empty])
  expect(onAnnotationState).toHaveBeenCalledTimes(2)
})

it('keeps original pages beyond a partial translation available and reports only their reading focus', async () => {
  const onReadingFocus = vi.fn(), onPageChange = vi.fn()
  await act(async () => root.render(createElement(DualPdfView, {
    paperId: 'paper', original: { url: 'original', attachmentId: 'original', label: 'Original' },
    translated: { url: 'translated', attachmentId: 'translated', label: 'Translation', maxPage: 2 },
    pageIndex: 4, onPageChange, onReadingFocus, appearance: 'default', findTarget: 'original'
  })))
  expect(readers.get('original')?.maxPage).toBeUndefined()
  expect(readers.get('original')?.pageIndex).toBe(4)
  expect(readers.get('translated')?.maxPage).toBe(2)
  expect(readers.get('translated')?.onReadingFocus).toBeUndefined()
  await act(async () => {
    readers.get('original')!.onPageChange(5)
    readers.get('original')!.onReadingFocus!({ paperId: 'paper', attachmentId: 'original', pageIndices: [5], blocks: [] })
  })
  expect(onPageChange).toHaveBeenCalledWith(5)
  expect(onReadingFocus.mock.lastCall?.[0]).toMatchObject({ attachmentId: 'original', pageIndices: [5] })
})

it('counts pages in the original pane and draws one page indicator in the corner of the whole reader', async () => {
  const pageIndicator = createPageIndicator({ settle: 0 })
  await act(async () => root.render(createElement(DualPdfView, {
    paperId: 'paper', original: { url: 'original', attachmentId: 'original', label: 'Original' },
    translated: { url: 'translated', attachmentId: 'translated', label: 'Translation' },
    pageIndex: 0, onPageChange: vi.fn(), appearance: 'default', findTarget: 'original', pageIndicator
  })))
  expect(readers.get('original')?.pageIndicator).toBe(pageIndicator)
  expect(readers.get('original')?.pageIndicatorDisplay).toBeUndefined()
  expect(readers.get('translated')?.pageIndicator).toBeUndefined()
  expect(readers.get('translated')?.pageIndicatorDisplay).toBe(pageIndicator)

  // The original pane follows a scroll of the translation by program; the reader is still moving.
  pageIndicator.report({ owner: {}, document: {}, pageIndex: 2, pageCount: 9, scrolling: false })
  expect(pageIndicator.snapshot().visible).toBe(false)
  await act(async () => readers.get('translated')!.onUserScroll!())
  expect(pageIndicator.snapshot()).toMatchObject({ pageNumber: 3, visible: true })
})
