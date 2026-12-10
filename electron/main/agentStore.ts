import { randomUUID } from 'node:crypto'
import { readFile, readdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { agentThreadVersion, threadSummary, type AgentSeedContext, type AgentThread, type AgentThreadSummary } from '../../shared/agent'
import { atomicWriteFile } from './files'

// Research agent conversations, as native `ResearchAgentStore`: one JSON file per thread in
// `Agent/threads/`, a rebuildable `index.json` of summaries, and the open thread in
// `state.json`. Not in library.json and not in the paper folders: deleting a paper keeps the
// conversations that cite it, and nothing here is synced.

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
/** 2: summaries carry the paper or writing a conversation started from. An index of
 * another version is rebuilt from the thread files. */
const agentIndexVersion = 2

export class AgentThreadNotFoundError extends Error {}
export class AgentThreadVersionError extends Error {}

export class AgentStore {
  private queue: Promise<unknown> = Promise.resolve()

  constructor(readonly root: string) {}

  private get threadsDirectory(): string { return join(this.root, 'threads') }
  private get indexPath(): string { return join(this.root, 'index.json') }
  private get statePath(): string { return join(this.root, 'state.json') }

  private threadPath(id: string): string {
    if (!uuid.test(id)) throw new Error('Invalid conversation identifier')
    return join(this.threadsDirectory, `${id.toLowerCase()}.json`)
  }

  private serialize<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.queue.then(operation)
    this.queue = next.catch(() => undefined)
    return next
  }

  private async readThread(id: string): Promise<AgentThread> {
    let text: string
    try {
      text = await readFile(this.threadPath(id), 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new AgentThreadNotFoundError(id)
      throw error
    }
    const thread = JSON.parse(text) as AgentThread
    if (!thread || typeof thread.id !== 'string' || !Array.isArray(thread.turns)) throw new Error('The conversation file is not readable.')
    return thread
  }

  load(id: string): Promise<AgentThread> {
    return this.serialize(() => this.readThread(id))
  }

  /** Summaries, most recently updated first; rebuilt from the thread files when the index is stale. */
  list(): Promise<AgentThreadSummary[]> {
    return this.serialize(async () => {
      const files = await this.threadFiles()
      if (!files.length) return []
      try {
        const index = JSON.parse(await readFile(this.indexPath, 'utf8')) as { version?: number; threads?: AgentThreadSummary[] }
        const ids = new Set(files.map((file) => file.slice(0, -5)))
        if (index.version === agentIndexVersion && Array.isArray(index.threads) && index.threads.length === files.length && index.threads.every((summary) => ids.has(summary.id.toLowerCase()))) {
          return sorted(index.threads)
        }
      } catch {
        // Rebuilt below.
      }
      return this.rebuildIndex(files)
    })
  }

  create(seedContext?: AgentSeedContext, title = ''): Promise<AgentThread> {
    const now = new Date().toISOString()
    const thread: AgentThread = { version: agentThreadVersion, id: randomUUID(), title: title.trim(), isTitleEditedByUser: false, ...(seedContext ? { seedContext } : {}), turns: [], createdAt: now, updatedAt: now }
    return this.save(thread).then(() => thread)
  }

  /** Never overwrites a conversation saved by a newer version. */
  save(thread: AgentThread): Promise<void> {
    return this.serialize(async () => {
      const existing = await this.readThread(thread.id).catch(() => undefined)
      if (existing && existing.version > agentThreadVersion) throw new AgentThreadVersionError(thread.id)
      await atomicWriteFile(this.threadPath(thread.id), `${JSON.stringify(thread, null, 2)}\n`)
      const summaries = (await this.currentIndex()).filter((summary) => summary.id !== thread.id)
      await this.writeIndex([...summaries, threadSummary(thread)])
    })
  }

  /** Updates a thread as stored now, so a rename made meanwhile is kept. */
  async update(id: string, change: (thread: AgentThread) => void): Promise<AgentThread> {
    const thread = await this.load(id)
    if (thread.version > agentThreadVersion) throw new AgentThreadVersionError(id)
    change(thread)
    await this.save(thread)
    return thread
  }

  remove(id: string): Promise<void> {
    return this.serialize(async () => {
      await rm(this.threadPath(id), { force: true })
      await this.writeIndex((await this.currentIndex()).filter((summary) => summary.id !== id))
    })
  }

  async selectedThreadId(): Promise<string | undefined> {
    try {
      const value = (JSON.parse(await readFile(this.statePath, 'utf8')) as { selectedThreadId?: unknown }).selectedThreadId
      return typeof value === 'string' && uuid.test(value) ? value : undefined
    } catch {
      return undefined
    }
  }

  setSelectedThreadId(id: string | undefined): Promise<void> {
    return this.serialize(() => atomicWriteFile(this.statePath, `${JSON.stringify(id ? { selectedThreadId: id } : {})}\n`))
  }

  private async threadFiles(): Promise<string[]> {
    const names = await readdir(this.threadsDirectory).catch(() => [] as string[])
    return names.filter((name) => name.endsWith('.json') && uuid.test(name.slice(0, -5)))
  }

  private async currentIndex(): Promise<AgentThreadSummary[]> {
    try {
      const index = JSON.parse(await readFile(this.indexPath, 'utf8')) as { version?: number; threads?: AgentThreadSummary[] }
      if (index.version === agentIndexVersion && Array.isArray(index.threads)) return index.threads
    } catch {
      // Rebuilt below.
    }
    return this.rebuildIndex(await this.threadFiles())
  }

  private async rebuildIndex(files: string[]): Promise<AgentThreadSummary[]> {
    const summaries: AgentThreadSummary[] = []
    for (const file of files) {
      try {
        summaries.push(threadSummary(JSON.parse(await readFile(join(this.threadsDirectory, file), 'utf8')) as AgentThread))
      } catch {
        // An unreadable file is left alone and not listed.
      }
    }
    await this.writeIndex(summaries)
    return sorted(summaries)
  }

  private writeIndex(summaries: AgentThreadSummary[]): Promise<void> {
    return atomicWriteFile(this.indexPath, `${JSON.stringify({ version: agentIndexVersion, threads: sorted(summaries) }, null, 2)}\n`)
  }
}

function sorted(summaries: AgentThreadSummary[]): AgentThreadSummary[] {
  return [...summaries].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id))
}
