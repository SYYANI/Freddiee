import { pdfPageText } from '../../shared/pdfText'
import { randomUUID } from 'node:crypto'
import { copyFile, open, readFile, rm } from 'node:fs/promises'
import { basename, dirname, extname, join } from 'node:path'
import * as cheerio from 'cheerio'
import type { Attachment, ImportProgress, Paper } from '../../shared/types'
import type { Translator } from '../../shared/i18n'
import {
  arxivQueryId,
  extractArxivIdentifier,
  extractDOI,
  fallbackWebPageTitle,
  InvalidIdentifierError,
  normalizeArxivIdentifier,
  normalizeWebPageURL,
  type ArxivIdentifier
} from '../../shared/identifiers'
import { clipExtraction, parseClipDate, type BrowserClip, type ClipMetadata } from './browserClip'
import { atomicWriteFile } from './files'
import { isWeChatVerificationPage, localizeHTML, needsWeChatArticleRepair } from './localizer'
import { pdfjsResourceBase } from './pdfjsResources'
import type { FreddieStore } from './store'

type ProgressSink = (progress: ImportProgress) => void

export const browserHeaders = (accept: 'document' | 'resource'): Record<string, string> => ({
  'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15 Freddie/1.0',
  accept: accept === 'document' ? 'text/html,application/xhtml+xml,application/xml;q=0.9,application/pdf;q=0.9,*/*;q=0.8' : '*/*',
  'accept-language': 'en-US,en;q=0.9,zh-CN;q=0.8'
})

interface ArxivMetadata {
  arxivId: string
  version?: string
  title: string
  abstract: string
  authors: string[]
  categories: string[]
  publishedAt?: string
  updatedAt?: string
  pdfUrl?: string
  absUrl?: string
}

const clean = (value?: string | null): string => value?.replace(/\s+/g, ' ').trim() ?? ''
const now = (): string => new Date().toISOString()

export class ImportError extends Error {}

export class PaperImporter {
  private readonly operations = new Map<string, AbortController>()
  private lastArxivRequest = 0

  constructor(
    private readonly store: FreddieStore,
    private readonly progress: ProgressSink,
    private readonly translator: () => Translator
  ) {}

  cancel(operationId: string): void {
    this.operations.get(operationId)?.abort(new DOMException('Import cancelled', 'AbortError'))
  }

  private begin(operationId: string): AbortController {
    const controller = new AbortController()
    this.operations.set(operationId, controller)
    return controller
  }

  private emit(operationId: string, step: number, total: number, fraction: number, title: string, detail?: string): void {
    const t = this.translator()
    this.progress({ operationId, stepLabel: t('Step %d of %d', step, total), fraction, title, detail })
  }

  private async fetchOK(url: string, accept: 'document' | 'resource', signal: AbortSignal, errorFor: (status: number) => Error): Promise<Response> {
    const response = await fetch(url, { headers: browserHeaders(accept), signal: AbortSignal.any([signal, AbortSignal.timeout(120_000)]), redirect: 'follow' })
    if (!response.ok) throw errorFor(response.status)
    return response
  }

  // MARK: arXiv

  async importArxiv(rawValue: string, includeHTML: boolean, operationId: string): Promise<Paper> {
    const t = this.translator()
    const controller = this.begin(operationId)
    const total = includeHTML ? 6 : 5
    const step = (stage: number): number => (stage === 6 && !includeHTML ? 5 : stage)
    try {
      this.emit(operationId, 1, total, 0.08, t('Checking arXiv identifier'), t('Normalizing the input and checking whether it already exists in your library.'))
      let identifier: ArxivIdentifier
      try {
        identifier = normalizeArxivIdentifier(rawValue)
      } catch {
        throw new ImportError(t('Invalid arXiv identifier: %@', rawValue))
      }
      const queryId = arxivQueryId(identifier)
      this.emit(operationId, 1, total, 0.08, t('Checking arXiv identifier'), t('Normalized to %@ and checking whether it already exists in your library.', queryId))
      const existing = this.store.database.papers.find((paper) => paper.arxivId === identifier.baseId)
      if (existing) return existing

      this.emit(operationId, 2, total, 0.22, t('Fetching metadata'), t('Loading title, authors, abstract, and links for %@.', queryId))
      const metadata = await this.fetchArxivMetadata(identifier, rawValue, controller.signal)
      const title = metadata.title || metadata.arxivId
      this.emit(operationId, 3, total, 0.38, t('Creating library entry'), t('Preparing local storage for "%@".', title))
      const id = randomUUID()
      const directory = await this.store.ensurePaperDirectory(id)
      const attachments: Attachment[] = []
      try {
        this.emit(operationId, 4, total, 0.56, t('Downloading PDF'), t('Saving the source PDF for %@ to your local library.', metadata.arxivId))
        const pdfURL = metadata.pdfUrl ?? `https://arxiv.org/pdf/${queryId}`
        const pdfResponse = await this.fetchOK(pdfURL, 'resource', controller.signal, (status) => new ImportError(t('arXiv returned an error (status %d). Please try again later.', status)))
        await atomicWriteFile(join(directory, 'paper.pdf'), new Uint8Array(await pdfResponse.arrayBuffer()))
        attachments.push({ id: randomUUID(), paperId: id, kind: 'pdf', source: 'arxivPDF', filename: 'paper.pdf', createdAt: now() })

        let htmlImported = false
        if (includeHTML) {
          htmlImported = await this.importArxivHTML(id, directory, queryId, operationId, controller.signal, attachments)
        }
        controller.signal.throwIfAborted()
        this.emit(operationId, step(6), total, 0.92, t('Finalizing import'), includeHTML
          ? (htmlImported ? t('Saving the paper, PDF, and localized HTML to your library.') : t('Saving the paper and PDF. HTML was unavailable, so the import will finish with PDF only.'))
          : t('Saving the paper metadata and PDF to your library.'))
        const timestamp = now()
        const paper: Paper = {
          id,
          arxivId: metadata.arxivId,
          arxivVersion: metadata.version,
          title,
          abstract: metadata.abstract,
          authors: metadata.authors,
          categories: metadata.categories,
          publishedAt: metadata.publishedAt,
          updatedAt: metadata.updatedAt,
          pdfUrl: metadata.pdfUrl,
          htmlUrl: metadata.absUrl,
          tags: [],
          isFavorite: false,
          createdAt: timestamp,
          modifiedAt: timestamp
        }
        await this.store.addPaper(paper, attachments)
        return paper
      } catch (error) {
        await rm(directory, { recursive: true, force: true })
        throw error
      }
    } finally {
      this.operations.delete(operationId)
    }
  }

  private async importArxivHTML(id: string, directory: string, queryId: string, operationId: string, signal: AbortSignal, attachments: Attachment[]): Promise<boolean> {
    const t = this.translator()
    const sources: Array<{ url: string; name: string }> = [
      { url: `https://arxiv.org/html/${queryId}`, name: t('arXiv HTML') },
      { url: `https://ar5iv.labs.arxiv.org/html/${queryId}`, name: 'ar5iv' }
    ]
    for (const [index, source] of sources.entries()) {
      const isFallback = index > 0
      this.emit(operationId, 5, 6, isFallback ? 0.8 : 0.72,
        isFallback ? t('Trying backup HTML source') : t('Fetching reader HTML'),
        isFallback ? t('The primary HTML source was unavailable, so ReadPaper is trying %@.', source.name) : t('Localizing the paper body from %@ for reading and translation.', source.name))
      try {
        const response = await fetch(source.url, { headers: browserHeaders('document'), signal: AbortSignal.any([signal, AbortSignal.timeout(60_000)]) })
        if (!response.ok || !(response.headers.get('content-type') ?? '').includes('html')) continue
        // arXiv redirects papers without HTML back to the abstract page.
        if (/\/abs\//.test(response.url)) continue
        const page = await localizeHTML(await response.text(), new URL(response.url || source.url), {
          directory,
          signal,
          fetchResource: (url, resourceSignal) => this.fetchResource(url, resourceSignal)
        })
        await atomicWriteFile(join(directory, 'paper.html'), page.html)
        attachments.push({ id: randomUUID(), paperId: id, kind: 'html', source: 'arxivHTML', filename: 'paper.html', createdAt: now() })
        return true
      } catch (error) {
        if (signal.aborted) throw error
      }
    }
    return false
  }

  private async fetchArxivMetadata(identifier: ArxivIdentifier, rawValue: string, signal: AbortSignal): Promise<ArxivMetadata> {
    const t = this.translator()
    const queryId = arxivQueryId(identifier)
    // arXiv asks clients to wait three seconds between API requests.
    const wait = this.lastArxivRequest + 3000 - Date.now()
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait))
    this.lastArxivRequest = Date.now()
    try {
      const response = await this.fetchOK(`https://export.arxiv.org/api/query?id_list=${encodeURIComponent(queryId)}`, 'document', signal, (status) => new ImportError(t('arXiv returned an error (status %d). Please try again later.', status)))
      const metadata = parseArxivAtom(await response.text())
      if (metadata) return metadata
      throw new InvalidIdentifierError(rawValue)
    } catch (error) {
      if (signal.aborted) throw error
      try {
        const response = await this.fetchOK(`https://arxiv.org/abs/${queryId}`, 'document', signal, (status) => status === 404
          ? new ImportError(t('Invalid arXiv identifier: %@', rawValue))
          : new ImportError(t('arXiv returned an error (status %d). Please try again later.', status)))
        const metadata = parseArxivAbsPage(await response.text(), identifier)
        if (metadata) return metadata
      } catch (fallbackError) {
        if (fallbackError instanceof ImportError) throw fallbackError
      }
      if (error instanceof InvalidIdentifierError) throw new ImportError(t('Invalid arXiv identifier: %@', rawValue))
      throw error
    }
  }

  // MARK: Web pages

  async importWebPage(rawValue: string, operationId: string): Promise<Paper> {
    const t = this.translator()
    const controller = this.begin(operationId)
    try {
      this.emit(operationId, 1, 4, 0.1, t('Checking web page URL'), t('Normalizing the URL and checking whether it already exists in your library.'))
      let url: URL
      try {
        url = normalizeWebPageURL(rawValue)
      } catch (error) {
        throw new ImportError((error as { code?: string }).code === 'unsupportedScheme' ? t('Only http:// or https:// page URLs are supported.') : t('Please enter a valid web page URL.'))
      }
      this.emit(operationId, 1, 4, 0.1, t('Checking web page URL'), t('Normalized to %@ and checking whether it already exists in your library.', url.toString()))
      // An arXiv page goes through the arXiv path, which saves its metadata.
      if (/(^|\.)arxiv\.org$/i.test(url.hostname)) {
        try {
          normalizeArxivIdentifier(url.toString())
          this.operations.delete(operationId)
          return await this.importArxiv(url.toString(), true, operationId)
        } catch (error) {
          if (!(error instanceof ImportError) && !(error instanceof InvalidIdentifierError)) throw error
        }
      }
      const existing = this.store.database.papers.find((paper) => paper.htmlUrl === url.toString() || paper.pdfUrl === url.toString())
      let repairAttachment: Attachment | undefined
      if (existing) {
        const attachments = this.store.attachments(existing.id)
        if (attachments.some((item) => item.kind === 'pdf')) return existing
        const htmlAttachment = attachments.find((item) => item.kind === 'html')
        if (htmlAttachment) {
          if (url.hostname !== 'mp.weixin.qq.com' || htmlAttachment.source !== 'webPage') return existing
          // A missing file is as incomplete as a hidden article.
          const savedHTML = await readFile(this.store.attachmentPath(existing.id, htmlAttachment.id), 'utf8').catch(() => undefined)
          if (savedHTML !== undefined && !needsWeChatArticleRepair(savedHTML, url)) return existing
          repairAttachment = htmlAttachment
        }
      }

      this.emit(operationId, 2, 4, 0.35, t('Fetching web page'), t('Downloading %@, extracting the readable article body, and localizing linked resources.', url.hostname))
      const response = await this.fetchOK(url.toString(), 'document', controller.signal, (status) => new ImportError(t('The web server returned an error (status %d).', status)))
      const contentType = (response.headers.get('content-type') ?? '').toLowerCase()
      const repairingHTML = repairAttachment !== undefined && !contentType.includes('application/pdf')
      const id = repairingHTML ? repairAttachment!.paperId : randomUUID()
      const directory = await this.store.ensurePaperDirectory(id)
      try {
        if (contentType.includes('application/pdf')) {
          this.emit(operationId, 2, 4, 0.35, t('Downloading PDF'), t('Saving the source PDF for %@ to your local library.', url.hostname))
          const data = new Uint8Array(await response.arrayBuffer())
          await atomicWriteFile(join(directory, 'paper.pdf'), data)
          const metadata = await readPDFMetadata(data)
          const title = metadata.title || fallbackWebPageTitle(url, t('Untitled Web Page'))
          this.emit(operationId, 3, 4, 0.78, t('Creating library entry'), t('Preparing local storage for "%@".', title))
          this.emit(operationId, 4, 4, 0.92, t('Finalizing import'), t('Saving the paper and localized HTML to your library.'))
          const timestamp = now()
          const paper: Paper = {
            id, title, abstract: '', authors: metadata.authors, categories: [], tags: [], isFavorite: false,
            arxivId: metadata.arxiv?.baseId, arxivVersion: metadata.arxiv?.version, doi: metadata.arxiv ? undefined : metadata.doi,
            pdfUrl: url.toString(), createdAt: timestamp, modifiedAt: timestamp
          }
          await this.store.addPaper(paper, [{ id: randomUUID(), paperId: id, kind: 'pdf', source: 'webPage', filename: 'paper.pdf', createdAt: timestamp }])
          return paper
        }
        const source = await response.text()
        const responseURL = new URL(response.url || url.toString())
        if (isWeChatVerificationPage(source, responseURL)) {
          throw new ImportError(t('This page requires browser verification. Open it in your browser, complete verification, then save it with the Freddie browser extension.'))
        }
        const page = await localizeHTML(source, responseURL, {
          directory,
          signal: controller.signal,
          fetchResource: (resourceURL, signal) => this.fetchResource(resourceURL, signal)
        })
        const title = page.title || (repairingHTML ? existing?.title : undefined) || fallbackWebPageTitle(url, t('Untitled Web Page'))
        this.emit(operationId, 3, 4, 0.78, t('Creating library entry'), t('Preparing local storage for "%@".', title))
        controller.signal.throwIfAborted()
        const file = repairingHTML && repairAttachment ? this.store.attachmentPath(id, repairAttachment.id) : join(directory, 'paper.html')
        await atomicWriteFile(file, page.html)
        this.emit(operationId, 4, 4, 0.92, t('Finalizing import'), t('Saving the paper and localized HTML to your library.'))
        const timestamp = now()
        if (repairingHTML && repairAttachment && existing) {
          await this.store.batch(async () => {
            await this.store.updateAttachment(id, repairAttachment.id, { createdAt: timestamp })
            await this.store.updatePaper(id, { title, abstract: existing.abstract || page.excerpt || '' })
          })
          return this.store.paper(id)
        }
        const paper: Paper = {
          id, title, abstract: page.excerpt ?? '', authors: [], categories: [], tags: [], isFavorite: false,
          htmlUrl: url.toString(), createdAt: timestamp, modifiedAt: timestamp
        }
        await this.store.addPaper(paper, [{ id: randomUUID(), paperId: id, kind: 'html', source: 'webPage', filename: 'paper.html', createdAt: timestamp }])
        return paper
      } catch (error) {
        if (!repairingHTML) await rm(directory, { recursive: true, force: true })
        throw error
      }
    } finally {
      this.operations.delete(operationId)
    }
  }

  // MARK: Browser clips

  /**
   * Saves a page from the browser extension. A page already in the library gets the clip as
   * a second file, as Zotero adds a PDF to an item with a snapshot; only a paper that already
   * has that kind of file is reported back as existing.
   */
  async importClip(clip: BrowserClip): Promise<{ paper: Paper; existing: boolean }> {
    const result = clip.kind === 'arxiv'
      ? await this.importArxivClip(clip)
      : clip.kind === 'pdf' ? await this.importPDFClip(clip) : await this.importHTMLClip(clip)
    // A folder deleted since the extension listed it leaves the paper unfiled.
    if (!result.existing && clip.folderId && this.store.database.folders.some((folder) => folder.id === clip.folderId)) {
      await this.store.movePaper(result.paper.id, clip.folderId)
    }
    return result
  }

  private async importArxivClip(clip: BrowserClip): Promise<{ paper: Paper; existing: boolean }> {
    const identifier = normalizeArxivIdentifier(clip.url)
    const existing = this.store.database.papers.find((paper) => paper.arxivId === identifier.baseId)
    if (existing) return { paper: existing, existing: true }
    return { paper: await this.importArxiv(clip.url, true, randomUUID()), existing: false }
  }

  private async importHTMLClip(clip: BrowserClip): Promise<{ paper: Paper; existing: boolean }> {
    const t = this.translator()
    const url = this.clipURL(clip.url)
    if (!clip.html) throw new ImportError(t('The browser sent nothing to save.'))
    const existing = clip.allowDuplicate ? undefined : this.store.database.papers.find((paper) => paper.htmlUrl === url.toString())
    if (existing && this.hasAttachment(existing.id, 'html')) return { paper: existing, existing: true }

    const id = existing?.id ?? randomUUID()
    const directory = await this.store.ensurePaperDirectory(id)
    const file = join(directory, 'paper.html')
    try {
      const page = await localizeHTML(clip.html, url, {
        directory,
        extraction: clipExtraction(clip),
        signal: AbortSignal.timeout(120_000),
        fetchResource: (resourceURL, signal) => this.fetchResource(resourceURL, signal)
      })
      await atomicWriteFile(file, page.html)
      const timestamp = now()
      const attachment: Attachment = { id: randomUUID(), paperId: id, kind: 'html', source: 'webPage', filename: 'paper.html', createdAt: timestamp }
      if (existing) {
        await this.store.batch(async () => {
          await this.store.addAttachment(attachment)
          await this.store.updatePaper(id, clipFields(clip.metadata, existing))
        })
        return { paper: this.store.paper(id), existing: false }
      }
      const paper: Paper = {
        id, title: clip.title || page.title || fallbackWebPageTitle(url, t('Untitled Web Page')),
        abstract: page.excerpt ?? '', authors: [], categories: [], tags: [], isFavorite: false,
        htmlUrl: url.toString(), createdAt: timestamp, modifiedAt: timestamp,
        ...clipFields(clip.metadata)
      }
      await this.store.addPaper(paper, [attachment])
      return { paper, existing: false }
    } catch (error) {
      await (existing ? rm(file, { force: true }) : rm(directory, { recursive: true, force: true }))
      throw error
    }
  }

  private async importPDFClip(clip: BrowserClip): Promise<{ paper: Paper; existing: boolean }> {
    const t = this.translator()
    const pageURL = this.clipURL(clip.url)
    const pdfURL = clip.pdfUrl ? this.clipURL(clip.pdfUrl) : pageURL
    const doi = clip.metadata.doi ? extractDOI(clip.metadata.doi) : undefined
    const existing = clip.allowDuplicate ? undefined : this.store.database.papers.find((paper) =>
      paper.pdfUrl === pdfURL.toString() || paper.htmlUrl === pageURL.toString() || (doi !== undefined && paper.doi?.toLowerCase() === doi.toLowerCase()))
    if (existing && this.hasAttachment(existing.id, 'pdf')) return { paper: existing, existing: true }

    const data = clip.pdf ?? new Uint8Array(await (await this.fetchOK(pdfURL.toString(), 'resource', AbortSignal.timeout(120_000),
      (status) => new ImportError(t('The web server returned an error (status %d).', status)))).arrayBuffer())
    // A sign-in page instead of the PDF is the usual failure.
    if (!Buffer.from(data.subarray(0, 1024)).toString('latin1').includes('%PDF-')) throw new ImportError(t('The downloaded file is not a PDF.'))
    const metadata = await readPDFMetadata(data)

    const id = existing?.id ?? randomUUID()
    const directory = await this.store.ensurePaperDirectory(id)
    const file = join(directory, 'paper.pdf')
    try {
      await atomicWriteFile(file, data)
      const timestamp = now()
      const attachment: Attachment = { id: randomUUID(), paperId: id, kind: 'pdf', source: 'webPage', filename: 'paper.pdf', createdAt: timestamp }
      if (existing) {
        const patch: Partial<Paper> = clipFields(clip.metadata, existing)
        if (!existing.pdfUrl) patch.pdfUrl = pdfURL.toString()
        if (!existing.arxivId && metadata.arxiv) Object.assign(patch, { arxivId: metadata.arxiv.baseId, arxivVersion: metadata.arxiv.version })
        if (!existing.doi && !patch.doi && !metadata.arxiv && metadata.doi) patch.doi = metadata.doi
        await this.store.batch(async () => {
          await this.store.addAttachment(attachment)
          await this.store.updatePaper(id, patch)
        })
        return { paper: this.store.paper(id), existing: false }
      }
      // The page's own metadata, which the reader may have edited, comes before what the PDF
      // says about itself.
      const paper: Paper = {
        id, title: clip.title || metadata.title || fallbackWebPageTitle(pdfURL, t('Untitled Web Page')),
        abstract: '', authors: metadata.authors, categories: [], tags: [], isFavorite: false,
        arxivId: metadata.arxiv?.baseId, arxivVersion: metadata.arxiv?.version, doi: metadata.arxiv ? undefined : metadata.doi,
        pdfUrl: pdfURL.toString(), htmlUrl: pageURL.toString(), createdAt: timestamp, modifiedAt: timestamp,
        ...clipFields(clip.metadata)
      }
      await this.store.addPaper(paper, [attachment])
      return { paper, existing: false }
    } catch (error) {
      await (existing ? rm(file, { force: true }) : rm(directory, { recursive: true, force: true }))
      throw error
    }
  }

  private clipURL(rawValue: string): URL {
    const t = this.translator()
    try {
      return normalizeWebPageURL(rawValue)
    } catch (error) {
      throw new ImportError((error as { code?: string }).code === 'unsupportedScheme' ? t('Only http:// or https:// page URLs are supported.') : t('Please enter a valid web page URL.'))
    }
  }

  private hasAttachment(paperId: string, kind: Attachment['kind']): boolean {
    return this.store.attachments(paperId).some((item) => item.kind === kind)
  }

  private async fetchResource(url: string, signal: AbortSignal): Promise<{ data: Uint8Array; contentType: string } | undefined> {
    const response = await fetch(url, { headers: browserHeaders('resource'), signal })
    if (!response.ok) return undefined
    const length = Number(response.headers.get('content-length') ?? 0)
    if (length > 20 * 1024 * 1024) return undefined
    return { data: new Uint8Array(await response.arrayBuffer()), contentType: response.headers.get('content-type') ?? '' }
  }

  // MARK: Local files

  async importLocalPDF(path: string): Promise<Paper> {
    const t = this.translator()
    if (extname(path).toLowerCase() !== '.pdf') throw new ImportError(t('Unsupported file: %@', basename(path)))
    // Paths may come from a drop in the renderer, so only real PDF files are accepted.
    const handle = await open(path, 'r')
    try {
      const header = Buffer.alloc(5)
      await handle.read(header, 0, 5, 0)
      if (header.toString('latin1') !== '%PDF-') throw new ImportError(t('Unsupported file: %@', basename(path)))
    } finally {
      await handle.close()
    }
    const id = randomUUID()
    const directory = await this.store.ensurePaperDirectory(id)
    try {
      await copyFile(path, join(directory, 'paper.pdf'))
      const metadata = await readPDFMetadata(new Uint8Array(await readFile(join(directory, 'paper.pdf'))))
      const timestamp = now()
      const paper: Paper = {
        id,
        title: metadata.title || basename(path, extname(path)) || t('Untitled PDF'),
        abstract: '',
        authors: metadata.authors,
        categories: [],
        tags: [],
        isFavorite: false,
        arxivId: metadata.arxiv?.baseId,
        arxivVersion: metadata.arxiv?.version,
        doi: metadata.doi,
        createdAt: timestamp,
        modifiedAt: timestamp
      }
      await this.store.addPaper(paper, [{ id: randomUUID(), paperId: id, kind: 'pdf', source: 'localImport', filename: 'paper.pdf', createdAt: timestamp }])
      return paper
    } catch (error) {
      await rm(directory, { recursive: true, force: true })
      throw error
    }
  }
}

/** The page's metadata for a new paper, or only what an existing `paper` lacks, so a second clip does not undo the reader's edits. */
function clipFields(metadata: ClipMetadata, paper?: Paper): Partial<Paper> {
  const fields: Partial<Paper> = {}
  if (metadata.authors.length && !paper?.authors.length) fields.authors = metadata.authors
  const doi = metadata.doi ? extractDOI(metadata.doi) : undefined
  if (doi && !paper?.doi) fields.doi = doi
  if (metadata.abstract && !paper?.abstract) fields.abstract = metadata.abstract
  const publishedAt = metadata.publishedDate ? parseClipDate(metadata.publishedDate) : undefined
  if (publishedAt && !paper?.publishedAt) fields.publishedAt = publishedAt
  return fields
}

export function parseArxivAtom(xml: string): ArxivMetadata | undefined {
  const $ = cheerio.load(xml, { xml: true })
  const entry = $('entry').first()
  if (!entry.length) return undefined
  const idURL = clean(entry.children('id').first().text())
  const idMatch = idURL.match(/abs\/(.+?)(v\d+)?$/)
  if (!idMatch) return undefined
  const title = clean(entry.children('title').first().text())
  if (!title || /^error$/i.test(title)) return undefined
  const pdfLink = entry.find('link[title="pdf"]').attr('href') ?? entry.find('link[type="application/pdf"]').attr('href')
  return {
    arxivId: idMatch[1],
    version: idMatch[2],
    title,
    abstract: clean(entry.children('summary').first().text()),
    authors: entry.find('author > name').map((_, element) => clean($(element).text())).get().filter(Boolean),
    categories: entry.find('category').map((_, element) => $(element).attr('term') ?? '').get().filter(Boolean),
    publishedAt: clean(entry.children('published').first().text()) || undefined,
    updatedAt: clean(entry.children('updated').first().text()) || undefined,
    pdfUrl: pdfLink?.replace(/^http:/, 'https:'),
    absUrl: idURL.replace(/^http:/, 'https:')
  }
}

function parseArxivAbsPage(html: string, identifier: ArxivIdentifier): ArxivMetadata | undefined {
  const $ = cheerio.load(html)
  const meta = (name: string): string[] => $(`meta[name="${name}"]`).map((_, element) => clean($(element).attr('content'))).get().filter(Boolean)
  const title = meta('citation_title')[0]
  if (!title) return undefined
  const authors = meta('citation_author').map((author) => {
    const [family, given] = author.split(',').map((part) => part.trim())
    return given ? `${given} ${family}` : family
  })
  const date = meta('citation_date')[0]
  return {
    arxivId: identifier.baseId,
    version: identifier.version,
    title,
    abstract: meta('citation_abstract')[0] ?? clean($('blockquote.abstract').text().replace(/^Abstract:/, '')),
    authors,
    categories: [],
    publishedAt: date ? new Date(date.replace(/\//g, '-')).toISOString() : undefined,
    pdfUrl: meta('citation_pdf_url')[0] ?? `https://arxiv.org/pdf/${arxivQueryId(identifier)}`,
    absUrl: `https://arxiv.org/abs/${identifier.baseId}`
  }
}

/**
 * Lightweight identification from the Info dictionary and the first pages' text. PDF text is
 * never treated as a stable full-text structure.
 */
export async function readPDFMetadata(data: Uint8Array): Promise<{ title?: string; authors: string[]; arxiv?: ArxivIdentifier; doi?: string; pageCount: number; hasText: boolean }> {
  try {
    const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs')
    const loadingTask = pdfjs.getDocument({ data: data.slice(), useSystemFonts: false, standardFontDataUrl: standardFontDataURL() })
    const document = await loadingTask.promise
    const { info } = await document.getMetadata().catch(() => ({ info: {} as Record<string, unknown> }))
    const infoRecord = info as Record<string, unknown>
    const pages: string[] = []
    let hasText = false
    // A scanned PDF has no text on any page; stop after a few instead of
    // walking every page of a hundreds-of-pages document. The first three
    // pages cover the identifier extraction either way.
    const textPageLimit = Math.min(document.numPages, 10)
    for (let pageNumber = 1; pageNumber <= textPageLimit; pageNumber += 1) {
      const content = await (await document.getPage(pageNumber)).getTextContent()
      const text = pdfPageText(content)
      if (/\S/u.test(text)) hasText = true
      if (pageNumber <= 3) pages.push(text)
      if (hasText && pageNumber >= 3) break
    }
    const strings = Object.values(infoRecord).filter((value): value is string => typeof value === 'string')
    const searchable = [...pages, ...strings].join('\n')
    const title = clean(typeof infoRecord.Title === 'string' ? infoRecord.Title : '') || undefined
    const author = clean(typeof infoRecord.Author === 'string' ? infoRecord.Author : '')
    const result = {
      title: title && !/^(untitled|microsoft word|\s*)$/i.test(title) ? title : undefined,
      authors: author ? [author] : [],
      arxiv: extractArxivIdentifier(searchable),
      doi: extractDOI(searchable),
      pageCount: document.numPages,
      hasText
    }
    await loadingTask.destroy()
    return result
  } catch {
    return { authors: [], pageCount: 0, hasText: false }
  }
}

/** The page count alone, without any text scanning. 0 when the PDF is unreadable. */
export async function pdfPageCount(data: Uint8Array): Promise<number> {
  try {
    const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs')
    const loadingTask = pdfjs.getDocument({ data: data.slice(), useSystemFonts: false, standardFontDataUrl: standardFontDataURL() })
    const document = await loadingTask.promise
    const pageCount = document.numPages
    await loadingTask.destroy()
    return pageCount
  } catch {
    return 0
  }
}

/**
 * pdf.js needs its standard fonts to read text set in the 14 standard PDF fonts. In Node it
 * reads them with fs.readFile, so this is a directory path rather than a URL, and packaged
 * builds unpack the fonts outside the asar archive.
 */
export function standardFontDataURL(): string {
  return pdfjsDataDirectory('standard_fonts')
}

/** pdf.js's WebAssembly image decoders (JBIG2, JPEG 2000), needed to render scanned pages. */
export function wasmDataURL(): string {
  return pdfjsDataDirectory('wasm')
}

function pdfjsDataDirectory(name: string): string {
  const directory = join(dirname(require.resolve('pdfjs-dist/package.json')), name).replace(/app\.asar([\\/])/, 'app.asar.unpacked$1')
  return pdfjsResourceBase(directory)
}
