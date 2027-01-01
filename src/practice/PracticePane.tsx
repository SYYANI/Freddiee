import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import type { Translator } from '../../shared/i18n'
import {
  artifactCitation,
  artifactHasVersion,
  artifactPageNumber,
  cellCitation,
  cellHasError,
  cellOrigin,
  cellQuote,
  cellSolution,
  isArtifactReadOnly,
  lineDiff,
  multilineText,
  parsePassageMarkdown,
  sameSelection,
  stripANSI,
  type InteractiveArtifact,
  type PracticeCell,
  type PracticeCellKind,
  type PracticeFixProposal,
  type PracticeOutput,
  type PracticeRuntimeKind,
  type PracticeSelection,
  type PracticeState
} from '../../shared/practice'
import { citationDestination, type PaperCitation } from '../../shared/writing'
import { useApp, useLanguage } from '../app/context'
import { popupMenu } from '../app/native'
import { Button, EmptyState, IconButton, PromptSheet, Spinner } from '../ui/controls'
import { Icon } from '../ui/Icon'
import { NoteMarkdown } from '../ui/NoteMarkdown'
import { CodeEditor } from './CodeEditor'
import { InteractivePane } from './InteractivePane'
import { useArtifactTheme, usePracticeState } from './state'

// Native `PracticePaneView`: the book's Artifacts (its interactive pages and its Python
// notebook) in the Inspector's Artifacts tab and the Artifacts window.

export type PracticePresentation = 'inspector' | 'window'

export interface PracticeBookRef { id: string; title: string }

const runtimeKinds: PracticeRuntimeKind[] = ['local', 'remote', 'colab']

export function runtimeTitle(kind: PracticeRuntimeKind, t: Translator): string {
  if (kind === 'local') return t('This Computer')
  if (kind === 'remote') return t('Jupyter Server')
  return t('Google Colab')
}

export function PracticePane({ presentation, book, onOpenCitation }: {
  presentation: PracticePresentation
  book?: PracticeBookRef
  /** Opens a `readpaper://` link at its passage. */
  onOpenCitation: (destination: string, quote?: string) => void
}): JSX.Element {
  const { t } = useLanguage()
  const { snapshot } = useApp()
  const state = usePracticeState()
  const theme = useArtifactTheme(snapshot.settings.readerAppearance)
  const [sourceIds, setSourceIds] = useState<Set<string>>(new Set())
  const [createsNew, setCreatesNew] = useState(false)
  const [renaming, setRenaming] = useState<InteractiveArtifact | null>(null)
  const [focusTokens, setFocusTokens] = useState<Record<string, number>>({})
  const [editingMarkdown, setEditingMarkdown] = useState<Set<string>>(new Set())
  const [revealedSolutions, setRevealedSolutions] = useState<Set<string>>(new Set())
  const pendingFocus = useRef<{ kind: PracticeCellKind; count: number } | null>(null)

  useEffect(() => {
    if (book && !(presentation === 'inspector' && state?.windowOpen)) void window.freddie.practice.open(book.id, book.title)
  }, [book?.id, book?.title, presentation, state?.windowOpen])

  const matches = Boolean(book && state?.paperId === book.id)
  const notebook = matches ? state?.notebook : undefined
  const interactive = matches ? state?.interactive ?? [] : []
  const selection: PracticeSelection = matches ? state!.selection : { kind: 'notebook' }
  const shown = selection.kind === 'interactive' ? interactive.find((item) => item.id === selection.id) : undefined

  useEffect(() => { setCreatesNew(false) }, [selection.kind, shown?.id])

  // A new cell gets the keyboard once it arrives from the main process.
  useEffect(() => {
    const request = pendingFocus.current
    if (!request || !notebook || notebook.cells.length <= request.count) return
    pendingFocus.current = null
    const cell = notebook.cells.find((item) => item.id === state?.scrollRequest?.cellId) ?? notebook.cells.at(-1)
    if (!cell) return
    if (cell.kind !== 'code') setEditingMarkdown((current) => new Set(current).add(cell.id))
    setFocusTokens((current) => ({ ...current, [cell.id]: (current[cell.id] ?? 0) + 1 }))
  }, [notebook?.cells.length])

  if (!state) return <div className="practice-pane" />
  if (presentation === 'inspector' && state.windowOpen) {
    return (
      <EmptyState prominence="pane" icon="chevron.left.forwardslash.chevron.right" iconLabel={t('Artifacts in a Separate Window')}>
        <Button onClick={() => void window.freddie.practice.closeWindow()}>{t('Move Back Here')}</Button>
        <Button prominent onClick={() => void window.freddie.practice.openWindow()}>{t('Show Window')}</Button>
      </EmptyState>
    )
  }
  if (!book) {
    return (
      <div className={`practice-pane presentation-${presentation}`}>
        {presentation === 'window' && <div className="practice-header practice-window-toolbar drag-region" />}
        <EmptyState prominence="pane" icon="chevron.left.forwardslash.chevron.right" title={t('Open a book to use Artifacts')} />
      </div>
    )
  }

  const readOnlyNotebook = !notebook || state.notebookReadOnly
  const hasCells = Boolean(notebook?.cells.length)
  const hasCode = Boolean(notebook?.cells.some((cell) => cell.kind === 'code'))
  const isEmpty = !shown && !interactive.length && !hasCells

  const addCell = (kind: PracticeCellKind, afterId?: string): void => {
    if (readOnlyNotebook) return
    pendingFocus.current = { kind, count: notebook?.cells.length ?? 0 }
    void window.freddie.practice.addCell(kind, '', afterId)
  }

  const openSettings = (): void => void window.freddie.settings.openSettings('practice')

  const toggleSource = (artifact: InteractiveArtifact): void => {
    const next = new Set(sourceIds)
    if (next.has(artifact.id)) {
      // Back to the page: a hand edit becomes a version first.
      void window.freddie.practice.saveDraft(artifact.id)
      next.delete(artifact.id)
    } else {
      next.add(artifact.id)
    }
    setSourceIds(next)
  }

  return (
    <div className={`practice-pane presentation-${presentation}`}>
      <PracticeHeader
        presentation={presentation}
        state={state}
        interactive={interactive}
        shown={shown}
        isEmpty={isEmpty}
        hasCode={hasCode}
        readOnlyNotebook={readOnlyNotebook}
        showsSource={shown ? sourceIds.has(shown.id) : false}
        theme={theme}
        onAddCell={addCell}
        onOpenSettings={openSettings}
        onToggleSource={toggleSource}
        onRename={setRenaming}
        onOpenCitation={onOpenCitation}
        onTrash={(artifact) => {
          setSourceIds((current) => { const next = new Set(current); next.delete(artifact.id); return next })
          void window.freddie.practice.trash(artifact.id)
        }}
      />
      {(state.loadError ?? state.errorMessage) && matches && (
        <div className="practice-error" role="alert">
          <Icon name="exclamationmark.triangle" size={14} className="practice-error-icon" />
          <span className="selectable">{state.loadError ?? state.errorMessage}</span>
          {!state.loadError && <IconButton icon="xmark" size={12} label={t('Dismiss')} onClick={() => void window.freddie.practice.dismissError()} />}
        </div>
      )}
      {shown ? (
        <InteractivePane key={shown.id} artifact={shown} state={state} theme={theme} showsSource={sourceIds.has(shown.id)} onOpenCitation={onOpenCitation} />
      ) : (
        <NotebookContent
          state={state}
          presentation={presentation}
          hasInteractive={interactive.length > 0}
          focusTokens={focusTokens}
          editingMarkdown={editingMarkdown}
          revealedSolutions={revealedSolutions}
          onEditingMarkdown={(cellId, editing) => setEditingMarkdown((current) => {
            const next = new Set(current)
            if (editing) next.add(cellId)
            else next.delete(cellId)
            return next
          })}
          onRevealSolution={(cellId, revealed) => setRevealedSolutions((current) => {
            const next = new Set(current)
            if (revealed) next.add(cellId)
            else next.delete(cellId)
            return next
          })}
          onFocusCell={(cellId) => setFocusTokens((current) => ({ ...current, [cellId]: (current[cellId] ?? 0) + 1 }))}
          onAddCell={addCell}
          onOpenCitation={onOpenCitation}
          visible={matches}
        />
      )}
      <Composer
        state={state}
        bookId={book.id}
        shown={shown}
        createsNew={createsNew}
        onCreatesNew={setCreatesNew}
        presentation={presentation}
      />
      {renaming && (
        <PromptSheet
          title={t('Rename Artifact')}
          placeholder={t('Title')}
          initialValue={renaming.title}
          confirmTitle={t('Rename')}
          cancelTitle={t('Cancel')}
          onCancel={() => setRenaming(null)}
          onConfirm={(value) => {
            setRenaming(null)
            void window.freddie.practice.rename(renaming.id, value)
          }}
        />
      )}
    </div>
  )
}

function displayTitle(artifact: InteractiveArtifact, t: Translator): string {
  if (artifact.title) return artifact.title
  return artifactHasVersion(artifact) ? t('Interactive Artifact') : t('Building…')
}

// MARK: Header

function PracticeHeader({ presentation, state, interactive, shown, isEmpty, hasCode, readOnlyNotebook, showsSource, theme, onAddCell, onOpenSettings, onToggleSource, onRename, onOpenCitation, onTrash }: {
  presentation: PracticePresentation
  state: PracticeState
  interactive: InteractiveArtifact[]
  shown?: InteractiveArtifact
  isEmpty: boolean
  hasCode: boolean
  readOnlyNotebook: boolean
  showsSource: boolean
  theme: ReturnType<typeof useArtifactTheme>
  onAddCell: (kind: PracticeCellKind, afterId?: string) => void
  onOpenSettings: () => void
  onToggleSource: (artifact: InteractiveArtifact) => void
  onRename: (artifact: InteractiveArtifact) => void
  onOpenCitation: (destination: string, quote?: string) => void
  onTrash: (artifact: InteractiveArtifact) => void
}): JSX.Element {
  const { t } = useLanguage()
  const runtime = state.preferences.runtime
  const lastCellId = state.notebook?.cells.at(-1)?.id
  const className = presentation === 'window' ? 'practice-header practice-window-toolbar drag-region' : 'practice-header writing-header'

  const windowButton = presentation === 'inspector'
    ? <IconButton icon="macwindow" size={16} label={t('Open in Separate Window')} onClick={() => void window.freddie.practice.openWindow()} />
    : null

  if (isEmpty) {
    const showMenu = async (anchor: HTMLElement): Promise<void> => {
      const choice = await popupMenu([
        { id: 'code', label: t('New Code Cell'), enabled: !readOnlyNotebook },
        { id: 'text', label: t('New Text Cell'), enabled: !readOnlyNotebook },
        { type: 'separator' },
        ...(state.connection.state !== 'disconnected' ? [{ id: 'disconnect', label: t('Disconnect') }, { type: 'separator' as const }] : []),
        { id: 'settings', label: t('Artifacts Settings…') }
      ], anchor)
      if (choice === 'code') onAddCell('code')
      else if (choice === 'text') onAddCell('markdown')
      else if (choice === 'disconnect') void window.freddie.practice.disconnect()
      else if (choice === 'settings') onOpenSettings()
    }
    return (
      <div className={`${className} quiet`}>
        <span className="spacer" />
        <div className="practice-header-actions no-drag">
          {windowButton}
          <IconButton icon="ellipsis.circle" size={16} label={t('More')} onClick={(event) => void showMenu(event.currentTarget)} />
        </div>
      </div>
    )
  }

  const switcherTitle = (artifact: InteractiveArtifact): string => {
    const parts = [displayTitle(artifact, t)]
    const page = artifactPageNumber(artifact)
    if (page !== undefined) parts.push(t('p. %lld', page))
    if (artifactHasVersion(artifact) && state.builds[artifact.id]) parts.push(t('Revising…'))
    else if (!artifactHasVersion(artifact) && artifact.title) parts.push(t('Building…'))
    if (isArtifactReadOnly(artifact)) parts.push(t('Read-Only'))
    return parts.join(' · ')
  }
  const cellCount = state.notebook?.cells.length ?? 0

  const showSwitcher = async (anchor: HTMLElement): Promise<void> => {
    const choice = await popupMenu([
      ...interactive.map((artifact) => ({ id: artifact.id, label: switcherTitle(artifact), type: 'checkbox' as const, checked: shown?.id === artifact.id })),
      ...(interactive.length ? [{ type: 'separator' as const }] : []),
      { id: '__notebook', label: cellCount ? t('Python Notebook · %lld cells', cellCount) : t('Python Notebook'), type: 'checkbox', checked: !shown }
    ], anchor)
    if (!choice) return
    const next: PracticeSelection = choice === '__notebook' ? { kind: 'notebook' } : { kind: 'interactive', id: choice }
    if (!sameSelection(next, state.selection)) void window.freddie.practice.select(next)
  }

  const switcher = (
    <button type="button" className="writing-switcher practice-switcher no-drag" title={t('Switch Artifact')} aria-label={t('Artifact')} onClick={(event) => void showSwitcher(event.currentTarget)}>
      <Icon name={shown ? 'rectangle.and.hand.point.up.left' : 'chevron.left.forwardslash.chevron.right'} size={14} className="secondary" />
      <span>{shown ? displayTitle(shown, t) : t('Python Notebook')}</span>
      <Icon name="chevron.down" size={10} weight={2.6} className="secondary" />
    </button>
  )

  return (
    <div className={className}>
      {switcher}
      <span className="spacer" />
      <div className="practice-header-actions no-drag">
        {shown
          ? <InteractiveActions artifact={shown} state={state} presentation={presentation} showsSource={showsSource} theme={theme} windowButton={windowButton} onToggleSource={onToggleSource} onRename={onRename} onOpenCitation={onOpenCitation} onTrash={onTrash} />
          : <NotebookActions state={state} runtime={runtime} hasCode={hasCode} readOnlyNotebook={readOnlyNotebook} lastCellId={lastCellId} windowButton={windowButton} onAddCell={onAddCell} onOpenSettings={onOpenSettings} />}
      </div>
    </div>
  )
}

function NotebookActions({ state, runtime, hasCode, readOnlyNotebook, lastCellId, windowButton, onAddCell, onOpenSettings }: {
  state: PracticeState
  runtime: PracticeRuntimeKind
  hasCode: boolean
  readOnlyNotebook: boolean
  lastCellId?: string
  windowButton: JSX.Element | null
  onAddCell: (kind: PracticeCellKind, afterId?: string) => void
  onOpenSettings: () => void
}): JSX.Element {
  const { t } = useLanguage()
  const connection = state.connection
  const connectedHere = connection.state === 'connected' && state.connectedRuntime === runtime
  const statusTitle = connectedHere ? state.runtimeDescription ?? runtimeTitle(runtime, t)
    : connection.state === 'connecting' ? connection.message
      : connection.state === 'failed' ? t('%@ · not connected', runtimeTitle(runtime, t))
        : runtimeTitle(runtime, t)
  const statusHelp = connection.state === 'failed' ? connection.message
    : connection.state === 'connected' && state.connectedRuntime !== runtime ? t('The next run switches to the runtime chosen here.')
      : t('Where Artifacts code runs')
  const dot = connection.state === 'connected' ? (connectedHere ? 'green' : 'orange') : connection.state === 'connecting' ? 'orange' : connection.state === 'failed' ? 'red' : 'idle'
  const busy = Boolean(state.runningCellId || state.queuedCellIds.length)
  const hasCells = Boolean(state.notebook?.cells.length)

  const chooseRuntime = async (anchor: HTMLElement): Promise<void> => {
    const choice = await popupMenu([
      { label: t('Run Code On'), type: 'header' },
      ...runtimeKinds.map((kind) => ({ id: kind, label: runtimeTitle(kind, t), type: 'radio' as const, checked: kind === runtime })),
      { type: 'separator' },
      { id: 'settings', label: t('Artifacts Settings…') }
    ], anchor)
    if (choice === 'settings') onOpenSettings()
    else if (choice === 'local' || choice === 'remote' || choice === 'colab') void window.freddie.practice.savePreferences({ runtime: choice })
  }

  const showMore = async (anchor: HTMLElement): Promise<void> => {
    const choice = await popupMenu([
      { id: 'code', label: t('New Code Cell'), enabled: !readOnlyNotebook },
      { id: 'text', label: t('New Text Cell'), enabled: !readOnlyNotebook },
      { type: 'separator' },
      { id: 'restart', label: t('Restart Kernel'), enabled: connection.state === 'connected' },
      { id: 'clear', label: t('Clear All Outputs'), enabled: !readOnlyNotebook },
      { type: 'separator' },
      { id: 'disconnect', label: t('Disconnect'), enabled: connection.state !== 'disconnected' },
      ...(runtime === 'colab' ? [{ id: 'release', label: t('Release Colab Runtime') }] : []),
      { type: 'separator' },
      { id: 'reveal', label: window.freddie.platform === 'darwin' ? t('Show Notebook in Finder') : t('Show Notebook in Folder'), enabled: hasCells },
      { type: 'separator' },
      { id: 'remove', label: t('Remove All Cells…'), enabled: !readOnlyNotebook && hasCells }
    ], anchor)
    if (choice === 'code') onAddCell('code', lastCellId)
    else if (choice === 'text') onAddCell('markdown', lastCellId)
    else if (choice === 'restart') void window.freddie.practice.restartKernel()
    else if (choice === 'clear') void window.freddie.practice.clearOutputs()
    else if (choice === 'disconnect') void window.freddie.practice.disconnect()
    else if (choice === 'release') void window.freddie.practice.releaseColabRuntime()
    else if (choice === 'reveal') void window.freddie.practice.revealNotebook()
    else if (choice === 'remove') void window.freddie.practice.removeAllCells()
  }

  return (
    <>
      <span className={`practice-status-dot ${dot}`} aria-hidden="true" />
      <button type="button" className="practice-runtime-menu" title={statusHelp} onClick={(event) => void chooseRuntime(event.currentTarget)}>
        <span>{statusTitle}</span>
        <Icon name="chevron.down" size={9} weight={2.6} className="secondary" />
      </button>
      {connection.state === 'connecting' && <Spinner size={12} />}
      {busy && <IconButton icon="stop.fill" size={14} label={t('Interrupt')} onClick={() => void window.freddie.practice.interrupt()} />}
      {hasCode && <IconButton icon="forward.end.fill" size={15} label={t('Run All')} onClick={() => void window.freddie.practice.runAll()} />}
      {windowButton}
      <IconButton icon="ellipsis.circle" size={16} label={t('More')} onClick={(event) => void showMore(event.currentTarget)} />
    </>
  )
}

function InteractiveActions({ artifact, state, presentation, showsSource, theme, windowButton, onToggleSource, onRename, onOpenCitation, onTrash }: {
  artifact: InteractiveArtifact
  state: PracticeState
  presentation: PracticePresentation
  showsSource: boolean
  theme: ReturnType<typeof useArtifactTheme>
  windowButton: JSX.Element | null
  onToggleSource: (artifact: InteractiveArtifact) => void
  onRename: (artifact: InteractiveArtifact) => void
  onOpenCitation: (destination: string, quote?: string) => void
  onTrash: (artifact: InteractiveArtifact) => void
}): JSX.Element {
  const { t, language } = useLanguage()
  const citation = artifactCitation(artifact)
  const hasVersion = artifactHasVersion(artifact)
  const readOnly = isArtifactReadOnly(artifact)
  const building = Boolean(state.builds[artifact.id])
  const hasDraft = state.draftIds.includes(artifact.id)

  const chooseVersion = async (anchor: HTMLElement): Promise<void> => {
    const recorded = new Map(artifact.revisions.map((revision) => [revision.version, revision]))
    const versions = Array.from({ length: Math.max(artifact.versionCount, 1) }, (_, index) => Math.max(artifact.versionCount, 1) - index)
    const originTitle = (origin?: string): string => origin === 'revised' ? t('Revised') : origin === 'fixed' ? t('Fixed') : origin === 'edited' ? t('Edited by Hand') : t('Created')
    const relative = new Intl.RelativeTimeFormat(language === 'zh-Hans' ? 'zh-CN' : 'en', { numeric: 'auto' })
    const when = (iso?: string): string | undefined => {
      const time = iso ? Date.parse(iso) : NaN
      if (!Number.isFinite(time)) return undefined
      const seconds = Math.round((time - Date.now()) / 1000)
      const units: Array<[Intl.RelativeTimeFormatUnit, number]> = [['day', 86_400], ['hour', 3_600], ['minute', 60]]
      for (const [unit, size] of units) if (Math.abs(seconds) >= size) return relative.format(Math.round(seconds / size), unit)
      return relative.format(0, 'minute')
    }
    const choice = await popupMenu(versions.map((version) => {
      const revision = recorded.get(version)
      const parts = [`v${version}`, originTitle(revision?.origin), when(revision?.createdAt)].filter(Boolean)
      return { id: String(version), label: parts.join(' · '), type: 'checkbox' as const, checked: version === artifact.currentVersion }
    }), anchor)
    const version = Number(choice)
    if (Number.isInteger(version) && version !== artifact.currentVersion) void window.freddie.practice.selectVersion(artifact.id, version)
  }

  const showMore = async (anchor: HTMLElement): Promise<void> => {
    const choice = await popupMenu([
      { id: 'source', label: showsSource ? t('Show Page') : t('Show Source'), enabled: hasVersion },
      { id: 'reload', label: t('Reload'), enabled: hasVersion && !showsSource },
      { type: 'separator' },
      { id: 'rename', label: t('Rename…'), enabled: !readOnly && hasVersion },
      { id: 'reveal', label: window.freddie.platform === 'darwin' ? t('Show in Finder') : t('Show in Folder'), enabled: hasVersion },
      { id: 'export', label: t('Export as HTML…'), enabled: hasVersion },
      { type: 'separator' },
      { id: 'reset', label: t('Reset Saved State'), enabled: !readOnly && hasVersion },
      { type: 'separator' },
      { id: 'trash', label: t('Move to Trash') }
    ], anchor)
    if (choice === 'source') onToggleSource(artifact)
    else if (choice === 'reload') void window.freddie.practice.reload(artifact.id)
    else if (choice === 'rename') onRename(artifact)
    else if (choice === 'reveal') void window.freddie.practice.reveal(artifact.id)
    else if (choice === 'export') void window.freddie.practice.exportHTML(artifact.id, theme)
    else if (choice === 'reset') void window.freddie.practice.resetState(artifact.id)
    else if (choice === 'trash') onTrash(artifact)
  }

  return (
    <>
      {citation && (
        <PassageAnchor citation={citation} title={presentation === 'inspector' && citation.pageIndex !== undefined ? t('p. %lld', citation.pageIndex + 1) : undefined}
          onOpen={() => onOpenCitation(citationDestination(citation), artifact.quote)} />
      )}
      {artifact.versionCount > 1 && (
        <button type="button" className="practice-version-menu" disabled={readOnly || building || hasDraft} title={t('Versions')}
          aria-label={t('Version %lld', artifact.currentVersion)} onClick={(event) => void chooseVersion(event.currentTarget)}>
          <span>v{artifact.currentVersion}</span>
          <Icon name="chevron.down" size={9} weight={2.6} className="secondary" />
        </button>
      )}
      {/* The source toggle stays in the header only while the source shows, so the page is one click away. */}
      {showsSource && <IconButton icon="curlybraces" size={15} className="practice-source-on" label={t('Show Page')} aria-pressed onClick={() => onToggleSource(artifact)} />}
      {windowButton}
      <IconButton icon="ellipsis.circle" size={16} label={t('More')} onClick={(event) => void showMore(event.currentTarget)} />
    </>
  )
}

// MARK: Passage anchor

/** A passage as a small anchor instead of its text; clicking goes there. */
function PassageAnchor({ citation, title, compact, onOpen }: { citation: PaperCitation; title?: string; compact?: boolean; onOpen: () => void }): JSX.Element {
  const { t } = useLanguage()
  const label = citation.pageIndex !== undefined ? t('Passage · p. %lld', citation.pageIndex + 1) : t('Passage')
  return (
    <button type="button" className={`practice-passage-anchor ${compact ? 'compact' : ''}`} title={label} aria-label={label} onClick={onOpen}>
      <Icon name="text.quote" size={12} />
      {!compact && <span>{title ?? label}</span>}
    </button>
  )
}

// MARK: Notebook

function NotebookContent({ state, presentation, hasInteractive, focusTokens, editingMarkdown, revealedSolutions, onEditingMarkdown, onRevealSolution, onFocusCell, onAddCell, onOpenCitation, visible }: {
  state: PracticeState
  presentation: PracticePresentation
  hasInteractive: boolean
  focusTokens: Record<string, number>
  editingMarkdown: Set<string>
  revealedSolutions: Set<string>
  onEditingMarkdown: (cellId: string, editing: boolean) => void
  onRevealSolution: (cellId: string, revealed: boolean) => void
  onFocusCell: (cellId: string) => void
  onAddCell: (kind: PracticeCellKind, afterId?: string) => void
  onOpenCitation: (destination: string, quote?: string) => void
  visible: boolean
}): JSX.Element {
  const { t } = useLanguage()
  const scroller = useRef<HTMLDivElement>(null)
  const notebook = visible ? state.notebook : undefined
  const scrollToken = state.scrollRequest?.token

  useLayoutEffect(() => {
    const cellId = state.scrollRequest?.cellId
    if (!cellId || !scroller.current) return
    const element = scroller.current.querySelector(`[data-cell-id="${CSS.escape(cellId)}"]`)
    element?.scrollIntoView({ block: 'start', behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' })
  }, [scrollToken])

  if (!notebook) return <div className="practice-notebook" />
  if (!notebook.cells.length) {
    return hasInteractive ? (
      <div className="practice-notebook empty">
        <EmptyState prominence="pane" icon="chevron.left.forwardslash.chevron.right" title={t('The notebook is empty')}>
          <Button onClick={() => onAddCell('code')}>{t('New Code Cell')}</Button>
        </EmptyState>
      </div>
    ) : (
      <div className="practice-notebook empty">
        <EmptyState prominence="pane" icon="rectangle.and.hand.point.up.left" title={t('No artifacts yet')} />
      </div>
    )
  }

  const readOnly = state.notebookReadOnly
  const cells = notebook.cells

  const runAndAdvance = (cellId: string): void => {
    void window.freddie.practice.run(cellId)
    const index = cells.findIndex((cell) => cell.id === cellId)
    const next = cells.slice(index + 1).find((cell) => cell.kind === 'code')
    if (next) onFocusCell(next.id)
    else onAddCell('code', cellId)
  }

  const showAddMenu = async (anchor: HTMLElement): Promise<void> => {
    const choice = await popupMenu([{ id: 'code', label: t('Code Cell') }, { id: 'text', label: t('Text Cell') }], anchor)
    if (choice === 'code') onAddCell('code', cells.at(-1)?.id)
    else if (choice === 'text') onAddCell('markdown', cells.at(-1)?.id)
  }

  return (
    <div className="practice-notebook" ref={scroller}>
      <div className={`practice-cells ${presentation === 'window' ? 'wide' : ''}`}>
        {readOnly && <div className="caption secondary">{t('This notebook was saved by a newer version of Freddie. It is read-only here.')}</div>}
        {cells.map((cell, index) => (
          <div key={cell.id} data-cell-id={cell.id}>
            {cell.kind === 'code' ? (
              <CodeCell
                cell={cell}
                readOnly={readOnly}
                running={state.runningCellId === cell.id}
                queued={state.queuedCellIds.includes(cell.id)}
                generating={state.generatingCellIds.includes(cell.id)}
                fixing={state.fixingCellIds.includes(cell.id)}
                proposal={state.proposals[cell.id]}
                revision={state.sourceRevisions[cell.id] ?? 0}
                focusToken={focusTokens[cell.id] ?? 0}
                solutionRevealed={revealedSolutions.has(cell.id)}
                onRevealSolution={(revealed) => onRevealSolution(cell.id, revealed)}
                onRunAndAdvance={() => runAndAdvance(cell.id)}
                onInsertBelow={(kind) => onAddCell(kind, cell.id)}
                // The passage cell right above already carries the anchor.
                showsAnchor={!isUnderItsPassage(cell, cells[index - 1])}
                onOpenCitation={onOpenCitation}
              />
            ) : (
              <MarkdownCell
                cell={cell}
                readOnly={readOnly}
                editing={editingMarkdown.has(cell.id) || !cell.source}
                revision={state.sourceRevisions[cell.id] ?? 0}
                focusToken={focusTokens[cell.id] ?? 0}
                onEditing={(editing) => onEditingMarkdown(cell.id, editing)}
                onInsertBelow={(kind) => onAddCell(kind, cell.id)}
                onOpenCitation={onOpenCitation}
              />
            )}
          </div>
        ))}
        {!readOnly && (
          <button type="button" className="practice-add-cell" onClick={(event) => void showAddMenu(event.currentTarget)}>
            <Icon name="plus" size={12} />
            <span>{t('Add Cell')}</span>
          </button>
        )}
      </div>
    </div>
  )
}

function isUnderItsPassage(cell: PracticeCell, previous?: PracticeCell): boolean {
  const citation = cellCitation(cell)
  if (!citation || !previous) return false
  const passage = parsePassageMarkdown(previous.source)
  return Boolean(passage && citationDestination(passage.citation) === citationDestination(citation))
}

function cellMenuItems(cell: PracticeCell, t: Translator): Array<{ id?: string; label?: string; type?: 'separator' }> {
  const isCode = cell.kind === 'code'
  return [
    ...(isCode ? [{ id: 'run-through', label: t('Run Cells Up to Here') }, { type: 'separator' as const }] : [{ id: 'edit', label: t('Edit') }]),
    { id: 'insert-code', label: t('Insert Code Cell Below') },
    ...(isCode ? [{ id: 'insert-text', label: t('Insert Text Cell Below') }] : []),
    { type: 'separator' },
    { id: 'up', label: t('Move Up') },
    { id: 'down', label: t('Move Down') },
    { id: 'convert', label: isCode ? t('Convert to Text Cell') : t('Convert to Code Cell') },
    { type: 'separator' },
    { id: 'delete', label: t('Delete Cell') }
  ]
}

async function showCellMenu(cell: PracticeCell, anchor: HTMLElement, t: Translator, onInsertBelow: (kind: PracticeCellKind) => void, onEdit?: () => void): Promise<void> {
  const choice = await popupMenu(cellMenuItems(cell, t), anchor)
  const practice = window.freddie.practice
  if (choice === 'run-through') void practice.runThrough(cell.id)
  else if (choice === 'edit') onEdit?.()
  else if (choice === 'insert-code') onInsertBelow('code')
  else if (choice === 'insert-text') onInsertBelow('markdown')
  else if (choice === 'up') void practice.moveCell(cell.id, -1)
  else if (choice === 'down') void practice.moveCell(cell.id, 1)
  else if (choice === 'convert') void practice.setKind(cell.id, cell.kind === 'code' ? 'markdown' : 'code')
  else if (choice === 'delete') void practice.deleteCell(cell.id)
}

/** Typing is sent to the main process shortly after it pauses; the editor keeps its own text.
 * `flush` sends what is pending right away, so a run that follows sees it (IPC keeps order). */
function useSourceSender(cellId: string): { send: (text: string) => void; flush: () => void } {
  const timer = useRef<ReturnType<typeof setTimeout>>()
  const latest = useRef<string>()
  const flush = (): void => {
    clearTimeout(timer.current)
    if (latest.current === undefined) return
    const text = latest.current
    latest.current = undefined
    void window.freddie.practice.updateSource(cellId, text)
  }
  const flushRef = useRef(flush)
  flushRef.current = flush
  useEffect(() => () => flushRef.current(), [cellId])
  return {
    flush,
    send: (text: string) => {
      latest.current = text
      clearTimeout(timer.current)
      timer.current = setTimeout(flush, 200)
    }
  }
}

const CodeCell = memo(function CodeCell({ cell, readOnly, running, queued, generating, fixing, proposal, revision, focusToken, solutionRevealed, onRevealSolution, onRunAndAdvance, onInsertBelow, showsAnchor, onOpenCitation }: {
  cell: PracticeCell
  readOnly: boolean
  running: boolean
  queued: boolean
  generating: boolean
  fixing: boolean
  proposal?: PracticeFixProposal
  revision: number
  focusToken: number
  solutionRevealed: boolean
  onRevealSolution: (revealed: boolean) => void
  onRunAndAdvance: () => void
  onInsertBelow: (kind: PracticeCellKind) => void
  showsAnchor: boolean
  onOpenCitation: (destination: string, quote?: string) => void
}): JSX.Element {
  const { t } = useLanguage()
  const [focused, setFocused] = useState(false)
  const { send, flush } = useSourceSender(cell.id)
  const origin = cellOrigin(cell)
  const citation = cellCitation(cell)
  const solution = cellSolution(cell)

  const run = (): void => {
    // The latest typing reaches the main process before the cell runs.
    flush()
    void window.freddie.practice.run(cell.id)
  }

  return (
    <div className={`practice-cell code ${focused ? 'focused' : ''}`}>
      <div className="practice-cell-header">
        {generating ? (
          <><Spinner size={10} /><span>{t('Writing code…')}</span></>
        ) : running ? (
          <Spinner size={10} />
        ) : (
          <span className="practice-execution-count">{queued ? '[*]' : cell.executionCount !== null && cell.executionCount !== undefined ? `[${cell.executionCount}]` : '[ ]'}</span>
        )}
        {!generating && origin !== 'written' && <span>{origin === 'exercise' ? t('Exercise') : t('Generated')}</span>}
        {showsAnchor && citation && <PassageAnchor compact citation={citation} onOpen={() => onOpenCitation(citationDestination(citation), cellQuote(cell))} />}
        <span className="spacer" />
        {generating ? (
          <button type="button" className="link-button" onClick={() => void window.freddie.practice.cancelGeneration(cell.id)}>{t('Stop')}</button>
        ) : (
          <>
            <IconButton icon="play.fill" size={12} label={t('Run Cell (⌘↩)')} disabled={running || queued} onClick={run} />
            <IconButton icon="ellipsis" size={13} className="practice-cell-menu" label={t('More')} disabled={readOnly}
              onClick={(event) => void showCellMenu(cell, event.currentTarget, t, onInsertBelow)} />
          </>
        )}
      </div>
      <div className="practice-code-well">
        <CodeEditor
          value={cell.source}
          revision={revision}
          language="python"
          editable={!readOnly && !generating}
          label={t('Code Cell')}
          focusToken={focusToken}
          onChange={send}
          onRun={run}
          onRunAndAdvance={() => { flush(); onRunAndAdvance() }}
          onFocusChange={setFocused}
        />
      </div>
      {solution !== undefined && (
        <div className="practice-solution">
          <div className="practice-solution-actions">
            <button type="button" className="link-button" onClick={() => onRevealSolution(!solutionRevealed)}>{solutionRevealed ? t('Hide Solution') : t('Show Solution')}</button>
            {solutionRevealed && !readOnly && <button type="button" className="link-button" onClick={() => void window.freddie.practice.useSolution(cell.id)}>{t('Use Solution')}</button>}
          </div>
          {solutionRevealed && <div className="practice-code-well solution"><CodeEditor value={solution} language="python" editable={false} label={t('Show Solution')} /></div>}
        </div>
      )}
      {cell.outputs.length > 0 && <Outputs outputs={cell.outputs} />}
      {cellHasError(cell) && !readOnly && !proposal && (
        <div className="practice-fix-row">
          {fixing ? (
            <><Spinner size={12} /><span className="caption secondary">{t('Looking for a fix…')}</span></>
          ) : (
            <Button small onClick={() => void window.freddie.practice.proposeFix(cell.id)}>{t('Fix with Agent')}</Button>
          )}
        </div>
      )}
      {proposal && <Proposal original={cell.source} proposal={proposal} cellId={cell.id} />}
    </div>
  )
})

const MarkdownCell = memo(function MarkdownCell({ cell, readOnly, editing, revision, focusToken, onEditing, onInsertBelow, onOpenCitation }: {
  cell: PracticeCell
  readOnly: boolean
  editing: boolean
  revision: number
  focusToken: number
  onEditing: (editing: boolean) => void
  onInsertBelow: (kind: PracticeCellKind) => void
  onOpenCitation: (destination: string, quote?: string) => void
}): JSX.Element {
  const { t } = useLanguage()
  const { send } = useSourceSender(cell.id)
  const passage = useMemo(() => parsePassageMarkdown(cell.source), [cell.source])

  if (editing && !readOnly) {
    return (
      <div className="practice-cell markdown editing">
        <div className="practice-text-well field-well focused">
          <CodeEditor value={cell.source} revision={revision} language="prose" label={t('Text Cell')} focusToken={focusToken}
            onChange={send} onRun={() => onEditing(false)} onRunAndAdvance={() => onEditing(false)} />
        </div>
        <button type="button" className="link-button practice-done" onClick={() => onEditing(false)}>{t('Done')}</button>
      </div>
    )
  }

  const citationHandler = (destination: string): void => onOpenCitation(destination, passage?.quote)
  return (
    <div className="practice-cell markdown" onDoubleClick={() => { if (!readOnly) onEditing(true) }}>
      {passage ? (
        <div className="practice-passage">
          <PassageAnchor citation={passage.citation} onOpen={() => onOpenCitation(citationDestination(passage.citation), passage.quote)} />
          {passage.note && <NoteMarkdown markdown={passage.note} className="practice-markdown" onCitation={citationHandler} />}
        </div>
      ) : (
        <NoteMarkdown markdown={cell.source} className="practice-markdown" onCitation={citationHandler} />
      )}
      {!readOnly && (
        <IconButton icon="ellipsis" size={12} className="practice-text-menu floating-surface" label={t('More')}
          onClick={(event) => void showCellMenu(cell, event.currentTarget, t, onInsertBelow, () => onEditing(true))} />
      )}
    </div>
  )
})

// MARK: Outputs

const maxOutputCharacters = 20_000

function Outputs({ outputs }: { outputs: PracticeOutput[] }): JSX.Element {
  return <div className="practice-outputs">{outputs.map((output) => <Output key={output.id} output={output} />)}</div>
}

function Monospaced({ text, tone }: { text: string; tone?: 'stderr' | 'secondary' }): JSX.Element {
  const shown = text.length > maxOutputCharacters ? text.slice(-maxOutputCharacters) : text
  return <pre className={`practice-output-text selectable ${tone ?? ''}`}>{shown.endsWith('\n') ? shown.slice(0, -1) : shown}</pre>
}

function Output({ output }: { output: PracticeOutput }): JSX.Element | null {
  const { t } = useLanguage()
  const [traceback, setTraceback] = useState(false)
  if (output.kind === 'stream') return <Monospaced text={output.text} tone={output.name === 'stderr' ? 'stderr' : undefined} />
  if (output.kind === 'error') {
    return (
      <div className="practice-output-error">
        <pre className="practice-output-text error selectable">{output.value ? `${output.name}: ${output.value}` : output.name}</pre>
        {output.traceback.length > 0 && (
          <>
            <button type="button" className="practice-traceback-toggle" aria-expanded={traceback} onClick={() => setTraceback((value) => !value)}>
              <Icon name={traceback ? 'chevron.down' : 'chevron.right'} size={10} weight={2.4} />
              <span>{t('Traceback')}</span>
            </button>
            {traceback && <Monospaced text={output.traceback.map(stripANSI).join('\n')} tone="secondary" />}
          </>
        )}
      </div>
    )
  }
  const png = multilineText(output.data['image/png'])
  const jpeg = multilineText(output.data['image/jpeg'])
  if (png || jpeg) {
    const source = `data:${png ? 'image/png' : 'image/jpeg'};base64,${(png ?? jpeg)!.replace(/\s+/g, '')}`
    return <img className="practice-output-image" src={source} alt="" />
  }
  const text = multilineText(output.data['text/plain'])
  if (text !== undefined) return <Monospaced text={text} />
  const markdown = multilineText(output.data['text/markdown'])
  if (markdown !== undefined) return <NoteMarkdown markdown={markdown} className="practice-markdown" />
  return null
}

// MARK: Fix proposal

/** A proposed fix shown as the lines it changes, not as the whole cell again. */
function Proposal({ original, proposal, cellId }: { original: string; proposal: PracticeFixProposal; cellId: string }): JSX.Element {
  const { t } = useLanguage()
  const [whole, setWhole] = useState(false)
  const lines = useMemo(() => lineDiff(original, proposal.code), [original, proposal.code])
  return (
    <div className="practice-proposal">
      {proposal.explanation && <p className="practice-proposal-explanation selectable">{proposal.explanation}</p>}
      <div className="practice-proposal-code">
        {whole || !lines.length ? (
          <CodeEditor value={proposal.code} language="python" editable={false} label={t('Show Whole Cell')} />
        ) : lines.map((line, index) => line.kind === 'skipped' ? (
          <div key={index} className="practice-diff-skipped">{t('⋯ %lld unchanged lines', line.count)}</div>
        ) : (
          <div key={index} className={`practice-diff-line ${line.kind}`}>
            <span className="practice-diff-marker">{line.kind === 'added' ? '+' : line.kind === 'removed' ? '−' : ' '}</span>
            <span className="practice-diff-text">{line.text || ' '}</span>
          </div>
        ))}
      </div>
      {lines.length > 0 && <button type="button" className="link-button caption" onClick={() => setWhole((value) => !value)}>{whole ? t('Show Changes Only') : t('Show Whole Cell')}</button>}
      <div className="practice-proposal-actions">
        <Button small onClick={() => void window.freddie.practice.discardProposal(cellId)}>{t('Discard')}</Button>
        <span className="spacer" />
        <Button small onClick={() => void window.freddie.practice.acceptProposal(cellId, false)}>{t('Replace')}</Button>
        <Button small prominent onClick={() => void window.freddie.practice.acceptProposal(cellId, true)}>{t('Replace and Run')}</Button>
      </div>
    </div>
  )
}

// MARK: Composer

/** On the notebook the model chooses a page or code; on a page the request revises that page,
 * unless the reader asks for a new artifact. */
function Composer({ state, bookId, shown, createsNew, onCreatesNew, presentation }: {
  state: PracticeState
  bookId: string
  shown?: InteractiveArtifact
  createsNew: boolean
  onCreatesNew: (value: boolean) => void
  presentation: PracticePresentation
}): JSX.Element {
  const { t } = useLanguage()
  const [draft, setDraft] = useState('')
  const [includesScreen, setIncludesScreen] = useState(true)
  const field = useRef<HTMLTextAreaElement>(null)
  const revisable = shown && artifactHasVersion(shown) && !isArtifactReadOnly(shown) ? shown : undefined
  const mode: 'explore' | 'revise' | 'create' = !shown ? 'explore' : revisable && !createsNew ? 'revise' : 'create'
  const disabled = mode === 'revise' && Boolean(revisable && state.builds[revisable.id])
  const screen = state.screen && state.screen.paperId === bookId ? state.screen : undefined
  const pending = state.pendingIds.at(-1)

  useLayoutEffect(() => {
    const element = field.current
    if (!element) return
    element.style.height = 'auto'
    element.style.height = `${Math.min(element.scrollHeight, 88)}px`
  }, [draft])

  const placeholder = mode === 'explore' ? t('Describe an interactive demo or code…') : mode === 'revise' ? t('Describe a change to this page…') : t('Describe a new artifact…')

  const submit = (): void => {
    const text = draft.trim()
    if (!text || disabled) return
    const withScreen = includesScreen && Boolean(screen)
    if (mode === 'revise' && revisable) void window.freddie.practice.revise(revisable.id, text, withScreen)
    else void window.freddie.practice.generateInstruction(text, withScreen)
    setDraft('')
    onCreatesNew(false)
  }

  const keyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault()
      submit()
    }
  }

  return (
    <div className={`practice-composer presentation-${presentation}`}>
      <div className="practice-composer-column">
        {pending && (
          <div className="practice-pending">
            <Spinner size={12} />
            <span className="caption secondary">{t('Planning the artifact…')}</span>
            <span className="spacer" />
            <button type="button" className="link-button caption" onClick={() => void window.freddie.practice.cancelPending(pending)}>{t('Stop')}</button>
          </div>
        )}
        {(screen || revisable) && (
          <div className="practice-pills">
            {screen && (
              <PillToggle on={includesScreen} icon="doc.viewfinder" onChange={setIncludesScreen}
                title={includesScreen ? t('The text on the original side of the reader is sent with your request. Click to leave it out.') : t('Click to send the text on the original side of the reader with your request.')}>
                {screen.pageNumber !== undefined ? t('p. %lld', screen.pageNumber) : t('Current Screen')}
              </PillToggle>
            )}
            {revisable && (
              <PillToggle on={createsNew} icon="plus.square.on.square" onChange={onCreatesNew}
                title={createsNew ? t('Your request makes a new artifact. Click to revise this page instead.') : t('Your request revises this page and saves the result as a new version. Click to make a new artifact instead.')}>
                {t('New Artifact')}
              </PillToggle>
            )}
          </div>
        )}
        <div className="practice-composer-row field-well">
          <textarea
            ref={field}
            rows={1}
            value={draft}
            disabled={disabled}
            placeholder={placeholder}
            aria-label={placeholder}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={keyDown}
          />
          {state.generatingInstruction && <Spinner size={12} />}
        </div>
      </div>
    </div>
  )
}

/** A light on/off chip: the accent when on, the quiet secondary fill when off. */
function PillToggle({ on, icon, title, onChange, children }: { on: boolean; icon: string; title: string; onChange: (value: boolean) => void; children: React.ReactNode }): JSX.Element {
  return (
    <button type="button" role="switch" aria-checked={on} className={`practice-pill ${on ? 'on' : ''}`} title={title} onClick={() => onChange(!on)}>
      <Icon name={icon} size={12} />
      <span>{children}</span>
    </button>
  )
}
