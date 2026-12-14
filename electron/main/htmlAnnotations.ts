import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { HtmlAnnotationRecord } from '../../shared/types'
import { wholeSecondDate } from '../../shared/pdfAnnotationGeometry'
import { atomicWriteFile } from './files'
import type { FreddieStore } from './store'

export const htmlAnnotationVersion = 1
const kinds = ['highlight', 'underline', 'strikeOut']
const colors = ['yellow', 'green', 'blue', 'red', 'purple']
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i
const date = (value: unknown): boolean => typeof value === 'string' && !Number.isNaN(Date.parse(value))

/** Native `HTMLAnnotationRecord`'s shape; anything else is dropped rather than stored. */
export function isHtmlAnnotationRecord(value: unknown): value is HtmlAnnotationRecord {
  const record = value as HtmlAnnotationRecord
  return Boolean(record) && typeof record === 'object' && typeof record.id === 'string' && uuid.test(record.id) &&
    kinds.includes(record.kind) && colors.includes(record.color) &&
    typeof record.htmlSelector === 'string' && record.htmlSelector.length > 0 &&
    typeof record.quote === 'string' && record.quote.length > 0 &&
    typeof record.prefix === 'string' && typeof record.suffix === 'string' &&
    date(record.createdAt) && date(record.modifiedAt)
}

/**
 * Web page highlights, beside the PDF annotation sidecars in the paper's `notes` folder and in
 * native Freddie's file shape (`notes/html-annotations-{ATTACHMENT}.json`, version 1). Not
 * synced: sync carries only PDF annotations. A file from a newer version is read for display
 * and never overwritten.
 */
export class HtmlAnnotationStore {
  constructor(private readonly store: FreddieStore) {}

  sidecarPath(paperId: string, attachmentId: string): string {
    if (!uuid.test(attachmentId)) throw new Error('Invalid attachment identifier')
    return join(this.store.paperDirectory(paperId), 'notes', `html-annotations-${attachmentId.toUpperCase()}.json`)
  }

  async list(paperId: string, attachmentId: string): Promise<{ records: HtmlAnnotationRecord[]; writable: boolean }> {
    this.store.attachment(paperId, attachmentId)
    let sidecar: { version?: unknown; paperID?: unknown; attachmentID?: unknown; annotations?: unknown }
    try {
      sidecar = JSON.parse(await readFile(this.sidecarPath(paperId, attachmentId), 'utf8')) as typeof sidecar
    } catch (error) {
      // A missing file is an empty list; an unreadable one is left alone.
      return { records: [], writable: (error as NodeJS.ErrnoException).code === 'ENOENT' }
    }
    if (String(sidecar.paperID).toLowerCase() !== paperId.toLowerCase() || String(sidecar.attachmentID).toLowerCase() !== attachmentId.toLowerCase()) {
      return { records: [], writable: false }
    }
    const records = Array.isArray(sidecar.annotations) ? sidecar.annotations.filter(isHtmlAnnotationRecord) : []
    return { records, writable: typeof sidecar.version === 'number' && sidecar.version <= htmlAnnotationVersion }
  }

  async save(paperId: string, attachmentId: string, records: HtmlAnnotationRecord[]): Promise<HtmlAnnotationRecord[]> {
    const current = await this.list(paperId, attachmentId)
    if (!current.writable) throw new Error('This annotation file was created by a newer version of Freddie.')
    const seen = new Set<string>()
    const valid = records.filter((record) => isHtmlAnnotationRecord(record) && !seen.has(record.id.toUpperCase()) && seen.add(record.id.toUpperCase()))
    await atomicWriteFile(this.sidecarPath(paperId, attachmentId), htmlAnnotationSidecarJSON(paperId, attachmentId, valid))
    return valid
  }
}

/** Keys in the order native's `sortedKeys` encoder writes them; whole-second dates, which native's ISO 8601 decoder needs. */
export function htmlAnnotationSidecarJSON(paperId: string, attachmentId: string, records: HtmlAnnotationRecord[]): string {
  const annotations = records.map((record) => ({
    color: record.color,
    createdAt: wholeSecondDate(new Date(record.createdAt)),
    htmlSelector: record.htmlSelector,
    id: record.id.toUpperCase(),
    kind: record.kind,
    modifiedAt: wholeSecondDate(new Date(record.modifiedAt)),
    prefix: record.prefix,
    quote: record.quote,
    suffix: record.suffix
  }))
  const sidecar = {
    annotations,
    attachmentID: attachmentId.toUpperCase(),
    modifiedAt: wholeSecondDate(),
    paperID: paperId.toUpperCase(),
    version: htmlAnnotationVersion
  }
  return `${JSON.stringify(sidecar, null, 2)}\n`
}
