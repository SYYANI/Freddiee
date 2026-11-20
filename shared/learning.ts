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
  | { writingId: string; paragraph: string; citations: string[] }

export interface LearningEcho {
  event: LearningEvent
  sharedTerms: string[]
  conceptName?: string
  blockId?: string
}

export interface LearningConcept {
  name: string
  aliases: string[]
  events: LearningEvent[]
}
