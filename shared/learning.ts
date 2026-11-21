export type LearningEventKind = 'highlight' | 'note' | 'translation' | 'explanation' | 'question' | 'citation'

export interface LearningEvent {
  id: string
  subject: string
  paperID: string
  kind: LearningEventKind
  occurredAt: string
  isBackfilled: boolean
  attachmentID?: string
  pageIndex?: number
  htmlSelector?: string
  quote?: string
  text?: string
  response?: string
  writingID?: string
  replaces?: string[]
}

export interface ReadingBlock { id: string; text: string }

export type LearningQuery =
  | { paperId: string; attachmentId: string; pageIndices: number[]; blocks: ReadingBlock[] }
  /** `fullText` is the whole writing: passages it already quotes anywhere are not echoes. */
  | { writingId: string; paragraph: string; fullText: string }

export interface LearningEcho {
  event: LearningEvent
  /** 0…1.1: words (or a concept on screen), plus at most 0.1 by meaning. */
  score: number
  sharedTerms: string[]
  conceptName?: string
  blockId?: string
}

export type LearningRecordItemKind = 'question' | 'concept' | 'takeaway'

/** One entry of a paper's organized record, as native Freddie's `LearningRecordItem`. */
export interface LearningRecordItem {
  id: string
  kind: LearningRecordItemKind
  title: string
  detail?: string
  isResolved: boolean
  isResolvedByUser: boolean
  evidence: string[]
  createdAt: string
  updatedAt: string
  isEditedByUser?: boolean
  aliases?: string[]
}

/** `Learning/papers/{paper UUID}.json`, as native Freddie's `PaperLearningRecord`. */
export interface PaperLearningRecord {
  version: number
  paperID: string
  organizedAt?: string
  modelName?: string
  processedEventIDs: string[]
  nextItemNumber: number
  items: LearningRecordItem[]
  removedItems?: LearningRecordItem[]
  /** Written by the old Learning tab list only; kept so older files round-trip. */
  lastSeenAt?: string
}

/** A concept from the organized records of one or more papers, grouped by normalized name. */
export interface LearningConcept {
  id: string
  name: string
  entries: Array<{ paperID: string; item: LearningRecordItem }>
  lookupCount: number
  isWrittenAbout: boolean
  updatedAt: string
  aliases: string[]
}

/** Concepts named in a selection, with the events behind their entries. */
export interface LearningRecall {
  concepts: LearningConcept[]
  events: Record<string, LearningEvent>
}

export interface LearningOpenQuestion {
  item: LearningRecordItem
  /** Where the question was asked; absent when no event behind it has a position. */
  target?: LearningEvent
}
