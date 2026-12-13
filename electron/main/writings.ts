import { randomUUID } from 'node:crypto'
import { copyFile, mkdir, readFile, readdir, rm, stat } from 'node:fs/promises'
import type { Stats } from 'node:fs'
import { basename, extname, join, resolve, sep } from 'node:path'
import type { WritingMetadata } from '../../shared/types'
import { citationRecords, citedPaperIds, deriveWritingTitle, wordCount } from '../../shared/writing'
import { atomicWriteFile } from './files'

const markdownFilename = 'writing.md'
const metadataFilename = 'meta.json'
/** A save writes the Markdown just before the metadata. */
const stalenessToleranceMs = 2000

/**
 * Writings are Markdown files under `Writings/<id>/` rather than rows in library.json, so
 * a writing survives any library schema change; `meta.json` only caches what lists need.
 */
export class WritingStore {
  /** Parsed metadata by writing, keyed by the file stamps it was read with. */
  private readonly cache = new Map<string, { stamp: string; metadata: WritingMetadata }>()

  constructor(readonly root: string) {}

  directory(id: string): string {
    if (!/^[0-9a-f-]{36}$/i.test(id)) throw new Error('Invalid writing identifier')
    return join(this.root, id)
  }

  markdownPath(id: string): string {
    return join(this.directory(id), markdownFilename)
  }

  /** Resolves a path inside a writing's folder, such as an inserted image. */
  resolve(id: string, relativePath: string): string {
    const directory = resolve(this.directory(id))
    const candidate = resolve(directory, relativePath)
    if (!candidate.startsWith(`${directory}${sep}`)) throw new Error('Invalid writing path')
    return candidate
  }

  async loadAll(): Promise<WritingMetadata[]> {
    let entries: string[]
    try {
      entries = await readdir(this.root)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw error
    }
    const ids = entries.filter((entry) => /^[0-9a-f-]{36}$/i.test(entry))
    for (const id of this.cache.keys()) if (!ids.includes(id)) this.cache.delete(id)
    const loaded = await Promise.all(ids.map((id) => this.loadMetadata(id).catch(() => undefined)))
    const writings = loaded.filter((metadata): metadata is WritingMetadata => Boolean(metadata))
    return writings.sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt))
  }

  private async loadMetadata(id: string): Promise<WritingMetadata | undefined> {
    const markdownPath = this.markdownPath(id)
    const metadataPath = join(this.directory(id), metadataFilename)
    let markdownStat
    try {
      markdownStat = await stat(markdownPath)
    } catch {
      this.cache.delete(id)
      return undefined
    }
    const metadataStat = await stat(metadataPath).catch(() => undefined)
    // Sync and other apps write these files directly, so the stamps, not our own saves, decide freshness.
    const stamp = `${markdownStat.mtimeMs}:${markdownStat.size}:${metadataStat?.mtimeMs ?? ''}:${metadataStat?.size ?? ''}`
    const hit = this.cache.get(id)
    if (hit?.stamp === stamp) return hit.metadata
    const metadata = await this.readMetadata(id, markdownPath, metadataPath, markdownStat, metadataStat)
    this.cache.set(id, { stamp, metadata })
    return metadata
  }

  private async readMetadata(
    id: string,
    markdownPath: string,
    metadataPath: string,
    markdownStat: Stats,
    metadataStat: Stats | undefined
  ): Promise<WritingMetadata> {
    let createdAt = markdownStat.birthtime.toISOString()
    let modifiedAt = markdownStat.mtime.toISOString()
    try {
      if (metadataStat && markdownStat.mtimeMs - metadataStat.mtimeMs <= stalenessToleranceMs) {
        const cached = JSON.parse(await readFile(metadataPath, 'utf8')) as WritingMetadata & { citationCacheVersion?: number }
        if (cached.id === id) {
          if (cached.citationCacheVersion === 1 && Array.isArray(cached.citations)) return cached
          // Cache upgrades must keep the original synchronized creation and modification dates.
          if (typeof cached.createdAt === 'string' && Number.isFinite(Date.parse(cached.createdAt))) createdAt = cached.createdAt
          if (typeof cached.modifiedAt === 'string' && Number.isFinite(Date.parse(cached.modifiedAt))) modifiedAt = cached.modifiedAt
        }
      }
    } catch {
      // Rebuild below.
    }
    const markdown = await readFile(markdownPath, 'utf8')
    const metadata = makeMetadata(id, markdown, createdAt, modifiedAt)
    await atomicWriteFile(metadataPath, `${JSON.stringify(metadata, null, 2)}\n`)
    return metadata
  }

  async create(markdown = ''): Promise<WritingMetadata> {
    const id = randomUUID()
    return this.save(id, markdown, new Date().toISOString())
  }

  async loadMarkdown(id: string): Promise<string> {
    return readFile(this.markdownPath(id), 'utf8')
  }

  async save(id: string, markdown: string, createdAt: string, modifiedAt = new Date()): Promise<WritingMetadata> {
    const directory = this.directory(id)
    await mkdir(directory, { recursive: true })
    await atomicWriteFile(join(directory, markdownFilename), markdown)
    const metadata = makeMetadata(id, markdown, createdAt, modifiedAt.toISOString())
    await atomicWriteFile(join(directory, metadataFilename), `${JSON.stringify(metadata, null, 2)}\n`)
    return metadata
  }

  async delete(id: string, moveToTrash: (path: string) => Promise<void>): Promise<void> {
    const directory = this.directory(id)
    try {
      await moveToTrash(directory)
    } catch {
      await rm(directory, { recursive: true, force: true })
    }
  }

  /** Copies an image into the writing's `assets/` folder, as native Freddie does, and returns the path to link it with. */
  async importImage(id: string, source: string): Promise<string> {
    const imagesDirectory = join(this.directory(id), 'assets')
    await mkdir(imagesDirectory, { recursive: true })
    const extension = extname(source).toLowerCase() || '.png'
    const base = basename(source, extname(source)).replace(/[^\p{L}\p{N}_-]+/gu, '-').slice(0, 60) || 'image'
    let name = `${base}${extension}`
    let index = 2
    for (;;) {
      try {
        await stat(join(imagesDirectory, name))
        name = `${base}-${index}${extension}`
        index += 1
      } catch {
        break
      }
    }
    await copyFile(source, join(imagesDirectory, name))
    return `assets/${name}`
  }
}

export function makeMetadata(id: string, markdown: string, createdAt: string, modifiedAt: string): WritingMetadata & { citationCacheVersion: 1 } {
  return {
    citationCacheVersion: 1,
    id,
    title: deriveWritingTitle(markdown),
    createdAt,
    modifiedAt,
    citedPaperIds: citedPaperIds(markdown),
    wordCount: wordCount(markdown),
    citations: citationRecords(markdown)
  }
}
