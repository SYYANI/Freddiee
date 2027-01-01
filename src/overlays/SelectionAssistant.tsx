import { SelectionRecall } from '../learning/SelectionRecall'
import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type RefObject } from 'react'
import type { AssistantConversation, AssistantSource, AssistantTurn, NoteSelectionContext, SelectionAssistantAction } from '../../shared/types'
import { useT } from '../app/context'
import { confirmDestructive, errorText, popupMenu } from '../app/native'
import { Icon } from '../ui/Icon'
import { NoteMarkdown } from '../ui/NoteMarkdown'
import { Spinner } from '../ui/controls'
import { QuickTranslationBubble } from './QuickTranslationBubble'
import { nearbySelectionContext } from './quickTranslation'

export function selectionIdentity(selection: NoteSelectionContext): string {
  const quote = selection.quote.split(/\s+/).filter(Boolean).join(' ')
  return JSON.stringify([selection.attachmentId, selection.pageIndex, selection.htmlSelector, quote])
}

export function SelectionAssistant({ paperId, selection, leaving = false, conversationIdentity, autoAction, language, model, container, onConversationSaved, onInteraction, onDismiss, onSaveNote, onQuoteInWriting, onSourceActivated, onOpenCitation, onAskAgent, onCollectForAgent, onCreateArtifact }: {
  paperId: string
  selection: NoteSelectionContext
  /** The selection was dismissed: play the exit animation and ignore input until it unmounts. */
  leaving?: boolean
  conversationIdentity?: string
  autoAction?: 'translate' | 'gloss'
  language?: string
  model?: string
  container?: RefObject<HTMLDivElement>
  onConversationSaved?: () => void
  onInteraction: () => void
  onDismiss: () => void
  onSaveNote: (selection: NoteSelectionContext, markdown: string, existingNoteId?: string) => Promise<string>
  onQuoteInWriting?: (selection: NoteSelectionContext, citeOnly: boolean) => void
  onSourceActivated: (source: AssistantSource) => void
  onOpenCitation?: (destination: string, title?: string, quote?: string) => void
  /** Takes the selection, with the latest question, to the research agent across the library. */
  onAskAgent?: (selection: NoteSelectionContext, question?: string) => void
  /** Option-click on Ask Agent sets the passage aside instead of asking right away. */
  onCollectForAgent?: (selection: NoteSelectionContext) => void
  /** Create Artifact; Option-click asks for a Python exercise. */
  onCreateArtifact?: (selection: NoteSelectionContext, exercise: boolean) => void
}): JSX.Element {
  const t = useT()
  // Preserve the stored identity format for conversations saved by earlier versions.
  const identity = conversationIdentity ?? [selection.attachmentId ?? '', selection.pageIndex ?? '', selection.htmlSelector ?? '', selection.quote.replace(/\s+/g, ' ').trim().slice(0, 400)].join('|')
  const [action, setAction] = useState<SelectionAssistantAction | null>(null)
  const [enteringQuestion, setEnteringQuestion] = useState(false)
  const [question, setQuestion] = useState('')
  const [followUp, setFollowUp] = useState('')
  const [turns, setTurns] = useState<AssistantTurn[]>([])
  const [pendingQuestion, setPendingQuestion] = useState<string | null>(null)
  const [partial, setPartial] = useState('')
  const [progress, setProgress] = useState('')
  const [working, setWorking] = useState(false)
  const [error, setError] = useState<string>()
  const [savedNoteId, setSavedNoteId] = useState<string>()
  const [saved, setSaved] = useState(false)
  const [restored, setRestored] = useState(false)
  const [hasConversation, setHasConversation] = useState(false)
  const [interacted, setInteracted] = useState(false)
  const automaticRequest = useRef<string>()
  // The quick gloss's card is titled as native Freddie's; a restored conversation is a plain explanation.
  const [quickGlossShown, setQuickGlossShown] = useState(false)
  const [size, setSize] = useState<{ width: number; height: number } | null>(null)
  const requestId = useRef<string>()
  const restoreGeneration = useRef(0)
  const questionField = useRef<HTMLInputElement>(null)
  const conversationEnd = useRef<HTMLDivElement>(null)

  // Restore the conversation saved for this selection.
  useEffect(() => {
    setAction(null)
    setTurns([])
    setPartial('')
    setError(undefined)
    setSaved(false)
    setSavedNoteId(undefined)
    setEnteringQuestion(false)
    setWorking(false)
    setPendingQuestion(null)
    setRestored(false)
    setHasConversation(false)
    setQuickGlossShown(false)
    requestId.current = undefined
    const generation = ++restoreGeneration.current
    let cancelled = false
    void window.freddie.assistant.conversation(paperId, identity).then((conversation) => {
      if (cancelled || generation !== restoreGeneration.current) return
      setRestored(true)
      if (!conversation) return
      setHasConversation(true)
      setAction(conversation.action)
      setTurns(conversation.turns)
      setSavedNoteId(conversation.savedNoteId)
      setSaved(Boolean(conversation.savedNoteId))
    }).catch((reason: unknown) => {
      if (!cancelled && generation === restoreGeneration.current) setError(errorText(reason))
    })
    return () => {
      cancelled = true
      if (requestId.current) void window.freddie.assistant.stop(requestId.current)
      requestId.current = undefined
    }
  }, [paperId, identity])

  useEffect(() => window.freddie.assistant.onEvent((event) => {
    if (event.requestId !== requestId.current) return
    if (event.type === 'progress') setProgress(event.text ?? '')
    if (event.type === 'partial') setPartial(event.text ?? '')
    if (event.type === 'error') {
      requestId.current = undefined
      setError(event.text)
      setWorking(false)
      setPendingQuestion(null)
      setPartial('')
    }
    if (event.type === 'done') {
      requestId.current = undefined
      setWorking(false)
      setPartial('')
      const next = [...turns, { question: pendingQuestion ?? '', answer: event.text ?? '', sources: event.sources ?? [] }]
      setTurns(next)
      setHasConversation(true)
      persist(next)
      setPendingQuestion(null)
    }
  }), [paperId, identity, pendingQuestion, action, savedNoteId, turns])

  useEffect(() => {
    const scroller = conversationEnd.current?.parentElement
    if (scroller) scroller.scrollTop = scroller.scrollHeight
  }, [turns.length, partial, pendingQuestion])

  const persist = (next: AssistantTurn[], noteId = savedNoteId): void => {
    if (!action) return
    const conversation: AssistantConversation = { selectionIdentity: identity, action, selection: { ...selection, rect: undefined }, turns: next, savedNoteId: noteId, modifiedAt: new Date().toISOString() }
    const generation = restoreGeneration.current
    void window.freddie.assistant.saveConversation(paperId, conversation).then(() => onConversationSaved?.()).catch((reason: unknown) => {
      if (generation === restoreGeneration.current) setError(errorText(reason))
    })
  }

  const run = (nextAction: SelectionAssistantAction, nextQuestion: string | null, history: AssistantTurn[], quickGloss = false): void => {
    ++restoreGeneration.current
    if (!quickGloss) onInteraction()
    setAction(nextAction)
    setError(undefined)
    setWorking(true)
    setSaved(false)
    setPendingQuestion(nextQuestion ?? (history.length ? null : ''))
    setProgress(t('Collecting paper context...'))
    const id = crypto.randomUUID()
    requestId.current = id
    setQuickGlossShown(quickGloss)
    if (quickGloss) automaticRequest.current = id
    void window.freddie.assistant.run({
      requestId: id,
      paperId,
      action: nextAction,
      selection: { ...selection, rect: undefined, context: quickGloss ? nearbySelectionContext(selection.quote, selection.context) : selection.context },
      selectionMode: quickGloss ? 'gloss' : undefined,
      question: nextQuestion ?? undefined,
      conversation: history
    }).catch((reason: unknown) => {
      if (requestId.current !== id) return
      requestId.current = undefined
      setError(errorText(reason))
      setWorking(false)
    })
  }

  useEffect(() => {
    if (!restored || hasConversation || interacted || autoAction !== 'gloss') return
    const timer = setTimeout(() => run('explain', null, [], true), 600)
    return () => clearTimeout(timer)
  }, [restored, hasConversation, interacted, autoAction])

  useEffect(() => {
    if (autoAction === 'gloss' || !requestId.current || requestId.current !== automaticRequest.current) return
    const id = requestId.current
    requestId.current = undefined
    void window.freddie.assistant.stop(id)
    setAction(null)
    setWorking(false)
    setPartial('')
    setPendingQuestion(null)
  }, [autoAction])

  const removeConversation = async (): Promise<void> => {
    if (!await confirmDestructive(t('Delete this conversation?'), t('The answer and its underline in the paper are removed. This cannot be undone.'), t('Delete'), t('Cancel'))) return
    try {
      await window.freddie.assistant.deleteConversation(paperId, identity)
      setHasConversation(false)
      onConversationSaved?.()
      onDismiss()
    } catch (reason) {
      setError(errorText(reason))
    }
  }

  const start = (nextAction: SelectionAssistantAction): void => {
    setInteracted(true)
    if (nextAction === 'ask') {
      onInteraction()
      setEnteringQuestion(true)
      setTimeout(() => questionField.current?.focus(), 0)
      return
    }
    setTurns([])
    run(nextAction, null, [])
  }

  const submitQuestion = (): void => {
    const value = question.trim()
    if (!value || working) return
    setEnteringQuestion(false)
    setQuestion('')
    setTurns([])
    run('ask', value, [])
  }

  const submitFollowUp = (value = followUp.trim()): void => {
    if (!value || working || !action) return
    setFollowUp('')
    run(action, value, turns)
  }

  const stop = (): void => {
    if (requestId.current) void window.freddie.assistant.stop(requestId.current)
  }

  const markdown = (): string => turns.map((turn, index) => {
    const parts: string[] = []
    if (turn.question) parts.push(`**${turn.question}**`)
    parts.push(turn.answer)
    const sources = turn.sources.filter((source) => source.kind !== 'currentSelection')
    if (sources.length) parts.push(`### ${t('Sources')}\n${sources.map((source, sourceIndex) => `- [S${sourceIndex + 1}] ${source.urlString ? `[${source.title}](${source.urlString})` : source.title}`).join('\n')}`)
    return (index > 0 ? '---\n\n' : '') + parts.join('\n\n')
  }).join('\n\n')

  const saveAsNote = async (): Promise<void> => {
    onInteraction()
    try {
      const noteId = await onSaveNote(selection, markdown(), savedNoteId)
      setSavedNoteId(noteId)
      setSaved(true)
      persist(turns, noteId)
    } catch (reason) {
      setError(errorText(reason))
    }
  }

  const resultTitle = action === 'translate' ? t('Translation') : action === 'explain' ? (quickGlossShown ? t('Translation & Explanation') : t('AI Explanation')) : t('Ask AI')

  const beginResize = (event: ReactPointerEvent<HTMLDivElement>, corner: 'tl' | 'tr'): void => {
    event.preventDefault()
    event.stopPropagation()
    onInteraction()
    const card = (event.currentTarget.parentElement as HTMLElement).getBoundingClientRect()
    const startX = event.clientX
    const startY = event.clientY
    const move = (pointer: PointerEvent): void => {
      const dx = (pointer.clientX - startX) * (corner === 'tl' ? -2 : 2)
      setSize({ width: Math.min(Math.max(card.width + dx, 360), window.innerWidth - 120), height: Math.min(Math.max(card.height - (pointer.clientY - startY), 180), window.innerHeight - 220) })
    }
    const stopResize = (): void => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', stopResize)
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', stopResize)
  }

  return (
    <>
    {!leaving && restored && !hasConversation && !interacted && autoAction === 'translate' && language && model && container &&
      <QuickTranslationBubble paperId={paperId} selection={selection} language={language} model={model} container={container} />}
    <div className={leaving ? 'selection-assistant leaving' : 'selection-assistant'} aria-hidden={leaving || undefined} onPointerDown={() => { setInteracted(true); onInteraction() }}>
      {action && (
        <div className="assistant-card assistant-material" style={size ? { width: size.width, height: size.height } : undefined}>
          <div className="resize-corner tl" onPointerDown={(event) => beginResize(event, 'tl')} title={t('Resize AI window')} />
          <div className="resize-corner tr" onPointerDown={(event) => beginResize(event, 'tr')} title={t('Resize AI window')} />
          <div className="assistant-header">
            <Icon name={action === 'translate' ? 'translate' : 'sparkles'} size={15} className="secondary" />
            <strong>{resultTitle}</strong>
            <span className="spacer" />
            {onAskAgent && action !== 'translate' && (
              <button type="button" className="plain-icon" title={t('Ask Agent')} aria-label={t('Ask Agent')}
                onClick={() => { stop(); onAskAgent(selection, turns.at(-1)?.question || question.trim() || undefined) }}>
                <Icon name="sparkles.rectangle.stack" size={14} />
              </button>
            )}
            {turns.length > 0 && (
              <>
                <button type="button" className="assistant-text-button" disabled={saved} onClick={() => void saveAsNote()}>
                  <Icon name={saved ? 'checkmark.circle.fill' : 'note.text.badge.plus'} size={13} />
                  {saved ? t('Saved to Notes') : t('Save as Note')}
                </button>
                <button type="button" className="plain-icon" title={t('Copy')} aria-label={t('Copy')} onClick={() => void window.freddie.shell.copyText(markdown())}>
                  <Icon name="doc.on.doc" size={14} />
                </button>
              </>
            )}
            {working && (
              <button type="button" className="plain-icon" title={t('Stop Generating')} aria-label={t('Stop Generating')} onClick={stop}>
                <Icon name="stop.circle.fill" size={15} />
              </button>
            )}
            {hasConversation && !working && <button type="button" className="plain-icon" title={t('Delete This Conversation')} aria-label={t('Delete This Conversation')} onClick={() => void removeConversation()}>
              <Icon name="trash" size={14} />
            </button>}
            <button type="button" className="plain-icon" title={t('Close')} aria-label={t('Close')} onClick={() => { stop(); requestId.current = undefined; setWorking(false); setAction(null); setTurns([]) }}>
              <Icon name="xmark" size={14} />
            </button>
          </div>
          <div className="assistant-conversation">
            {turns.map((turn, index) => (
              <div key={index} className="assistant-turn">
                {turn.question && (action === 'ask' || index > 0) && <div className="assistant-question">{turn.question}</div>}
                <NoteMarkdown markdown={turn.answer} className="assistant-answer" />
                <SourceChips sources={turn.sources} onActivate={onSourceActivated} />
              </div>
            ))}
            {working && (
              <div className="assistant-turn">
                {pendingQuestion && <div className="assistant-question">{pendingQuestion}</div>}
                {partial ? <NoteMarkdown markdown={partial} className="assistant-answer" /> : (
                  <div className="assistant-progress"><Spinner size={12} />{progress}</div>
                )}
              </div>
            )}
            {error && <div className="assistant-error">{error}</div>}
            <div ref={conversationEnd} />
          </div>
          {turns.length > 0 && (
            <div className="assistant-follow-up">
              <input
                value={followUp}
                placeholder={t('Ask a follow-up...')}
                onChange={(event) => setFollowUp(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') submitFollowUp()
                }}
              />
              <button type="button" className="plain-icon assistant-send" disabled={!followUp.trim() || working} title={t('Send Follow-up')} aria-label={t('Send Follow-up')} onClick={() => submitFollowUp()}>
                <Icon name="arrow.up.circle.fill" size={19} />
              </button>
              <button
                type="button"
                className="plain-icon"
                aria-label={t('More')}
                onClick={async (event) => {
                  const choice = await popupMenu([
                    { id: 'regenerate', label: t('Regenerate'), enabled: !working },
                    { id: 'shorten', label: t('Shorten the answer'), enabled: !working },
                    { id: 'expand', label: t('Expand the background'), enabled: !working }
                  ], event.currentTarget)
                  if (choice === 'regenerate' && action) {
                    const previous = turns.slice(0, -1)
                    const last = turns[turns.length - 1]
                    setTurns(previous)
                    run(action, last?.question || null, previous)
                  }
                  if (choice === 'shorten') submitFollowUp('Make the preceding answer shorter while preserving its evidence and caveats.')
                  if (choice === 'expand') submitFollowUp('Expand the essential background, keeping paper claims distinct from general knowledge.')
                }}
              >
                <Icon name="ellipsis.circle" size={16} />
              </button>
            </div>
          )}
        </div>
      )}
      {!action && !enteringQuestion && onOpenCitation && <SelectionRecall quote={selection.quote} onOpenCitation={(...target) => {
        // As native `openRecallEntry`: the overlay closes before the passage opens.
        onDismiss()
        onOpenCitation(...target)
      }} />}
      {enteringQuestion ? (
        <div className="assistant-question-field assistant-material">
          <input
            ref={questionField}
            value={question}
            placeholder={t('Ask about the selected text...')}
            onChange={(event) => setQuestion(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') submitQuestion()
              if (event.key === 'Escape') setEnteringQuestion(false)
            }}
          />
          <button type="button" className="plain-icon" disabled={!question.trim() || working} title={t('Send Question')} aria-label={t('Send Question')} onClick={submitQuestion}>
            <Icon name="bubble.left" size={17} />
          </button>
        </div>
      ) : (
        <SelectionActions>
          <CircleButton icon="sparkles" label={t('Explain')} description={t('Explain Selected Text')} disabled={working} onClick={() => start('explain')} />
          <CircleButton icon="bubble.left" label={t('Ask AI')} description={t('Ask AI About Selected Text')} disabled={working} onClick={() => start('ask')} />
          <CircleButton icon="translate" label={t('Translate')} description={t('Translate Selected Text')} disabled={working} onClick={() => start('translate')} />
          {onAskAgent && <CircleButton icon="sparkles.rectangle.stack" label={t('Ask Agent')}
            description={onCollectForAgent ? t('Ask Agent (Option-click to set the passage aside for your next question)') : t('Ask Agent')}
            onClick={(event) => {
              if (event.altKey && onCollectForAgent) onCollectForAgent(selection)
              else onAskAgent(selection)
            }} />}
          {onCollectForAgent && <CircleButton icon="plus" label={t('Add to Context')}
            onClick={() => onCollectForAgent(selection)} />}
          {onCreateArtifact && <CircleButton icon="chevron.left.forwardslash.chevron.right" label={t('Create Artifact')}
            description={t('Create Artifact (Option-click for a Python exercise)')}
            onClick={(event) => onCreateArtifact(selection, event.altKey)} />}
          {onQuoteInWriting && (
            <>
              <span className="assistant-divider" />
              <CircleButton icon="text.quote" label={t('Quote in Writing')} description={t('Quote in Writing (Option-click to add only the citation)')} onClick={(event) => onQuoteInWriting(selection, event.altKey)} />
            </>
          )}
          <button type="button" className="assistant-dismiss" aria-label={t('Close')} onClick={onDismiss} hidden />
        </SelectionActions>
      )}
    </div>
    </>
  )
}

function SelectionActions({ children }: { children: React.ReactNode }): JSX.Element {
  const [hovered, setHovered] = useState<HTMLButtonElement | null>(null)
  const [focused, setFocused] = useState<HTMLButtonElement | null>(null)
  const active = hovered ?? focused

  return (
    <div className="assistant-actions assistant-material"
      onPointerOver={(event) => {
        if (event.pointerType === 'touch') return
        const button = (event.target as Element).closest<HTMLButtonElement>('button')
        if (button) setHovered(button.disabled ? null : button)
      }}
      onPointerLeave={() => setHovered(null)}
      onFocus={(event) => {
        if (event.target instanceof HTMLButtonElement && event.target.matches(':focus-visible')) {
          setHovered(null)
          setFocused(event.target)
        }
      }}
      onBlur={() => setFocused(null)}
    >
      {children}
      {active && !active.disabled && (
        <span className="assistant-hint" aria-hidden="true" style={{
          '--center': `${active.offsetLeft + active.offsetWidth / 2}px`,
          '--bar-width': `${active.parentElement?.clientWidth ?? 0}px`
        } as React.CSSProperties}>{active.getAttribute('aria-label')}</span>
      )}
    </div>
  )
}

function CircleButton({ icon, label, description, disabled, onClick }: { icon: string; label: string; description?: string; disabled?: boolean; onClick: (event: React.MouseEvent) => void }): JSX.Element {
  return (
    <button type="button" className="circle-button" aria-label={label} aria-description={description} disabled={disabled} onClick={onClick}>
      <Icon name={icon} size={17} weight={1.9} />
    </button>
  )
}

function SourceChips({ sources, onActivate }: { sources: AssistantSource[]; onActivate: (source: AssistantSource) => void }): JSX.Element | null {
  const t = useT()
  const shown = sources.filter((source) => source.kind !== 'currentSelection')
  if (!shown.length) return null
  return (
    <div className="assistant-sources">
      <span className="assistant-sources-title">{t('Sources')}</span>
      <div className="assistant-source-list">
        {shown.map((source, index) => (
          <button key={source.id} type="button" className="source-chip" title={source.excerpt.slice(0, 300)} onClick={() => onActivate(source)}>
            <Icon name={source.id.startsWith('learning-') ? 'book.closed' : source.kind === 'external' ? 'globe' : source.pageIndex !== undefined ? 'bookmark' : 'doc.text'} size={11} />
            S{index + 1} · {source.pageIndex !== undefined ? `${t('Page')} ${source.pageIndex + 1}` : source.title.slice(0, 40)}
          </button>
        ))}
      </div>
    </div>
  )
}
