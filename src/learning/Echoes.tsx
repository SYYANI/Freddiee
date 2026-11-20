import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { LearningEcho, LearningEvent, LearningEventKind } from '../../shared/learning'
import { citationDestination, citationLabel, escapeInlineMarkdown, quoteCitationMarkdown } from '../../shared/writing'
import { formatDate, useApp } from '../app/context'
import { alertError, confirmDestructive, errorText, popupMenu } from '../app/native'
import { IconButton } from '../ui/controls'
import { NoteMarkdown } from '../ui/NoteMarkdown'

const kindTitle: Record<LearningEventKind, string> = {
  highlight: 'Highlight', note: 'Note', translation: 'Translation', explanation: 'Explanation', question: 'Question', citation: 'Citation'
}

export function echoCitation(event: LearningEvent): string {
  return citationDestination({ paperId: event.paperID, attachmentId: event.attachmentID, pageIndex: event.pageIndex, htmlSelector: event.htmlSelector })
}

type EchoContext = { paperId: string } | { writingId: string }
type EchoProps = {
  context: EchoContext
  onOpenCitation: (destination: string, title?: string, quote?: string) => void
  onOpened?: (subjects: string[]) => void
  onQuote?: (event: LearningEvent) => void
}

export function EchoCard({ echo, context, onOpenCitation, onOpened, onQuote }: EchoProps & { echo: LearningEcho }): JSX.Element {
  const { snapshot, t, language } = useApp()
  const { event } = echo
  const paper = snapshot.papers.find((item) => item.id.toUpperCase() === event.paperID)
  const open = (): void => {
    onOpened?.([event.subject])
    onOpenCitation(echoCitation(event), undefined, event.quote)
  }
  const menu = async (anchor: HTMLElement): Promise<void> => {
    const choice = await popupMenu([
      { id: 'open', label: t('Open in Paper'), enabled: Boolean(paper) },
      ...(onQuote && paper && event.quote ? [{ id: 'quote', label: t('Quote in Writing') }] : []),
      ...(paper && echo.conceptName && 'paperId' in context ? [{ id: 'write', label: t('Write About It') }] : []),
      { type: 'separator' },
      { id: 'dismiss', label: t('Not Related') },
      { id: 'delete', label: t('Delete Record') }
    ], anchor)
    try {
      if (choice === 'open') open()
      if (choice === 'quote') { onOpened?.([event.subject]); onQuote?.(event) }
      if (choice === 'write' && echo.conceptName && paper) {
        onOpened?.([event.subject])
        const year = paper.publishedAt ? new Date(paper.publishedAt).getFullYear() : undefined
        const label = citationLabel(paper.authors, paper.title, year, event.pageIndex)
        const citation = { paperId: paper.id, attachmentId: event.attachmentID, pageIndex: event.pageIndex, htmlSelector: event.htmlSelector, quotePrefix: event.quote?.slice(0, 40) }
        const source = event.quote ? quoteCitationMarkdown(event.quote, label, citation) : `[${escapeInlineMarkdown(label)}](${echoCitation(event)})`
        await window.freddie.writings.create(`# ${escapeInlineMarkdown(echo.conceptName)}\n\n${source}\n\n`, true)
      }
      if (choice === 'dismiss') await window.freddie.learning.dismiss(context, event.paperID, event.id)
      if (choice === 'delete' && await confirmDestructive(t('Delete Learning Record?'), t('This removes the record from Echoes.'), t('Delete'), t('Cancel'))) {
        await window.freddie.learning.forget(event.paperID, event.id)
      }
    } catch (error) {
      await alertError(t('Unable to Update Learning Record'), errorText(error), t('OK'))
    }
  }
  const detail = [event.text, event.response].filter(Boolean).join('\n\n')
  return <article className="echo-card">
    <div className="echo-card-header">
      <span>{t(kindTitle[event.kind])} · {formatDate(event.occurredAt, language)}</span>
      <IconButton icon="ellipsis" size={15} label={t('Echo Actions')} onClick={(event) => void menu(event.currentTarget)} />
    </div>
    <button type="button" className="echo-source" disabled={!paper} onClick={open}>{paper?.title ?? t('Paper no longer in library')}</button>
    {event.quote && <blockquote className="echo-quote selectable">{event.quote}</blockquote>}
    {detail && <NoteMarkdown markdown={detail} className="echo-detail selectable" />}
    {(echo.conceptName || echo.sharedTerms.length > 0) && <div className="echo-terms">{echo.conceptName ?? echo.sharedTerms.join(' · ')}</div>}
  </article>
}

export function EchoesPane({ echoes, seen, ...props }: EchoProps & { echoes: LearningEcho[]; seen: ReadonlySet<string> }): JSX.Element {
  const { t } = useApp()
  const fresh = echoes.filter((echo) => !seen.has(echo.event.subject))
  const opened = echoes.filter((echo) => seen.has(echo.event.subject))
  if (!echoes.length) return <div className="echoes-empty secondary">{t('Related passages from your reading will appear here.')}</div>
  return <div className="echoes-pane">
    {fresh.map((echo) => <EchoCard key={echo.event.subject} echo={echo} {...props} />)}
    {opened.length > 0 && <details>
      <summary>{t('Seen (%lld)', opened.length)}</summary>
      {opened.map((echo) => <EchoCard key={echo.event.subject} echo={echo} {...props} />)}
    </details>}
  </div>
}

export function EchoFan({ echoes, anchor, onClose, ...props }: EchoProps & {
  echoes: LearningEcho[]
  anchor: DOMRect
  onClose: () => void
}): JSX.Element | null {
  const { t } = useApp()
  const layer = useRef<HTMLDivElement>(null)
  useEffect(() => {
    layer.current?.focus()
    const close = (event: PointerEvent): void => { if (!layer.current?.contains(event.target as Node)) onClose() }
    const escape = (event: KeyboardEvent): void => { if (event.key === 'Escape') onClose() }
    window.addEventListener('pointerdown', close, true)
    window.addEventListener('keydown', escape)
    window.addEventListener('resize', onClose)
    return () => {
      window.removeEventListener('pointerdown', close, true)
      window.removeEventListener('keydown', escape)
      window.removeEventListener('resize', onClose)
    }
  }, [onClose])
  const width = Math.min(360, window.innerWidth - 24)
  const left = Math.max(12, Math.min(window.innerWidth - width - 12, anchor.right + 8))
  const below = window.innerHeight - anchor.top - 12
  const above = anchor.bottom - 12
  return echoes.length ? createPortal(<div ref={layer} className="echo-fan assistant-material" tabIndex={-1} role="dialog" aria-label={t('Echoes')} style={{
    width, left, maxHeight: Math.min(420, Math.max(below, above)),
    ...(below >= 220 || below >= above ? { top: Math.max(12, anchor.top) } : { bottom: window.innerHeight - anchor.bottom })
  }}>
    <div className="echo-fan-header">
      <strong>{t('Echoes')}</strong>
      <IconButton icon="xmark" size={13} label={t('Close')} onClick={onClose} />
    </div>
    {echoes.map((echo) => <EchoCard key={echo.event.subject} echo={echo} {...props} />)}
  </div>, document.body) : null
}

export function WritingEchoStrip({ echoes, ...props }: EchoProps & { echoes: LearningEcho[] }): JSX.Element | null {
  const { t } = useApp()
  const [selected, setSelected] = useState<string>()
  const active = echoes.find((echo) => echo.event.subject === selected)
  return echoes.length ? <div className="writing-echo-strip">
    <div className="writing-echo-items" aria-label={t('Echoes')}>
      {echoes.map((echo) => <button key={echo.event.subject} type="button" aria-expanded={echo === active}
        onClick={() => {
          setSelected(echo === active ? undefined : echo.event.subject)
          props.onOpened?.([echo.event.subject])
        }}>{echo.conceptName ?? echo.sharedTerms.join(' · ')}</button>)}
    </div>
    {active && <EchoCard echo={active} {...props} />}
  </div> : null
}
