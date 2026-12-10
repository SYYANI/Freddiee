import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import type { AgentCitation, AgentOpenQuestionRef, AgentProgress, AgentSeedContext, AgentState, AgentStep, AgentThreadSummary, AgentToolKind, AgentTurn, AgentWebSource } from '../../shared/agent'
import type { Paper } from '../../shared/types'
import { citationDestination } from '../../shared/writing'
import { formatDate, useApp } from '../app/context'
import { confirmDestructive, popupMenu } from '../app/native'
import { Button, IconButton, PromptSheet, Spinner } from '../ui/controls'
import { Icon } from '../ui/Icon'
import { NoteMarkdown } from '../ui/NoteMarkdown'
import { useAgentState } from './seeds'

export type AgentPresentation = 'inspector' | 'window'

const toolIcons: Record<AgentToolKind, string> = {
  recall_reader_memory: 'dot.radiowaves.left.and.right',
  find_papers: 'book.closed',
  read_paper_outline: 'list.bullet.indent',
  search_and_read_passages: 'magnifyingglass',
  read_writing_context: 'square.and.pencil'
}

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** The agent's conversations, in the Inspector's Agent tab or the separate agent window, as
 * native `ResearchAgentPaneView`. Every window shows the same state from the main process. */
export function AgentPane({ presentation, activePaper, wide = false, onOpenCitation, onQuoteInWriting }: {
  presentation: AgentPresentation
  activePaper?: Paper
  /** The window is wide enough for a conversation list beside the conversation. */
  wide?: boolean
  onOpenCitation: (destination: string, title?: string, quote?: string) => void
  onQuoteInWriting?: (citation: AgentCitation) => void
}): JSX.Element {
  const { t } = useApp()
  const state = useAgentState()
  const [renaming, setRenaming] = useState<AgentThreadSummary | null>(null)

  if (!state) return <div className="agent-pane" />
  if (presentation === 'inspector' && state.windowOpen) {
    return (
      <div className="writing-placeholder">
        <Icon name="sparkles.rectangle.stack" size={32} weight={1.3} className="tertiary" />
        <div className="writing-placeholder-buttons">
          <Button prominent onClick={() => void window.freddie.agent.openWindow()}>{t('Show Window')}</Button>
          <Button onClick={() => void window.freddie.agent.closeWindow()}>{t('Move Back Here')}</Button>
        </div>
      </div>
    )
  }

  const title = (summary?: Pick<AgentThreadSummary, 'title'> | null): string => summary?.title.trim() || t('New Conversation')
  const current = state.currentThread
  const currentSummary = current ? state.threads.find((summary) => summary.id === current.id) ?? null : null

  const showThreadMenu = async (anchor: HTMLElement): Promise<void> => {
    const choice = await popupMenu([
      ...(state.threads.length
        ? [...state.threads.map((summary) => ({ id: summary.id, label: title(summary), type: 'checkbox' as const, checked: summary.id === current?.id })), { type: 'separator' as const }]
        : [{ id: '__none', label: t('No Saved Conversations'), enabled: false }, { type: 'separator' as const }]),
      { id: '__new', label: t('New Conversation') }
    ], anchor)
    if (choice === '__new') void window.freddie.agent.newThread()
    else if (choice && uuid.test(choice)) void window.freddie.agent.select(choice)
  }

  const showMore = async (summary: AgentThreadSummary, anchor: HTMLElement | { x: number; y: number }): Promise<void> => {
    const choice = await popupMenu([{ id: 'rename', label: t('Rename…') }, { type: 'separator' }, { id: 'delete', label: t('Delete Conversation…') }], anchor)
    if (choice === 'rename') setRenaming(summary)
    if (choice === 'delete' && await confirmDestructive(t('Delete Conversation?'), t('“%@” will be permanently deleted.', title(summary)), t('Delete'), t('Cancel'))) {
      void window.freddie.agent.remove(summary.id)
    }
  }

  const switcher = (
    <button type="button" className="writing-switcher agent-switcher" title={t('Switch Conversation')} onClick={(event) => void showThreadMenu(event.currentTarget)}>
      <span>{title(currentSummary ?? current)}</span>
      <Icon name="chevron.down" size={10} weight={2.6} className="secondary" />
    </button>
  )
  const sidebar = presentation === 'window' && wide

  return (
    <div className={`agent-pane presentation-${presentation}`}>
      {presentation === 'inspector' ? (
        <div className="writing-header">
          {switcher}
          <span className="spacer" />
          <IconButton icon="plus" size={16} label={t('New Conversation')} onClick={() => void window.freddie.agent.newThread()} />
          <IconButton icon="macwindow" size={16} label={t('Open in Separate Window')} onClick={() => void window.freddie.agent.openWindow()} />
          {currentSummary && <IconButton icon="ellipsis.circle" size={16} label={t('More')} onClick={(event) => void showMore(currentSummary, event.currentTarget)} />}
        </div>
      ) : (
        <div className="writing-window-toolbar agent-window-toolbar drag-region">
          <div className="no-drag agent-window-title">{sidebar ? <span className="agent-title-text">{title(currentSummary ?? current)}</span> : switcher}</div>
          <span className="spacer" />
          <div className="toolbar-group glass no-drag">
            <IconButton icon="plus" size={17} label={t('New Conversation')} onClick={() => void window.freddie.agent.newThread()} />
            {currentSummary && <IconButton icon="ellipsis.circle" size={17} label={t('More')} onClick={(event) => void showMore(currentSummary, event.currentTarget)} />}
          </div>
        </div>
      )}
      <div className="agent-body">
        {sidebar && (
          <nav className="agent-thread-list" aria-label={t('Conversations')}>
            {state.threads.map((summary) => (
              <button key={summary.id} type="button" className={`agent-thread-row ${summary.id === current?.id ? 'selected' : ''}`}
                onClick={() => void window.freddie.agent.select(summary.id)}
                onContextMenu={(event) => { event.preventDefault(); void showMore(summary, { x: event.clientX, y: event.clientY }) }}>
                <span className="agent-thread-title">{title(summary)}</span>
                <ThreadDate value={summary.updatedAt} />
              </button>
            ))}
          </nav>
        )}
        <Conversation state={state} presentation={presentation} activePaper={activePaper} onOpenCitation={onOpenCitation} onQuoteInWriting={onQuoteInWriting} />
      </div>
      {renaming && (
        <PromptSheet
          title={t('Rename Conversation')}
          placeholder={t('Title')}
          initialValue={renaming.title}
          confirmTitle={t('Rename')}
          cancelTitle={t('Cancel')}
          onCancel={() => setRenaming(null)}
          onConfirm={(value) => {
            setRenaming(null)
            void window.freddie.agent.rename(renaming.id, value)
          }}
        />
      )}
    </div>
  )
}

function ThreadDate({ value }: { value: string }): JSX.Element {
  const { language } = useApp()
  return <span className="agent-thread-date">{formatDate(value, language)}</span>
}

function Conversation({ state, presentation, activePaper, onOpenCitation, onQuoteInWriting }: {
  state: AgentState
  presentation: AgentPresentation
  activePaper?: Paper
  onOpenCitation: (destination: string, title?: string, quote?: string) => void
  onQuoteInWriting?: (citation: AgentCitation) => void
}): JSX.Element {
  const { t } = useApp()
  const [draft, setDraft] = useState('')
  const composer = useRef<HTMLTextAreaElement>(null)
  const scroller = useRef<HTMLDivElement>(null)
  const turns = state.currentThread?.turns ?? []

  const focus = useCallback(() => composer.current?.focus(), [])
  // The window opens ready to type; elsewhere a surface asks for it.
  useEffect(() => { if (presentation === 'window') focus() }, [presentation, focus])
  const focusToken = useRef(state.focusToken)
  useEffect(() => {
    if (state.focusToken === focusToken.current) return
    focusToken.current = state.focusToken
    focus()
  }, [state.focusToken, focus])

  // New turns and the running one scroll into view.
  useLayoutEffect(() => {
    const element = scroller.current
    if (element) element.scrollTop = element.scrollHeight
  }, [turns.length, state.running, state.currentThread?.id])

  useLayoutEffect(() => {
    const field = composer.current
    if (!field) return
    field.style.height = 'auto'
    field.style.height = `${Math.min(field.scrollHeight, 112)}px`
  }, [draft])

  const submit = (): void => {
    const prompt = draft.trim()
    if (!prompt || state.running) return
    setDraft('')
    void window.freddie.agent.send(prompt)
  }

  const launchStarter = (prompt: string, seed: AgentSeedContext): void => {
    void window.freddie.agent.launch({ prompt, seed, startsNewThread: !state.currentThread || turns.length > 0 })
  }

  const keyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault()
      submit()
    }
  }

  return (
    <div className="agent-conversation">
      <div className="agent-scroll" ref={scroller}>
        <div className="agent-column">
          {turns.map((turn) => <TurnView key={turn.id} turn={turn} onOpenCitation={onOpenCitation} onQuoteInWriting={onQuoteInWriting} />)}
          {!turns.length && !state.running && (
            <div className="agent-empty-hero">
              <div className="agent-empty-copy">
                <h2 className="agent-empty-title">{t('Research Agent')}</h2>
                <p className="agent-empty-subtitle">{t('Ask across your papers, notes, and writings, with cited sources.')}</p>
              </div>
              <div className="agent-starters">
                {activePaper ? (
                  <Starter prompt={t('How does this paper relate to my earlier notes?')} onClick={(prompt) => launchStarter(prompt, { entryPoint: 'agentPane', paperId: activePaper.id, paperTitle: activePaper.title, echoes: [] })} />
                ) : (
                  <>
                    <Starter prompt={t('Do newer papers answer my open questions?')} onClick={(prompt) => launchStarter(prompt, { entryPoint: 'agentPane', echoes: [] })} />
                    <Starter prompt={t('Compare the trade-offs in papers I read recently.')} onClick={(prompt) => launchStarter(prompt, { entryPoint: 'agentPane', echoes: [] })} />
                  </>
                )}
              </div>
            </div>
          )}
          {state.pendingSeed && !state.running && <SeedCard seed={state.pendingSeed} />}
          {state.running && <LiveTurn state={state} />}
          {state.error && (
            <div className="agent-error" role="alert">
              <span className="selectable">{state.error}</span>
              {state.errorSuggestsSetup && <button type="button" className="link-button" onClick={() => void window.freddie.settings.openSettings('general')}>{t('Settings…')}</button>}
            </div>
          )}
        </div>
      </div>
      <div className="agent-composer">
        <textarea
          ref={composer}
          className="agent-input field-well"
          rows={1}
          value={draft}
          placeholder={t('Ask…')}
          aria-label={t('Ask…')}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={keyDown}
        />
        {state.running ? (
          <button type="button" className="agent-send stop" title={t('Stop Generating')} aria-label={t('Stop Generating')} onClick={() => void window.freddie.agent.cancel()}>
            <Icon name="stop.circle.fill" size={22} />
          </button>
        ) : (
          <button type="button" className="agent-send" disabled={!draft.trim()} title={t('Send')} aria-label={t('Send')} onClick={submit}>
            <Icon name="arrow.up.circle.fill" size={24} />
          </button>
        )}
      </div>
    </div>
  )
}

function Starter({ prompt, onClick }: { prompt: string; onClick: (prompt: string) => void }): JSX.Element {
  return (
    <button type="button" className="agent-starter" onClick={() => onClick(prompt)}>
      <Icon name="sparkles" size={12} className="secondary" />
      <span>{prompt}</span>
    </button>
  )
}

/** The context the next question will carry: the context itself stands in for a label. */
function SeedCard({ seed }: { seed: AgentSeedContext }): JSX.Element | null {
  const { t } = useApp()
  const nonEmpty = (value?: string): string | undefined => value?.trim() || undefined
  const lines = nonEmpty(seed.selectionQuote) ? [seed.selectionQuote!]
    : seed.echoes.length ? seed.echoes.slice(0, 2).flatMap((echo) => nonEmpty(echo.userText) ?? nonEmpty(echo.quote) ?? nonEmpty(echo.conceptName) ?? [])
      : nonEmpty(seed.openQuestion?.question) ? [seed.openQuestion!.question]
        : nonEmpty(seed.writingParagraph) ? [seed.writingParagraph!] : []
  if (!lines.length) return null
  return (
    <div className="agent-seed">
      <div className="agent-seed-lines">{lines.map((line, index) => <p key={index}>{line}</p>)}</div>
      <button type="button" className="plain-icon" title={t('Remove')} aria-label={t('Remove')} onClick={() => void window.freddie.agent.clearPendingSeed()}>
        <Icon name="xmark" size={11} />
      </button>
    </div>
  )
}

function TurnView({ turn, onOpenCitation, onQuoteInWriting }: {
  turn: AgentTurn
  onOpenCitation: (destination: string, title?: string, quote?: string) => void
  onQuoteInWriting?: (citation: AgentCitation) => void
}): JSX.Element {
  // A link opens at the whole passage behind it, not only the start in its title.
  const quotes = useMemo(() => new Map(turn.citations.map((item) => [citationDestination(item.citation), item.quote])), [turn.citations])
  const openLink = useCallback((destination: string, title?: string) => {
    onOpenCitation(destination, title, quotes.get(destination.split(' ')[0]) ?? title)
  }, [onOpenCitation, quotes])
  return (
    <section className="agent-turn">
      <div className="agent-prompt selectable">{turn.prompt}</div>
      {turn.steps.length > 0 && <Steps steps={turn.steps} />}
      {turn.answerMarkdown && <NoteMarkdown markdown={turn.answerMarkdown} className="agent-answer selectable" onCitation={openLink} />}
      {turn.warnings.map((warning, index) => <div key={index} className="agent-warning">{warning}</div>)}
      {turn.openQuestionRef && <ResolveQuestion question={turn.openQuestionRef} />}
      {turn.citations.length > 0 && <Citations turn={turn} onOpenCitation={onOpenCitation} onQuoteInWriting={onQuoteInWriting} />}
      {turn.externalSources.length > 0 && <WebSources sources={turn.externalSources} />}
    </section>
  )
}

function Steps({ steps }: { steps: AgentStep[] }): JSX.Element {
  const { t } = useApp()
  const [expanded, setExpanded] = useState(false)
  return (
    <div className="agent-steps">
      <button type="button" className="agent-steps-toggle" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
        <Icon name="chevron.right" size={9} weight={2.6} className={expanded ? 'rotated' : ''} />
        <span>{t('%lld steps', steps.length)}</span>
      </button>
      {expanded && (
        <ul className="agent-step-list">
          {steps.map((step) => (
            <li key={step.id}>
              <Icon name={toolIcons[step.tool]} size={11} className="secondary" />
              <div>
                <div>{step.title}: {step.querySummary}</div>
                <div className="secondary">{step.resultSummary}</div>
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

function ResolveQuestion({ question }: { question: AgentOpenQuestionRef }): JSX.Element {
  const { t } = useApp()
  const [resolved, setResolved] = useState(false)
  return (
    <button type="button" className={`agent-resolve ${resolved ? 'resolved' : ''}`} disabled={resolved} onClick={() => {
      setResolved(true)
      void window.freddie.learning.setResolved(question.paperId, question.itemId, true).catch(() => setResolved(false))
    }}>
      <Icon name="checkmark.circle.fill" size={13} />
      <span>{resolved ? t('Marked as Resolved') : t('Mark Question Resolved')}</span>
    </button>
  )
}

function Citations({ turn, onOpenCitation, onQuoteInWriting }: {
  turn: AgentTurn
  onOpenCitation: (destination: string, title?: string, quote?: string) => void
  onQuoteInWriting?: (citation: AgentCitation) => void
}): JSX.Element {
  const { t } = useApp()
  // Sources the answer does not cite are only what the agent looked at; say so rather than
  // presenting them as support for the answer.
  const consultedOnly = turn.citedHandles.length === 0
  const shown = consultedOnly ? turn.citations.slice(0, 4) : turn.citations.filter((item) => turn.citedHandles.includes(item.handle))
  return (
    <div className="agent-citations">
      {consultedOnly && <div className="agent-citations-title">{t('Consulted, not cited in the answer')}</div>}
      {shown.map((item) => (
        <div key={item.handle} className="agent-citation">
          <button type="button" className="agent-citation-open" title={t('Open in Paper')} onClick={() => onOpenCitation(citationDestination(item.citation), undefined, item.quote)}>
            <span className="agent-citation-head">
              <span className="agent-citation-label">{item.label}</span>
              <span className="agent-citation-paper">{item.paperTitle}</span>
            </span>
            {item.quote && <span className="agent-citation-quote">{item.quote}</span>}
          </button>
          {onQuoteInWriting && item.quote && (
            <button type="button" className="plain-icon" title={t('Quote in Writing')} aria-label={t('Quote in Writing')} onClick={() => onQuoteInWriting(item)}>
              <Icon name="text.quote" size={13} />
            </button>
          )}
        </div>
      ))}
    </div>
  )
}

function WebSources({ sources }: { sources: AgentWebSource[] }): JSX.Element {
  return (
    <div className="agent-web-sources">
      {sources.map((source) => {
        let host = source.url
        try { host = new URL(source.url).hostname } catch { /* shown as is */ }
        return (
          <button key={source.url} type="button" className="link-button" title={source.url} onClick={() => void window.freddie.shell.openExternal(source.url)}>
            <Icon name="globe" size={11} />
            <span>{source.title || host}</span>
          </button>
        )
      })}
    </div>
  )
}

/** What the agent is doing now, in the reader's terms: the query it looks up, not a step counter. */
function progressLabel(progress: AgentProgress | undefined, t: ReturnType<typeof useApp>['t']): string {
  if (!progress || progress.kind === 'preparing' || progress.kind === 'planning') return t('Thinking…')
  if (progress.kind === 'synthesizing') return t('Writing answer…')
  const detail = progress.detail.trim()
  // Paper and writing lookups carry an ID, which means nothing to the reader.
  if (detail && !uuid.test(detail)) return detail
  return progress.tool === 'read_writing_context' ? t('Reading your writing…') : t('Searching your library…')
}

function LiveTurn({ state }: { state: AgentState }): JSX.Element {
  const { t } = useApp()
  return (
    <section className="agent-turn live">
      {state.pendingPrompt && <div className="agent-prompt">{state.pendingPrompt}</div>}
      {state.partialMarkdown ? (
        <NoteMarkdown markdown={state.partialMarkdown} className="agent-answer" />
      ) : (
        <div className="agent-progress">
          <Spinner size={12} />
          {state.progress?.kind === 'tool' && <Icon name={toolIcons[state.progress.tool]} size={12} className="secondary" />}
          <span>{progressLabel(state.progress, t)}</span>
        </div>
      )}
    </section>
  )
}
