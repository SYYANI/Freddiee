import type { PDFPageProxy } from 'pdfjs-dist'

export type PdfTextContent = Awaited<ReturnType<PDFPageProxy['getTextContent']>>
type Item = PdfTextContent['items'][number]
type TextItem = Extract<Item, { str: string }>

const latinWordStart = /^[\p{Script=Latin}\p{N}]/u
const latinWordEnd = /[\p{Script=Latin}\p{N}]$/u

/** PDF.js usually restores spaces from TJ offsets. It can also split one baseline into
 * separate text items where the font changes. Fill an unoccupied word-sized gap there.
 */
export function withPDFWordSpaces(content: PdfTextContent): PdfTextContent {
  const items: Item[] = []
  let previous: TextItem | undefined
  for (const item of content.items) {
    if ('str' in item) {
      if (previous && !previous.hasEOL && previous.dir === 'ltr' && item.dir === 'ltr' &&
          latinWordEnd.test(previous.str) && latinWordStart.test(item.str)) {
        const [a, b, c, d, x, y] = previous.transform
        const em = Math.hypot(a, b)
        const dx = item.transform[4] - x, dy = item.transform[5] - y
        const gap = (a * dx + b * dy) / em - previous.width
        const baselineOffset = Math.abs((a * dy - b * dx) / em)
        if (gap >= em * 0.15 && gap <= em * 0.9 && baselineOffset <= em * 0.2) {
          items.push({
            ...previous, str: ' ', width: gap,
            transform: [a, b, c, d, x + a / em * previous.width, y + b / em * previous.width]
          })
        }
      }
      previous = item
    }
    items.push(item)
  }
  return items.length === content.items.length ? content : { ...content, items }
}

/** Keep the same item order and line boundaries in display, retrieval and search. */
export function pdfPageText(content: PdfTextContent): string {
  return withPDFWordSpaces(content).items.map((item) => 'str' in item ? item.str + (item.hasEOL ? '\n' : '') : '').join('')
}
