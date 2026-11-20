import { expect, it } from 'vitest'
import { pdfPageText, withPDFWordSpaces, type PdfTextContent } from '../shared/pdfText'
import { standardFontDataURL } from '../electron/main/importer'
import { findPDFMatches } from '../src/readers/pdfFind'
import { pdfParagraphs, type PdfReadingLine } from '../src/readers/pdfReadingFocus'

const findOptions = { matchCase: false, wholeWords: false }

it('reads PDF word gaps encoded as TJ offsets even when the space glyph is wide', async () => {
  const content = 'BT /F1 10 Tf 72 700 Td [(An)-300(architectural)-300(change)-300(touches)] TJ ET'
  const widths = [2_000, ...Array<number>(94).fill(600)].join(' ')
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>',
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    `<< /Type /Font /Subtype /Type1 /BaseFont /Courier /FirstChar 32 /LastChar 126 /Widths [${widths}] /Encoding /WinAnsiEncoding >>`
  ]
  let pdf = '%PDF-1.4\n'
  const offsets = objects.map((object, index) => {
    const offset = pdf.length
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`
    return offset
  })
  const xref = pdf.length
  pdf += `xref\n0 6\n0000000000 65535 f \n${offsets.map((offset) => String(offset).padStart(10, '0') + ' 00000 n \n').join('')}trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`
  const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs')
  const task = getDocument({ data: new TextEncoder().encode(pdf), standardFontDataUrl: standardFontDataURL() })
  try {
    const document = await task.promise
    const page = await document.getPage(1)
    const text = pdfPageText(await page.getTextContent())
    expect(text).toBe('An architectural change touches')
    expect(findPDFMatches(text, 'architecturalchange', findOptions)).toEqual([{ start: 3, end: 23 }])
  } finally { await task.destroy() }
})

it('maps normalized PDF find results back to layer offsets across lines, ligatures and old missing spaces', () => {
  expect(findPDFMatches(' An architec-\ntural ﬁgure. ', 'architectural figure', findOptions)).toEqual([{ start: 4, end: 24 }])
  expect(findPDFMatches('An architecturalchange touches', 'architectural change', findOptions)).toEqual([{ start: 3, end: 22 }])
  expect(findPDFMatches('calibration', 'lib ration', findOptions)).toEqual([])
  expect(findPDFMatches('𝒜 calibration', 'A', { matchCase: true, wholeWords: true })).toEqual([{ start: 0, end: 2 }])
})

it('identifies paragraph starts at headings, paragraph gaps and a column jump', () => {
  const line = (text: string, left: number, top: number, width = 200, height = 10): PdfReadingLine => ({ text, left, top, width, height })
  const paragraphs = pdfParagraphs([
    line('Heading', 12, 10, 60, 15),
    line('The first line', 12, 34),
    line('continues here.', 12, 48),
    line('A second paragraph', 12, 80),
    line('A different column', 260, 34)
  ], 2)
  expect(paragraphs.map(({ id, text }) => [id, text])).toEqual([
    ['p2-0', 'Heading'], ['p2-1', 'The first line continues here.'], ['p2-2', 'A second paragraph'], ['p2-3', 'A different column']
  ])
})

it('fills a word-sized gap between text runs while preserving existing whitespace and letter spacing', () => {
  const item = (str: string, left: number, width: number, hasEOL = false): PdfTextContent['items'][number] => ({
    str, dir: 'ltr', width, height: 10, transform: [10, 0, 0, 10, left, 50], fontName: 'font', hasEOL
  })
  const text: PdfTextContent = { lang: null, styles: {}, items: [
    item('some', 0, 20), item('words', 23, 24), item(' here', 47, 20, true),
    item('T', 0, 5), item('R', 5.6, 5), item('K', 11, 5)
  ] }
  expect(pdfPageText(text)).toBe('some words here\nTRK')
  expect(withPDFWordSpaces(text).items[1]).toMatchObject({ str: ' ', width: 3 })
})
