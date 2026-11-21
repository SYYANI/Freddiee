import { useEffect, useRef, useState } from 'react'
import type { LearningConcept, LearningRecall } from '../../shared/learning'
import { formatDate, useApp } from '../app/context'
import { alertError, errorText } from '../app/native'
import { Icon } from '../ui/Icon'
import { Button } from '../ui/controls'
import { entryDestination } from './preview'
import { useLearningRevision } from './useLearningEchoes'

/** Longer selections are passages, not terms: nothing is recalled for them. */
export const selectionRecallLimit = 240

/** What the reader's records already say about the terms in a short selection, before any
 * model is asked: one chip per concept, opening the record's own words. */
export function SelectionRecall({ quote, onOpenCitation }: {
  quote: string
  onOpenCitation: (destination: string, title?: string, quote?: string) => void
}): JSX.Element | null {
  const { snapshot, t, language } = useApp()
  const revision = useLearningRevision()
  const [recall, setRecall] = useState<LearningRecall>({ concepts: [], events: {} })
  const [expanded, setExpanded] = useState<string>()
  const [draft, setDraft] = useState<string>()
  const field = useRef<HTMLInputElement>(null)
  const selected = recall.concepts.find((concept) => concept.id === expanded)

  useEffect(() => {
    if (Array.from(quote.trim()).length > selectionRecallLimit) {
      setRecall({ concepts: [], events: {} })
      return
    }
    let current = true
    void window.freddie.learning.recall(quote).then((result) => {
      if (current) setRecall(result)
    }).catch(() => {})
    return () => { current = false }
  }, [quote, revision])

  useEffect(() => {
    if (draft !== undefined) field.current?.focus()
  }, [draft !== undefined])

  if (!recall.concepts.length) return null
  const caption = (concept: LearningConcept): string => {
    const parts = [concept.lookupCount > 0 ? t('looked up %lld×', concept.lookupCount) : t('in your record')]
    const papers = new Set(concept.entries.map((entry) => entry.paperID)).size
    if (papers > 1) parts.push(t('%lld papers', papers))
    return parts.join(' · ')
  }
  const rename = (concept: LearningConcept): void => {
    const name = (draft ?? '').trim()
    setDraft(undefined)
    if (!name || name === concept.name) return
    void window.freddie.learning.renameConcept(concept.id, name).catch((error: unknown) =>
      alertError(t('Unable to Update Learning Record'), errorText(error), t('OK')))
  }
  return <div className="selection-recall">
    {selected && <div className="selection-recall-card assistant-material">
      {draft !== undefined ? <div className="selection-recall-renamer">
        <input ref={field} className="text-field" value={draft} placeholder={t('Name')} aria-label={t('Name')}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter') { event.preventDefault(); rename(selected) }
            if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); setDraft(undefined) }
          }} />
        <p className="secondary">{t('Renames it in every paper. Give it the name of another concept to merge the two.')}</p>
        <div className="selection-recall-buttons">
          <Button small onClick={() => setDraft(undefined)}>{t('Cancel')}</Button>
          <Button small prominent disabled={!draft.trim()} onClick={() => rename(selected)}>{t('Rename')}</Button>
        </div>
      </div> : <div className="selection-recall-title">
        <Icon name="text.book.closed" size={14} />
        <strong>{selected.name}</strong>
        <span className="spacer" />
        <button type="button" className="plain-icon" title={t('Rename…')} aria-label={t('Rename…')} onClick={() => setDraft(selected.name)}>
          <Icon name="pencil" size={13} />
        </button>
        <button type="button" className="plain-icon" title={t('Close')} aria-label={t('Close')} onClick={() => setExpanded(undefined)}>
          <Icon name="xmark" size={13} />
        </button>
      </div>}
      {selected.entries.slice(0, 3).map((entry) => {
        const paper = snapshot.papers.find((item) => item.id.toUpperCase() === entry.paperID)
        return <button key={`${entry.paperID}/${entry.item.id}`} type="button" className="selection-recall-entry" title={t('Go to where this came from')}
          onClick={() => {
            const { destination, quote: passage } = entryDestination(entry.paperID, entry.item, recall.events)
            onOpenCitation(destination, undefined, passage)
          }}>
          <span className="selection-recall-detail">{entry.item.detail ?? entry.item.title}</span>
          <span className="selection-recall-caption">{[paper?.title ?? t('Deleted Paper'), formatDate(entry.item.updatedAt, language)].join(' · ')}</span>
        </button>
      })}
    </div>}
    <div className="selection-recall-chips">
      {recall.concepts.map((concept) => <button type="button" className="selection-recall-chip assistant-material" key={concept.id}
        aria-expanded={expanded === concept.id} title={t('Show what your learning record says about this')}
        aria-label={t('In your learning record: %@', concept.name)}
        onClick={() => { setExpanded((current) => current === concept.id ? undefined : concept.id); setDraft(undefined) }}>
        <Icon name="text.book.closed" size={13} />
        <span className="name">{concept.name}</span>
        <span className="caption">{caption(concept)}</span>
      </button>)}
    </div>
  </div>
}
