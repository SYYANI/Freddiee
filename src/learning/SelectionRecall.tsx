import { useEffect, useState } from 'react'
import type { LearningConcept } from '../../shared/learning'
import { useApp } from '../app/context'
import { alertError, errorText } from '../app/native'
import { IconButton, PromptSheet } from '../ui/controls'
import { NoteMarkdown } from '../ui/NoteMarkdown'
import { echoCitation } from './Echoes'
import { useLearningRevision } from './useLearningEchoes'

export function SelectionRecall({ quote, onOpenCitation }: {
  quote: string
  onOpenCitation: (destination: string, title?: string, quote?: string) => void
}): JSX.Element | null {
  const { snapshot, t } = useApp()
  const revision = useLearningRevision()
  const [concepts, setConcepts] = useState<LearningConcept[]>([])
  const [expanded, setExpanded] = useState<string>()
  const [renaming, setRenaming] = useState<string>()
  const selected = concepts.find((concept) => concept.name === expanded)
  useEffect(() => {
    if (quote.length > 240) return
    let current = true
    void window.freddie.learning.recall(quote).then((result) => {
      if (current) setConcepts(result)
    }).catch(() => {})
    return () => { current = false }
  }, [quote, revision])
  if (!concepts.length) return null
  return <div className="selection-recall">
    {selected && <div className="selection-recall-card assistant-material">
      <div className="echo-card-header">
        <strong>{selected.name}</strong>
        <IconButton icon="pencil" size={14} label={t('Rename Concept')} onClick={() => setRenaming(selected.name)} />
      </div>
      {selected.events.map((event) => {
        const paper = snapshot.papers.find((item) => item.id.toUpperCase() === event.paperID)
        return <article key={event.id}>
          <button type="button" className="echo-source" disabled={!paper}
            onClick={() => onOpenCitation(echoCitation(event), undefined, event.quote)}>{paper?.title ?? t('Paper no longer in library')}</button>
          {(event.response || event.text) && <NoteMarkdown className="echo-detail selectable" markdown={event.response ?? event.text ?? ''} />}
        </article>
      })}
    </div>}
    <div className="selection-recall-chips">
      {concepts.map((concept) => <button type="button" className="source-chip" key={concept.name} aria-expanded={expanded === concept.name}
        title={t('In your learning record: %@', concept.name)} onClick={() => setExpanded((current) => current === concept.name ? undefined : concept.name)}>{concept.name}</button>)}
    </div>
    {renaming && <PromptSheet title={t('Rename Concept')} placeholder={t('Concept Name')} initialValue={renaming}
      message={t('This name is used across papers. Enter an existing name to merge the concepts.')}
      confirmTitle={t('Rename')} cancelTitle={t('Cancel')} onCancel={() => setRenaming(undefined)}
      onConfirm={(value) => {
        const target = value.trim()
        if (!target) return
        setRenaming(undefined)
        setExpanded(undefined)
        void window.freddie.learning.rename(renaming, target).catch((error) =>
          alertError(t('Unable to Update Learning Record'), errorText(error), t('OK')))
      }} />}
  </div>
}
