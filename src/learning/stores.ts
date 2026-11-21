import type { NoteSelectionContext } from '../../shared/types'
import type { ReadingFocus } from '../readers/readingFocus'

/** A value that changes often (as the reader scrolls) and is read only by the few views
 * that need it, so those changes do not re-render the reader pane or the main window. */
export interface ValueStore<T> {
  get(): T
  set(value: T): void
  subscribe(listener: (value: T) => void): () => void
}

export function valueStore<T>(initial: T, equal: (a: T, b: T) => boolean = Object.is): ValueStore<T> {
  let value = initial
  const listeners = new Set<(value: T) => void>()
  return {
    get: () => value,
    set(next) {
      if (equal(value, next)) return
      value = next
      for (const listener of [...listeners]) listener(value)
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    }
  }
}

const sameJSON = <T>(a: T, b: T): boolean => a === b || JSON.stringify(a) === JSON.stringify(b)

/** The paragraphs on screen, reported by the reader of the main window. */
export const readingFocusStore = valueStore<ReadingFocus | null>(null, sameJSON)

/** Where the current selection is on screen, for the translation bubble only. */
export const selectionAnchorStore = valueStore<{ attachmentId: string; rect: NoteSelectionContext['rect'] } | null>(null, sameJSON)
