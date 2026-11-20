/** Chromium exposes the real, cross-page selection through the shared text shadow root. */
export function pdfSelection(root: ShadowRoot | undefined): Selection | null {
  const selection = (root as (ShadowRoot & { getSelection?: () => Selection | null }) | undefined)?.getSelection?.()
  return selection ?? window.getSelection()
}

export function pdfContains(element: Element, textRoot: ShadowRoot | undefined, node: Node | null): boolean {
  return Boolean(node && (element.contains(node) || textRoot?.contains(node)))
}

/** DOM events are retargeted at the shadow host; gestures need the actual text/link target. */
export function pdfEventTarget(event: Event): Element | null {
  return event.composedPath().find((node): node is Element => node instanceof Element) ?? (event.target instanceof Element ? event.target : null)
}

interface SelectedLine { pageIndex: number; rect: DOMRect; text: string }

/** Browser selections in the dense SVG layer omit line breaks, so recover them from the
 * selected spans' geometry. Use the same lines for selection, copy and stored markup.
 */
export function pdfSelectedLines(root: ShadowRoot, range: Range): SelectedLine[] {
  const lines: SelectedLine[] = []
  for (const layer of root.querySelectorAll<HTMLElement>('.textLayer')) {
    if (!range.intersectsNode(layer)) continue
    const pageIndex = Number(layer.parentElement?.dataset.pageIndex)
    if (!Number.isInteger(pageIndex)) continue
    const walker = layer.ownerDocument.createTreeWalker(layer, NodeFilter.SHOW_TEXT)
    const part = layer.ownerDocument.createRange()
    let node: Node | null
    while ((node = walker.nextNode())) {
      if (!range.intersectsNode(node)) continue
      const from = node === range.startContainer ? range.startOffset : 0
      const to = node === range.endContainer ? range.endOffset : (node.textContent?.length ?? 0)
      if (from >= to) continue
      part.setStart(node, from)
      part.setEnd(node, to)
      const text = part.toString()
      const rect = part.getBoundingClientRect()
      const previous = lines.at(-1)
      const height = Math.min(previous?.rect.height ?? 0, rect.height)
      const overlap = Math.min(previous?.rect.bottom ?? 0, rect.bottom) - Math.max(previous?.rect.top ?? 0, rect.top)
      if (!text.trim()) {
        if (previous?.pageIndex === pageIndex) previous.text += text
        continue
      }
      if (!rect.width || !rect.height) continue
      if (previous && previous.pageIndex === pageIndex && overlap > height * 0.55 &&
        rect.left - previous.rect.right < 2 * height && previous.rect.left - rect.right < 2 * height) {
        const left = Math.min(rect.left, previous.rect.left), top = Math.min(rect.top, previous.rect.top)
        const gap = Math.max(rect.left - previous.rect.right, previous.rect.left - rect.right)
        const space = gap >= height * 0.15 && !/\s$/u.test(previous.text) && !/^\s/u.test(text) &&
          /[\p{Script=Latin}\p{N}]$/u.test(previous.text) && /^[\p{Script=Latin}\p{N}]/u.test(text) ? ' ' : ''
        previous.text += space + text
        previous.rect = new DOMRect(left, top, Math.max(rect.right, previous.rect.right) - left, Math.max(rect.bottom, previous.rect.bottom) - top)
      } else {
        lines.push({ pageIndex, rect, text })
      }
    }
  }
  return lines
}
