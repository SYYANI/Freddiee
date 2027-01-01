import { access, mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  artifactFromJSON,
  encodeArtifact,
  encodeNotebook,
  isArtifactReadOnly,
  isNotebookReadOnly,
  isoSeconds,
  parseNotebook,
  PracticeNotebookError,
  type InteractiveArtifact,
  type InteractiveRevisionOrigin,
  type PracticeNotebook
} from '../../shared/practice'
import { atomicWriteFile } from './files'

// Artifacts on disk, in native Freddie's layout: `Artifacts/{paper}/practice.ipynb` and
// `Artifacts/{paper}/interactive/{artifact}/` (`meta.json`, `index.html`, `versions/v{n}.html`).
// Not in the paper's folder and not in library.json: deleting a book keeps the code written
// for it, as native does, and nothing here is synced.

const exists = async (path: string): Promise<boolean> => {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}

const isUUID = (value: string): boolean => /^[0-9a-f-]{36}$/i.test(value)

export class InteractiveArtifactError extends Error {
  constructor(readonly code: 'readOnly' | 'notFound', message = code) {
    super(message)
  }
}

export class PracticeNotebookStore {
  static readonly fileName = 'practice.ipynb'

  constructor(readonly root: string) {}

  directory(paperId: string): string {
    if (!isUUID(paperId)) throw new Error('Invalid identifier')
    return join(this.root, paperId)
  }

  notebookPath(paperId: string): string {
    return join(this.directory(paperId), PracticeNotebookStore.fileName)
  }

  /** Undefined when the book has no notebook yet. */
  async load(paperId: string): Promise<PracticeNotebook | undefined> {
    const path = this.notebookPath(paperId)
    if (!await exists(path)) return undefined
    return parseNotebook(await readFile(path, 'utf8'))
  }

  async save(notebook: PracticeNotebook, paperId: string): Promise<void> {
    if (isNotebookReadOnly(notebook)) throw new PracticeNotebookError('readOnly')
    await mkdir(this.directory(paperId), { recursive: true })
    await atomicWriteFile(this.notebookPath(paperId), encodeNotebook(notebook))
  }

  async exists(paperId: string): Promise<boolean> {
    return exists(this.notebookPath(paperId))
  }
}

export class InteractiveArtifactStore {
  constructor(readonly root: string) {}

  listDirectory(paperId: string): string {
    if (!isUUID(paperId)) throw new Error('Invalid identifier')
    return join(this.root, paperId, 'interactive')
  }

  directory(artifactId: string, paperId: string): string {
    if (!isUUID(artifactId)) throw new Error('Invalid identifier')
    return join(this.listDirectory(paperId), artifactId)
  }

  metaPath(artifactId: string, paperId: string): string {
    return join(this.directory(artifactId, paperId), 'meta.json')
  }

  documentPath(artifactId: string, paperId: string): string {
    return join(this.directory(artifactId, paperId), 'index.html')
  }

  versionPath(version: number, artifactId: string, paperId: string): string {
    return join(this.directory(artifactId, paperId), 'versions', `v${Math.trunc(version)}.html`)
  }

  /** The book's artifacts, newest first. Folders without a readable `meta.json` are skipped. */
  async list(paperId: string): Promise<InteractiveArtifact[]> {
    let entries: string[]
    try {
      entries = await readdir(this.listDirectory(paperId))
    } catch {
      return []
    }
    const artifacts = await Promise.all(entries.filter(isUUID).map((id) => this.load(id, paperId).catch(() => undefined)))
    return artifacts.filter((item): item is InteractiveArtifact => Boolean(item)).sort((a, b) => b.createdAt.localeCompare(a.createdAt))
  }

  async load(artifactId: string, paperId: string): Promise<InteractiveArtifact> {
    let text: string
    try {
      text = await readFile(this.metaPath(artifactId, paperId), 'utf8')
    } catch {
      throw new InteractiveArtifactError('notFound')
    }
    const artifact = artifactFromJSON(JSON.parse(text))
    if (!artifact) throw new InteractiveArtifactError('notFound')
    return artifact
  }

  /** One version's HTML; the current version also lives in `index.html`. */
  async html(version: number, artifactId: string, paperId: string): Promise<string> {
    const versionPath = this.versionPath(version, artifactId, paperId)
    if (await exists(versionPath)) return readFile(versionPath, 'utf8')
    const index = this.documentPath(artifactId, paperId)
    if (!await exists(index)) throw new InteractiveArtifactError('notFound')
    return readFile(index, 'utf8')
  }

  /** Writes a new artifact with its first version; `meta.json` last, so a listing never sees an
   * artifact without its page. */
  create(artifact: InteractiveArtifact, html: string, note: string | undefined, paperId: string, date = new Date()): Promise<InteractiveArtifact> {
    return this.appendVersion(html, 'generated', note, undefined, { ...artifact, versionCount: 0, currentVersion: 0, revisions: [] }, paperId, date)
  }

  /** Adds a version and makes it current. */
  async appendVersion(html: string, origin: InteractiveRevisionOrigin, note: string | undefined, summary: string | undefined, artifact: InteractiveArtifact, paperId: string, date = new Date()): Promise<InteractiveArtifact> {
    if (isArtifactReadOnly(artifact)) throw new InteractiveArtifactError('readOnly')
    const version = Math.max(artifact.versionCount, ...artifact.revisions.map((revision) => revision.version), 0) + 1
    const versionPath = this.versionPath(version, artifact.id, paperId)
    await mkdir(join(this.directory(artifact.id, paperId), 'versions'), { recursive: true })
    await atomicWriteFile(versionPath, html)
    await atomicWriteFile(this.documentPath(artifact.id, paperId), html)
    const stamp = isoSeconds(date)
    const updated: InteractiveArtifact = {
      ...artifact,
      revisions: [...artifact.revisions, { version, createdAt: stamp, origin, ...(note ? { note } : {}), ...(summary ? { summary } : {}) }],
      versionCount: version,
      currentVersion: version,
      updatedAt: stamp
    }
    await this.save(updated, paperId)
    return updated
  }

  /** Makes another version current again; nothing is deleted. */
  async selectVersion(version: number, artifact: InteractiveArtifact, paperId: string): Promise<InteractiveArtifact> {
    if (isArtifactReadOnly(artifact)) throw new InteractiveArtifactError('readOnly')
    const versionPath = this.versionPath(version, artifact.id, paperId)
    if (!await exists(versionPath)) throw new InteractiveArtifactError('notFound')
    await atomicWriteFile(this.documentPath(artifact.id, paperId), await readFile(versionPath, 'utf8'))
    const updated = { ...artifact, currentVersion: version }
    await this.save(updated, paperId)
    return updated
  }

  /** Writes `meta.json` atomically. */
  async save(artifact: InteractiveArtifact, paperId: string): Promise<void> {
    if (isArtifactReadOnly(artifact)) throw new InteractiveArtifactError('readOnly')
    await mkdir(this.directory(artifact.id, paperId), { recursive: true })
    await atomicWriteFile(this.metaPath(artifact.id, paperId), encodeArtifact(artifact))
  }

  /** Moves the artifact's folder to the Trash through `trash`. */
  async trash(artifactId: string, paperId: string, trash: (path: string) => Promise<void>): Promise<void> {
    const directory = this.directory(artifactId, paperId)
    if (await exists(directory)) await trash(directory)
  }
}

/** A small JSON file beside the artifacts (preferences, selections), written atomically. */
export async function readJSONFile<T>(path: string, fallback: T): Promise<T> {
  try {
    return JSON.parse(await readFile(path, 'utf8')) as T
  } catch {
    return fallback
  }
}

export async function writeJSONFile(path: string, value: unknown): Promise<void> {
  await atomicWriteFile(path, `${JSON.stringify(value, null, 2)}\n`)
}

export { writeFile }
