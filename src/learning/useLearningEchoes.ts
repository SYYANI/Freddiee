import { useEffect, useState } from 'react'
import type { LearningEcho, LearningQuery } from '../../shared/learning'
import type { ReadingFocus } from '../readers/readingFocus'
import { readingFocusStore } from './stores'

const empty: LearningEcho[] = []
const searchDelay = 600

export function useLearningRevision(): number {
  const [revision, setRevision] = useState(0)
  useEffect(() => window.freddie.learning.onChange(() => setRevision((value) => value + 1)), [])
  return revision
}

export interface ReadingEchoes {
  paperId: string
  attachmentId: string
  echoes: LearningEcho[]
}

const hasText = (focus: ReadingFocus | null): focus is ReadingFocus => Boolean(focus?.blocks.length)
const sameEchoes = (a: LearningEcho[], b: LearningEcho[]): boolean => JSON.stringify(a) === JSON.stringify(b)

/** Echoes for what the reader of `paperId` has on screen. The screen is read from
 * `readingFocusStore`, so scrolling re-renders the caller only when the echoes change. */
export function useReadingEchoes(paperId: string | undefined): ReadingEchoes | null {
  const revision = useLearningRevision()
  const [result, setResult] = useState<ReadingEchoes | null>(null)
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined
    let generation = 0
    const search = (focus: ReadingFocus | null): void => {
      clearTimeout(timer)
      const current = ++generation
      if (!paperId || !hasText(focus) || focus.paperId !== paperId) {
        setResult((previous) => previous === null ? previous : null)
        return
      }
      timer = setTimeout(() => {
        void window.freddie.learning.echoes(focus).then((echoes) => {
          if (current !== generation) return
          setResult((previous) => previous && previous.paperId === focus.paperId && previous.attachmentId === focus.attachmentId && sameEchoes(previous.echoes, echoes)
            ? previous : { paperId: focus.paperId, attachmentId: focus.attachmentId, echoes })
        }).catch(() => {
          if (current === generation) setResult(null)
        })
      }, searchDelay)
    }
    search(readingFocusStore.get())
    const unsubscribe = readingFocusStore.subscribe(search)
    return () => { unsubscribe(); clearTimeout(timer); generation += 1 }
  }, [paperId, revision])
  return result?.paperId === paperId ? result : null
}

/** Echoes for the paragraph at the writing caret. */
export function useWritingEchoes(query: Extract<LearningQuery, { writingId: string }> | null): LearningEcho[] {
  const revision = useLearningRevision()
  const key = query ? JSON.stringify([query.writingId, query.paragraph, query.fullText.length]) : ''
  const [result, setResult] = useState<{ writingId: string; echoes: LearningEcho[] }>()
  useEffect(() => {
    if (!query || !query.paragraph.trim()) {
      setResult(undefined)
      return
    }
    let current = true
    const timer = setTimeout(() => {
      void window.freddie.learning.echoes(query).then((echoes) => {
        if (current) setResult((previous) => previous?.writingId === query.writingId && sameEchoes(previous.echoes, echoes) ? previous : { writingId: query.writingId, echoes })
      }).catch(() => {
        if (current) setResult(undefined)
      })
    }, searchDelay)
    return () => { current = false; clearTimeout(timer) }
  }, [key, revision])
  return query && result?.writingId === query.writingId && query.paragraph.trim() ? result.echoes : empty
}
