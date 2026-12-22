// Layout detection on the Freddie v4.1 QDQ-INT8 model. The model exports
// post-processed rows [x1, y1, x2, y2, score, class] with at most 300 entries,
// so the Swift two-stage anchor TopK (needed by the Core ML export of the same
// network) has no counterpart here: thresholding, class mapping, letterbox
// inverse and ordering mirror Swift LayoutDetector.detect exactly.
import * as ort from 'onnxruntime-node'
import { makeModelInput } from './imagePreprocessor'
import { BabelDocModelMetadata, usesMathFont } from './modelMetadata'
import type { ILPage } from './il'
import { LetterboxTransform, PageCoordinateConverter, type FloatBox, type IntSize } from './geometry'
import type { DocumentPageInput } from './documentLoader'

export interface LayoutDetection {
  id: number
  classIndex: number
  className: string
  confidence: number
  imageBox: FloatBox
  pdfBox: FloatBox | null
}

export interface PageLayoutResult {
  pageIndex: number
  sourcePageNumber: number
  sourcePixelSize: IntSize
  pdfPointSize: IntSize | null
  pdfMediaBox: FloatBox | null
  pdfCropBox: FloatBox | null
  rotationDegrees: number | null
  detections: LayoutDetection[]
}

export class BabelDocLayoutError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'BabelDocLayoutError'
  }
}

let sessionPromise: Promise<ort.InferenceSession> | null = null

function onnxruntime(): typeof ort {
  return ort
}

async function layoutSession(modelPath: string): Promise<ort.InferenceSession> {
  sessionPromise ??= onnxruntime().InferenceSession.create(modelPath)
  return sessionPromise
}

/** One session per process; tests and workers each create their own. */
export function disposeLayoutSession(): void {
  sessionPromise = null
}

export interface LayoutDetectorConfiguration {
  modelPath: string
  confidenceThreshold?: number
  formulaConfidenceThreshold?: number
  algorithmConfidenceThreshold?: number
}

export function layoutThresholds(
  configuration: LayoutDetectorConfiguration,
  frontend?: ILPage,
  documentHasMathFont?: boolean
): number[] {
  const metadata = BabelDocModelMetadata
  const hasMathFont = documentHasMathFont ?? (frontend ? usesMathFont(frontend) : undefined)
  const formula = configuration.formulaConfidenceThreshold ?? (hasMathFont === false
    ? metadata.bodyFontFormulaConfidenceThreshold : metadata.defaultFormulaConfidenceThreshold)
  return metadata.labels.map((label) => {
    switch (label) {
      case 'formula': return formula
      case 'algorithm': return configuration.algorithmConfidenceThreshold ?? metadata.defaultAlgorithmConfidenceThreshold
      default: return configuration.confidenceThreshold ?? metadata.defaultConfidenceThreshold
    }
  })
}

export class LayoutDetector {
  readonly configuration: Readonly<LayoutDetectorConfiguration>

  constructor(configuration: LayoutDetectorConfiguration) {
    this.configuration = { ...configuration }
  }

  get modelPath(): string {
    return this.configuration.modelPath
  }

  async detect(page: DocumentPageInput, frontend?: ILPage, documentHasMathFont?: boolean): Promise<PageLayoutResult> {
    const session = await layoutSession(this.configuration.modelPath)
    const input = makeModelInput(page.raster.rgb, page.raster.size)
    const output = await session.run({
      images: new ort.Tensor('float32', input.tensor, input.shape)
    })
    const tensor = output.output0
    if (!tensor || tensor.dims.length !== 3 || tensor.dims[0] !== 1 || tensor.dims[2] !== 6 || tensor.type !== 'float32') {
      throw new BabelDocLayoutError(`Unexpected layout tensor dimensions: ${JSON.stringify(tensor?.dims)}`)
    }
    const rows = tensor.dims[1]
    const data = tensor.data as Float32Array

    const thresholds = layoutThresholds(this.configuration, frontend, documentHasMathFont)
    const detections: LayoutDetection[] = []
    for (let row = 0; row < rows; row += 1) {
      const offset = row * 6
      const confidence = data[offset + 4]
      const classIndex = data[offset + 5]
      if (!Number.isInteger(classIndex) || !(confidence > Math.fround(thresholds[classIndex]))) continue
      const imageBox = LetterboxTransform.scaleBoxToOriginal(input.transform, {
        x0: data[offset], y0: data[offset + 1], x1: data[offset + 2], y1: data[offset + 3]
      })
      detections.push({
        id: detections.length + 1,
        classIndex,
        className: BabelDocModelMetadata.labels[classIndex],
        confidence,
        imageBox,
        pdfBox: PageCoordinateConverter.imageBoxToPDFBox(imageBox, page.pdfPointSize)
      })
    }
    detections.sort((lhs, rhs) => (lhs.confidence === rhs.confidence ? lhs.id - rhs.id : rhs.confidence - lhs.confidence))
    const ordered = detections.map((detection, index) => ({ ...detection, id: index + 1 }))
    return {
      pageIndex: page.pageIndex,
      sourcePageNumber: page.sourcePageNumber,
      sourcePixelSize: page.sourcePixelSize,
      pdfPointSize: page.pdfPointSize,
      pdfMediaBox: page.pdfMediaBox,
      pdfCropBox: page.pdfCropBox,
      rotationDegrees: page.rotationDegrees,
      detections: ordered
    }
  }
}
