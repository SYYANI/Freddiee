import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Worker } from 'node:worker_threads'
import { pdfjsResourceBase } from './pdfjsResources'
import type { PassageBlock } from './passageIndex'

export type PassageSource = { kind: 'html'; html: string } | { kind: 'pdf'; pdf: Uint8Array }

export type PassageWorkerData = { attachmentId: string } & (
  | { kind: 'html'; html: string }
  | { kind: 'pdf'; pdf: Uint8Array; pageLimit: number; pdfjsModuleURL: string; standardFontDataURL: string; cMapURL: string; wasmURL: string })

export type PassageBlockBuilder = (source: PassageSource, attachmentId: string, signal: AbortSignal) => Promise<PassageBlock[]>

/** Pages read from one PDF; a longer document is searched by its first pages. */
export const passagePageLimit = 200

/** One short-lived worker per document; cancelling terminates it. */
export function buildPassageBlocksInWorker(source: PassageSource, attachmentId: string, signal: AbortSignal,
  workerPath = join(__dirname, 'passageIndexWorker.cjs')): Promise<PassageBlock[]> {
  signal.throwIfAborted()
  let data: PassageWorkerData
  let transfer: ArrayBuffer[] = []
  if (source.kind === 'html') {
    data = { kind: 'html', html: source.html, attachmentId }
  } else {
    const resources = dirname(require.resolve('pdfjs-dist/package.json')).replace(/app\.asar([\\/])/, 'app.asar.unpacked$1')
    data = {
      kind: 'pdf', pdf: source.pdf, attachmentId, pageLimit: passagePageLimit,
      pdfjsModuleURL: pathToFileURL(require.resolve('pdfjs-dist/legacy/build/pdf.mjs')).href,
      standardFontDataURL: pdfjsResourceBase(join(resources, 'standard_fonts')),
      cMapURL: pdfjsResourceBase(join(resources, 'cmaps')),
      wasmURL: pdfjsResourceBase(join(resources, 'wasm'))
    }
    transfer = [source.pdf.buffer as ArrayBuffer]
  }
  const worker = new Worker(workerPath, { workerData: data, transferList: transfer })
  return new Promise((resolve, reject) => {
    let settled = false
    const finish = (blocks?: PassageBlock[], error?: unknown): void => {
      if (settled) return
      settled = true
      signal.removeEventListener('abort', abort)
      void worker.terminate().then(() => {
        if (signal.aborted) reject(signal.reason ?? new DOMException('Cancelled', 'AbortError'))
        else if (error !== undefined) reject(error)
        else resolve(blocks!)
      }, reject).finally(() => worker.removeAllListeners())
    }
    const abort = (): void => finish(undefined, signal.reason)
    worker.once('message', (message: { type: 'result'; blocks: PassageBlock[] } | { type: 'error'; message: string }) => {
      if (message.type === 'result') finish(message.blocks)
      else finish(undefined, new Error(message.message))
    })
    worker.once('error', (error) => finish(undefined, error))
    worker.once('exit', (code) => finish(undefined, new Error(`Passage index worker stopped with exit code ${code}.`)))
    signal.addEventListener('abort', abort, { once: true })
    if (signal.aborted) abort()
  })
}
