import { describe, expect, it } from 'vitest'
import type { ILBox, ILPage, ILPdfCharacter } from '../BabelDocKit/src/il'
import { ParagraphFinder } from '../BabelDocKit/src/paragraphFinder'

function box(x: number, y: number, x2: number, y2: number): ILBox {
  return { x, y, x2, y2 }
}

function glyph(id: number, text: string, bounds: ILBox): ILPdfCharacter {
  return { pdf_character_id: id, char_unicode: text, box: bounds, visual_bbox: { box: bounds }, xobj_id: 0 }
}

describe('paragraph ownership near detector edges', () => {
  it('keeps the left edge of 2401 page 7 with the stronger duplicate in either order', () => {
    const primary = { id: 20, class_name: 'plain text', box: box(313, 173, 565, 482), conf: 0.322 }
    const wider = { id: 21, class_name: 'plain text', box: box(310, 173, 565, 487), conf: 0.292 }
    for (const frames of [[primary, wider], [wider, primary]]) {
      const page: ILPage = {
        page_layout: structuredClone(frames),
        pdf_character: [
          glyph(1, 'A', box(312, 320, 318, 328)), glyph(2, 'bc', box(318, 320, 335, 328)),
          glyph(3, 'D', box(312, 308, 318, 316)), glyph(4, 'ef', box(318, 308, 335, 316)),
          glyph(5, 'G', box(311, 296, 312, 304))
        ]
      }
      ParagraphFinder.processPage(page)
      expect(page.page_layout).toEqual(frames)
      expect(page.pdf_paragraph?.map(p => p.layout_id)).toEqual([20])
      const ids = page.pdf_paragraph?.flatMap(p => p.pdf_paragraph_composition ?? [])
        .flatMap(c => c.pdf_line?.pdf_character ?? []).map(c => c.pdf_character_id).filter(id => id !== undefined)
      expect(ids).toEqual([1, 2, 3, 4, 5])
    }
  })

  it.each([109, 110])('keeps tall letters on the next line of 2404 page 9 at y=%i', bottom => {
    const page: ILPage = {
      page_layout: [
        { id: 1, class_name: 'plain text', box: box(77, bottom, 288, 773) },
        { id: 137, class_name: 'fallback_line', box: box(81.96, 100.37, 289.85, 109.31) }
      ],
      pdf_character: [
        glyph(1, 'Previous', box(82, 111.3, 143, 120.36)),
        glyph(2, 'L', box(82, 102.53, 87, 109.31)), glyph(3, 'ow', box(87, 102.43, 99, 107.09)),
        glyph(4, 'P', box(99, 102.53, 105, 109.1)), glyph(5, 'ass', box(105, 102.43, 118, 107.09))
      ]
    }
    ParagraphFinder.processPage(page)
    expect(page.pdf_paragraph?.map(p => [p.layout_id, p.unicode])).toEqual([[1, 'Previous'], [137, 'LowPass']])
  })

  it('preserves distinct blocks, even when IoU is high, and respects title and algorithm priority', () => {
    const page: ILPage = {
      page_layout: [
        { id: 1, class_name: 'plain text', box: box(0, 0, 100, 400) },
        { id: 2, class_name: 'plain text', box: box(0, 0, 100, 412) },
        { id: 3, class_name: 'plain text', box: box(105, 0, 205, 400) },
        { id: 4, class_name: 'title', box: box(105, 0, 205, 400) },
        { id: 5, class_name: 'algorithm', box: box(0, 10, 100, 30) }
      ],
      pdf_character: [
        glyph(1, 'top', box(10, 402, 40, 411)), glyph(2, 'body', box(10, 320, 40, 328)),
        glyph(3, 'skip', box(10, 12, 40, 22)), glyph(4, 'heading', box(110, 320, 152, 328))
      ]
    }
    ParagraphFinder.processPage(page)
    expect(page.pdf_paragraph?.map(p => p.layout_id)).toEqual([2, 1, 4])
    expect(page.pdf_character?.map(c => c.pdf_character_id)).toEqual([3])
  })
})
