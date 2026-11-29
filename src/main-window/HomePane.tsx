import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import {
  buildContinueReading,
  buildRecentlyAdded,
  classifyHomeInput,
  hasUsableTranslationRoute,
  homeDismissedSetupNoticeKey,
  inferPaperSourceKind,
  searchHome,
  writingExcerpt,
  type HomeContinueReadingItem,
  type HomeOpenQuestion,
  type HomePaperSourceKind
} from '../../shared/home'
import { displayAuthors } from '../../shared/library'
import type { ImportProgress, Paper, WritingMetadata } from '../../shared/types'
import { citationDestination } from '../../shared/writing'
import { useApp } from '../app/context'
import { alertError, errorText } from '../app/native'
import { relativeTime } from '../learning/preview'
import { Button, Checkbox, IconButton } from '../ui/controls'
import { Icon } from '../ui/Icon'
import { ImportProgressView } from './AddPaperSheet'

function readSetupNoticeDismissed(): boolean {
  try {
    return localStorage.getItem(homeDismissedSetupNoticeKey) === 'true'
  } catch {
    return false
  }
}

export interface HomePaneProps {
  onSelectPaper: (paperId: string) => void
  onOpenCitation: (destination: string, title?: string, quote?: string) => void
}

export function HomePane({ onSelectPaper, onOpenCitation }: HomePaneProps): JSX.Element {
  const { snapshot, t, language } = useApp()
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
    limit: 3
  }), [snapshot.papers, snapshot.readingStates, snapshot.attachments, snapshot.htmlTranslatedPaperIds, snapshot.settings.lastOpenedPaperId])

  const recentlyAdded = useMemo(() => buildRecentlyAdded({
    papers: snapshot.papers,
    attachments: snapshot.attachments,
    excludePaperIds: continueReading.map((item) => item.paper.id),
    limit: 3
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

  const handleOmnibarKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.key === 'Escape' && input && !importing) {
      event.preventDefault()
      setInput('')
      setImportError(null)
      return
    }
    if (event.key !== 'Enter' || importing) return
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
          <section className="home-empty-library home-surface">
            <p className="home-empty-text">
              {t('Paste an arXiv link or web address above, drop a PDF anywhere, or start a new writing.')}
            </p>
            <div className="home-empty-actions">
              <Button onClick={() => void choosePDF()}>
                <Icon name="doc.badge.plus" size={14} />
                <span>{t('Choose PDF…')}</span>
              </Button>
              <Button onClick={() => void createWriting()}>
                <Icon name="square.and.pencil" size={14} />
                <span>{t('New Writing')}</span>
              </Button>
            </div>
          </section>
        ) : (
          <div className="home-workspace">
            <div className="home-column">
              {continueReading.length > 0 && (
                <section className="home-section" aria-label={t('Continue Reading')}>
                  <div className="home-section-header">
                    <h2>{t('Continue Reading')}</h2>
                  </div>
                  <div className="home-card-stack">
                    {continueReading.map((item) => (
                      <button
                        key={item.paper.id}
                        type="button"
                        className="home-bookmark-card home-surface"
                        onClick={() => onSelectPaper(item.paper.id)}
                      >
                        <span className="home-bookmark-title">{item.paper.title}</span>
                        <span className="home-item-meta">
                          <span className="tabular">{continuePositionLabel(item)}</span>
                          <span className="spacer" />
                          <span className="tabular">
                            {item.translatedLastPage !== undefined
                              ? t('Translated through p. %lld', item.translatedLastPage)
                              : relativeTime(item.lastReadAt, language)}
                          </span>
                        </span>
                      </button>
                    ))}
                  </div>
                </section>
              )}

              {recentlyAdded.length > 0 && (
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
                    <span className="home-question-action">{t('Open in Paper')}</span>
                  </div>
                </article>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  )
}
