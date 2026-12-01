import { parentPort, workerData } from 'node:worker_threads'
import { pdfPageText } from '../../shared/pdfText'
import { htmlPassageBlocks, pdfPassageBlocks, type PassageBlock } from './passageIndex'
import type { PassageWorkerData } from './passageIndexClient'

// Parses one paper's text for the research agent's passage index, so a long PDF does not
// hold the main process. It receives document data only, never a route or key.

const port = parentPort
if (!port) throw new Error('Passage index worker requires a parent port.')
const data = workerData as PassageWorkerData

void (async () => {
  try {
    let blocks: PassageBlock[]
    if (data.kind === 'html') {
      blocks = htmlPassageBlocks(data.html, data.attachmentId)
    } else {
      const pdfjs = await import(data.pdfjsModuleURL) as typeof import('pdfjs-dist/legacy/build/pdf.mjs')
      const task = pdfjs.getDocument({ data: data.pdf, standardFontDataUrl: data.standardFontDataURL, cMapUrl: data.cMapURL, cMapPacked: true, wasmUrl: data.wasmURL, useSystemFonts: false })
      try {
        const document = await task.promise
        const pages: string[] = []
        for (let page = 1; page <= Math.min(document.numPages, data.pageLimit); page += 1) {
          const pdfPage = await document.getPage(page)
          pages.push(pdfPageText(await pdfPage.getTextContent()))
          pdfPage.cleanup()
        }
        blocks = pdfPassageBlocks(pages, data.attachmentId)
      } finally {
        await task.destroy()
      }
    }
    port.postMessage({ type: 'result', blocks })
  } catch (error) {
    port.postMessage({ type: 'error', message: error instanceof Error ? error.message : String(error) })
  }
})()
