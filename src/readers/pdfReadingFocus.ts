import type { PDFPageProxy } from 'pdfjs-dist'
import type { PdfTextContent } from '../../shared/pdfText'

export interface PdfReadingLine {
  text: string
  left: number
  top: number
  width: number
  height: number
}
export interface PdfReadingParagraph extends PdfReadingLine {
  id: string
  first: PdfReadingLine
}

function joinLines(first: string, next: string): string {
  return first + (first.endsWith('-') || /\p{Script=Han}/u.test(first.slice(-1) + next[0]) ? '' : ' ') + next
}

function merge(a: PdfReadingLine, b: PdfReadingLine): PdfReadingLine {
  const left = Math.min(a.left, b.left), top = Math.min(a.top, b.top)
  return { left, top, width: Math.max(a.left + a.width, b.left + b.width) - left,
    height: Math.max(a.top + a.height, b.top + b.height) - top, text: joinLines(a.text, b.text) }
}

export function pdfParagraphs(lines: PdfReadingLine[], pageIndex: number): PdfReadingParagraph[] {
  const merged: PdfReadingLine[] = []
  for (const line of lines) {
    const previous = merged.at(-1)
    if (previous) {
      const height = Math.max(1, Math.min(previous.height, line.height))
      const gap = line.left - (previous.left + previous.width)
      const overlap = Math.min(previous.top + previous.height, line.top + line.height) - Math.max(previous.top, line.top)
      if (overlap > height * 0.5 && gap > -height && gap < height * 1.5) {
        merged[merged.length - 1] = merge(previous, line)
        continue
      }
    }
    merged.push(line)
  }
  const paragraphs: PdfReadingParagraph[] = []
  let body: PdfReadingLine[] = []
  const flush = (): void => {
    const first = body[0]
    if (first) paragraphs.push({ ...body.reduce(merge), id: `p${pageIndex}-${paragraphs.length}`, first })
    body = []
  }
  for (const line of merged) {
    const previous = body.at(-1)
    if (previous) {
      const height = Math.max(1, Math.min(previous.height, line.height))
      const gap = line.top - previous.top - previous.height
      const overlap = Math.min(previous.left + previous.width, line.left + line.width) - Math.max(previous.left, line.left)
      const columnLeft = Math.min(...body.map((part) => part.left))
      const columnRight = Math.max(...body.map((part) => part.left + part.width))
      const short = previous.left + previous.width < columnRight - height * 2
      const indent = line.left > columnLeft + height * 0.6
      const heading = body.length === 1 && (previous.height > line.height * 1.2 || previous.width < line.width * 0.6)
      if (gap > height * 0.9 || line.top + line.height < previous.top + previous.height / 2 || heading ||
          overlap < Math.min(previous.width, line.width) * 0.3 || (short && indent) || body.length >= 12) flush()
    }
    body.push(line)
  }
  flush()
  return paragraphs
}

/** PDF.js' viewport already accounts for rotation and the crop box. Use scale 1 for stable marks. */
export function pageReadingParagraphs(content: PdfTextContent, page: PDFPageProxy, pageIndex: number): PdfReadingParagraph[] {
  const viewport = page.getViewport({ scale: 1 })
  const lines: PdfReadingLine[] = []
  for (const item of content.items) {
    if (!('str' in item)) continue
    const text = item.str.trim()
    if (!text || !item.width || !item.height || content.styles[item.fontName]?.vertical) continue
    const [x, y] = viewport.convertToViewportPoint(item.transform[4], item.transform[5])
    const [a, b] = viewport.transform
    const angle = Math.atan2(b * item.transform[0] + viewport.transform[3] * item.transform[1],
      a * item.transform[0] + viewport.transform[2] * item.transform[1])
    if (Math.abs(Math.sin(angle)) > 0.1) continue
    lines.push({ text, left: Math.cos(angle) < 0 ? x - item.width : x, top: y - item.height, width: item.width, height: item.height })
  }
  return pdfParagraphs(lines, pageIndex)
}

export const echoMarkSize = 18

/** A paragraph's mark, in pixels from the page's left edge: in the margin on the side of
 * its column (the outer margin for a right-hand column), as native `PDFEchoMarks.markRect`. */
export function echoMarkLeft(paragraph: Pick<PdfReadingParagraph, 'left' | 'width'>, pageWidth: number, scale: number): number {
  const isRightColumn = paragraph.width < pageWidth * 0.6 && paragraph.left + paragraph.width / 2 > pageWidth / 2
  const width = pageWidth * scale
  let x = isRightColumn ? (paragraph.left + paragraph.width) * scale + 6 : paragraph.left * scale - 6 - echoMarkSize
  if (x < 2 || x + echoMarkSize > width - 2) x = Math.min(Math.max(2, paragraph.left * scale - echoMarkSize - 2), width - echoMarkSize - 2)
  return x
}
