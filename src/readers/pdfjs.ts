import { pdfPageText } from '../../shared/pdfText'
import * as pdfjs from 'pdfjs-dist'
import workerURL from 'pdfjs-dist/build/pdf.worker.min.mjs?url'
import jbig2URL from 'pdfjs-dist/wasm/jbig2.wasm?url'
import openjpegURL from 'pdfjs-dist/wasm/openjpeg.wasm?url'
import qcmsURL from 'pdfjs-dist/wasm/qcms_bg.wasm?url'
import type { PDFDocumentLoadingTask, PDFDocumentProxy } from 'pdfjs-dist'

pdfjs.GlobalWorkerOptions.workerSrc = workerURL

export { pdfjs }

const wasmURLs: Record<string, string> = { 'jbig2.wasm': jbig2URL, 'openjpeg.wasm': openjpegURL, 'qcms_bg.wasm': qcmsURL }

/**
 * pdf.js decodes JBIG2 and JPEG 2000 images (common in scanned papers) and ICC colors with
 * WebAssembly it requests by file name. Vite emits those files with hashed names, so this
 * factory maps each name to its bundled URL; without it such pages draw blank.
 */
class BundledBinaryDataFactory {
  async fetch({ kind, filename }: { kind: string; filename: string }): Promise<Uint8Array> {
    const url = kind === 'wasmUrl'
      ? wasmURLs[filename]
      : kind === 'cMapUrl'
        ? `freddie://pdfjs/cmaps/${encodeURIComponent(filename)}`
        : kind === 'standardFontDataUrl'
          ? `freddie://pdfjs/standard_fonts/${encodeURIComponent(filename)}`
          : undefined
    if (!url) throw new Error(`Unable to load ${kind} data: ${filename}`)
    const response = await fetch(url)
    if (!response.ok) throw new Error(`Unable to load ${kind} data: ${filename}`)
    return new Uint8Array(await response.arrayBuffer())
  }
}

interface CachedDocument {
  url: string
  task: PDFDocumentLoadingTask
  promise: Promise<PDFDocumentProxy>
  users: number
  ready: boolean
  expiry?: ReturnType<typeof setTimeout>
}

const cache = new Map<string, CachedDocument>()

// Limit idle worker/document pairs independently of any active split views.
const idle = new Set<CachedDocument>()
function discard(entry: CachedDocument): void {
  clearTimeout(entry.expiry)
  idle.delete(entry)
  if (cache.get(entry.url) === entry) cache.delete(entry.url)
  void entry.task.destroy().catch(() => undefined)
}

/** Shares one loaded document between views of the same file and version. */
export function openDocument(url: string, retain = true): { promise: Promise<PDFDocumentProxy>; release: () => void } {
  let entry = cache.get(url)
  if (!entry) {
    const task = pdfjs.getDocument({
      url,
      enableXfa: false,
      cMapUrl: 'freddie://pdfjs/cmaps/',
      cMapPacked: true,
      standardFontDataUrl: 'freddie://pdfjs/standard_fonts/',
      wasmUrl: 'freddie://pdfjs/wasm/',
      useWorkerFetch: false,
      BinaryDataFactory: BundledBinaryDataFactory
    })
    entry = { url, task, promise: task.promise, users: 0, ready: false }
    cache.set(url, entry)
    const loading = entry
    void task.promise.then(() => { loading.ready = true }, () => {
      if (cache.get(url) === loading) cache.delete(url)
    })
  }
  clearTimeout(entry.expiry)
  idle.delete(entry)
  entry.users += 1
  let released = false
  const current = entry
  return {
    promise: current.promise,
    release: () => {
      if (released) return
      released = true
      if (--current.users) return
      if (!retain) return discard(current)
      // Allow a sibling mounting in this commit to take over an in-flight load.
      current.expiry = setTimeout(() => discard(current), current.ready ? 45_000 : 0)
      idle.add(current)
      if (idle.size > 2) discard(idle.values().next().value!)
    }
  }
}

/** Text of each page as its text layer will contain it, for searching. */
export async function pageTexts(document: PDFDocumentProxy): Promise<string[]> {
  const texts: string[] = []
  for (let index = 1; index <= document.numPages; index += 1) {
    const content = await (await document.getPage(index)).getTextContent()
    texts.push(pdfPageText(content))
  }
  return texts
}
