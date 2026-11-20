import { useEffect, useState } from 'react'
import type { LearningEcho, LearningQuery } from '../../shared/learning'

const empty: LearningEcho[] = []

export function useLearningRevision(): number {
  const [revision, setRevision] = useState(0)
  useEffect(() => window.freddie.learning.onChange(() => setRevision((value) => value + 1)), [])
  return revision
}

export function useLearningEchoes(query: LearningQuery | null): LearningEcho[] {
  const revision = useLearningRevision()
  const key = query ? JSON.stringify(query) : ''
  const context = query ? ('paperId' in query ? `${query.paperId}/${query.attachmentId}` : query.writingId) : ''
  const [result, setResult] = useState<{ context: string; echoes: LearningEcho[] }>()
  useEffect(() => {
    if (!query || ('paperId' in query ? !query.blocks.length : !query.paragraph.trim())) {
      setResult(undefined)
      return
    }
    let current = true
    const timer = setTimeout(() => {
      void window.freddie.learning.echoes(query).then((echoes) => {
        if (current) setResult({ context, echoes })
      }).catch(() => {
        if (current) setResult(undefined)
      })
    }, 600)
    return () => { current = false; clearTimeout(timer) }
  }, [key, revision])
  return result?.context === context && query && ('paperId' in query ? query.blocks.length : query.paragraph.trim()) ? result.echoes : empty
}
