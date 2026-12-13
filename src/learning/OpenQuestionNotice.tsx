import { useCallback, useEffect, useState } from 'react'
import type { LearningOpenQuestion } from '../../shared/learning'
import { useLanguage } from '../app/context'
import { Icon } from '../ui/Icon'
import { Button, IconButton } from '../ui/controls'
import { echoCitation } from './preview'

/** Seconds the notice stays when the reader does nothing with it. */
export const openQuestionDisplaySeconds = 10

// The main process remembers when each paper was last opened; a request repeated right away
// (an effect run twice) shares the first answer instead of counting as a second opening.
const recent = new Map<string, { at: number; request: Promise<LearningOpenQuestion[]> }>()

function requestOpenQuestions(paperId: string): Promise<LearningOpenQuestion[]> {
  const now = Date.now()
  const cached = recent.get(paperId)
  if (cached && now - cached.at < 2_000) return cached.request
  const request = window.freddie.learning.openQuestions(paperId)
  recent.set(paperId, { at: now, request })
  return request
}

/** Questions the reader left open in this paper, offered once when it is opened again. */
export function useOpenQuestions(paperId: string | undefined): [LearningOpenQuestion[], () => void] {
  const [questions, setQuestions] = useState<{ paperId: string; items: LearningOpenQuestion[] }>()
  useEffect(() => {
    setQuestions(undefined)
    if (!paperId) return
    let current = true
    void requestOpenQuestions(paperId).then((items) => {
      if (current) setQuestions({ paperId, items })
    }).catch(() => {})
    return () => { current = false }
  }, [paperId])
  const dismiss = useCallback(() => setQuestions(undefined), [])
  return [questions && questions.paperId === paperId ? questions.items : [], dismiss]
}

export function OpenQuestionNotice({ questions, onDismiss, onOpenCitation }: {
  questions: LearningOpenQuestion[]
  onDismiss: () => void
  onOpenCitation: (destination: string, title?: string, quote?: string) => void
}): JSX.Element {
  const { t } = useLanguage()
  const [listOpen, setListOpen] = useState(false)
  // Leaves by itself unless the reader is looking at the list.
  useEffect(() => {
    if (listOpen) return
    const timer = setTimeout(onDismiss, openQuestionDisplaySeconds * 1000)
    return () => clearTimeout(timer)
  }, [listOpen, onDismiss])
  return <div className="open-question-notice glass">
    <Icon name="questionmark.bubble" size={16} className="secondary" />
    <span>{t('Open questions from your last reading: %lld', questions.length)}</span>
    <Button small prominent onClick={() => setListOpen(!listOpen)}>{t('Show')}</Button>
    <IconButton icon="xmark" size={13} label={t('Close')} onClick={onDismiss} />
    {listOpen && <div className="open-question-list assistant-material" role="dialog">
      {questions.map(({ item, target }) => <button key={item.id} type="button" disabled={!target} onClick={() => {
        onDismiss()
        if (target) onOpenCitation(echoCitation(target), undefined, target.quote)
      }}>
        <span>{item.title}</span>
        {item.detail && <span className="secondary">{item.detail}</span>}
      </button>)}
    </div>}
  </div>
}
