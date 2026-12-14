import type { AnnotationColorPreset, HtmlAnnotationRecord, TextMarkupKind } from '../../shared/types'
import { annotationColors } from './textMarkupMenu'
import { elementPath, resolveElementPath } from './htmlAnchors'

/**
 * Highlights, underlines and strikethroughs on a saved web page, the port of native Freddie's
 * `HTMLAnnotations` page script. They are painted with CSS highlights, one range per text node
 * so a translation between the ends is never colored; the DOM, and with it note anchors, find
 * and region editing, is left as loaded.
 */

/** Native `HTMLAnnotationRecord.affixLength`. */
export const annotationAffixLength = 32
const blockSelector = 'p, li, h1, h2, h3, h4, h5, h6, figcaption, blockquote, td, th, dd, dt, pre, figure, table, img'
const translationSelector = '.rp-translation-block, [data-rp-translation="true"]'
const excludedSelector = `${translationSelector}, script, style, [data-rp-reader]`
// How far up from the anchored element a passage is looked for, and the most text read.
const maxLevels = 4
const contextLimit = 200_000
const kinds: TextMarkupKind[] = ['highlight', 'underline', 'strikeOut']

export type HtmlAnnotationAnchor = Pick<HtmlAnnotationRecord, 'htmlSelector' | 'quote' | 'prefix' | 'suffix'>
export interface PaintedAnnotation { id: string; ranges: Range[] }
interface Position { node: Text; offset: number }
interface TextMap { text: string; positions: Position[] }

const inTranslation = (node: Node): boolean => Boolean(node.parentElement?.closest(translationSelector))

/** The element's text with whitespace collapsed, with the text node and offset of every character. */
function textMap(element: Element): TextMap {
  const document = element.ownerDocument
  const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT, {
    acceptNode: (node) => node.parentElement?.closest(excludedSelector) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT
  })
  let text = ''
  const positions: Position[] = []
  let pendingSpace: Position | null = null
  let node: Node | null
  while ((node = walker.nextNode())) {
    const value = node.nodeValue ?? ''
    for (let offset = 0; offset < value.length; offset += 1) {
      if (/\s/.test(value[offset])) {
        if (text && !pendingSpace) pendingSpace = { node: node as Text, offset }
        continue
      }
      if (pendingSpace) {
        text += ' '
        positions.push(pendingSpace)
        pendingSpace = null
      }
      text += value[offset]
      positions.push({ node: node as Text, offset })
    }
  }
  return { text, positions }
}

const indexOf = (map: TextMap, position: Position): number =>
  map.positions.findIndex((item) => item.node === position.node && item.offset === position.offset)

function scopesFrom(target: Element): Element[] {
  const scopes: Element[] = []
  const body = target.ownerDocument.body
  let scope: Element | null = target
  for (let level = 0; scope && level <= maxLevels; level += 1) {
    if ((scope.textContent ?? '').length > contextLimit) break
    scopes.push(scope)
    if (scope === body) break
    scope = scope.parentElement
  }
  return scopes
}

/** The first and last visible character of a range. */
function characterBounds(range: Range): { first: Position; last: Position } | null {
  let root: Node | null = range.commonAncestorContainer
  if (root.nodeType === Node.TEXT_NODE) root = root.parentNode
  if (!root) return null
  const walker = root.ownerDocument!.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  let first: Position | null = null
  let last: Position | null = null
  let node: Node | null
  while ((node = walker.nextNode())) {
    if (!range.intersectsNode(node)) continue
    const value = node.nodeValue ?? ''
    const start = node === range.startContainer ? range.startOffset : 0
    const end = node === range.endContainer ? range.endOffset : value.length
    for (let offset = start; offset < end; offset += 1) {
      if (/\s/.test(value[offset])) continue
      first ??= { node: node as Text, offset }
      last = { node: node as Text, offset }
    }
  }
  return first && last ? { first, last } : null
}

/** Where the selection would be anchored, or null when it cannot be: nothing selected, or text in a translation. */
export function selectionAnnotationAnchor(document: Document): HtmlAnnotationAnchor | null {
  const selection = document.getSelection()
  if (!selection || selection.isCollapsed || !selection.rangeCount) return null
  const bounds = characterBounds(selection.getRangeAt(0))
  if (!bounds || inTranslation(bounds.first.node) || inTranslation(bounds.last.node)) return null
  const start = bounds.first.node.parentElement
  const target = start?.closest(blockSelector) ?? start
  const htmlSelector = target ? elementPath(target) : undefined
  if (!target || !htmlSelector) return null
  for (const scope of scopesFrom(target)) {
    const map = textMap(scope)
    const first = indexOf(map, bounds.first)
    const last = indexOf(map, bounds.last)
    if (first < 0 || last < first) continue
    return {
      htmlSelector,
      quote: map.text.slice(first, last + 1),
      prefix: map.text.slice(Math.max(0, first - annotationAffixLength), first),
      suffix: map.text.slice(last + 1, last + 1 + annotationAffixLength)
    }
  }
  return null
}

function affixScore(text: string, index: number, anchor: HtmlAnnotationAnchor): number {
  let score = 0
  for (let step = 1; step <= anchor.prefix.length && index - step >= 0; step += 1) {
    if (text[index - step] !== anchor.prefix[anchor.prefix.length - step]) break
    score += 1
  }
  const after = index + anchor.quote.length
  for (let step = 0; step < anchor.suffix.length; step += 1) {
    if (text[after + step] !== anchor.suffix[step]) break
    score += 1
  }
  return score
}

function rangesFor(document: Document, map: TextMap, start: number, end: number): Range[] {
  const ranges: Range[] = []
  let runStart = map.positions[start]
  let previous = runStart
  const flush = (): void => {
    const range = document.createRange()
    range.setStart(runStart.node, runStart.offset)
    range.setEnd(previous.node, previous.offset + 1)
    ranges.push(range)
  }
  for (let index = start + 1; index <= end; index += 1) {
    const position = map.positions[index]
    if (position.node !== runStart.node) {
      flush()
      runStart = position
    }
    previous = position
  }
  flush()
  return ranges
}

/**
 * The passage starts inside the anchored element; among its occurrences the one whose
 * surroundings match best wins. Native anchors (`rp-anchor:`, from an imported native
 * library) count children the same way as this reader's `rp-path:`.
 */
export function annotationRanges(document: Document, anchor: HtmlAnnotationAnchor, maps = new Map<Element, TextMap>()): Range[] | null {
  const path = anchor.htmlSelector.startsWith('rp-anchor:') ? `rp-path:${anchor.htmlSelector.slice('rp-anchor:'.length)}` : anchor.htmlSelector
  const target = resolveElementPath(document, path)
  if (!target || !anchor.quote) return null
  for (const scope of scopesFrom(target)) {
    let map = maps.get(scope)
    if (!map) {
      map = textMap(scope)
      maps.set(scope, map)
    }
    let best = -1
    let bestScore = -1
    for (let index = map.text.indexOf(anchor.quote); index >= 0; index = map.text.indexOf(anchor.quote, index + 1)) {
      if (!target.contains(map.positions[index].node)) continue
      const score = affixScore(map.text, index, anchor)
      if (score > bestScore) {
        best = index
        bestScore = score
      }
    }
    if (best >= 0) return rangesFor(document, map, best, best + anchor.quote.length - 1)
  }
  return null
}

export const annotationHighlightName = (kind: TextMarkupKind, color: AnnotationColorPreset): string => `rp-annotation-${kind}-${color}`

type HighlightRegistry = Map<string, Set<Range> & { priority?: number }>

function ensureStyle(document: Document): void {
  if (document.getElementById('rp-annotation-style')) return
  const rules = annotationColors.flatMap(({ id, color }) => {
    const [red, green, blue] = [1, 3, 5].map((start) => parseInt(color.slice(start, start + 2), 16))
    const rgb = `${red}, ${green}, ${blue}`
    return [
      `::highlight(${annotationHighlightName('highlight', id)}) { background-color: rgba(${rgb}, 0.34); }`,
      `::highlight(${annotationHighlightName('underline', id)}) { text-decoration: underline rgba(${rgb}, 0.95) 2px; }`,
      `::highlight(${annotationHighlightName('strikeOut', id)}) { text-decoration: line-through rgba(${rgb}, 0.95) 1.5px; }`
    ]
  })
  const style = document.createElement('style')
  style.id = 'rp-annotation-style'
  style.setAttribute('data-rp-reader', 'true')
  style.textContent = rules.join('\n')
  ;(document.head ?? document.documentElement).appendChild(style)
}

/**
 * Paints the records and returns what was placed, for hit testing. One highlight per kind and
 * color stays registered and is changed in place, as native does for WebKit.
 */
export function paintHtmlAnnotations(document: Document, records: HtmlAnnotationRecord[]): PaintedAnnotation[] {
  const view = document.defaultView as (Window & { CSS?: { highlights?: HighlightRegistry }; Highlight?: new () => Set<Range> & { priority?: number } }) | null
  const registry = view?.CSS?.highlights
  const Highlight = view?.Highlight
  if (registry && Highlight) {
    ensureStyle(document)
    for (const kind of kinds) for (const { id } of annotationColors) registry.get(annotationHighlightName(kind, id))?.clear()
  }
  const maps = new Map<Element, TextMap>()
  const painted: PaintedAnnotation[] = []
  for (const record of records) {
    const ranges = annotationRanges(document, record, maps)
    if (!ranges) continue
    painted.push({ id: record.id, ranges })
    if (!registry || !Highlight) continue
    const name = annotationHighlightName(record.kind, record.color)
    let highlight = registry.get(name)
    if (!highlight) {
      highlight = new Highlight()
      // Below the live selection and the other reader marks.
      highlight.priority = -1
      registry.set(name, highlight)
    }
    for (const range of ranges) highlight.add(range)
  }
  return painted
}

/** IDs of the painted annotations under a point in the page's viewport. */
export function annotationsAtPoint(painted: PaintedAnnotation[], x: number, y: number): string[] {
  return painted
    .filter((item) => item.ranges.some((range) => Array.from(range.getClientRects()).some((rect) =>
      x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom)))
    .map((item) => item.id)
}
