import {
  homeResumeEntryLimit,
  homeResumeSnippetsKey,
  resumeFromSentenceStart,
  resumeSnippetFromBlocks
} from '../../shared/home'
import type { ReadingFocus } from '../readers/readingFocus'

export interface ResumeEntry {
  text?: string
  date: string
}

export class ReadingResumeStore {
  private entries = new Map<string, ResumeEntry>()
  private dirty = false
  private readonly storageKey: string
  private readonly storage?: Pick<Storage, 'getItem' | 'setItem'>

  constructor(
    storage: Pick<Storage, 'getItem' | 'setItem'> | undefined = typeof localStorage !== 'undefined' ? localStorage : undefined,
    storageKey = homeResumeSnippetsKey
  ) {
    this.storage = storage
    this.storageKey = storageKey
    this.reload()
  }

  reload(): void {
    this.entries.clear()
    this.dirty = false
    if (!this.storage) return
    try {
      const raw = this.storage.getItem(this.storageKey)
      if (!raw) return
      const parsed = JSON.parse(raw) as Record<string, ResumeEntry>
      if (!parsed || typeof parsed !== 'object') return
      for (const [paperId, entry] of Object.entries(parsed)) {
        if (entry && typeof entry.date === 'string') {
          this.entries.set(paperId, { text: typeof entry.text === 'string' ? entry.text : undefined, date: entry.date })
        }
      }
    } catch {
      // Malformed cached snippets are ignored.
    }
  }

  noteFocus(focus: ReadingFocus | null, now = new Date().toISOString()): void {
    if (!focus) return
    const text = resumeSnippetFromBlocks(focus.blocks)
    if (!text || this.entries.get(focus.paperId)?.text === text) return
    this.entries.set(focus.paperId, { text, date: now })
    this.dirty = true
  }

  noteOpened(paperId: string, now = new Date().toISOString()): void {
    const existing = this.entries.get(paperId)
    this.entries.set(paperId, { text: existing?.text, date: now })
    this.dirty = true
  }

  text(paperId: string): string | undefined {
    const saved = this.entries.get(paperId)?.text
    return saved ? resumeFromSentenceStart(saved) : undefined
  }

  openedAt(): Record<string, string> {
    const result: Record<string, string> = {}
    for (const [paperId, entry] of this.entries) {
      result[paperId] = entry.date
    }
    return result
  }

  flush(): void {
    if (!this.dirty || !this.storage) return
    this.dirty = false
    const kept = [...this.entries.entries()]
      .sort((lhs, rhs) => rhs[1].date.localeCompare(lhs[1].date))
      .slice(0, homeResumeEntryLimit)
    this.entries = new Map(kept)
    const encoded: Record<string, ResumeEntry> = {}
    for (const [paperId, entry] of kept) {
      encoded[paperId] = entry
    }
    try {
      this.storage.setItem(this.storageKey, JSON.stringify(encoded))
    } catch {
      // Storage quota failures should not block navigation.
    }
  }
}

export const readingResumeStore = new ReadingResumeStore()
