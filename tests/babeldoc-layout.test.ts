// Layout-only references use the v4.1 CPU exports on identical fixture PDFs.
// The fixed IL fixtures remain independent inputs to the downstream stage tests.
import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { babelDocWasm, type BabelDocWasmModule } from '../BabelDocKit/src/wasmModule'
import { loadPDFPages } from '../BabelDocKit/src/documentLoader'
import { LayoutDetector, type LayoutDetection, layoutThresholds } from '../BabelDocKit/src/layoutDetector'
import { LayoutHelper } from '../BabelDocKit/src/layoutHelper'
import { runtimeManifest } from '../BabelDocKit/src/runtime'
import { BabelDocModelMetadata, documentUsesMathFont } from '../BabelDocKit/src/modelMetadata'
import { preprocessFormulaLayouts } from '../BabelDocKit/src/paragraphFinder'
import type { ILPage } from '../BabelDocKit/src/il'
import references from './fixtures/layout-v41.json'

const fixturesRoot = fileURLToPath(new URL('./fixtures/babeldoc', import.meta.url))
const repoRoot = fileURLToPath(new URL('..', import.meta.url))
const runtimeModel = join(repoRoot, 'BabelDocKit', 'runtime', runtimeManifest.layoutModel.file)
const modelPath = existsSync(runtimeModel) ? runtimeModel : join(repoRoot, 'BabelDocKit', 'vendor', runtimeManifest.layoutModel.file)

function iou(a: LayoutDetection['imageBox'], b: LayoutDetection['imageBox']): number {
  const x0 = Math.max(a.x0, b.x0)
  const y0 = Math.max(a.y0, b.y0)
  const x1 = Math.min(a.x1, b.x1)
  const y1 = Math.min(a.y1, b.y1)
  const intersection = Math.max(0, x1 - x0) * Math.max(0, y1 - y0)
  const areaA = Math.max(0, a.x1 - a.x0) * Math.max(0, a.y1 - a.y0)
  const areaB = Math.max(0, b.x1 - b.x0) * Math.max(0, b.y1 - b.y0)
  const union = areaA + areaB - intersection
  return union <= 0 ? 0 : intersection / union
}

type BoxResult = Pick<LayoutDetection, 'imageBox' | 'classIndex' | 'className' | 'confidence'>

function checkStableRegions(source: BoxResult[], target: BoxResult[], context: string): void {
  for (const detection of source.filter((entry) => entry.confidence >= 0.5)) {
    const matches = target.filter((entry) => entry.classIndex === detection.classIndex)
    expect(Math.max(0, ...matches.map((entry) => iou(detection.imageBox, entry.imageBox))),
      `${context}: ${detection.className}`).toBeGreaterThanOrEqual(0.8)
  }
}

describe('babeldoc v4.1 layout detection', () => {
  it('uses the 12-class order, per-page font usage and explicit overrides', () => {
    expect(BabelDocModelMetadata.labels.slice(8)).toEqual(['isolate_formula', 'formula_caption', 'formula', 'algorithm'])
    const page: ILPage = {
      pdf_font: [{ name: 'ABCDEF+CMMI10', font_id: 'F1' }, { name: 'Times', font_id: 'F2' }],
      pdf_character: [{ pdf_style: { font_id: 'F2' }, char_unicode: 'x' }]
    }
    expect(layoutThresholds({ modelPath }).slice(8)).toEqual([0.25, 0.25, 0.4, 0.45])
    expect(layoutThresholds({ modelPath }, page)[10]).toBe(0.25)
    page.pdf_character = [
      { pdf_style: { font_id: 'F1' }, char_unicode: 'θ' },
      { pdf_style: { font_id: 'F1' }, char_unicode: '(cid:88)' },
      { pdf_style: { font_id: 'F1' } },
      { pdf_style: { font_id: 'F1' }, char_unicode: '•' }
    ]
    expect(layoutThresholds({ modelPath }, page)[10]).toBe(0.25)
    page.pdf_character = [{ pdf_style: { font_id: 'F1' }, char_unicode: 'x', xobj_id: 7 }]
    expect(layoutThresholds({ modelPath }, page)[10]).toBe(0.4)
    for (const name of ['Times', 'CMSY10', 'CMEX10', 'MSBM7']) {
      page.pdf_xobject = [{ xobj_id: 7, pdf_font: [{ name, font_id: 'F1' }] }]
      expect(layoutThresholds({ modelPath }, page)[10]).toBe(0.25)
    }
    for (const name of ['CMMI10', 'LMMI10', 'LatinModernMath', 'Cambria Math', 'STIXMath']) {
      page.pdf_xobject = [{ xobj_id: 7, pdf_font: [{ name, font_id: 'F1' }] }]
      expect(layoutThresholds({ modelPath }, page)[10]).toBe(0.4)
    }
    page.pdf_character = [{ pdf_style: { font_id: 'F1' }, char_unicode: '\u{1D465}', xobj_id: 7 }]
    expect(layoutThresholds({ modelPath }, page)[10]).toBe(0.4)
    const prosePage: ILPage = {
      pdf_font: [{ name: 'Times', font_id: 'F2' }],
      pdf_character: [{ pdf_style: { font_id: 'F2' }, char_unicode: 'a' }]
    }
    expect(documentUsesMathFont([prosePage, page])).toBe(true)
    expect(layoutThresholds({ modelPath }, prosePage, true)[10]).toBe(0.4)
    expect(layoutThresholds({ modelPath }, prosePage, false)[10]).toBe(0.25)
    expect(layoutThresholds({ modelPath, confidenceThreshold: 0.3, formulaConfidenceThreshold: 0.5,
      algorithmConfidenceThreshold: 0.6 }, page).slice(9)).toEqual([0.3, 0.5, 0.6])
  })

  it('keeps algorithm glyphs out of translation even over a text region', () => {
    const box = { x: 0, y: 0, x2: 10, y2: 10 }
    const selected = LayoutHelper.characterLayout({ visual_bbox: { box } }, [
      { id: 1, class_name: 'plain text', box }, { id: 2, class_name: 'algorithm', box }
    ])
    expect(selected?.name).toBe('algorithm')
    expect(LayoutHelper.isTextLayout(selected)).toBe(false)
  })

  it('only promotes non-overlapping formulas with enough width or glyph centers', () => {
    const formula = (x: number, x2: number, y = 0) => ({ class_name: 'formula', box: { x, x2, y, y2: y + 10 } })
    const page: ILPage = {
      page_layout: [
        { class_name: 'plain text', box: { x: 10, x2: 110, y: 20, y2: 30 } },
        formula(0, 24), formula(30, 55), formula(60, 70), formula(10, 60, 15)
      ],
      pdf_character: [1, 2, 3, 60, 61, 62, 63, 24].map((x) => ({
        char_unicode: 'x', box: { x, x2: x + 1, y: 2, y2: 4 }
      })).concat([{ char_unicode: ' ', box: { x: 5, x2: 6, y: 2, y2: 4 } }])
    }
    preprocessFormulaLayouts(page)
    expect(page.page_layout?.map((layout) => layout.class_name)).toEqual([
      'plain text', 'formula', 'isolate_formula', 'isolate_formula', 'formula'
    ])
  })

  it('matches QDQ detections and stable Core ML regions', { timeout: 240_000 }, async () => {
    const wasm: BabelDocWasmModule = await babelDocWasm()
    const detector = new LayoutDetector({ modelPath })

    for (const [name, expected] of Object.entries(references)) {
      const directory = join(fixturesRoot, name)
      const manifest = JSON.parse(readFileSync(join(directory, 'manifest.json'), 'utf8')) as { pdf: string; pages: number[] | null }
      const pdf = new Uint8Array(readFileSync(join(fixturesRoot, manifest.pdf)))
      const loaded = await loadPDFPages(pdf, null, wasm)
      const pages = manifest.pages
        ? manifest.pages.map((pageNumber) => loaded.pages.find((page) => page.sourcePageNumber === pageNumber)).filter((page) => page !== undefined)
        : loaded.pages

      expect(pages).toHaveLength(expected.length)
      for (const [index, page] of pages.entries()) {
        const ours = await detector.detect(page)
        const { onnx, coreML } = expected[index]
        checkStableRegions(ours.detections, coreML, name)
        checkStableRegions(coreML, ours.detections, name)
        const used = new Set<number>()
        for (const detection of ours.detections) {
          let best = -1
          let bestIoU = 0
          for (let candidate = 0; candidate < onnx.length; candidate += 1) {
            if (used.has(candidate) || onnx[candidate].classIndex !== detection.classIndex) continue
            const value = iou(detection.imageBox, onnx[candidate].imageBox)
            if (value > bestIoU) { bestIoU = value; best = candidate }
          }
          if (best < 0 || bestIoU < 0.5) {
            expect.fail(`${name} page ${page.sourcePageNumber}: unmatched detection ${detection.className} (${detection.confidence.toFixed(3)})`)
          }
          used.add(best)
          const reference = onnx[best]
          expect(detection.className).toBe(reference.className)
          expect(bestIoU, `${name} page ${page.sourcePageNumber}: IoU for ${detection.className}`).toBeGreaterThanOrEqual(0.95)
          expect(detection.classIndex, `${name} page ${page.sourcePageNumber}: class`).toBe(reference.classIndex)
          expect(Math.abs(detection.confidence - reference.confidence),
            `${name} page ${page.sourcePageNumber}: confidence for ${detection.className}`).toBeLessThanOrEqual(0.02)
        }
        expect(ours.detections.length, `${name} page ${page.sourcePageNumber}: detection count`)
          .toBe(onnx.length)
      }
    }
  })
})
