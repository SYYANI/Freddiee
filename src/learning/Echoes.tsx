import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type DragEvent, type MouseEvent, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import type { LearningEcho, LearningEvent } from '../../shared/learning'
import type { MenuItemSpec } from '../../shared/types'
import { quoteCitationMarkdown } from '../../shared/writing'
import { useApp, useLanguage } from '../app/context'
import { alertError, errorText, popupMenu } from '../app/native'
import { Icon } from '../ui/Icon'
import { Button } from '../ui/controls'
import { echoCitation, eventCitation, kindIcon, kindTitle, paperLabel, previewLines, relativeTime } from './preview'

type Translate = ReturnType<typeof useApp>['t']

/** Markdown in a capped number of lines, with emphasis and code kept. */
function MarkdownPreview({ markdown }: { markdown: string }): JSX.Element {
  return <>{previewLines(markdown).map((line, index) => <span key={index} className="echo-preview-line">
    {line.runs.map((run, part) => {
      const style = { fontWeight: run.bold ? 600 : undefined, fontStyle: run.italic ? 'italic' : undefined, textDecoration: run.strike ? 'line-through' : undefined }
      return run.code ? <code key={part} style={style}>{run.text}</code> : <span key={part} style={style}>{run.text}</span>
    })}
  </span>)}</>
}

export interface EchoActions {
  onOpenCitation: (destination: string, title?: string, quote?: string) => void
  /** The reader opened these echoes; they move to the seen pile and their mark steps back. */
  onOpened?: (subjects: string[]) => void
  /** Quotes the echoed passage in the open writing. */
  onQuote?: (event: LearningEvent) => void
  /** Starts a paragraph about the concept a card was offered for. */
  onWriteAbout?: (concept: string, event: LearningEvent) => void
  /** Takes the echoes to the research agent, compared with what is on screen. */
  onAskAgent?: (echoes: LearningEcho[]) => void
}

function usePaperTitle(currentPaperId?: string): (event: LearningEvent) => string {
  const { snapshot, t } = useApp()
  return (event) => {
    if (currentPaperId && event.paperID === currentPaperId.toUpperCase()) return t('This Paper')
    return snapshot.papers.find((paper) => paper.id.toUpperCase() === event.paperID)?.title ?? t('Deleted Paper')
  }
}

function reason(echo: LearningEcho, t: Translate): string | undefined {
  if (echo.conceptName) return t('Concept: %@', echo.conceptName)
  return echo.sharedTerms.length ? t('Both mention %@', echo.sharedTerms.join(', ')) : undefined
}

/** One past action offered as an echo: the reader's own words first, the passage under a
 * thin rule, then one quiet line saying what they did, where and when. Why it was offered
 * is in the tooltip; the actions show on hover. */
export function EchoCard({ echo, paperTitle, compact, help, accessory, onActivate, onContextMenu, className = '', style, draggable, onDragStart }: {
  echo: LearningEcho
  paperTitle: string
  compact?: boolean
  help?: string
  accessory?: ReactNode
  onActivate?: () => void
  onContextMenu?: (event: MouseEvent) => void
  className?: string
  style?: CSSProperties
  draggable?: boolean
  onDragStart?: (event: DragEvent) => void
}): JSX.Element {
  const { t, language } = useLanguage()
  const { event } = echo
  const location = ['', event.pageIndex !== undefined ? t('p. %lld', event.pageIndex + 1) : '', relativeTime(event.occurredAt, language)].filter((part, index) => index === 0 || part).join(' · ')
  const tooltip = [t(kindTitle[event.kind]), reason(echo, t), help].filter(Boolean).join('\n')
  return <article className={`echo-card ${compact ? 'compact' : ''} ${className}`} style={style} title={tooltip}
    role={onActivate ? 'button' : undefined} tabIndex={onActivate ? 0 : undefined}
    aria-label={[t(kindTitle[event.kind]), event.text, event.quote, paperTitle, location].filter(Boolean).join('. ')}
    onClick={onActivate} onContextMenu={onContextMenu} draggable={draggable} onDragStart={onDragStart}
    onKeyDown={(key) => { if (onActivate && (key.key === 'Enter' || key.key === ' ') && key.target === key.currentTarget) { key.preventDefault(); onActivate() } }}>
    {event.text && <p className="echo-words"><MarkdownPreview markdown={event.text} /></p>}
    {event.quote && <blockquote className={`echo-quote ${event.text ? '' : 'primary'}`}>{event.quote}</blockquote>}
    {!compact && !event.text && event.response && <p className="echo-response"><MarkdownPreview markdown={event.response} /></p>}
    <div className="echo-spacer" />
    <div className="echo-footer">
      <span className="echo-kind" title={t(kindTitle[event.kind])}><Icon name={kindIcon[event.kind]} size={12} /></span>
      <span className="echo-paper">{paperTitle}</span>
      <span className="echo-location">{location}</span>
      {accessory && <div className="echo-accessory" onClick={(click) => click.stopPropagation()} onKeyDown={(key) => key.stopPropagation()}>{accessory}</div>}
    </div>
  </article>
}

function useEchoMenu(context: { paperId: string } | { writingId: string }, actions: EchoActions): (echo: LearningEcho, anchor: Element | { x: number; y: number }) => Promise<void> {
  const { snapshot, t } = useApp()
  return async (echo, anchor) => {
    const { event } = echo
    const paper = snapshot.papers.find((item) => item.id.toUpperCase() === event.paperID)
    const items: MenuItemSpec[] = [{ id: 'open', label: t('Open in Paper'), enabled: Boolean(paper) }]
    if (actions.onQuote && event.quote) items.push({ id: 'quote', label: t('Quote in Writing'), enabled: Boolean(paper) })
    if (actions.onWriteAbout && echo.conceptName) items.push({ id: 'write', label: t('Write About It') })
    if (actions.onAskAgent) items.push({ id: 'agent', label: t('Ask Agent…') })
    items.push({ type: 'separator' }, { id: 'dismiss', label: t('Not Related') }, { id: 'delete', label: t('Delete Record') })
    const choice = await popupMenu(items, anchor)
    try {
      if (choice === 'open') {
        actions.onOpened?.([event.subject])
        actions.onOpenCitation(echoCitation(event), undefined, event.quote)
      }
      if (choice === 'quote') {
        actions.onOpened?.([event.subject])
        actions.onQuote?.(event)
      }
      if (choice === 'write' && echo.conceptName) {
        actions.onOpened?.([event.subject])
        actions.onWriteAbout?.(echo.conceptName, event)
      }
      if (choice === 'agent') {
        actions.onOpened?.([event.subject])
        actions.onAskAgent?.([echo])
      }
      // Not Related only quiets the card here; deleting removes the record everywhere.
      if (choice === 'dismiss') await window.freddie.learning.dismiss(context, event.paperID, event.id)
      if (choice === 'delete') await window.freddie.learning.forget(event.paperID, event.id)
    } catch (error) {
      await alertError(t('Unable to Update Learning Record'), errorText(error), t('OK'))
    }
  }
}

function MoreButton({ onClick }: { onClick: (anchor: HTMLElement) => void }): JSX.Element {
  const { t } = useLanguage()
  return <button type="button" className="echo-more" title={t('More')} aria-label={t('More')} onClick={(event) => onClick(event.currentTarget)}>
    <Icon name="ellipsis" size={14} />
  </button>
}

const explanationKey = 'As you read, passages you highlighted, noted or asked about before appear here when they relate to what is on screen.'

/** The Echoes tab: cards that relate to the screen, a seen pile, or a faint mark when nothing relates. */
export function EchoesPane({ echoes, seen, paperId, ...actions }: EchoActions & { echoes: LearningEcho[]; seen: ReadonlySet<string>; paperId: string }): JSX.Element {
  const { t } = useLanguage()
  const [showsSeen, setShowsSeen] = useState(false)
  const title = usePaperTitle(paperId)
  const menu = useEchoMenu({ paperId }, actions)
  if (!echoes.length) {
    return <div className="echoes-quiet" title={t(explanationKey)} role="img" aria-label={`${t('Echoes')}. ${t(explanationKey)}`}>
      <Icon name="dot.radiowaves.left.and.right" size={20} weight={1.2} />
    </div>
  }
  const open = (echo: LearningEcho): void => {
    actions.onOpened?.([echo.event.subject])
    actions.onOpenCitation(echoCitation(echo.event), undefined, echo.event.quote)
  }
  const card = (echo: LearningEcho, faded = false): JSX.Element => <EchoCard key={echo.event.subject} echo={echo} paperTitle={title(echo.event)}
    className={faded ? 'faded' : ''} onActivate={() => open(echo)}
    onContextMenu={(event) => { event.preventDefault(); void menu(echo, { x: event.clientX, y: event.clientY }) }}
    accessory={<MoreButton onClick={(anchor) => void menu(echo, anchor)} />} />
  const fresh = echoes.filter((echo) => !seen.has(echo.event.subject))
  const opened = echoes.filter((echo) => seen.has(echo.event.subject))
  return <div className="echoes-pane">
    {fresh.map((echo) => card(echo))}
    {opened.length > 0 && <button type="button" className="echo-seen-pile" aria-expanded={showsSeen} onClick={() => setShowsSeen(!showsSeen)}
      aria-label={`${t('Seen')} ${opened.length}, ${showsSeen ? t('Expanded') : t('Collapsed')}`}>
      <span className="echo-stack" style={{ ['--count' as string]: Math.min(3, opened.length) }}>
        {Array.from({ length: Math.min(3, opened.length) }, (_, index) => <span key={index} style={{ ['--index' as string]: index }} />)}
      </span>
      <span>{t('Seen')}</span>
      <span>{opened.length}</span>
      <Icon name="chevron.right" size={11} className={showsSeen ? 'rotated' : ''} />
    </button>}
    {showsSeen && opened.map((echo) => card(echo, true))}
  </div>
}

const handWidth = 340
const miniWidth = 74

/** Wide enough that every card shows most of its text, narrow enough that five fit. */
export function handSpacing(count: number): number {
  return count > 1 ? Math.min(64, (handWidth - 28 - miniWidth) / (count - 1)) : 0
}

/** The echoes of a marked paragraph, next to its mark: the card being read on top, and the
 * others fanned out below like a hand of cards. Being on top is what counts as seen. */
export function EchoFan({ echoes, anchor, paperId, onClose, ...actions }: EchoActions & {
  echoes: LearningEcho[]
  anchor: DOMRect
  paperId: string
  onClose: () => void
}): JSX.Element | null {
  const { t, snapshot } = useApp()
  const layer = useRef<HTMLDivElement>(null)
  const [selectedId, setSelectedId] = useState<string>()
  const [hoveredId, setHoveredId] = useState<string>()
  const [error, setError] = useState<string>()
  const [top, setTop] = useState(anchor.top)
  const title = usePaperTitle(paperId)
  const selected = echoes.find((echo) => echo.event.subject === selectedId) ?? echoes[0]
  const { onOpened } = actions

  useEffect(() => {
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

  useEffect(() => {
    if (selected) onOpened?.([selected.event.subject])
  }, [selected?.event.subject, onOpened])

  useLayoutEffect(() => {
    const height = layer.current?.offsetHeight ?? 0
    setTop(Math.max(12, Math.min(window.innerHeight - height - 12, anchor.top + anchor.height / 2 - 40)))
  }, [anchor, selected?.event.subject, echoes.length, error])

  if (!selected) return null
  const width = Math.min(handWidth, window.innerWidth - 24)
  // Away from the edge the mark sits on.
  const preferred = anchor.left + anchor.width / 2 > window.innerWidth / 2 ? anchor.left - 10 - width : anchor.right + 10
  const left = Math.max(12, Math.min(window.innerWidth - width - 12, preferred))
  const menu = async (anchorElement: HTMLElement): Promise<void> => {
    const items: MenuItemSpec[] = [
      ...(actions.onAskAgent ? [{ id: 'agent', label: t('Ask Agent…') }, { type: 'separator' as const }] : []),
      { id: 'dismiss', label: t('Not Related') },
      { id: 'delete', label: t('Delete Record') }
    ]
    const choice = await popupMenu(items, anchorElement)
    try {
      if (choice === 'agent') {
        onClose()
        actions.onAskAgent?.(echoes)
      }
      if (choice === 'dismiss') await window.freddie.learning.dismiss({ paperId }, selected.event.paperID, selected.event.id)
      if (choice === 'delete') await window.freddie.learning.forget(selected.event.paperID, selected.event.id)
    } catch (reason) {
      setError(errorText(reason))
    }
  }
  const quote = (): void => {
    if (!snapshot.papers.some((paper) => paper.id.toUpperCase() === selected.event.paperID)) {
      setError(t('The cited paper is no longer in your library.'))
      return
    }
    onClose()
    actions.onQuote?.(selected.event)
  }
  const count = echoes.length
  const middle = (count - 1) / 2
  return createPortal(<div ref={layer} className="echo-fan assistant-material" role="dialog" aria-label={t('Echoes')} style={{ width, left, top }}>
    <EchoCard key={selected.event.subject} echo={selected} paperTitle={title(selected.event)} className="echo-top-card" />
    <div className="echo-fan-actions">
      {selected.event.quote && actions.onQuote && <Button small onClick={quote}>{t('Quote in Writing')}</Button>}
      <Button small prominent onClick={() => { onClose(); actions.onOpenCitation(echoCitation(selected.event), undefined, selected.event.quote) }}>{t('Open in Paper')}</Button>
      <span className="spacer" />
      <MoreButton onClick={(element) => void menu(element)} />
    </div>
    {error && <div className="echo-fan-error">{error}</div>}
    {count > 1 && <div className="echo-hand">
      {echoes.map((echo, index) => {
        const position = index - middle
        const isSelected = echo === selected
        const isHovered = echo.event.subject === hoveredId
        const lift = isSelected ? 14 : isHovered ? 7 : 0
        return <button key={echo.event.subject} type="button" className={`echo-mini ${isSelected ? 'selected' : ''}`}
          aria-pressed={isSelected} aria-label={`${t(kindTitle[echo.event.kind])}. ${echo.event.text ?? echo.event.quote ?? ''}`}
          style={{
            left: `calc(50% - ${miniWidth / 2}px + ${position * handSpacing(count)}px)`,
            transform: `translateY(${position * position * 3 - lift}px) rotate(${position * 5}deg)`,
            zIndex: isSelected ? 100 : isHovered ? 50 : index
          }}
          onPointerEnter={() => setHoveredId(echo.event.subject)} onPointerLeave={() => setHoveredId((id) => id === echo.event.subject ? undefined : id)}
          onClick={() => setSelectedId(echo.event.subject)}>
          <Icon name={kindIcon[echo.event.kind]} size={10} />
          <span>{echo.event.text ?? echo.event.quote ?? ''}</span>
        </button>
      })}
    </div>}
  </div>, document.body)
}

const collapsedKey = 'Freddie.Writing.EchoesCollapsed'

function storedCollapsed(): boolean {
  try { return window.localStorage.getItem(collapsedKey) === 'true' } catch { return false }
}

/** Below the writing editor: passages that relate to the paragraph being written. A card
 * can be dragged into the writing or inserted after the caret's paragraph. */
export function WritingEchoStrip({ echoes, writingId, onOpenCitation, onInsert, onAskAgent }: {
  echoes: LearningEcho[]
  writingId: string
  onOpenCitation: EchoActions['onOpenCitation']
  onInsert: (markdown: string) => void
  onAskAgent?: (echoes: LearningEcho[]) => void
}): JSX.Element | null {
  const { t, snapshot } = useApp()
  const [collapsed, setCollapsed] = useState(storedCollapsed)
  if (!echoes.length) return null
  const paperOf = (event: LearningEvent) => snapshot.papers.find((paper) => paper.id.toUpperCase() === event.paperID)
  const markdown = (event: LearningEvent): string => {
    const quote = event.quote ?? event.text ?? ''
    const paper = paperOf(event)
    return paper ? quoteCitationMarkdown(quote, paperLabel(paper, event.pageIndex), eventCitation(event)) : quote.split('\n').map((line) => `> ${line}`).join('\n')
  }
  const insert = (event: LearningEvent): void => {
    const paper = paperOf(event)
    if (!paper || !event.quote) {
      void alertError(t('Unable to Update Writing'), t('The cited paper is no longer in your library.'), t('OK'))
      return
    }
    onInsert(quoteCitationMarkdown(event.quote, paperLabel(paper, event.pageIndex), eventCitation(event)))
  }
  const open = (event: LearningEvent): void => onOpenCitation(echoCitation(event), undefined, event.quote)
  const toggle = (): void => {
    setCollapsed(!collapsed)
    try { window.localStorage.setItem(collapsedKey, String(!collapsed)) } catch { /* a convenience only */ }
  }
  const contextMenu = async (echo: LearningEcho, point: { x: number; y: number }): Promise<void> => {
    const items: MenuItemSpec[] = []
    if (echo.event.quote) items.push({ id: 'insert', label: t('Insert in Writing') })
    items.push({ id: 'open', label: t('Open in Paper') }, { type: 'separator' }, { id: 'dismiss', label: t('Not Related') })
    const choice = await popupMenu(items, point)
    if (choice === 'insert') insert(echo.event)
    if (choice === 'open') open(echo.event)
    if (choice === 'dismiss') void window.freddie.learning.dismiss({ writingId }, echo.event.paperID, echo.event.id).catch((error: unknown) =>
      alertError(t('Unable to Update Learning Record'), errorText(error), t('OK')))
  }
  return <div className="writing-echo-strip">
    <div className="writing-echo-header-row">
      <button type="button" className="writing-echo-header" aria-expanded={!collapsed} onClick={toggle}
        aria-label={`${t('Echoes')}, ${collapsed ? t('Collapsed') : t('Expanded')}`}>
        <Icon name="dot.radiowaves.left.and.right" size={12} />
        <span>{t('Echoes')}</span>
        {collapsed && <span>{echoes.length}</span>}
        <Icon name="chevron.down" size={10} className={collapsed ? 'collapsed' : ''} />
      </button>
      {onAskAgent && <button type="button" className="plain-icon accent" title={t('Ask Agent')} aria-label={t('Ask Agent')} onClick={() => onAskAgent(echoes)}>
        <Icon name="sparkles.rectangle.stack" size={12} />
      </button>}
    </div>
    {!collapsed && <div className="writing-echo-items">
      {echoes.map((echo) => <EchoCard key={echo.event.subject} echo={echo} compact help={t('Drag a card into the writing to quote it')}
        paperTitle={paperOf(echo.event)?.title ?? t('Deleted Paper')} draggable
        onDragStart={(event) => { event.dataTransfer.setData('text/plain', markdown(echo.event)); event.dataTransfer.effectAllowed = 'copy' }}
        onContextMenu={(event) => { event.preventDefault(); void contextMenu(echo, { x: event.clientX, y: event.clientY }) }}
        accessory={<>
          {echo.event.quote && <button type="button" className="echo-more" title={t('Insert in Writing')} aria-label={t('Insert in Writing')} onClick={() => insert(echo.event)}>
            <Icon name="text.insert" size={13} />
          </button>}
          <button type="button" className="echo-more" title={t('Open in Paper')} aria-label={t('Open in Paper')} onClick={() => open(echo.event)}>
            <Icon name="arrow.up.forward.square" size={13} />
          </button>
        </>} />)}
    </div>}
  </div>
}
