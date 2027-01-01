import type { LearningEvent } from '../../shared/learning'
import { useReadingEchoes } from '../learning/useLearningEchoes'
import { EchoesPane } from '../learning/Echoes'
import { eventCitation, paperLabel } from '../learning/preview'
import { readingFocusStore } from '../learning/stores'
import { readingResumeStore } from './readingResumeStore'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type DragEvent, type PointerEvent as ReactPointerEvent } from 'react'
import type { ImportProgress, InspectorMode, NativeLibraryImportEvent, NativeLibraryImportResult, Note, NoteNavigationRequest, NoteSelectionContext, Paper } from '../../shared/types'
import { emptyFilter, filterGrouping, groupLibrary, isFilterActive, matchesFilter, orderedPaperIds, resolveItemTypes, type LibraryFilter } from '../../shared/library'
import { initialPaperSelection, paperSearchPredicate } from '../../shared/home'
import { citationFromSelection, citationLabel, conceptMarkdown, escapeInlineMarkdown, inlineCitationMarkdown, parseCitation, quoteCitationMarkdown } from '../../shared/writing'
import { normalizeArxivIdentifier, arxivQueryId } from '../../shared/identifiers'
import { useApp } from '../app/context'
import { useOptimisticSetting } from '../app/useOptimisticSetting'
import { beginColumnMotion, transitionMilliseconds } from '../app/columnMotion'
import { alertError, confirmDestructive, errorText, messageBox } from '../app/native'
import { Button, IconButton, PromptSheet, Sheet, ToolbarGroup } from '../ui/controls'
import { Icon } from '../ui/Icon'
import { columnWidths } from './columnWidths'
import { LibrarySidebar } from './LibrarySidebar'
import { ReaderPane } from './ReaderPane'
import { Inspector } from './Inspector'
import { AddPaperSheet, ImportProgressView } from './AddPaperSheet'
import { dispatchWritingCommand, insertCitationText } from '../writing/writingBus'
import type { AgentCitation, AgentSeedContext, AgentSelectionSeed } from '../../shared/agent'
import type { LearningEcho } from '../../shared/learning'
import { echoLaunch } from '../agent/seeds'
import type { PracticeSelectionSeed } from '../../shared/practice'
import { usePracticeBridge } from '../practice/bridge'

function storedWidth(key: string, fallback: number, min: number, max: number): number {
  try {
    const value = Number.parseFloat(localStorage.getItem(key) ?? '')
    return Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback
  } catch {
    return fallback
  }
}

function storeWidth(key: string, value: number): void {
  try {
    localStorage.setItem(key, String(Math.round(value)))
  } catch {
    // Widths are a convenience.
  }
}

type FolderPrompt = { kind: 'create'; paperId?: string } | { kind: 'rename'; folderId: string; name: string }

interface ArxivLinkImport {
  identifier: string
  operationId: string
  progress: ImportProgress | null
  importing: boolean
  error?: string
}

interface NativeLibraryImportState {
  progress?: ImportProgress
  importing: boolean
  result?: NativeLibraryImportResult
  error?: string
}

function byPaper<T extends { paperId: string }>(items: T[]): Map<string, T[]> {
  const groups = new Map<string, T[]>()
  for (const item of items) {
    const group = groups.get(item.paperId)
    if (group) group.push(item)
    else groups.set(item.paperId, [item])
  }
  return groups
}

const saveInspectorMode = (mode: InspectorMode): Promise<void> => window.freddie.settings.save({ inspectorMode: mode })
const saveInspectorCollapsed = (collapsed: boolean): Promise<void> => window.freddie.settings.save({ inspectorCollapsed: collapsed })

export function MainWindow(): JSX.Element {
  const { snapshot, reload, t } = useApp()
  const settings = snapshot.settings
  // Inspector tab and visibility switch on click; the save follows in the background.
  const [inspectorMode, setInspectorMode] = useOptimisticSetting(settings.inspectorMode, saveInspectorMode)
  const [inspectorCollapsed, saveCollapsed] = useOptimisticSetting(settings.inspectorCollapsed, saveInspectorCollapsed)
  const papers = snapshot.papers
  const [selectedId, setSelectedId] = useState<string | undefined>(() =>
    initialPaperSelection(settings.openAtLaunch, settings.lastOpenedPaperId, papers)
  )
  const pendingCitation = useRef<NoteNavigationRequest | null>(null)
  const papersById = useMemo(() => new Map(papers.map((paper) => [paper.id, paper])), [papers])
  const previousPaperIds = useRef(papersById)
  const [libraryQuery, setLibraryQuery] = useState('')
  const [windowWidth, setWindowWidth] = useState(window.innerWidth)
  const [bilingual, setBilingual] = useState(false)
  const [focused, setFocused] = useState(false)
  const [showSidebar, setShowSidebar] = useState(true)
  const [inspectorOverride, setInspectorOverride] = useState<boolean>()
  useEffect(() => {
    const resize = (): void => setWindowWidth(window.innerWidth)
    window.addEventListener('resize', resize)
    return () => window.removeEventListener('resize', resize)
  }, [])
  const [sidebarWidth, setSidebarWidth] = useState(() => storedWidth('freddie.sidebarWidth', 260, 240, 340))
  const windowRef = useRef<HTMLDivElement>(null)
  const [inspectorWidth, setInspectorWidth] = useState(() => storedWidth('freddie.inspectorWidth', 340, 280, 640))
  const [adding, setAdding] = useState(false)
  const [folderPrompt, setFolderPrompt] = useState<FolderPrompt | null>(null)
  const [filter, setFilter] = useState<LibraryFilter>(emptyFilter)
  const [seenEchoes, setSeenEchoes] = useState<Set<string>>(() => new Set())
  const [acknowledgedEchoes, setAcknowledgedEchoes] = useState<Set<string>>(() => new Set())
  const openEchoes = useCallback((subjects: string[]) => {
    setSeenEchoes((seen) => new Set([...seen, ...subjects]))
    setAcknowledgedEchoes((seen) => new Set([...seen, ...subjects]))
  }, [])
  const [selection, setSelection] = useState<NoteSelectionContext | null>(null)
  const [focusedNoteId, setFocusedNoteId] = useState<string | null>(null)
  const [sidenoteFocusId, setSidenoteFocusId] = useState<string | null>(null)
  const [navigation, setNavigation] = useState<NoteNavigationRequest | null>(null)
  const [findToken, setFindToken] = useState(0)
  const [toast, setToast] = useState<string | null>(null)
  const [dropActive, setDropActive] = useState(false)
  const [dropImporting, setDropImporting] = useState(false)
  const [arxivImport, setArxivImport] = useState<ArxivLinkImport | null>(null)
  const [nativeImport, setNativeImport] = useState<NativeLibraryImportState | null>(null)
  const toastTimer = useRef<ReturnType<typeof setTimeout>>()

  const itemTypes = useMemo(() => resolveItemTypes(papers, snapshot.attachments, snapshot.itemTypeAssignments), [papers, snapshot.attachments, snapshot.itemTypeAssignments])
  const grouping = useMemo(() => groupLibrary(papers, snapshot.folders, snapshot.memberships), [papers, snapshot.folders, snapshot.memberships])
  const selectedPaper: Paper | undefined = selectedId ? papersById.get(selectedId) : undefined
  usePracticeBridge(selectedPaper)
  const readingEchoes = useReadingEchoes(selectedPaper?.id)
  const echoes = useMemo(() => readingEchoes?.echoes ?? [], [readingEchoes])
  // Automatic changes never overwrite the user's normal column preferences.
  const dual = Boolean(selectedPaper && bilingual)
  useEffect(() => { setInspectorOverride(undefined) }, [dual, selectedId])
  useEffect(() => { if (!selectedPaper) setFocused(false) }, [selectedPaper])
  const focusMode = Boolean(selectedPaper && focused)
  // The library opens and closes only when the reader toggles it (or focus reading):
  // choosing a paper or switching to bilingual leaves it as it was.
  const sidebarOpen = !focusMode && showSidebar
  const inspectorOpen = Boolean(selectedPaper) && !focusMode && (inspectorOverride ?? (!dual && !inspectorCollapsed))
  const toggleSidebar = (): void => {
    setFocused(false)
    setShowSidebar(!sidebarOpen)
  }
  const widths = columnWidths(windowWidth, sidebarWidth, inspectorWidth, sidebarOpen, inspectorOpen)
  // Opening or closing a column slides the reader; readers lay out again once it ends.
  // Announced before the first frame of the slide, ahead of any ResizeObserver callback.
  const readerColumnRef = useRef<HTMLElement>(null)
  const shownColumns = useRef({ sidebarOpen, inspectorOpen })
  useLayoutEffect(() => {
    const previous = shownColumns.current
    shownColumns.current = { sidebarOpen, inspectorOpen }
    if (previous.sidebarOpen === sidebarOpen && previous.inspectorOpen === inspectorOpen) return
    const column = readerColumnRef.current
    if (column) beginColumnMotion(transitionMilliseconds(getComputedStyle(column).transitionDuration))
  }, [sidebarOpen, inspectorOpen])
  const showingEchoes = inspectorOpen && inspectorMode === 'learning'
  useEffect(() => {
    if (showingEchoes && echoes.length) setAcknowledgedEchoes((seen) => new Set([...seen, ...echoes.map((echo) => echo.event.subject)]))
  }, [showingEchoes, echoes])

  // Learning events are collected, and organized when enough are new, at natural pauses:
  // leaving a paper, the window losing focus, and opening the Echoes tab.
  const collectLearning = useCallback((paperId?: string) => {
    if (paperId) void window.freddie.learning.collect(paperId).catch(() => {})
  }, [])
  useEffect(() => {
    const paperId = selectedPaper?.id
    const blur = (): void => collectLearning(paperId)
    window.addEventListener('blur', blur)
    return () => {
      window.removeEventListener('blur', blur)
      collectLearning(paperId)
    }
  }, [selectedPaper?.id, collectLearning])
  // While Echoes is open, what was just recorded is collected too, so the organizer catches up.
  useEffect(() => {
    if (!showingEchoes) return
    const paperId = selectedPaper?.id
    collectLearning(paperId)
    let timer: ReturnType<typeof setTimeout> | undefined
    const unsubscribe = window.freddie.learning.onChange(() => {
      clearTimeout(timer)
      timer = setTimeout(() => collectLearning(paperId), 1_000)
    })
    return () => { unsubscribe(); clearTimeout(timer) }
  }, [showingEchoes, selectedPaper?.id, collectLearning])


  const pinnedPaperId = isFilterActive(filter) ? selectedPaper?.id : undefined
  const visibleGrouping = useMemo(() => {
    if (!isFilterActive(filter) && !libraryQuery.trim()) return grouping
    const matchesSearch = paperSearchPredicate(libraryQuery)
    if (!isFilterActive(filter)) return filterGrouping(grouping, matchesSearch)
    const translated = new Set([...snapshot.htmlTranslatedPaperIds, ...snapshot.attachments.filter((item) => item.kind === 'translatedPDF').map((item) => item.paperId)])
    const noted = new Set(snapshot.notes.map((note) => note.paperId))
    // Pin the open paper for status filters, but keep text searches exact.
    return filterGrouping(grouping, (paper) => matchesSearch(paper) && (paper.id === pinnedPaperId || matchesFilter(paper, filter, { translatedPaperIds: translated, notedPaperIds: noted, itemTypes })))
  }, [grouping, filter, libraryQuery, snapshot.htmlTranslatedPaperIds, snapshot.attachments, snapshot.notes, itemTypes, pinnedPaperId])
  const visibleIds = useMemo(() => orderedPaperIds(visibleGrouping), [visibleGrouping])
  const notesByPaper = useMemo(() => byPaper(snapshot.notes), [snapshot.notes])
  const attachmentsByPaper = useMemo(() => byPaper(snapshot.attachments), [snapshot.attachments])
  const notes = useMemo(() => notesByPaper.get(selectedPaper?.id ?? '') ?? [], [notesByPaper, selectedPaper])
  const attachments = useMemo(() => attachmentsByPaper.get(selectedPaper?.id ?? '') ?? [], [attachmentsByPaper, selectedPaper])

  const showToast = useCallback((message: string) => {
    clearTimeout(toastTimer.current)
    setToast(message)
    toastTimer.current = setTimeout(() => setToast(null), 2000)
  }, [])

  // MARK: Selection

  const select = useCallback((paperId?: string) => {
    setSelectedId(paperId)
    setSelection(null)
    readingFocusStore.set(null)
    setFocusedNoteId(null)
    setSidenoteFocusId(null)
    if (paperId) {
      readingResumeStore.noteOpened(paperId)
      void window.freddie.library.selectPaper(paperId)
    }
    readingResumeStore.flush()
  }, [])

  useEffect(() => {
    readingResumeStore.reload()
    const unsubscribeFocus = readingFocusStore.subscribe((focus) => readingResumeStore.noteFocus(focus))
    const flushResume = (): void => readingResumeStore.flush()
    window.addEventListener('blur', flushResume)
    window.addEventListener('beforeunload', flushResume)
    return () => {
      unsubscribeFocus()
      window.removeEventListener('blur', flushResume)
      window.removeEventListener('beforeunload', flushResume)
      readingResumeStore.flush()
    }
  }, [])

  useEffect(() => {
    const pending = pendingCitation.current
    if (pending?.paperId && papersById.has(pending.paperId)) {
      pendingCitation.current = null
      select(pending.paperId)
      setNavigation(pending)
    } else if (selectedId && previousPaperIds.current.has(selectedId) && !papersById.has(selectedId)) {
      setSelectedId(papers[0]?.id)
    }
    previousPaperIds.current = papersById
  }, [papersById, selectedId, select])

  useEffect(() => {
    window.freddie.shell.setWindowTitle(selectedPaper ? `${selectedPaper.title} — Freddie` : 'Freddie')
  }, [selectedPaper?.title])

  // Arrow keys move through the library in display order.
  useEffect(() => {
    const keyDown = (event: KeyboardEvent): void => {
      const target = event.target instanceof Element ? event.target : null
      if (!target?.closest('.sidebar-list') || (event.key !== 'ArrowDown' && event.key !== 'ArrowUp')) return
      event.preventDefault()
      const index = visibleIds.indexOf(selectedPaper?.id ?? '')
      const next = visibleIds[Math.min(visibleIds.length - 1, Math.max(0, index + (event.key === 'ArrowDown' ? 1 : -1)))]
      if (next) {
        select(next)
        requestAnimationFrame(() => document.querySelector<HTMLElement>(`[data-paper-row="${next}"]`)?.focus())
      }
    }
    window.addEventListener('keydown', keyDown)
    return () => window.removeEventListener('keydown', keyDown)
  }, [visibleIds, selectedPaper?.id, select])

  // MARK: Papers and folders

  const newFolder = useCallback((paperId?: string) => setFolderPrompt({ kind: 'create', paperId }), [])
  const deletePaper = useCallback(async (paper: Paper): Promise<void> => {
    let detail = t('“%@” and all of its local files, notes, reading state, and translation cache will be removed.', paper.title)
    const citing = snapshot.writings.filter((writing) => writing.citedPaperIds.includes(paper.id)).length
    if (citing > 0) detail += `\n\n${t('Writings citing this paper: %lld. Their text stays, but its citations will no longer open the paper.', citing)}`
    if (!(await confirmDestructive(t('Delete Paper?'), detail, t('Delete'), t('Cancel')))) return
    const remaining = visibleIds.filter((id) => id !== paper.id)
    const index = visibleIds.indexOf(paper.id)
    const next = remaining.length ? remaining[Math.min(Math.max(index, 0), remaining.length - 1)] : undefined
    try {
      await window.freddie.library.deletePaper(paper.id)
      select(next)
    } catch (error) {
      await alertError(t('Unable to Delete Paper'), errorText(error), t('OK'))
    }
  }, [t, snapshot.writings, visibleIds, select])

  const commitFolder = async (prompt: FolderPrompt, name: string): Promise<void> => {
    setFolderPrompt(null)
    try {
      if (prompt.kind === 'create') await window.freddie.folders.create(name, prompt.paperId)
      else await window.freddie.folders.rename(prompt.folderId, name)
    } catch (error) {
      await alertError(t('Unable to Update Folder'), errorText(error), t('OK'))
    }
  }

  const deleteFolder = async (folderId: string, name: string): Promise<void> => {
    if (await confirmDestructive(t('Delete Folder?'), t('Papers in “%@” will move to Unfiled. No papers are deleted.', name), t('Delete'), t('Cancel'))) {
      await window.freddie.folders.remove(folderId)
    }
  }

  // MARK: Inspector

  const setInspectorCollapsed = (collapsed: boolean): void => {
    setFocused(false)
    if (dual) setInspectorOverride(!collapsed)
    else if (inspectorCollapsed !== collapsed) saveCollapsed(collapsed)
  }

  const createNote = async (asSidenote: boolean): Promise<void> => {
    if (!selectedPaper) return
    const note = await window.freddie.notes.create(selectedPaper.id, selection ? { ...selection, rect: undefined, context: undefined } : undefined)
    if (asSidenote && (note.htmlSelector || note.pageIndex !== undefined)) {
      setSidenoteFocusId(note.id)
      return
    }
    if (!inspectorOpen) setInspectorCollapsed(false)
    if (inspectorMode !== 'paper') setInspectorMode('paper')
    setFocusedNoteId(note.id)
  }

  const saveAssistantNote = async (noteSelection: NoteSelectionContext, markdown: string, existingNoteId?: string): Promise<string> => {
    if (!selectedPaper) throw new Error(t('No Paper Selected'))
    if (existingNoteId && snapshot.notes.some((note) => note.id === existingNoteId)) {
      await window.freddie.notes.update(existingNoteId, markdown)
      return existingNoteId
    }
    const note = await window.freddie.notes.create(selectedPaper.id, { ...noteSelection, rect: undefined, context: undefined }, markdown)
    return note.id
  }

  const openNoteAnchor = (note: Note): void => {
    setNavigation({ id: crypto.randomUUID(), paperId: note.paperId, attachmentId: note.attachmentId, pageIndex: note.pageIndex, htmlSelector: note.htmlSelector, quote: note.quote })
  }

  // MARK: Writing

  const showWritingPane = async (): Promise<void> => {
    if (await window.freddie.writings.isWindowOpen()) {
      await window.freddie.writings.openWindow()
      return
    }
    setInspectorMode('writing')
    if (!inspectorOpen) setInspectorCollapsed(false)
  }

  const createWritingAbout = async (paper: Paper): Promise<void> => {
    const year = paper.publishedAt ? new Date(paper.publishedAt).getFullYear() : undefined
    const label = citationLabel(paper.authors, paper.title, year, undefined)
    const heading = paper.title.split(/\s+/).filter(Boolean).join(' ')
    const markdown = `# ${escapeInlineMarkdown(heading)}\n\n${inlineCitationMarkdown(label, citationFromSelection(paper.id))}\n\n`
    try {
      await window.freddie.writings.create(markdown, true)
    } catch (error) {
      await alertError(t('Unable to Update Writing'), errorText(error), t('OK'))
    }
  }

  const quoteInWriting = async (quoteSelection: NoteSelectionContext, citeOnly: boolean, sourcePaper = selectedPaper): Promise<void> => {
    if (!sourcePaper || !quoteSelection.quote.trim()) return
    const year = sourcePaper.publishedAt ? new Date(sourcePaper.publishedAt).getFullYear() : undefined
    const label = citationLabel(sourcePaper.authors, sourcePaper.title, year, quoteSelection.pageIndex)
    const citation = citationFromSelection(sourcePaper.id, quoteSelection)
    const markdown = citeOnly ? inlineCitationMarkdown(label, citation) : quoteCitationMarkdown(quoteSelection.quote, label, citation)
    try {
      let writing = snapshot.writings.find((item) => item.id === settings.currentWritingId) ?? snapshot.writings[0]
      if (!writing) writing = await window.freddie.writings.create('', false)
      if (await window.freddie.writings.isWindowOpen()) {
        await window.freddie.writings.sendCommand({ type: 'insert-citation', markdown })
      } else if (!dispatchWritingCommand({ type: 'insert-citation', markdown })) {
        const current = await window.freddie.writings.load(writing.id)
        await window.freddie.writings.save(writing.id, insertCitationText(current, markdown, current.length).text)
      }
      const title = writing.title || t('Untitled Writing')
      showToast(citeOnly ? t('Cited in “%@”.', title) : t('Quoted in “%@”.', title))
    } catch (error) {
      await alertError(t('Unable to Quote in Writing'), errorText(error), t('OK'))
    }
  }

  /** From the Echoes tab, as native `quoteEchoInWriting`: quotes the passage in the open
   * writing, then shows the writing (focusing the editor when its window is open). */
  const quoteEchoInWriting = async (event: LearningEvent): Promise<void> => {
    const paper = papers.find((item) => item.id.toUpperCase() === event.paperID)
    if (!paper || !event.quote) {
      await alertError(t('Unable to Quote in Writing'), t('The cited paper is no longer in your library.'), t('OK'))
      return
    }
    await insertInWriting(quoteCitationMarkdown(event.quote, paperLabel(paper, event.pageIndex), eventCitation(event)), false)
  }

  /** Inserts a block in the current writing (a new one when there is none) and shows it. */
  const insertInWriting = async (markdown: string, block: boolean): Promise<void> => {
    try {
      const writing = snapshot.writings.find((item) => item.id === settings.currentWritingId) ?? snapshot.writings[0] ?? await window.freddie.writings.create('', false)
      if (await window.freddie.writings.isWindowOpen()) {
        await window.freddie.writings.sendCommand({ type: 'insert-citation', markdown, block })
        await window.freddie.writings.sendCommand({ type: 'focus' })
        return
      }
      // Saved before the writing is shown, so a pane that mounts now loads the new text.
      if (!dispatchWritingCommand({ type: 'insert-citation', markdown, block })) {
        const current = await window.freddie.writings.load(writing.id)
        await window.freddie.writings.save(writing.id, insertCitationText(current, markdown, current.length, block).text)
      }
      await showWritingPane()
    } catch (error) {
      await alertError(t('Unable to Update Writing'), errorText(error), t('OK'))
    }
  }

  const quoteEcho = (event: LearningEvent): void => {
    const paper = papers.find((item) => item.id.toUpperCase() === event.paperID)
    if (!paper || !event.quote) return
    void quoteInWriting({
      attachmentId: event.attachmentID?.toLowerCase(), pageIndex: event.pageIndex,
      htmlSelector: event.htmlSelector, quote: event.quote
    }, false, paper)
  }

  /** Starts a paragraph about a concept: its name and the passage it came from, in the
   * reader's current writing (a new one when there is none). No model text is inserted. */
  const writeAboutConcept = async (name: string, event: LearningEvent): Promise<void> => {
    const paper = papers.find((item) => item.id.toUpperCase() === event.paperID)
    await insertInWriting(conceptMarkdown(name, event.quote, paper ? { label: paperLabel(paper, event.pageIndex), citation: eventCitation(event) } : undefined), true)
  }

  // MARK: Research agent

  /** The Inspector's Agent tab while a paper is open; on Home, or when the agent has its own
   * window, that window, as native `showAgentPane`. */
  const showAgentPane = async (): Promise<void> => {
    if (!selectedPaper || (await window.freddie.agent.state()).windowOpen) {
      await window.freddie.agent.openWindow()
      return
    }
    setInspectorMode('agent')
    if (!inspectorOpen) setInspectorCollapsed(false)
    await window.freddie.agent.focusComposer()
  }

  const launchAgent = async (prompt: string, seed: AgentSeedContext): Promise<void> => {
    try {
      await window.freddie.agent.launch({ prompt, seed, startsNewThread: true })
      await showAgentPane()
    } catch (error) {
      await alertError(t('Research Agent'), errorText(error), t('OK'))
    }
  }

  /** Sets a passage aside for the agent. The reader keeps reading and selecting, so the Agent
   * tab shows the collection without taking the keyboard, and an open Agent window is left where it is. */
  const collectForAgent = async (selection: Omit<AgentSelectionSeed, 'id'>): Promise<void> => {
    await window.freddie.agent.collect(selection)
    if ((await window.freddie.agent.state()).windowOpen) return
    setInspectorMode('agent')
    if (!inspectorOpen) setInspectorCollapsed(false)
  }

  // MARK: Artifacts

  /** The Inspector's Artifacts tab, or the Artifacts window when it is open (native: the
   * window takes over while open, so each notebook has one editor). */
  const showPracticePane = async (): Promise<void> => {
    if ((await window.freddie.practice.state()).windowOpen) {
      await window.freddie.practice.openWindow()
      return
    }
    setInspectorMode('practice')
    if (!inspectorOpen) setInspectorCollapsed(false)
  }

  /** Create Artifact from a selection: one request lets the model choose an interactive page or
   * Python; with `exercise`, a Python exercise. */
  const createArtifact = async (selection: NoteSelectionContext, exercise: boolean): Promise<void> => {
    const paper = selectedPaper
    const quote = selection.quote.trim()
    if (!paper || !quote) return
    const seed: PracticeSelectionSeed = {
      paperId: paper.id,
      paperTitle: paper.title,
      quote,
      ...(selection.context ? { localContext: selection.context } : {}),
      citation: citationFromSelection(paper.id, selection),
      isExercise: exercise,
      citationLabel: paperLabel(paper, selection.pageIndex)
    }
    try {
      await showPracticePane()
      await window.freddie.practice.generate(seed)
    } catch (error) {
      await alertError(t('Artifacts'), errorText(error), t('OK'))
    }
  }

  const askAgentAboutEchoes = (echoes: LearningEcho[]): void => {
    if (!echoes.length) return
    const { prompt, seed } = echoLaunch(echoes, selectedPaper, papers, t)
    void launchAgent(prompt, seed)
  }

  const quoteAgentCitation = async (item: AgentCitation): Promise<void> => {
    if (!item.quote || !papers.some((paper) => paper.id === item.citation.paperId)) {
      await alertError(t('Unable to Quote in Writing'), t('The cited paper is no longer in your library.'), t('OK'))
      return
    }
    await insertInWriting(quoteCitationMarkdown(item.quote, item.label, item.citation), false)
  }

  const openCitation = (destination: string, title?: string, quote?: string): void => {
    const citation = parseCitation(destination, title)
    if (!citation) return
    if (!papers.some((paper) => paper.id === citation.paperId)) {
      void alertError(t('Unable to Open Citation'), t('The cited paper is no longer in your library.'), t('OK'))
      return
    }
    if (selectedPaper?.id !== citation.paperId) select(citation.paperId)
    // A citation of the paper alone opens it where the reader left off.
    if (!citation.attachmentId && citation.pageIndex === undefined && !citation.htmlSelector && !quote && !citation.quotePrefix) return
    setNavigation({ id: crypto.randomUUID(), paperId: citation.paperId, attachmentId: citation.attachmentId, pageIndex: citation.pageIndex, htmlSelector: citation.htmlSelector, quote: quote ?? citation.quotePrefix })
  }

  useEffect(() => window.freddie.shell.onOpenCitation((request) => {
    if (!request.paperId) return
    if (papers.some((paper) => paper.id === request.paperId)) {
      pendingCitation.current = null
      if (selectedPaper?.id !== request.paperId) select(request.paperId)
      setNavigation({ ...request, id: crypto.randomUUID() })
      return
    }
    pendingCitation.current = { ...request, id: crypto.randomUUID() }
    void reload()
  }), [papers, selectedPaper?.id, select, reload])

  // Commands for the writing that arrive while no editor is mounted here.
  useEffect(() => window.freddie.writings.onCommand((command) => {
    if (command.type !== 'insert-citation' || dispatchWritingCommand(command)) return
    const writing = snapshot.writings.find((item) => item.id === settings.currentWritingId) ?? snapshot.writings[0]
    if (!writing) return
    void window.freddie.writings.load(writing.id).then((current) => window.freddie.writings.save(writing.id, insertCitationText(current, command.markdown, current.length, command.block).text))
  }), [snapshot.writings, settings.currentWritingId])

  // MARK: arXiv links in papers

  const handleLink = async (url: string): Promise<void> => {
    let identifier: string | undefined
    try {
      const parsed = new URL(url)
      if (parsed.hostname === 'arxiv.org' || parsed.hostname.endsWith('.arxiv.org')) identifier = arxivQueryId(normalizeArxivIdentifier(url))
    } catch {
      identifier = undefined
    }
    if (!identifier) {
      if (/^https?:/i.test(url)) void window.freddie.shell.openExternal(url)
      return
    }
    const response = await messageBox({
      type: 'question',
      message: t('Import arXiv Paper?'),
      detail: t('This PDF links to arXiv %@. Would you like to import it into your library?', identifier),
      buttons: [t('Import'), t('Open in Browser'), t('Cancel')],
      defaultId: 0,
      cancelId: 2
    })
    if (response === 1) void window.freddie.shell.openExternal(url)
    if (response !== 0) return
    const operationId = crypto.randomUUID()
    setArxivImport({ identifier, operationId, progress: null, importing: true })
    try {
      const paper = await window.freddie.library.importPaper({ type: 'arxiv', value: identifier, includeHTML: false, operationId })
      if (paper) select(paper.id)
      setArxivImport(null)
    } catch (error) {
      setArxivImport((current) => current && { ...current, importing: false, error: errorText(error) })
    }
  }

  useEffect(() => window.freddie.library.onImportProgress((progress) => {
    setArxivImport((current) => (current && current.operationId === progress.operationId ? { ...current, progress } : current))
  }), [])

  useEffect(() => window.freddie.library.onNativeImportEvent((event: NativeLibraryImportEvent) => {
    if (event.type === 'started' || event.type === 'progress') {
      setNativeImport({ progress: event.progress, importing: true })
      return
    }
    if (event.type === 'finished') {
      setNativeImport({ progress: event.progress, importing: false, result: event.result })
      return
    }
    setNativeImport((current) => ({ progress: current?.progress, importing: false, error: event.message }))
  }), [])

  // MARK: Menu commands

  useEffect(() => window.freddie.shell.onMenuAction((action) => {
    if (action === 'go-home') select(undefined)
    if (action === 'add-paper') setAdding(true)
    if (action === 'new-folder' && papers.length) setFolderPrompt({ kind: 'create' })
    if (action === 'new-writing') void window.freddie.writings.create('', true)
    if (action === 'find') setFindToken((value) => value + 1)
    if (action === 'toggle-inspector' && selectedPaper) setInspectorCollapsed(inspectorOpen)
    if (action === 'toggle-focus' && selectedPaper) setFocused((value) => !value)
    if (action === 'toggle-sidebar') toggleSidebar()
    if (action === 'quote-in-writing' && selection) void quoteInWriting(selection, false)
    if (action === 'open-agent') void showAgentPane()
  }), [papers.length, inspectorCollapsed, inspectorOpen, sidebarOpen, dual, selection, selectedPaper, snapshot.writings, select])

  useEffect(() => {
    const keyDown = (event: KeyboardEvent): void => {
      if ((event.metaKey || event.ctrlKey) && event.shiftKey && !event.altKey && event.key.toLowerCase() === 'h') {
        event.preventDefault()
        select(undefined)
      }
    }
    window.addEventListener('keydown', keyDown)
    return () => window.removeEventListener('keydown', keyDown)
  }, [select])

  // MARK: Dropping PDFs

  const dragContainsPDF = (event: DragEvent): boolean => {
    if (!event.dataTransfer.types.includes('Files')) return false
    const visibleFiles = [
      ...Array.from(event.dataTransfer.files),
      ...Array.from(event.dataTransfer.items).filter((item) => item.kind === 'file').map((item) => item.getAsFile()).filter((file): file is File => Boolean(file))
    ]
    return visibleFiles.length === 0 || visibleFiles.some((file) => file.name.toLowerCase().endsWith('.pdf'))
  }

  const dragOver = (event: DragEvent): void => {
    if (dropImporting || !dragContainsPDF(event)) return
    event.preventDefault()
    event.dataTransfer.dropEffect = 'copy'
    setDropActive(true)
  }

  const drop = async (event: DragEvent): Promise<void> => {
    setDropActive(false)
    if (!event.dataTransfer.files.length) return
    event.preventDefault()
    const paths = Array.from(event.dataTransfer.files).filter((file) => file.name.toLowerCase().endsWith('.pdf')).map((file) => window.freddie.shell.pathForFile(file)).filter(Boolean)
    if (!paths.length) return
    setDropImporting(true)
    try {
      const paper = await window.freddie.library.importPaper({ type: 'pdf', paths, operationId: crypto.randomUUID() })
      if (paper) select(paper.id)
    } catch (error) {
      await alertError(t('Unable to Import Paper'), errorText(error), t('OK'))
    } finally {
      setDropImporting(false)
    }
  }

  // MARK: Column resizing

  const beginResize = (event: ReactPointerEvent<HTMLDivElement>, column: 'sidebar' | 'inspector'): void => {
    event.preventDefault()
    const startX = event.clientX
    const initial = column === 'sidebar' ? widths.sidebar : widths.inspector
    const property = column === 'sidebar' ? '--sidebar-width' : '--inspector-width'
    // Dragging only moves the CSS variable, once per frame; React state and
    // localStorage take the final width on release.
    let latest: number | undefined
    let frame: number | undefined
    const move = (pointer: PointerEvent): void => {
      const delta = pointer.clientX - startX
      latest = column === 'sidebar'
        ? Math.max(240, Math.min(340, initial + delta, window.innerWidth - (inspectorOpen ? 800 : 520)))
        : Math.max(280, Math.min(640, Math.max(280, initial - delta, 0), window.innerWidth - (sidebarOpen ? widths.sidebar : 0) - 520))
      frame ??= requestAnimationFrame(() => {
        frame = undefined
        if (latest !== undefined) windowRef.current?.style.setProperty(property, `${latest}px`)
      })
    }
    const stop = (): void => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', stop)
      document.body.classList.remove('resizing-columns')
      if (frame !== undefined) cancelAnimationFrame(frame)
      if (latest === undefined) return
      if (column === 'sidebar') {
        setSidebarWidth(latest)
        storeWidth('freddie.sidebarWidth', latest)
      } else {
        setInspectorWidth(latest)
        storeWidth('freddie.inspectorWidth', latest)
      }
      // React writes the same value on the next render.
      windowRef.current?.style.setProperty(property, `${latest}px`)
    }
    document.body.classList.add('resizing-columns')
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', stop)
  }

  const style = {
    '--sidebar-width': `${widths.sidebar}px`,
    '--inspector-width': `${widths.inspector}px`
  } as CSSProperties

  return (
    <div
      ref={windowRef}
      className={`main-window appearance-${settings.readerAppearance} ${sidebarOpen ? '' : 'sidebar-hidden'} ${inspectorOpen ? '' : 'inspector-hidden'}`}
      style={style}
      onDragEnter={dragOver}
      onDragOver={dragOver}
      onDragLeave={(event) => {
        const nextTarget = event.relatedTarget
        if (!(nextTarget instanceof Node) || !event.currentTarget.contains(nextTarget)) setDropActive(false)
      }}
      onDrop={(event) => void drop(event)}
    >
      <LibrarySidebar
        query={libraryQuery}
        onQuery={setLibraryQuery}
        grouping={visibleGrouping}
        itemTypes={itemTypes}
        filter={filter}
        onFilterChange={setFilter}
        selectedPaper={selectedPaper}
        visibleCount={visibleIds.length}
        actions={{
          onSelect: select,
          onDeletePaper: deletePaper,
          onNewFolder: newFolder,
          onRenameFolder: (folderId, name) => setFolderPrompt({ kind: 'rename', folderId, name }),
          onDeleteFolder: (folderId, name) => void deleteFolder(folderId, name)
        }}
      />
      {sidebarOpen && <div className="column-resizer sidebar-resizer" onPointerDown={(event) => beginResize(event, 'sidebar')} />}
      <main ref={readerColumnRef} className="reader-column">
        <ReaderPane
          paper={selectedPaper}
          onSelectPaper={(paperId) => select(paperId)}
          attachments={attachments}
          notes={notes}
          onBilingualChange={setBilingual}
          focusMode={focusMode}
          onToggleFocus={() => setFocused((value) => !value)}
          inspectorCollapsed={!inspectorOpen}
          onToggleInspector={() => setInspectorCollapsed(inspectorOpen)}
          selection={selection}
          onSelection={setSelection}
          onReadingFocus={readingFocusStore.set}
          echoAttachmentId={readingEchoes?.attachmentId}
          echoes={echoes}
          seenEchoes={seenEchoes}
          onEchoesOpened={openEchoes}
          onOpenCitation={openCitation}
          onQuoteEcho={quoteEcho}
          onLaunchAgent={(prompt, seed) => void launchAgent(prompt, seed)}
          onCollectForAgent={(selection) => void collectForAgent(selection)}
          onCreateArtifact={(selection, exercise) => void createArtifact(selection, exercise)}
          onAskAgentAboutEchoes={askAgentAboutEchoes}
          onCreateNote={(asSidenote) => void createNote(asSidenote)}
          onSaveAssistantNote={saveAssistantNote}
          onQuoteInWriting={(quoteSelection, citeOnly) => void quoteInWriting(quoteSelection, citeOnly)}
          navigation={navigation}
          onNavigationHandled={() => undefined}
          sidenoteFocusId={sidenoteFocusId}
          onSidenoteFocusHandled={() => setSidenoteFocusId(null)}
          onAddPaper={() => setAdding(true)}
          onArxivLink={(url) => void handleLink(url)}
          findToken={findToken}
          toast={toast}
          showToast={showToast}
          libraryEmpty={papers.length === 0}
        />
      </main>
      {inspectorOpen && <div className="column-resizer inspector-resizer" onPointerDown={(event) => beginResize(event, 'inspector')} />}
      <Inspector
        collapsed={!inspectorOpen}
        paper={selectedPaper}
        itemTypes={itemTypes}
        notes={notes}
        mode={inspectorMode}
        onMode={setInspectorMode}
        hasNewEchoes={!showingEchoes && echoes.some((echo) => !acknowledgedEchoes.has(echo.event.subject))}
        learning={selectedPaper ? <EchoesPane echoes={echoes} seen={seenEchoes} paperId={selectedPaper.id}
          onOpened={openEchoes} onOpenCitation={openCitation} onQuote={(event) => void quoteEchoInWriting(event)} onWriteAbout={(name, event) => void writeAboutConcept(name, event)}
          onAskAgent={askAgentAboutEchoes} /> : null}
        selection={selection}
        focusedNoteId={inspectorOpen ? focusedNoteId : null}
        onFocusHandled={() => setFocusedNoteId(null)}
        onCreateNote={() => void createNote(false)}
        onOpenNoteAnchor={openNoteAnchor}
        onOpenWriting={(id) => {
          void window.freddie.writings.select(id)
          void showWritingPane()
        }}
        onCreateWritingAbout={(paper) => void createWritingAbout(paper)}
        onOpenCitation={openCitation}
        onQuoteAgentCitation={(item) => void quoteAgentCitation(item)}
      />
      {/* Rendered after the reader and sidebar drag regions so its no-drag area takes precedence. */}
      <div className="window-leading-toolbar no-drag">
        <ToolbarGroup className="circle">
          <IconButton icon="plus" label={t('Add Paper')} size={19} onClick={() => setAdding(true)} />
        </ToolbarGroup>
        <ToolbarGroup>
          <IconButton icon="trash" label={t('Delete Paper')} size={18} disabled={!selectedPaper} onClick={() => selectedPaper && void deletePaper(selectedPaper)} />
          <IconButton icon="sidebar.left" label={sidebarOpen ? t('Hide Sidebar') : t('Show Sidebar')} size={19} onClick={toggleSidebar} />
          {window.freddie.platform !== 'darwin' && (
            <IconButton icon="gearshape" label={t('Settings')} size={18} onClick={() => void window.freddie.settings.openSettings()} />
          )}
        </ToolbarGroup>
      </div>
      <div
        className={`pdf-drop-overlay ${dropActive || dropImporting ? 'visible' : ''} ${dropImporting ? 'importing' : ''}`}
        role="status"
        aria-live="polite"
        aria-hidden={!(dropActive || dropImporting)}
      >
        <div className="pdf-drop-veil" />
        <div className="pdf-drop-card">
          <div className="pdf-drop-icon">
            <Icon name={dropImporting ? 'doc.badge.ellipsis' : 'arrow.down.doc.fill'} size={30} weight={1.8} />
          </div>
          <div className="pdf-drop-title">{dropImporting ? t('Importing PDFs…') : t('Drop PDFs to Import')}</div>
        </div>
      </div>
      {adding && <AddPaperSheet onClose={() => setAdding(false)} onImported={(paper) => { setAdding(false); select(paper.id) }} />}
      {folderPrompt && (
        <PromptSheet
          title={folderPrompt.kind === 'create' ? t('New Folder') : t('Rename Folder')}
          placeholder={t('Folder Name')}
          initialValue={folderPrompt.kind === 'rename' ? folderPrompt.name : ''}
          confirmTitle={folderPrompt.kind === 'create' ? t('Create') : t('Rename')}
          cancelTitle={t('Cancel')}
          onCancel={() => setFolderPrompt(null)}
          onConfirm={(name) => void commitFolder(folderPrompt, name)}
        />
      )}
      {arxivImport && (
        <Sheet width={460} label={t('Importing from arXiv')} onCancel={arxivImport.importing ? undefined : () => setArxivImport(null)}>
          <div className="arxiv-import">
            <h1>{t('Importing from arXiv')}</h1>
            <div className="secondary">{t('arXiv %@', arxivImport.identifier)}</div>
            {arxivImport.progress && <ImportProgressView progress={arxivImport.progress} />}
            {arxivImport.error && (
              <div className="arxiv-import-error">
                <strong>{t('Unable to Import Paper')}</strong>
                <div className="import-error selectable">{arxivImport.error}</div>
              </div>
            )}
            <div className="sheet-buttons">
              <Button disabled={arxivImport.importing} onClick={() => setArxivImport(null)}>{t('Close')}</Button>
            </div>
          </div>
        </Sheet>
      )}
      {nativeImport && (
        <Sheet width={480} label={t('Importing Library from Freddie')} onCancel={nativeImport.importing ? undefined : () => setNativeImport(null)}>
          <div className="native-library-import">
            <h1>{nativeImport.error ? t('Unable to Import Library') : nativeImport.result ? t('Import Complete') : t('Importing Library from Freddie')}</h1>
            {nativeImport.progress && <ImportProgressView progress={nativeImport.progress} />}
            {nativeImport.result && (
              <div className="secondary">
                {t('Imported %lld papers, %lld notes and %lld writings.', nativeImport.result.papers, nativeImport.result.notes, nativeImport.result.writings)}
              </div>
            )}
            {nativeImport.error && <div className="import-error selectable">{nativeImport.error}</div>}
            <div className="sheet-buttons">
              <Button disabled={nativeImport.importing} onClick={() => setNativeImport(null)}>{t('Close')}</Button>
            </div>
          </div>
        </Sheet>
      )}
    </div>
  )
}
