import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent, type PointerEvent } from 'react'
import {
  buildContinueReading,
  buildRecentlyAdded,
  canContinueItemTranslation,
  cardHandContains,
  cardHandPlacement,
  classifyHomeInput,
  continueReadFraction,
  continueTranslatedFraction,
  hasUsableTranslationRoute,
  homeDismissedSetupNoticeKey,
  homeHandLimit,
  inferPaperSourceKind,
  looksLikeAgentQuestion,
  searchHome,
  submitsToAgent,
  writingExcerpt,
  type CardHandPlacement,
  type HomeContinueReadingItem,
  type HomeOpenQuestion,
  type HomePaperSourceKind
} from '../../shared/home'
import { displayAuthors } from '../../shared/library'
import type { ImportProgress, Paper, WritingMetadata } from '../../shared/types'
import { citationDestination } from '../../shared/writing'
import type { AgentSeedContext } from '../../shared/agent'
import { useApp } from '../app/context'
import { alertError, errorText } from '../app/native'
import { relativeTime } from '../learning/preview'
import { Button, Checkbox, IconButton } from '../ui/controls'
import { Icon } from '../ui/Icon'
import { ImportProgressView } from './AddPaperSheet'
import { renderHomePdfThumbnail } from './homePdfThumbnail'
import { readingResumeStore } from './readingResumeStore'

function readSetupNoticeDismissed(): boolean {
  try {
    return localStorage.getItem(homeDismissedSetupNoticeKey) === 'true'
  } catch {
    return false
  }
}

export interface HomePaneProps {
  onSelectPaper: (paperId: string) => void
  onContinueTranslation?: (paperId: string) => void
  onOpenCitation: (destination: string, title?: string, quote?: string) => void
  /** Starts a research agent run. */
  onAskAgent?: (prompt: string, seed: AgentSeedContext) => void
}

export function HomePane({ onSelectPaper, onContinueTranslation, onOpenCitation, onAskAgent }: HomePaneProps): JSX.Element {
  const { snapshot, t, language } = useApp()
  const [openedAt] = useState(() => {
    readingResumeStore.reload()
    return readingResumeStore.openedAt()
  })
  const [input, setInput] = useState('')
  const [includeHTML, setIncludeHTML] = useState(false)
  const [importState, setImportState] = useState<{ operationId: string; progress: ImportProgress; importing: boolean } | null>(null)
  const [importError, setImportError] = useState<string | null>(null)
  const [setupDismissed, setSetupDismissed] = useState(readSetupNoticeDismissed)
  const [excerpts, setExcerpts] = useState<Record<string, string | null>>({})
  const [openQuestion, setOpenQuestion] = useState<HomeOpenQuestion | null>(null)
  const activeOperationRef = useRef<string>()
  const inputRef = useRef<HTMLInputElement>(null)

  const importing = Boolean(importState?.importing)
  const intent = useMemo(() => classifyHomeInput(input), [input])

  useEffect(() => {
    if (!window.freddie.library?.onImportProgress) return
    return window.freddie.library.onImportProgress((progress) => {
      if (progress.operationId === activeOperationRef.current) {
        setImportState((current) => (current && current.operationId === progress.operationId ? { ...current, progress } : current))
      }
    })
  }, [])

  const continueReading = useMemo(() => buildContinueReading({
    papers: snapshot.papers,
    readingStates: snapshot.readingStates,
    attachments: snapshot.attachments,
    htmlTranslatedPaperIds: snapshot.htmlTranslatedPaperIds,
    lastOpenedPaperId: snapshot.settings.lastOpenedPaperId,
    openedAt,
    limit: homeHandLimit
  }), [snapshot.papers, snapshot.readingStates, snapshot.attachments, snapshot.htmlTranslatedPaperIds, snapshot.settings.lastOpenedPaperId, openedAt])

  const recentlyAdded = useMemo(() => buildRecentlyAdded({
    papers: snapshot.papers,
    attachments: snapshot.attachments,
    excludePaperIds: continueReading.map((item) => item.paper.id),
    limit: 4
  }), [snapshot.papers, snapshot.attachments, continueReading])

  const recentWritings = useMemo(() =>
    [...snapshot.writings]
      .sort((lhs, rhs) => rhs.modifiedAt.localeCompare(lhs.modifiedAt) || lhs.id.localeCompare(rhs.id))
      .slice(0, 3),
  [snapshot.writings])

  const writingsCacheKey = recentWritings.map((writing) => `${writing.id}:${writing.modifiedAt}`).join('|')
  useEffect(() => {
    if (!window.freddie.writings?.load || recentWritings.length === 0) return
    let cancelled = false
    for (const writing of recentWritings) {
      const key = `${writing.id}:${writing.modifiedAt}`
      if (key in excerpts) continue
      void window.freddie.writings.load(writing.id).then((markdown) => {
        if (cancelled) return
        const snippet = writingExcerpt(markdown) ?? null
        setExcerpts((current) => (key in current ? current : { ...current, [key]: snippet }))
      }).catch(() => {
        if (cancelled) return
        setExcerpts((current) => (key in current ? current : { ...current, [key]: null }))
      })
    }
    return () => {
      cancelled = true
    }
  }, [writingsCacheKey])

  const candidateQuestionPaperIds = useMemo(() =>
    [...new Set([...continueReading.map((item) => item.paper.id), ...snapshot.papers.map((paper) => paper.id)])].slice(0, 10),
  [continueReading, snapshot.papers])

  const questionCandidateKey = candidateQuestionPaperIds.join('|')
  useEffect(() => {
    if (!window.freddie.learning?.latestOpenQuestion || candidateQuestionPaperIds.length === 0) {
      setOpenQuestion(null)
      return
    }
    let cancelled = false
    const refresh = (): void => {
      void window.freddie.learning.latestOpenQuestion(candidateQuestionPaperIds).then((question) => {
        if (!cancelled) setOpenQuestion(question)
      }).catch(() => {
        if (!cancelled) setOpenQuestion(null)
      })
    }
    refresh()
    const unsubscribe = window.freddie.learning.onChange?.(() => refresh())
    return () => {
      cancelled = true
      unsubscribe?.()
    }
  }, [questionCandidateKey])

  const searchResults = useMemo(() =>
    intent.kind === 'search' ? searchHome(intent.query, snapshot.papers, snapshot.writings) : null,
  [intent, snapshot.papers, snapshot.writings])

  const showSetupNotice = !setupDismissed && !hasUsableTranslationRoute(snapshot.settings, snapshot.models, snapshot.providers)
  const isEmptyLibrary = snapshot.papers.length === 0 && snapshot.writings.length === 0

  const choosePDF = async (): Promise<void> => {
    if (importing) return
    setImportError(null)
    try {
      const paper = await window.freddie.library.importPaper({ type: 'pdf', operationId: crypto.randomUUID() })
      if (paper) {
        setInput('')
        onSelectPaper(paper.id)
      }
    } catch (error) {
      setImportError(errorText(error))
    }
  }

  const submitArxiv = async (queryId: string): Promise<void> => {
    if (importing) return
    const operationId = crypto.randomUUID()
    activeOperationRef.current = operationId
    setImportError(null)
    setImportState({
      operationId,
      importing: true,
      progress: {
        operationId,
        stepLabel: t('Checking arXiv identifier'),
        fraction: 0.05,
        title: queryId
      }
    })
    try {
      const paper = await window.freddie.library.importPaper({ type: 'arxiv', value: queryId, includeHTML, operationId })
      setImportState(null)
      if (paper) {
        setInput('')
        onSelectPaper(paper.id)
      }
    } catch (error) {
      setImportState(null)
      setImportError(errorText(error))
    } finally {
      if (activeOperationRef.current === operationId) activeOperationRef.current = undefined
    }
  }

  const submitWebPage = async (url: string): Promise<void> => {
    if (importing) return
    const operationId = crypto.randomUUID()
    activeOperationRef.current = operationId
    setImportError(null)
    setImportState({
      operationId,
      importing: true,
      progress: {
        operationId,
        stepLabel: t('Checking web page URL'),
        fraction: 0.05,
        title: url
      }
    })
    try {
      const paper = await window.freddie.library.importPaper({ type: 'web', url, operationId })
      setImportState(null)
      if (paper) {
        setInput('')
        onSelectPaper(paper.id)
      }
    } catch (error) {
      setImportState(null)
      setImportError(errorText(error))
    } finally {
      if (activeOperationRef.current === operationId) activeOperationRef.current = undefined
    }
  }

  const cancelImport = (): void => {
    const operationId = activeOperationRef.current ?? importState?.operationId
    if (operationId) void window.freddie.library.cancelImport(operationId)
    activeOperationRef.current = undefined
    setImportState(null)
  }

  const openWriting = async (writingId: string): Promise<void> => {
    try {
      await window.freddie.writings.select(writingId)
      await window.freddie.writings.openWindow()
    } catch (error) {
      await alertError(t('Unable to Update Writing'), errorText(error), t('OK'))
    }
  }

  const createWriting = async (): Promise<void> => {
    try {
      await window.freddie.writings.create('', true)
    } catch (error) {
      await alertError(t('Unable to Update Writing'), errorText(error), t('OK'))
    }
  }

  const openTranslationSetup = (): void => {
    if (snapshot.settings.quickSetupHidden) void window.freddie.settings.save({ quickSetupHidden: false })
    void window.freddie.settings.openSettings('general')
  }

  const dismissSetupNotice = (): void => {
    setSetupDismissed(true)
    try {
      localStorage.setItem(homeDismissedSetupNoticeKey, 'true')
    } catch {
      // Storing the dismissal is a convenience.
    }
  }

  const askAgent = (query: string): void => {
    setInput('')
    onAskAgent?.(query, { entryPoint: 'homeOmnibar', echoes: [] })
  }

  const askAgentAboutQuestion = (question: HomeOpenQuestion, paperTitle: string): void => {
    onAskAgent?.(t('Search my library and notes for evidence addressing my open question: %@', question.question), {
      entryPoint: 'homeOpenQuestion',
      paperId: question.paperId,
      paperTitle,
      echoes: [],
      openQuestion: { paperId: question.paperId, paperTitle, itemId: question.itemId, question: question.question, citation: question.citation, quote: question.quote }
    })
  }

  const handleOmnibarKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.key === 'Escape' && input && !importing) {
      event.preventDefault()
      setInput('')
      setImportError(null)
      return
    }
    if (event.key !== 'Enter' || importing || event.nativeEvent.isComposing) return
    // A question goes to the agent; a title someone pasted stays a search.
    if (intent.kind === 'search' && onAskAgent && submitsToAgent(intent.query, snapshot.papers.map((paper) => paper.title))) {
      event.preventDefault()
      askAgent(intent.query)
      return
    }
    if (intent.kind === 'arxiv') {
      event.preventDefault()
      void submitArxiv(intent.queryId)
    } else if (intent.kind === 'webPage') {
      event.preventDefault()
      void submitWebPage(intent.url)
    } else if (intent.kind === 'search' && searchResults && !searchResults.isEmpty) {
      event.preventDefault()
      if (searchResults.papers[0]) onSelectPaper(searchResults.papers[0].id)
      else if (searchResults.writings[0]) void openWriting(searchResults.writings[0].id)
    }
  }

  const sourceTitle = (sourceKind: HomePaperSourceKind): string => {
    if (sourceKind === 'arxiv') return 'arXiv'
    if (sourceKind === 'webPage') return t('Web page')
    return 'PDF'
  }

  const continuePositionLabel = (item: HomeContinueReadingItem): string => {
    if (item.readerMode === 'html') return item.hasHTMLTranslation ? t('Bilingual HTML') : t('HTML')
    if (item.readerMode === 'bilingualPDF') return t('Page %1$lld · %2$@', item.pageNumber, t('Bilingual PDF'))
    if (item.readerMode === 'translatedPDF') return t('Page %1$lld · %2$@', item.pageNumber, t('Translated PDF'))
    return t('Page %lld', item.pageNumber)
  }

  const writingMetaLabel = (writing: WritingMetadata): string =>
    writing.citedPaperIds.length > 0
      ? t('%1$lld words · %2$lld citations', writing.wordCount, writing.citedPaperIds.length)
      : t('%lld words', writing.wordCount)

  const questionPaper = openQuestion ? snapshot.papers.find((paper) => paper.id === openQuestion.paperId) : undefined

  const renderSearchPaperRow = (paper: Paper): JSX.Element => {
    const kind = inferPaperSourceKind(paper, snapshot.attachments)
    const authors = paper.authors.length > 0 ? displayAuthors(paper, t) : undefined
    return (
      <button key={paper.id} type="button" className="home-list-row" onClick={() => onSelectPaper(paper.id)}>
        <span className="home-item-title">{paper.title}</span>
        <span className="home-item-meta">
          <span>{authors ? `${authors} · ${sourceTitle(kind)}` : sourceTitle(kind)}</span>
        </span>
      </button>
    )
  }

  const renderWritingRow = (writing: WritingMetadata, showExcerpt: boolean): JSX.Element => {
    const excerpt = showExcerpt ? excerpts[`${writing.id}:${writing.modifiedAt}`] : null
    return (
      <button key={writing.id} type="button" className="home-list-row" onClick={() => void openWriting(writing.id)}>
        <span className="home-item-title">{writing.title || t('Untitled Writing')}</span>
        {excerpt && <span className="home-writing-excerpt">{excerpt}</span>}
        <span className="home-item-meta">
          <span className="tabular">{writingMetaLabel(writing)}</span>
        </span>
      </button>
    )
  }

  return (
    <div className="home-scroll">
      <div className="home-container">
        <div className="home-top">
          <div className="home-omnibar field-well">
            <Icon name="magnifyingglass" size={15} className="home-omnibar-icon secondary" />
            <input
              ref={inputRef}
              type="text"
              className="home-omnibar-input"
              value={input}
              disabled={importing}
              placeholder={t('Search papers and writings, or paste a link to add…')}
              aria-label={t('Search papers and writings, or paste a link to add…')}
              onChange={(event) => {
                setInput(event.target.value)
                if (importError) setImportError(null)
              }}
              onKeyDown={handleOmnibarKeyDown}
            />
            {input && !importing && (
              <button
                type="button"
                className="home-omnibar-clear"
                title={t('Clear')}
                aria-label={t('Clear')}
                onClick={() => {
                  setInput('')
                  setImportError(null)
                  inputRef.current?.focus()
                }}
              >
                <Icon name="xmark.circle.fill" size={14} />
              </button>
            )}
            <div className="home-omnibar-actions">
              {intent.kind === 'empty' && (
                <Button small disabled={importing} onClick={() => void choosePDF()}>
                  <Icon name="doc.badge.plus" size={13} />
                  <span>{t('Choose PDF…')}</span>
                </Button>
              )}
              {intent.kind === 'arxiv' && (
                <>
                  <label
                    className="home-omnibar-toggle"
                    title={t('Adds a localized HTML copy for HTML reading and translation. Import may take longer.')}
                  >
                    <Checkbox checked={includeHTML} onChange={setIncludeHTML} disabled={importing} label={t('Include HTML')} />
                    <span>{t('Include HTML')}</span>
                  </label>
                  <Button small prominent disabled={importing} onClick={() => void submitArxiv(intent.queryId)}>
                    {t('Add Paper')}
                  </Button>
                </>
              )}
              {intent.kind === 'webPage' && (
                <Button small prominent disabled={importing} onClick={() => void submitWebPage(intent.url)}>
                  {t('Save Page')}
                </Button>
              )}
              {intent.kind === 'search' && onAskAgent && (
                <Button small prominent={looksLikeAgentQuestion(intent.query)} disabled={importing} onClick={() => askAgent(intent.query)}>
                  {t('Ask Agent')}
                </Button>
              )}
            </div>
          </div>

          {importState && (
            <div className="home-import-status home-surface">
              <ImportProgressView progress={importState.progress} />
              <div className="home-import-actions">
                <Button small onClick={cancelImport}>{t('Cancel')}</Button>
              </div>
            </div>
          )}

          {importError && (
            <div className="home-import-error home-surface" role="alert">
              <span className="error selectable">{importError}</span>
              <IconButton icon="xmark" size={13} label={t('Close')} onClick={() => setImportError(null)} />
            </div>
          )}

          {showSetupNotice && (
            <div className="home-setup-notice home-surface">
              <Icon name="translate" size={15} className="secondary home-setup-icon" />
              <span className="home-setup-text">{t('When you are ready to translate, connect a model in Settings.')}</span>
              <Button small onClick={openTranslationSetup}>{t('Set Up Translation…')}</Button>
              <IconButton icon="xmark" size={13} label={t('Close')} onClick={dismissSetupNotice} />
            </div>
          )}
        </div>

        {intent.kind === 'search' && searchResults ? (
          <section className="home-search-panel home-surface" aria-label={t('Find')}>
            {searchResults.isEmpty ? (
              <div className="home-search-empty secondary">{t('No matching papers or writings')}</div>
            ) : (
              <div className="home-search-groups">
                {searchResults.papers.length > 0 && (
                  <div className="home-search-group">
                    <div className="home-group-label">{t('Papers')}</div>
                    <div className="home-list">
                      {searchResults.papers.map(renderSearchPaperRow)}
                    </div>
                  </div>
                )}
                {searchResults.writings.length > 0 && (
                  <div className="home-search-group">
                    <div className="home-group-label">{t('Writings')}</div>
                    <div className="home-list">
                      {searchResults.writings.map((writing) => renderWritingRow(writing, false))}
                    </div>
                  </div>
                )}
              </div>
            )}
          </section>
        ) : isEmptyLibrary ? (
          <section className="home-empty-library">
            <h1 className="home-empty-headline">{t('Add Your First Paper')}</h1>
            <p className="home-empty-text">
              {t('Paste an arXiv link or web address above, drop a PDF anywhere, or start a new writing.')}
            </p>
            <div className="home-empty-actions">
              <Button prominent large onClick={() => void choosePDF()}>
                <Icon name="doc.badge.plus" size={14} />
                <span>{t('Choose PDF…')}</span>
              </Button>
              <Button large onClick={() => void createWriting()}>
                <Icon name="square.and.pencil" size={14} />
                <span>{t('New Writing')}</span>
              </Button>
            </div>
          </section>
        ) : (
          <div className="home-workspace-stack">
            {continueReading.length > 0 && (
              <section className="home-section home-hand-section" aria-label={t('Continue Reading')}>
                <div className="home-section-header">
                  <h2>{t('Continue Reading')}</h2>
                </div>
                <HomeReadingHand
                  items={continueReading}
                  continuePositionLabel={continuePositionLabel}
                  onOpenPaper={onSelectPaper}
                  onContinueTranslation={onContinueTranslation}
                />
              </section>
            )}

            {recentlyAdded.length > 0 || continueReading.length === 0 ? (
              <div className="home-workspace">
                <div className="home-column">
                  {recentlyAdded.length > 0 ? (
                    <section className="home-section" aria-label={t('Recently Added')}>
                      <div className="home-section-header">
                        <h2>{t('Recently Added')}</h2>
                      </div>
                      <div className="home-list home-surface">
                        {recentlyAdded.map(({ paper, sourceKind }) => {
                          const authors = paper.authors.length > 0 ? displayAuthors(paper, t) : undefined
                          return (
                            <button
                              key={paper.id}
                              type="button"
                              className="home-list-row"
                              onClick={() => onSelectPaper(paper.id)}
                            >
                              <span className="home-item-title">{paper.title}</span>
                              <span className="home-item-meta">
                                {authors && <span className="truncate">{authors}</span>}
                                <span className="spacer" />
                                <span className="home-source-label">{sourceTitle(sourceKind)}</span>
                              </span>
                            </button>
                          )
                        })}
                      </div>
                    </section>
                  ) : (
                    <section className="home-section" aria-label={t('Continue Reading')}>
                      <div className="home-section-header">
                        <h2>{t('Continue Reading')}</h2>
                      </div>
                      <div className="home-empty-papers home-surface">
                        <p className="home-empty-text">
                          {t('Paste an arXiv link or web address above, drop a PDF anywhere, or start a new writing.')}
                        </p>
                        <Button small onClick={() => void choosePDF()}>
                          <Icon name="doc.badge.plus" size={13} />
                          <span>{t('Choose PDF…')}</span>
                        </Button>
                      </div>
                    </section>
                  )}
                </div>

                <div className="home-column">
                  <section className="home-section" aria-label={t('Writing')}>
                    <div className="home-section-header">
                      <h2>{t('Writing')}</h2>
                      <span className="spacer" />
                      <button type="button" className="home-header-action" onClick={() => void createWriting()}>
                        <Icon name="square.and.pencil" size={13} />
                        <span>{t('New Writing')}</span>
                      </button>
                    </div>
                    {recentWritings.length > 0 ? (
                      <div className="home-list home-surface">
                        {recentWritings.map((writing) => renderWritingRow(writing, true))}
                      </div>
                    ) : (
                      <button type="button" className="home-writing-empty home-surface" onClick={() => void createWriting()}>
                        <span className="secondary">{t('No Writings Yet')}</span>
                      </button>
                    )}
                  </section>

                  {openQuestion && questionPaper && (
                    <article
                      className="home-question-card home-surface"
                      role="button"
                      tabIndex={0}
                      onClick={() => onOpenCitation(citationDestination(openQuestion.citation), undefined, openQuestion.quote)}
                      onKeyDown={(event) => {
                        if ((event.key === 'Enter' || event.key === ' ') && event.target === event.currentTarget) {
                          event.preventDefault()
                          onOpenCitation(citationDestination(openQuestion.citation), undefined, openQuestion.quote)
                        }
                      }}
                    >
                      <p className="home-question-text">{openQuestion.question}</p>
                      <div className="home-question-footer">
                        <span className="home-question-source truncate">
                          {openQuestion.pageNumber !== undefined
                            ? t('From “%1$@” · p. %2$lld', questionPaper.title, openQuestion.pageNumber)
                            : t('From “%@”', questionPaper.title)}
                        </span>
                        <span className="spacer" />
                        {onAskAgent && (
                          <button type="button" className="link-button home-question-agent" onClick={(event) => { event.stopPropagation(); askAgentAboutQuestion(openQuestion, questionPaper.title) }}>
                            {t('Ask Agent')}
                          </button>
                        )}
                        <span className="home-question-action">{t('Open in Paper')}</span>
                      </div>
                    </article>
                  )}
                </div>
              </div>
            ) : openQuestion && questionPaper ? (
              <div className="home-workspace">
                <div className="home-column">
                  <section className="home-section" aria-label={t('Writing')}>
                    <div className="home-section-header">
                      <h2>{t('Writing')}</h2>
                      <span className="spacer" />
                      <button type="button" className="home-header-action" onClick={() => void createWriting()}>
                        <Icon name="square.and.pencil" size={13} />
                        <span>{t('New Writing')}</span>
                      </button>
                    </div>
                    {recentWritings.length > 0 ? (
                      <div className="home-list home-surface">
                        {recentWritings.map((writing) => renderWritingRow(writing, true))}
                      </div>
                    ) : (
                      <button type="button" className="home-writing-empty home-surface" onClick={() => void createWriting()}>
                        <span className="secondary">{t('No Writings Yet')}</span>
                      </button>
                    )}
                  </section>
                </div>

                <div className="home-column">
                  <article
                    className="home-question-card home-surface"
                    role="button"
                    tabIndex={0}
                    onClick={() => onOpenCitation(citationDestination(openQuestion.citation), undefined, openQuestion.quote)}
                    onKeyDown={(event) => {
                      if ((event.key === 'Enter' || event.key === ' ') && event.target === event.currentTarget) {
                        event.preventDefault()
                        onOpenCitation(citationDestination(openQuestion.citation), undefined, openQuestion.quote)
                      }
                    }}
                  >
                    <p className="home-question-text">{openQuestion.question}</p>
                    <div className="home-question-footer">
                      <span className="home-question-source truncate">
                        {openQuestion.pageNumber !== undefined
                          ? t('From “%1$@” · p. %2$lld', questionPaper.title, openQuestion.pageNumber)
                          : t('From “%@”', questionPaper.title)}
                      </span>
                      <span className="spacer" />
                      {onAskAgent && (
                        <button type="button" className="link-button home-question-agent" onClick={(event) => { event.stopPropagation(); askAgentAboutQuestion(openQuestion, questionPaper.title) }}>
                          {t('Ask Agent')}
                        </button>
                      )}
                      <span className="home-question-action">{t('Open in Paper')}</span>
                    </div>
                  </article>
                </div>
              </div>
            ) : (
              <section className="home-section" aria-label={t('Writing')}>
                <div className="home-section-header">
                  <h2>{t('Writing')}</h2>
                  <span className="spacer" />
                  <button type="button" className="home-header-action" onClick={() => void createWriting()}>
                    <Icon name="square.and.pencil" size={13} />
                    <span>{t('New Writing')}</span>
                  </button>
                </div>
                {recentWritings.length > 0 ? (
                  <div className="home-list home-surface">
                    {recentWritings.map((writing) => renderWritingRow(writing, true))}
                  </div>
                ) : (
                  <button type="button" className="home-writing-empty home-surface" onClick={() => void createWriting()}>
                    <span className="secondary">{t('No Writings Yet')}</span>
                  </button>
                )}
              </section>
            )}
          </div>
        )}
      </div>
    </div>
  )
}

const handCardSize = { width: 112, height: 146 }
const handFrameSize = { width: 356, height: 216 }
const handRotationAnchor = { x: 0.5, y: 1.3 }
const placeholderLineWidths = [1, 0.95, 1, 0.9, 1, 0.62, 1, 0.97, 1, 0.86]
const maxPageStripTicks = 80
const pageStripWidth = 220
const pageStripHeight = 26

interface PlacedHandCard {
  item: HomeContinueReadingItem
  index: number
  isSelected: boolean
  placement: CardHandPlacement
  rotationDegrees: number
  zIndex: number
}

function HomeReadingHand({
  items,
  continuePositionLabel,
  onOpenPaper,
  onContinueTranslation
}: {
  items: HomeContinueReadingItem[]
  continuePositionLabel: (item: HomeContinueReadingItem) => string
  onOpenPaper: (paperId: string) => void
  onContinueTranslation?: (paperId: string) => void
}): JSX.Element | null {
  const { t, language } = useApp()
  const [selectedId, setSelectedId] = useState<string>()
  const [hoveredId, setHoveredId] = useState<string>()
  const [pageCounts, setPageCounts] = useState<Record<string, number>>({})
  const [thumbnails, setThumbnails] = useState<Record<string, string>>({})

  const selected = items.find((item) => item.paper.id === selectedId) ?? items[0]
  const ordered = useMemo(() => [...items].reverse(), [items])

  const loadKey = items
    .map((item) => `${item.paper.id}:${item.pdfAttachment?.id ?? 'none'}:${item.pageIndex}`)
    .join('|')

  useEffect(() => {
    let cancelled = false
    for (const item of items) {
      const pdf = item.pdfAttachment
      if (!pdf) continue
      const countKey = pdf.id
      if (window.freddie.library?.pageCount && !(countKey in pageCounts)) {
        void window.freddie.library.pageCount(item.paper.id, pdf.id).then((result) => {
          if (!cancelled && result.pageCount > 0) {
            setPageCounts((current) => (countKey in current ? current : { ...current, [countKey]: result.pageCount }))
          }
        }).catch(() => undefined)
      }
      const thumbKey = `${pdf.id}:${item.pageIndex}`
      if (window.freddie.shell?.assetURL && !(thumbKey in thumbnails)) {
        const url = `${window.freddie.shell.assetURL(item.paper.id, pdf.id)}?v=${encodeURIComponent(pdf.createdAt)}`
        void renderHomePdfThumbnail(url, item.pageIndex, 220).then((dataUrl) => {
          if (!cancelled && dataUrl) {
            setThumbnails((current) => (thumbKey in current ? current : { ...current, [thumbKey]: dataUrl }))
          }
        }).catch(() => undefined)
      }
    }
    return () => {
      cancelled = true
    }
  }, [loadKey])

  const buildPlaced = (activeHoveredId?: string): PlacedHandCard[] => {
    const spacing = ordered.length > 1 ? Math.min(36, 170 / (ordered.length - 1)) : 0
    return ordered.map((item, index) => {
      const isSelected = item.paper.id === selected?.paper.id
      const placement = cardHandPlacement({
        index,
        count: ordered.length,
        spacing,
        degreesPerCard: 5,
        arc: 3,
        lift: 30,
        hoverLift: 12,
        isSelected,
        isHovered: item.paper.id === activeHoveredId
      })
      return {
        item,
        index,
        isSelected,
        placement,
        rotationDegrees: isSelected ? placement.rotationDegrees * 0.4 : placement.rotationDegrees,
        zIndex: isSelected ? placement.zIndex : index
      }
    })
  }

  const cardAtPoint = (point: { x: number; y: number }): HomeContinueReadingItem | undefined =>
    buildPlaced(undefined)
      .sort((lhs, rhs) => rhs.zIndex - lhs.zIndex)
      .find((placed) =>
        cardHandContains(
          placed.placement,
          point,
          handCardSize,
          handFrameSize,
          placed.rotationDegrees,
          handRotationAnchor
        )
      )?.item

  const activate = (item: HomeContinueReadingItem): void => {
    if (item.paper.id === selected?.paper.id) {
      onOpenPaper(item.paper.id)
    } else {
      setSelectedId(item.paper.id)
    }
  }

  const handlePointerMove = (event: PointerEvent<HTMLDivElement>): void => {
    const rect = event.currentTarget.getBoundingClientRect()
    const hit = cardAtPoint({ x: event.clientX - rect.left, y: event.clientY - rect.top })
    setHoveredId((current) => (current === hit?.paper.id ? current : hit?.paper.id))
  }

  const handleClick = (event: MouseEvent<HTMLDivElement>): void => {
    const rect = event.currentTarget.getBoundingClientRect()
    const hit = cardAtPoint({ x: event.clientX - rect.left, y: event.clientY - rect.top })
    if (hit) activate(hit)
  }

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (!selected) return
    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      event.preventDefault()
      const currentIndex = ordered.findIndex((item) => item.paper.id === selected.paper.id)
      if (currentIndex < 0) return
      const step = event.key === 'ArrowLeft' ? -1 : 1
      const nextIndex = Math.min(Math.max(currentIndex + step, 0), ordered.length - 1)
      setSelectedId(ordered[nextIndex].paper.id)
    } else if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault()
      onOpenPaper(selected.paper.id)
    }
  }

  if (!selected) return null

  const placedCards = buildPlaced(hoveredId)
  const selectedPageCount = selected.pdfAttachment ? pageCounts[selected.pdfAttachment.id] : undefined
  const snippet = readingResumeStore.text(selected.paper.id)
  const authors = selected.paper.authors.length > 0 ? displayAuthors(selected.paper, t) : undefined

  const statusSummary = (item: HomeContinueReadingItem, pageCount?: number): string => {
    const parts: string[] = []
    if (item.readerMode === 'html') {
      const percent = Math.round((continueReadFraction(item) ?? 0) * 100)
      if (percent > 0) {
        parts.push(t('%lld%% read', percent))
        if (item.hasHTMLTranslation) parts.push(t('Bilingual HTML'))
      } else {
        parts.push(item.hasHTMLTranslation ? t('Bilingual HTML') : t('HTML'))
      }
      parts.push(relativeTime(item.lastReadAt, language))
      return parts.join(' · ')
    }

    if (pageCount !== undefined && pageCount > 0) {
      parts.push(t('Page %1$lld of %2$lld', item.pageNumber, pageCount))
    } else {
      parts.push(continuePositionLabel(item))
    }

    if (item.hasTranslatedPDF) {
      if (item.translatedLastPage !== undefined) {
        parts.push(
          pageCount !== undefined && pageCount > 0
            ? t('%lld pages translated', item.translatedLastPage)
            : t('Translated through p. %lld', item.translatedLastPage)
        )
      } else {
        parts.push(t('Fully translated'))
      }
    } else {
      parts.push(relativeTime(item.lastReadAt, language))
    }
    return parts.join(' · ')
  }

  const summary = statusSummary(selected, selectedPageCount)
  const canContinue = canContinueItemTranslation(selected, selectedPageCount)

  return (
    <div className="home-hand-block">
      <div
        className="home-hand-fan"
        role="listbox"
        tabIndex={0}
        aria-label={t('Continue Reading')}
        style={{ width: handFrameSize.width, height: handFrameSize.height }}
        onPointerMove={handlePointerMove}
        onPointerLeave={() => setHoveredId(undefined)}
        onClick={handleClick}
        onKeyDown={handleKeyDown}
      >
        {placedCards.map((placed) => {
          const pdf = placed.item.pdfAttachment
          const count = pdf ? pageCounts[pdf.id] : undefined
          const thumbnail = pdf ? thumbnails[`${pdf.id}:${placed.item.pageIndex}`] : undefined
          const readFraction = Math.min(Math.max(continueReadFraction(placed.item, count) ?? 0, 0), 1)
          const translatedFraction = Math.min(Math.max(continueTranslatedFraction(placed.item, count) ?? 0, 0), 1)
          const extraHoverLift = placed.isSelected && placed.item.paper.id === hoveredId ? -5 : 0

          return (
            <div
              key={placed.item.paper.id}
              role="option"
              aria-selected={placed.isSelected}
              aria-label={placed.item.paper.title}
              data-card-paper-id={placed.item.paper.id}
              className={`home-hand-card ${placed.isSelected ? 'selected' : ''}`}
              style={{
                width: handCardSize.width,
                height: handCardSize.height,
                left: (handFrameSize.width - handCardSize.width) / 2,
                top: (handFrameSize.height - handCardSize.height) / 2,
                transform: `translate(${placed.placement.offsetX}px, ${placed.placement.offsetY + extraHoverLift}px) rotate(${placed.rotationDegrees}deg)`,
                zIndex: placed.zIndex
              }}
            >
              <span className="home-hand-card-title">{placed.item.paper.title}</span>
              <div className="home-hand-card-preview" aria-hidden="true">
                {thumbnail ? (
                  <img src={thumbnail} alt="" className="home-hand-card-thumb" draggable={false} />
                ) : (
                  <div className="home-hand-card-lines">
                    {placeholderLineWidths.map((ratio, idx) => (
                      <span key={idx} className="home-hand-card-line" style={{ width: `${ratio * 100}%` }} />
                    ))}
                  </div>
                )}
              </div>
              <div className="home-hand-card-bars" aria-hidden="true">
                <span className="home-hand-card-bar read" style={{ width: `${readFraction * 100}%` }} />
                <span className="home-hand-card-bar translated" style={{ width: `${translatedFraction * 100}%` }} />
              </div>
            </div>
          )
        })}
      </div>

      <div key={selected.paper.id} className="home-hand-detail">
        <button
          type="button"
          className="home-hand-title-button"
          onClick={() => onOpenPaper(selected.paper.id)}
        >
          <span className="home-hand-detail-title">{selected.paper.title}</span>
          {authors && <span className="home-hand-detail-authors">{authors}</span>}
        </button>

        {snippet && <p className="home-hand-snippet">{snippet}</p>}

        <div className="home-hand-progress-stack">
          <div className="home-hand-progress-row">
            <HomePageStrip item={selected} pageCount={selectedPageCount} summary={summary} />
            {canContinue && onContinueTranslation && (
              <button
                type="button"
                className="home-hand-continue-btn"
                onClick={() => onContinueTranslation(selected.paper.id)}
              >
                <Icon name="translate" size={12} />
                <span>{t('Continue Translation')}</span>
              </button>
            )}
          </div>
          <span className="home-hand-summary tabular">{summary}</span>
        </div>
      </div>
    </div>
  )
}

function HomePageStrip({
  item,
  pageCount,
  summary
}: {
  item: HomeContinueReadingItem
  pageCount?: number
  summary: string
}): JSX.Element {
  const showTicks = item.readerMode !== 'html' && pageCount !== undefined && pageCount > 0 && pageCount <= maxPageStripTicks

  if (showTicks) {
    const gap = 3
    const tickWidth = Math.min(8, Math.max(1.5, (pageStripWidth - gap * (pageCount - 1)) / pageCount))
    const contentWidth = pageCount * tickWidth + (pageCount - 1) * gap
    const translatedPages = item.hasTranslatedPDF ? (item.translatedLastPage ?? pageCount) : 0
    const current = Math.min(Math.max(item.pageIndex + 1, 1), pageCount)

    return (
      <svg
        className="home-page-strip"
        viewBox={`0 0 ${Math.max(contentWidth, 120)} ${pageStripHeight}`}
        preserveAspectRatio="xMinYMax meet"
        role="img"
        aria-label={summary}
      >
        <title>{summary}</title>
        {Array.from({ length: pageCount }, (_, index) => {
          const page = index + 1
          const x = index * (tickWidth + gap)
          const isCurrent = page === current
          const height = isCurrent ? pageStripHeight - 5 : 11
          const tickClass = isCurrent ? 'current' : page < current ? 'read' : 'unread'
          return (
            <g key={page}>
              <rect
                x={x}
                y={pageStripHeight - 5 - height}
                width={tickWidth}
                height={height}
                rx={1}
                className={`home-page-tick ${tickClass}`}
              />
              {page <= translatedPages && (
                <rect
                  x={x}
                  y={pageStripHeight - 2}
                  width={tickWidth}
                  height={2}
                  rx={1}
                  className="home-page-tick-translated"
                />
              )}
            </g>
          )
        })}
      </svg>
    )
  }

  const read = Math.min(Math.max(continueReadFraction(item, pageCount) ?? 0, 0), 1)
  const translated = Math.min(Math.max(continueTranslatedFraction(item, pageCount) ?? 0, 0), 1)

  return (
    <div className="home-page-strip-bars" role="img" aria-label={summary} title={summary}>
      <div className="home-page-strip-track">
        <span className="home-page-strip-fill" style={{ width: `${read * 100}%` }} />
      </div>
      {translated > 0 && (
        <span className="home-page-strip-translated" style={{ width: `${translated * 100}%` }} />
      )}
    </div>
  )
}
