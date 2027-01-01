import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { Translator } from '../../shared/i18n'
import {
  applyingCarriageReturns,
  artifactHasVersion,
  artifactPageNumber,
  cellHasError,
  colabCPU,
  colabSpecName,
  colabSpecStorage,
  defaultPracticePreferences,
  extraPackageList,
  interactiveFormatVersion,
  isArtifactReadOnly,
  isErrorOutput,
  isNotebookReadOnly,
  isoSeconds,
  makeCell,
  maxSavedStateBytes,
  newNotebook,
  notebookPaperTitle,
  outputPlainText,
  parseColabSpec,
  PracticeNotebookError,
  sameSelection,
  setCellFreddie,
  withNotebookPaperTitle,
  cellSolution,
  type InteractiveArtifact,
  type InteractiveRevisionOrigin,
  type PracticeBook,
  type PracticeBuild,
  type PracticeCell,
  type PracticeCellKind,
  type PracticeConnection,
  type PracticeFixProposal,
  type PracticeJSON,
  type PracticeNotebook,
  type PracticePageEvent,
  type PracticePreferences,
  type PracticeRuntimeError,
  type PracticeRuntimeKind,
  type PracticeScreenContext,
  type PracticeScreenReport,
  type PracticeSelection,
  type PracticeSelectionSeed,
  type PracticeState,
  runtimeErrorPromptDescription
} from '../../shared/practice'
import {
  artifactHeader,
  artifactKind,
  parseArtifactAnswer,
  parseArtifactPage,
  parseCode,
  parseKernelState,
  partialHTML,
  partialPython,
  passageMarkdown,
  pythonMessages,
  revisionMessages,
  routedMessages,
  kernelProbeCode,
  partialCode,
  type InteractiveRevisionContext,
  type LLMPromptMessage,
  type PracticeArtifactHeader,
  type PracticeArtifactKind,
  type PracticeGeneratedCode,
  type PracticeGenerationRequest,
  type PracticeKernelState
} from '../../shared/practicePrompt'
import type { ArtifactTheme } from '../../shared/artifactTheme'
import { citationDestination } from '../../shared/writing'
import { composeArtifact, standaloneArtifact, type ArtifactLibrary } from './artifactSandbox'
import { ColabAPIError, ColabConnectionKeeper, makeColabRuntimeId, type ColabMessages } from './colab'
import { defaultJupyterTransport, JupyterError, JupyterKernelClient, tokenEndpoint, type JupyterEndpoint, type JupyterExecutionEvent, type JupyterMessages, type JupyterTransport } from './jupyter'
import type { CompletionRequest, CompletionResponse, LLMMessage, ResolvedRoute } from './llm'
import { requestFor } from './llm'
import { PracticeGoogleAccount, practiceSecretAccounts, type PracticeSecretStorage } from './practiceAccount'
import { PracticeLocalJupyter, PracticeRuntimeError as PracticeSetupError, type PracticeLocalDependencies, type PracticeLocalMessages } from './practiceLocal'
import { InteractiveArtifactError, InteractiveArtifactStore, PracticeNotebookStore, readJSONFile, writeJSONFile } from './practiceStore'
import type { OAuthFetch, GoogleOAuthMessages } from './googleOAuth'

// A port of native `PracticeCenter`: the Artifacts of the open book. Its Python notebook and
// the kernels that run it (one per book, on this computer, a Jupyter server or Colab; a book's
// variables survive switching books until the runtime is disconnected), and its interactive
// pages. Generated Python is never run by itself: the reader runs every cell. Interactive pages
// run in the canvas's sandbox as soon as they are shown, and a fix is written only when the
// reader asks for one.

export interface PracticeServiceDependencies {
  /** `Artifacts/` below the app's data folder. */
  root: string
  /** `Tools/Practice/` below the app's data folder. */
  toolRoot: string
  secrets: PracticeSecretStorage
  resolveRoute: () => Promise<ResolvedRoute>
  completeStreaming: (request: CompletionRequest, onText: (text: string) => void) => Promise<CompletionResponse>
  translator: () => Translator
  /** The target language's name, for prompts. */
  languageName: () => string
  emit: (state: PracticeState) => void
  openURL: (url: string) => void
  trash: (path: string) => Promise<void>
  library: () => Promise<ArtifactLibrary>
  transport?: JupyterTransport
  localRun?: PracticeLocalDependencies['run']
  oauthFetch?: OAuthFetch
  platform?: NodeJS.Platform
  /** Delay before coalesced state is sent; 0 in tests. */
  publishDelay?: number
}

const isAbort = (error: unknown): boolean => error instanceof Error && error.name === 'AbortError'

/** Errors that mean the reader stopped the request, which are not reported. */
function isCancellation(error: unknown, signal?: AbortSignal): boolean {
  return Boolean(signal?.aborted) || isAbort(error)
}

const errorText = (error: unknown): string => error instanceof Error ? error.message : String(error)
const maxRuntimeErrors = 10
const maxStoredSelections = 300

/** Where a routed request's answer is going, once the model has said. */
interface RoutedGeneration {
  token: string
  paperId: string
  request: PracticeGenerationRequest
  controller: AbortController
  kind?: PracticeArtifactKind
  markdownCellId?: string
  codeCellId?: string
  artifactId?: string
  previousSelection?: PracticeSelection
  lastUpdate: number
}

const seedOf = (request: PracticeGenerationRequest): PracticeSelectionSeed | undefined => request.kind === 'passage' ? request.seed : undefined
const instructionNote = (request: PracticeGenerationRequest): string => request.kind === 'instruction' ? `*${request.text}*` : ''
const noteOf = (request: PracticeGenerationRequest): string | undefined => request.kind === 'instruction' ? request.text : undefined

export class PracticeService {
  private paperId?: string
  private followedBook?: PracticeBook
  private readonly notebooks = new Map<string, PracticeNotebook>()
  private loadError?: string
  private errorMessage?: string
  private connection: PracticeConnection = { state: 'disconnected' }
  private runtimeDescription?: string
  private runningCellId?: string
  private queue: Array<{ paperId: string; cellId: string }> = []
  private queueWorker?: Promise<void>
  private readonly pendingClear = new Set<string>()
  private readonly generating = new Set<string>()
  private readonly fixing = new Set<string>()
  private readonly proposals = new Map<string, PracticeFixProposal>()
  private readonly generationControllers = new Map<string, AbortController>()
  /** Bumped when the service (not the reader's typing) changes a cell's source, so editors reload it. */
  private readonly sourceRevisions = new Map<string, number>()
  private scrollRequest?: { cellId: string; token: number }
  private scrollToken = 0
  private generatingInstruction = false
  private readonly saveTimers = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly kernels = new Map<string, JupyterKernelClient>()
  private connectedKind?: PracticeRuntimeKind
  private connecting?: Promise<JupyterKernelClient>

  private readonly interactiveLists = new Map<string, InteractiveArtifact[]>()
  private readonly selections = new Map<string, PracticeSelection>()
  private storedSelections: Record<string, string> = {}
  private readonly builds = new Map<string, PracticeBuild>()
  private readonly buildControllers = new Map<string, AbortController>()
  private readonly pending = new Map<string, RoutedGeneration>()
  private readonly runtimeErrors = new Map<string, PracticeRuntimeError[]>()
  private readonly reloadTokens = new Map<string, number>()
  private readonly drafts = new Map<string, string>()
  /** State a page saved, waiting for the debounced write; `null` clears it. */
  private readonly pendingStates = new Map<string, PracticeJSON | null>()
  private readonly stateTimers = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly removedResources = new Map<string, string[]>()
  private readonly htmlCache = new Map<string, { version: number; html: string }>()
  private preferences: PracticePreferences = defaultPracticePreferences()
  private windowOpen = false
  private screen?: PracticeScreenReport
  private publishTimer?: ReturnType<typeof setTimeout>
  private ready?: Promise<void>

  readonly notebookStore: PracticeNotebookStore
  readonly artifactStore: InteractiveArtifactStore
  readonly local: PracticeLocalJupyter
  readonly account: PracticeGoogleAccount

  constructor(private readonly deps: PracticeServiceDependencies) {
    this.notebookStore = new PracticeNotebookStore(deps.root)
    this.artifactStore = new InteractiveArtifactStore(deps.root)
    this.local = new PracticeLocalJupyter({
      toolRoot: deps.toolRoot,
      platform: deps.platform,
      extraPackages: () => extraPackageList(this.preferences.extraPackages),
      messages: () => this.localMessages(),
      onState: (state) => {
        if (state.state === 'preparing' && this.connection.state === 'connecting') this.connection = { state: 'connecting', message: state.message }
        this.publish()
      },
      ...(deps.localRun ? { run: deps.localRun } : {})
    })
    this.account = new PracticeGoogleAccount({
      secrets: deps.secrets,
      preferences: () => this.preferences,
      savePreferences: (patch) => this.savePreferences(patch),
      openURL: deps.openURL,
      onChange: () => this.publish(),
      ...(deps.oauthFetch ? { fetch: deps.oauthFetch } : {}),
      messages: () => this.oauthMessages(),
      colabMessages: () => this.colabMessages()
    })
  }

  private get t(): Translator {
    return this.deps.translator()
  }

  initialize(): Promise<void> {
    return this.ready ??= (async () => {
      this.preferences = { ...defaultPracticePreferences(), ...await readJSONFile<Partial<PracticePreferences>>(join(this.deps.root, 'preferences.json'), {}) }
      const stored = await readJSONFile<Record<string, unknown>>(join(this.deps.root, 'selections.json'), {})
      this.storedSelections = Object.fromEntries(Object.entries(stored).filter((entry): entry is [string, string] => typeof entry[1] === 'string'))
      await this.account.initialize()
    })()
  }

  // MARK: State

  async state(): Promise<PracticeState> {
    await this.initialize()
    return this.snapshot()
  }

  snapshot(): PracticeState {
    const paperId = this.paperId
    const notebook = paperId ? this.notebooks.get(paperId) : undefined
    const interactive = paperId ? this.interactiveLists.get(paperId) ?? [] : []
    const ids = new Set(interactive.map((artifact) => artifact.id))
    const pick = <T>(map: Map<string, T>): Record<string, T> => Object.fromEntries([...map].filter(([id]) => ids.has(id)))
    return {
      ...(paperId ? { paperId } : {}),
      ...(this.followedBook ? { followedBook: this.followedBook } : {}),
      ...(notebook ? { notebook } : {}),
      notebookReadOnly: notebook ? isNotebookReadOnly(notebook) : false,
      ...(this.loadError ? { loadError: this.loadError } : {}),
      ...(this.errorMessage ? { errorMessage: this.errorMessage } : {}),
      connection: this.connection,
      ...(this.connectedKind ? { connectedRuntime: this.connectedKind } : {}),
      ...(this.runtimeDescription ? { runtimeDescription: this.runtimeDescription } : {}),
      ...(this.runningCellId ? { runningCellId: this.runningCellId } : {}),
      queuedCellIds: this.queue.map((item) => item.cellId),
      generatingCellIds: [...this.generating],
      fixingCellIds: [...this.fixing],
      proposals: Object.fromEntries(this.proposals),
      ...(this.scrollRequest ? { scrollRequest: this.scrollRequest } : {}),
      generatingInstruction: this.generatingInstruction,
      interactive,
      selection: paperId ? this.selection(paperId) : { kind: 'notebook' },
      builds: pick(this.builds),
      pendingIds: [...this.pending.values()].filter((item) => item.paperId === paperId && !item.kind).map((item) => item.token),
      runtimeErrors: pick(this.runtimeErrors),
      reloadTokens: pick(this.reloadTokens),
      draftIds: [...this.drafts.keys()].filter((id) => ids.has(id)),
      sourceRevisions: Object.fromEntries(this.sourceRevisions),
      ...(this.screen ? { screen: { paperId: this.screen.paperId, ...(this.screen.pageNumber !== undefined ? { pageNumber: this.screen.pageNumber } : {}) } } : {}),
      localServer: this.local.state,
      localEnvironmentInstalled: this.environmentInstalled,
      account: this.account.state(),
      preferences: this.preferences,
      windowOpen: this.windowOpen
    }
  }

  private environmentInstalled = false

  private publish(): void {
    if (this.publishTimer) return
    const send = (): void => {
      this.publishTimer = undefined
      this.deps.emit(this.snapshot())
    }
    if (this.deps.publishDelay === 0) {
      send()
      return
    }
    this.publishTimer = setTimeout(send, this.deps.publishDelay ?? 50)
  }

  private report(error: unknown): void {
    this.errorMessage = this.describe(error)
    this.publish()
  }

  /** App-owned errors in the reader's language; others keep their own message. */
  private describe(error: unknown): string {
    const t = this.t
    if (error instanceof InteractiveArtifactError) {
      return error.code === 'readOnly'
        ? t('This interactive artifact was saved by a newer version of Freddie and is read-only.')
        : t('The interactive artifact could not be found. It may have been moved or deleted.')
    }
    if (error instanceof PracticeNotebookError) {
      if (error.code === 'notANotebook') return t('The Artifacts notebook file is not a Jupyter notebook.')
      if (error.code === 'unsupportedFormat') return t('Only Jupyter notebook format 4 is supported.')
      return t('This Artifacts notebook was saved by a newer version of Freddie and is read-only.')
    }
    return errorText(error)
  }

  dismissError(): void {
    this.errorMessage = undefined
    this.publish()
  }

  /** The main window's screen. Only the pill shows it, so text-only changes send nothing. */
  reportScreen(screen: PracticeScreenReport | null): void {
    const previous = this.screen
    this.screen = screen ?? undefined
    if (previous?.paperId !== screen?.paperId || previous?.pageNumber !== screen?.pageNumber) this.publish()
  }

  /** The screen's text for a request about this book, read at send time. */
  private screenFor(paperId: string): PracticeScreenContext | undefined {
    const screen = this.screen
    if (!screen || screen.paperId.toLowerCase() !== paperId.toLowerCase() || !screen.text.trim()) return undefined
    return { ...(screen.pageNumber !== undefined ? { pageNumber: screen.pageNumber } : {}), text: screen.text }
  }

  setWindowOpen(open: boolean): void {
    if (this.windowOpen === open) return
    this.windowOpen = open
    this.publish()
  }

  // MARK: Books

  /** Records the book the reader switched to. Reads nothing from disk: switching papers is a
   * hot path; the artifacts load when a view shows them. */
  follow(book: PracticeBook | null): void {
    const next = book ?? undefined
    if (this.followedBook?.id === next?.id && this.followedBook?.title === next?.title) return
    this.followedBook = next
    this.publish()
  }

  /** Shows this book's artifacts, loading its notebook and the list of its pages the first time. */
  async open(paperId: string, title: string): Promise<void> {
    await this.initialize()
    if (this.paperId !== paperId && this.paperId) {
      await this.saveNow(this.paperId)
      await this.flushSavedStates()
    }
    this.paperId = paperId
    if (!this.interactiveLists.has(paperId)) this.interactiveLists.set(paperId, await this.artifactStore.list(paperId))
    const existing = this.notebooks.get(paperId)
    if (existing) {
      if (notebookPaperTitle(existing) !== title && !isNotebookReadOnly(existing)) this.notebooks.set(paperId, withNotebookPaperTitle(existing, title))
    } else {
      try {
        this.notebooks.set(paperId, await this.notebookStore.load(paperId) ?? newNotebook(paperId, title))
        this.loadError = undefined
      } catch (error) {
        // Do not replace a file that could not be read.
        this.loadError = this.describe(error)
      }
    }
    if (!this.selections.has(paperId)) this.selections.set(paperId, this.initialSelection(paperId))
    this.environmentInstalled = await this.local.isEnvironmentInstalled()
    this.publish()
  }

  /** Whether the book's lists are in memory; `follow` never loads them. */
  hasLoadedArtifacts(paperId: string): boolean {
    return this.interactiveLists.has(paperId)
  }

  get currentPaperId(): string | undefined {
    return this.paperId
  }

  notebook(paperId = this.paperId): PracticeNotebook | undefined {
    return paperId ? this.notebooks.get(paperId) : undefined
  }

  private mutate(paperId: string, change: (notebook: PracticeNotebook) => PracticeNotebook, save = true): void {
    const notebook = this.notebooks.get(paperId)
    if (!notebook) return
    this.notebooks.set(paperId, change(notebook))
    if (save) this.scheduleSave(paperId)
    this.publish()
  }

  private mutateCell(paperId: string, cellId: string, change: (cell: PracticeCell) => PracticeCell, save = true): void {
    this.mutate(paperId, (notebook) => ({ ...notebook, cells: notebook.cells.map((cell) => cell.id === cellId ? change(cell) : cell) }), save)
  }

  private bumpSource(cellId: string): void {
    this.sourceRevisions.set(cellId, (this.sourceRevisions.get(cellId) ?? 0) + 1)
  }

  private editable(paperId = this.paperId): paperId is string {
    const notebook = paperId ? this.notebooks.get(paperId) : undefined
    return Boolean(notebook && !isNotebookReadOnly(notebook))
  }

  /** Replaces a loaded notebook as it is, for tests that need outputs in it. */
  injectForTesting(notebook: PracticeNotebook, paperId: string): void {
    this.notebooks.set(paperId, notebook)
  }

  addCell(kind: PracticeCellKind, source = '', afterId?: string, focus = true): string | undefined {
    const paperId = this.paperId
    if (!this.editable(paperId)) return undefined
    return this.insertCell(kind, source, paperId, afterId, focus)
  }

  private insertCell(kind: PracticeCellKind, source: string, paperId: string, afterId?: string, focus = false): string | undefined {
    if (!this.editable(paperId)) return undefined
    const cell = makeCell(kind, source)
    this.mutate(paperId, (notebook) => {
      const cells = [...notebook.cells]
      const index = afterId ? cells.findIndex((item) => item.id === afterId) : -1
      if (index >= 0) cells.splice(index + 1, 0, cell)
      else cells.push(cell)
      return { ...notebook, cells }
    })
    if (focus) this.requestScroll(cell.id)
    return cell.id
  }

  updateSource(cellId: string, source: string): void {
    if (!this.editable()) return
    this.mutateCell(this.paperId!, cellId, (cell) => ({ ...cell, source }))
  }

  deleteCell(cellId: string): void {
    if (!this.editable()) return
    this.generationControllers.get(cellId)?.abort()
    this.proposals.delete(cellId)
    this.mutate(this.paperId!, (notebook) => ({ ...notebook, cells: notebook.cells.filter((cell) => cell.id !== cellId) }))
  }

  /** Empties the book's notebook. The old file goes to the Trash first, so the cells can still
   * be recovered; the kernel and its variables are left alone. */
  async removeAllCells(): Promise<void> {
    const paperId = this.paperId
    const notebook = paperId ? this.notebooks.get(paperId) : undefined
    if (!paperId || !notebook || isNotebookReadOnly(notebook) || !notebook.cells.length) return
    const cellIds = new Set(notebook.cells.map((cell) => cell.id))
    clearTimeout(this.saveTimers.get(paperId))
    this.saveTimers.delete(paperId)
    if (await this.notebookStore.exists(paperId)) {
      try {
        await this.deps.trash(this.notebookStore.notebookPath(paperId))
      } catch (error) {
        this.report(error)
        return
      }
    }
    for (const cellId of cellIds) {
      this.generationControllers.get(cellId)?.abort()
      this.proposals.delete(cellId)
      this.pendingClear.delete(cellId)
    }
    this.queue = this.queue.filter((item) => item.paperId !== paperId || !cellIds.has(item.cellId))
    this.notebooks.set(paperId, { ...notebook, cells: [] })
    this.publish()
  }

  moveCell(cellId: string, offset: number): void {
    if (!this.editable()) return
    this.mutate(this.paperId!, (notebook) => {
      const cells = [...notebook.cells]
      const index = cells.findIndex((cell) => cell.id === cellId)
      const target = index + offset
      if (index < 0 || target < 0 || target >= cells.length) return notebook
      ;[cells[index], cells[target]] = [cells[target], cells[index]]
      return { ...notebook, cells }
    })
  }

  clearOutputs(): void {
    if (!this.editable()) return
    this.mutate(this.paperId!, (notebook) => ({ ...notebook, cells: notebook.cells.map((cell) => ({ ...cell, outputs: [], executionCount: null })) }))
  }

  setKind(cellId: string, kind: PracticeCellKind): void {
    if (!this.editable()) return
    this.mutateCell(this.paperId!, cellId, (cell) => kind === 'code' ? { ...cell, kind } : { ...cell, kind, outputs: [], executionCount: null })
  }

  private requestScroll(cellId: string): void {
    this.scrollToken += 1
    this.scrollRequest = { cellId, token: this.scrollToken }
  }

  private scheduleSave(paperId: string): void {
    clearTimeout(this.saveTimers.get(paperId))
    this.saveTimers.set(paperId, setTimeout(() => void this.saveNow(paperId), 800))
  }

  /** Writes the notebook if it has cells or already has a file. */
  async saveNow(paperId: string): Promise<void> {
    clearTimeout(this.saveTimers.get(paperId))
    this.saveTimers.delete(paperId)
    const notebook = this.notebooks.get(paperId)
    if (!notebook || isNotebookReadOnly(notebook)) return
    if (!notebook.cells.length && !await this.notebookStore.exists(paperId)) return
    try {
      await this.notebookStore.save(notebook, paperId)
    } catch (error) {
      this.report(error)
    }
  }

  async saveAll(): Promise<void> {
    await Promise.all([...this.notebooks.keys()].map((paperId) => this.saveNow(paperId)))
    await this.flushSavedStates()
  }

  notebookPath(paperId: string): string {
    return this.notebookStore.notebookPath(paperId)
  }

  // MARK: Runtime

  private localMessages(): PracticeLocalMessages {
    const t = this.t
    return {
      creatingEnvironment: (version) => t('Creating a Python %@ environment…', version),
      installing: (packages) => t('Installing %@…', packages),
      installingUV: t('Installing uv…'),
      startingServer: t('Starting the local Jupyter server…'),
      setupFailed: (output) => t('Setting up the Python environment failed:\n%@', output),
      serverExited: (output) => t('The local Jupyter server did not start:\n%@', output),
      uvMissing: t('uv was not installed.'),
      noFreePort: t('No free local port was found for the Jupyter server.')
    }
  }

  private jupyterMessages(): JupyterMessages {
    const t = this.t
    return {
      http: (status, message) => t('The Jupyter server answered with HTTP %lld.%@', status, message ? ` ${message}` : ''),
      invalidResponse: t('The Jupyter server sent a response Freddie cannot read.'),
      notConnected: t('No kernel is running. Connect a runtime first.'),
      connectionClosed: t('The connection to the kernel was closed.'),
      kernelRestarted: t('The kernel restarted before the cell finished.'),
      invalidServerURL: t('The Jupyter server address is not a valid http or https URL.')
    }
  }

  private colabMessages(): ColabMessages {
    const t = this.t
    return {
      http: (status, tag, message) => t('Colab API error (HTTP %lld%@): %@', status, tag ? `, ${tag}` : '', message),
      operationFailed: (reason, message) => t('Colab could not assign a runtime%@: %@', reason ? ` (${reason})` : '', message),
      operationTimedOut: t('Colab did not finish assigning a runtime in time. Try again in a moment.'),
      missingConnectionInfo: t('The Colab runtime has no connection information yet.'),
      invalidResponse: t('The Colab API sent a response Freddie cannot read.')
    }
  }

  private oauthMessages(): GoogleOAuthMessages {
    const t = this.t
    return {
      missingClient: t('Enter the OAuth client ID and client secret of your Google Cloud project first.'),
      denied: (reason) => t('Google sign-in was not completed: %@', reason),
      stateMismatch: t('The Google sign-in response did not match this request. Try again.'),
      missingCode: t('Google did not return an authorization code.'),
      timedOut: t('Google sign-in timed out. Try again.'),
      listenerFailed: (reason) => t('Freddie could not wait for the Google sign-in response: %@', reason),
      tokenRequestFailed: (status, message) => t('Google rejected the token request (HTTP %lld): %@', status, message),
      invalidTokenResponse: t('Google sent a token response Freddie cannot read.'),
      notSignedIn: t('Sign in with Google to use Colab.'),
      signedInPage: t('Signed in. You can close this tab and return to Freddie.'),
      notCompletedPage: t('Sign-in was not completed. You can close this tab and return to Freddie.')
    }
  }

  get connectedRuntime(): PracticeRuntimeKind | undefined {
    return this.connectedKind
  }

  /** The kernel of this book, connecting the runtime and starting the kernel if needed. */
  async kernel(paperId: string): Promise<JupyterKernelClient> {
    await this.initialize()
    const kind = this.preferences.runtime
    if (this.connectedKind && this.connectedKind !== kind) await this.disconnect()
    const existing = this.kernels.get(paperId)
    if (existing?.isConnected) return existing
    if (this.connecting) await this.connecting.catch(() => undefined)
    const again = this.kernels.get(paperId)
    if (again?.isConnected) return again
    const task = (async () => {
      const endpoint = await this.endpoint(kind, paperId)
      this.connection = { state: 'connecting', message: this.t('Starting a Python kernel…') }
      this.publish()
      const client = new JupyterKernelClient(endpoint, this.deps.transport, this.jupyterMessages())
      await client.start()
      return client
    })()
    this.connecting = task
    try {
      const client = await task
      this.kernels.set(paperId, client)
      this.connectedKind = kind
      this.connection = { state: 'connected' }
      this.publish()
      return client
    } catch (error) {
      this.connection = isAbort(error) ? { state: 'disconnected' } : { state: 'failed', message: this.describe(error) }
      this.publish()
      throw error
    } finally {
      if (this.connecting === task) this.connecting = undefined
    }
  }

  private async endpoint(kind: PracticeRuntimeKind, paperId: string): Promise<JupyterEndpoint> {
    const t = this.t
    if (kind === 'local') {
      this.connection = { state: 'connecting', message: t('Preparing the local Python environment…') }
      this.publish()
      const endpoint = await this.local.start(this.deps.root)
      this.environmentInstalled = true
      this.runtimeDescription = t('This Computer')
      // Each book's kernel works in the book's folder, beside its notebook.
      await mkdir(join(this.deps.root, paperId), { recursive: true })
      return { ...endpoint, kernelPath: paperId }
    }
    if (kind === 'remote') {
      this.connection = { state: 'connecting', message: t('Connecting to the Jupyter server…') }
      this.publish()
      const text = this.preferences.remoteURL.trim()
      if (!text) throw new PracticeSetupError('remoteNotConfigured', t('Enter the address of your Jupyter server in Settings › Artifacts.'))
      let url: URL
      try {
        url = new URL(text.endsWith('/') ? text : `${text}/`)
      } catch {
        throw new JupyterError('invalidServerURL', t('The Jupyter server address is not a valid http or https URL.'))
      }
      if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new JupyterError('invalidServerURL', t('The Jupyter server address is not a valid http or https URL.'))
      const token = await this.deps.secrets.practiceSecret(practiceSecretAccounts.remoteJupyterToken)
      this.runtimeDescription = url.hostname || text
      return tokenEndpoint(token, url.toString())
    }
    if (!this.account.isSignedIn) throw new PracticeSetupError('colabNotSignedIn', t('Sign in with Google in Settings › Artifacts to run code on Colab.'))
    const client = this.account.colabClient()
    const spec = parseColabSpec(this.preferences.colabSpec) ?? colabCPU
    this.connection = { state: 'connecting', message: t('Checking your Colab runtime…') }
    this.publish()
    let record = this.preferences.colabRuntimeName ? await client.getRuntime(this.preferences.colabRuntimeName) : undefined
    if (record?.spec && colabSpecStorage(record.spec) !== colabSpecStorage(spec)) {
      // A different machine was chosen in Settings: release the old one.
      await client.deleteRuntime(record.name).catch(() => undefined)
      record = undefined
    }
    if (!record?.connection) {
      this.connection = { state: 'connecting', message: t('Assigning a Colab runtime (%@)…', colabSpecName(spec, t('High RAM'))) }
      this.publish()
      const name = await client.createRuntime(spec, makeColabRuntimeId())
      await this.savePreferences({ colabRuntimeName: name })
      record = await client.getRuntime(name)
    }
    if (!record?.connection) throw new ColabAPIError('missingConnectionInfo', t('The Colab runtime has no connection information yet.'))
    const keeper = new ColabConnectionKeeper(client, record.name, record.connection, this.colabMessages())
    this.runtimeDescription = `Colab · ${colabSpecName(record.spec ?? spec, t('High RAM'))}`
    return keeper.endpoint()
  }

  /** Shuts down every kernel. The local server and any Colab runtime stay assigned. */
  async disconnect(): Promise<void> {
    this.queue = []
    const clients = [...this.kernels.values()]
    this.kernels.clear()
    this.connectedKind = undefined
    this.connection = { state: 'disconnected' }
    this.runtimeDescription = undefined
    this.publish()
    await Promise.all(clients.map((client) => client.shutdown()))
  }

  /** Disconnects and hands the Colab runtime back, freeing its quota. */
  async releaseColabRuntime(): Promise<void> {
    await this.disconnect()
    const name = this.preferences.colabRuntimeName
    if (!name) return
    try {
      await this.account.colabClient().deleteRuntime(name)
      await this.savePreferences({ colabRuntimeName: undefined })
    } catch (error) {
      this.report(error)
    }
  }

  async interrupt(): Promise<void> {
    const paperId = this.paperId
    const kernel = paperId ? this.kernels.get(paperId) : undefined
    if (!paperId || !kernel) return
    this.queue = this.queue.filter((item) => item.paperId !== paperId)
    this.publish()
    try { await kernel.interrupt() } catch (error) { this.report(error) }
  }

  async restartKernel(): Promise<void> {
    const paperId = this.paperId
    const kernel = paperId ? this.kernels.get(paperId) : undefined
    if (!paperId || !kernel) return
    this.queue = this.queue.filter((item) => item.paperId !== paperId)
    try {
      await kernel.restart()
      this.connection = { state: 'connected' }
      this.publish()
    } catch (error) {
      this.report(error)
    }
  }

  // MARK: Running

  run(cellId: string): void {
    if (this.paperId) this.enqueue(this.paperId, [cellId])
  }

  runAll(): void {
    const notebook = this.notebook()
    if (this.paperId && notebook) this.enqueue(this.paperId, notebook.cells.filter((cell) => cell.kind === 'code').map((cell) => cell.id))
  }

  /** Runs this cell and every code cell above it, for a fresh kernel. */
  runThrough(cellId: string): void {
    const notebook = this.notebook()
    const index = notebook?.cells.findIndex((cell) => cell.id === cellId) ?? -1
    if (!this.paperId || !notebook || index < 0) return
    this.enqueue(this.paperId, notebook.cells.slice(0, index + 1).filter((cell) => cell.kind === 'code').map((cell) => cell.id))
  }

  private enqueue(paperId: string, cellIds: string[]): void {
    for (const cellId of cellIds) if (!this.queue.some((item) => item.paperId === paperId && item.cellId === cellId)) this.queue.push({ paperId, cellId })
    this.publish()
    this.queueWorker ??= this.drainQueue().finally(() => { this.queueWorker = undefined })
  }

  get isBusy(): boolean {
    return this.runningCellId !== undefined || this.queue.length > 0
  }

  /** Resolves once the queue is empty, for tests. */
  async idle(): Promise<void> {
    while (this.queueWorker) await this.queueWorker
  }

  private async drainQueue(): Promise<void> {
    while (this.queue.length) {
      const item = this.queue.shift()!
      this.publish()
      const cell = this.notebooks.get(item.paperId)?.cells.find((candidate) => candidate.id === item.cellId)
      if (!cell || cell.kind !== 'code' || !cell.source.trim()) continue
      this.runningCellId = item.cellId
      this.publish()
      try {
        const kernel = await this.kernel(item.paperId)
        this.pendingClear.delete(item.cellId)
        this.mutateCell(item.paperId, item.cellId, (current) => ({ ...current, outputs: [], executionCount: null }), false)
        const reply = await kernel.execute(cell.source, (event) => this.apply(event, item.paperId, item.cellId))
        this.mutateCell(item.paperId, item.cellId, (current) => ({ ...current, executionCount: reply.executionCount ?? current.executionCount }))
        // Like Jupyter's "run all": stop at the first failing cell.
        if (reply.status !== 'ok') this.queue = this.queue.filter((queued) => queued.paperId !== item.paperId)
      } catch (error) {
        this.queue = []
        if (!isAbort(error)) {
          if (error instanceof JupyterError && (error.code === 'connectionClosed' || error.code === 'notConnected')) {
            this.kernels.delete(item.paperId)
            this.connection = { state: 'failed', message: error.message }
          } else if (!(error instanceof JupyterError && error.code === 'kernelRestarted')) {
            this.errorMessage = this.describe(error)
          }
        }
      } finally {
        this.runningCellId = undefined
        this.publish()
      }
    }
  }

  private apply(event: JupyterExecutionEvent, paperId: string, cellId: string): void {
    this.mutateCell(paperId, cellId, (cell) => {
      if (event.type === 'started') return { ...cell, executionCount: event.executionCount }
      if (event.type === 'clear') {
        if (event.wait) {
          this.pendingClear.add(cellId)
          return cell
        }
        return { ...cell, outputs: [] }
      }
      if (event.type === 'updateDisplay') {
        const displayId = event.output.kind === 'display' ? event.output.displayId : undefined
        if (!displayId) return cell
        return { ...cell, outputs: cell.outputs.map((output) => output.kind === 'display' && output.displayId === displayId ? { ...event.output, id: output.id } : output) }
      }
      let outputs = this.pendingClear.delete(cellId) ? [] : [...cell.outputs]
      const output = event.output
      const last = outputs.at(-1)
      if (output.kind === 'stream' && last?.kind === 'stream' && last.name === output.name) {
        // Consecutive prints to one stream read as one block.
        outputs[outputs.length - 1] = { ...last, text: applyingCarriageReturns(last.text + output.text) }
      } else if (output.kind === 'stream') {
        outputs.push({ ...output, text: applyingCarriageReturns(output.text) })
      } else {
        outputs = [...outputs, output]
      }
      return { ...cell, outputs }
    }, false)
  }

  // MARK: Generating Python

  private languageName(): string {
    return this.deps.languageName()
  }

  /** One streamed request on the Artifacts route. `probesKernel` describes the book's kernel to
   * the model when one is connected and idle; it never starts one. */
  private async requestText(paperId: string, probesKernel: boolean, timeoutMs: number, messages: (kernelState: PracticeKernelState | undefined, languageName: string) => LLMPromptMessage[], onPartial: (text: string) => void, signal: AbortSignal): Promise<string> {
    const route = await this.deps.resolveRoute()
    const kernelState = probesKernel ? await this.kernelState(paperId) : undefined
    if (signal.aborted) throw signal.reason ?? new DOMException('cancelled', 'AbortError')
    const llmMessages: LLMMessage[] = messages(kernelState, this.languageName()).map((message) => ({ role: message.role, content: message.content }))
    const response = await this.deps.completeStreaming(requestFor(route, llmMessages, { defaultTemperature: 0.2, signal, timeoutMs }), onPartial)
    if (signal.aborted) throw signal.reason ?? new DOMException('cancelled', 'AbortError')
    return response.text
  }

  /** The kernel's variables, when a kernel for this book is idle. Never starts one. */
  private async kernelState(paperId: string): Promise<PracticeKernelState | undefined> {
    const kernel = this.kernels.get(paperId)
    if (!kernel?.isConnected || this.runningCellId) return undefined
    let collected = ''
    const timeout = setTimeout(() => void kernel.interrupt().catch(() => undefined), 8000)
    try {
      await kernel.execute(kernelProbeCode, (event) => {
        if (event.type === 'output' && event.output.kind === 'stream' && event.output.name === 'stdout') collected += event.output.text
      }, false)
    } catch {
      // Described as not connected.
    } finally {
      clearTimeout(timeout)
    }
    return parseKernelState(collected)
  }

  /** Makes an artifact for a passage. An exercise is always a Python cell; otherwise one request
   * lets the model choose between an interactive page and a Python cell. */
  async generateFromSeed(seed: PracticeSelectionSeed): Promise<void> {
    await this.open(seed.paperId, seed.paperTitle)
    if (!seed.isExercise) {
      this.startRouted({ kind: 'passage', seed }, seed.paperId)
      return
    }
    this.select({ kind: 'notebook' }, seed.paperId)
    if (!this.editable(seed.paperId)) return
    const markdownId = this.insertCell('markdown', passageMarkdown(seed, ''), seed.paperId)
    const codeId = markdownId ? this.insertCell('code', '', seed.paperId, markdownId) : undefined
    if (!markdownId || !codeId) return
    this.mutateCell(seed.paperId, codeId, (cell) => {
      let updated = setCellFreddie(cell, 'citation', citationLink(seed))
      updated = setCellFreddie(updated, 'quote', seed.quote)
      return setCellFreddie(updated, 'origin', 'exercise')
    })
    this.requestScroll(markdownId)
    this.startPythonGeneration({ kind: 'passage', seed }, seed.paperId, codeId, markdownId)
  }

  /** Makes an artifact from a request typed in the pane, with the screen's text when the reader
   * left it attached. The model chooses an interactive page or a Python cell. */
  generateInstruction(text: string, includesScreen = false): void {
    const instruction = text.trim()
    const paperId = this.paperId
    if (!paperId || !instruction) return
    const screen = includesScreen ? this.screenFor(paperId) : undefined
    this.generatingInstruction = true
    this.startRouted({ kind: 'instruction', text: instruction, ...(screen ? { screen } : {}) }, paperId)
  }

  private previousCells(paperId: string, beforeCellId?: string): PracticeCell[] {
    const cells = this.notebooks.get(paperId)?.cells ?? []
    const index = beforeCellId ? cells.findIndex((cell) => cell.id === beforeCellId) : -1
    return index >= 0 ? cells.slice(0, index) : cells
  }

  /** The exercise path: code streams into an existing cell. */
  private startPythonGeneration(request: PracticeGenerationRequest, paperId: string, codeCellId: string, markdownCellId: string): void {
    this.generating.add(codeCellId)
    const controller = new AbortController()
    this.generationControllers.set(codeCellId, controller)
    const previous = this.previousCells(paperId, markdownCellId)
    const bookTitle = notebookPaperTitle(this.notebooks.get(paperId)!) ?? ''
    this.publish()
    void (async () => {
      try {
        const text = await this.requestText(paperId, true, 600_000, (kernelState, languageName) => pythonMessages(request, bookTitle, previous, kernelState, languageName), (partial) => {
          const code = partialCode(partial)
          if (code === undefined) return
          this.mutateCell(paperId, codeCellId, (cell) => ({ ...cell, source: code }), false)
          this.bumpSource(codeCellId)
        }, controller.signal)
        const answer = parseCode(text)
        if (!answer) throw new Error(this.t('The model\'s answer contained no Python code block.'))
        this.mutateCell(paperId, codeCellId, (cell) => {
          const updated = { ...cell, source: answer.code }
          return request.kind === 'passage' && request.seed.isExercise && answer.solution ? setCellFreddie(updated, 'solution', answer.solution) : updated
        })
        this.bumpSource(codeCellId)
        this.mutateCell(paperId, markdownCellId, (cell) => ({ ...cell, source: request.kind === 'passage' ? passageMarkdown(request.seed, answer.explanation) : cell.source }))
        this.bumpSource(markdownCellId)
        this.requestScroll(codeCellId)
      } catch (error) {
        this.removeIfEmpty(paperId, codeCellId, markdownCellId)
        if (!isCancellation(error, controller.signal)) this.errorMessage = this.describe(error)
      } finally {
        this.generating.delete(codeCellId)
        this.generationControllers.delete(codeCellId)
        this.publish()
      }
    })()
  }

  /** Leave nothing half-made behind. */
  private removeIfEmpty(paperId: string, codeCellId: string, markdownCellId?: string): void {
    const source = this.notebooks.get(paperId)?.cells.find((cell) => cell.id === codeCellId)?.source ?? ''
    if (source.trim()) return
    this.mutate(paperId, (notebook) => ({ ...notebook, cells: notebook.cells.filter((cell) => cell.id !== codeCellId && cell.id !== markdownCellId) }))
  }

  /** Asks the model to repair a cell that raised an error. The fix is a proposal. */
  proposeFix(cellId: string): void {
    const paperId = this.paperId
    const notebook = this.notebook()
    const cell = notebook?.cells.find((item) => item.id === cellId)
    if (!paperId || !notebook || !cell || !cellHasError(cell)) return
    const error = cell.outputs.filter(isErrorOutput).map(outputPlainText).join('\n')
    const stderr = cell.outputs.flatMap((output) => output.kind === 'stream' && output.name === 'stderr' ? [output.text] : []).join('')
    this.proposals.delete(cellId)
    this.fixing.add(cellId)
    const controller = new AbortController()
    this.generationControllers.set(cellId, controller)
    const previous = this.previousCells(paperId, cellId)
    const bookTitle = notebookPaperTitle(notebook) ?? ''
    const request: PracticeGenerationRequest = { kind: 'fix', code: cell.source, error: [stderr, error].filter(Boolean).join('\n') }
    this.publish()
    void (async () => {
      try {
        const text = await this.requestText(paperId, true, 600_000, (kernelState, languageName) => pythonMessages(request, bookTitle, previous, kernelState, languageName), () => undefined, controller.signal)
        const answer = parseCode(text)
        if (!answer) throw new Error(this.t('The model\'s answer contained no Python code block.'))
        this.proposals.set(cellId, { explanation: answer.explanation, code: answer.code })
      } catch (failure) {
        if (!isCancellation(failure, controller.signal)) this.errorMessage = this.describe(failure)
      } finally {
        this.fixing.delete(cellId)
        this.generationControllers.delete(cellId)
        this.publish()
      }
    })()
  }

  acceptProposal(cellId: string, run: boolean): void {
    const proposal = this.proposals.get(cellId)
    if (!proposal) return
    this.proposals.delete(cellId)
    this.updateSource(cellId, proposal.code)
    this.bumpSource(cellId)
    if (run) this.run(cellId)
    this.publish()
  }

  discardProposal(cellId: string): void {
    this.proposals.delete(cellId)
    this.publish()
  }

  /** Replaces an exercise's scaffold with its reference solution. */
  useSolution(cellId: string): void {
    const cell = this.notebook()?.cells.find((item) => item.id === cellId)
    const solution = cell ? cellSolution(cell) : undefined
    if (!solution) return
    this.updateSource(cellId, solution)
    this.bumpSource(cellId)
    this.publish()
  }

  cancelGeneration(cellId: string): void {
    this.generationControllers.get(cellId)?.abort()
  }

  get proposalMap(): ReadonlyMap<string, PracticeFixProposal> {
    return this.proposals
  }

  get generatingCellIds(): ReadonlySet<string> {
    return this.generating
  }

  get fixingCellIds(): ReadonlySet<string> {
    return this.fixing
  }

  get lastError(): string | undefined {
    return this.errorMessage
  }

  // MARK: Interactive artifacts: lists and selection

  interactiveArtifacts(paperId = this.paperId): InteractiveArtifact[] {
    return paperId ? this.interactiveLists.get(paperId) ?? [] : []
  }

  /** The artifact and its book. Document URLs carry the id in lower case. */
  private located(artifactId: string): { paperId: string; artifact: InteractiveArtifact } | undefined {
    const id = artifactId.toUpperCase()
    for (const [paperId, list] of this.interactiveLists) {
      const artifact = list.find((item) => item.id.toUpperCase() === id)
      if (artifact) return { paperId, artifact }
    }
    return undefined
  }

  interactiveArtifact(artifactId: string): InteractiveArtifact | undefined {
    return this.located(artifactId)?.artifact
  }

  private store(artifact: InteractiveArtifact, paperId: string, publish = true): void {
    const list = [...this.interactiveLists.get(paperId) ?? []]
    const index = list.findIndex((item) => item.id === artifact.id)
    if (index >= 0) list[index] = artifact
    else list.unshift(artifact)
    this.interactiveLists.set(paperId, list)
    if (publish) this.publish()
  }

  private drop(artifactId: string, paperId: string): void {
    this.interactiveLists.set(paperId, (this.interactiveLists.get(paperId) ?? []).filter((item) => item.id !== artifactId))
    for (const map of [this.htmlCache, this.removedResources, this.drafts, this.runtimeErrors, this.reloadTokens] as Array<Map<string, unknown>>) map.delete(artifactId)
    this.publish()
  }

  /** What the pane shows for this book: the remembered choice while it still exists. */
  selection(paperId: string): PracticeSelection {
    const selection = this.selections.get(paperId) ?? this.initialSelection(paperId)
    if (selection.kind === 'interactive' && !this.interactiveArtifacts(paperId).some((item) => item.id === selection.id)) return { kind: 'notebook' }
    return selection
  }

  /** Shows the notebook or a page, and remembers the choice for the book. */
  select(selection: PracticeSelection, paperId = this.paperId): void {
    if (!paperId) return
    const current = this.selections.get(paperId)
    if (current && sameSelection(current, selection)) return
    this.selections.set(paperId, selection)
    const stored = { ...this.storedSelections }
    stored[paperId] = selection.kind === 'notebook' ? 'notebook' : selection.id
    const keys = Object.keys(stored)
    if (keys.length > maxStoredSelections) delete stored[keys.find((key) => key !== paperId)!]
    this.storedSelections = stored
    void writeJSONFile(join(this.deps.root, 'selections.json'), stored).catch(() => undefined)
    this.publish()
  }

  /** The choice remembered for the book; otherwise the newest page when the notebook is empty. */
  private initialSelection(paperId: string): PracticeSelection {
    const list = this.interactiveArtifacts(paperId)
    const stored = this.storedSelections[paperId]
    if (stored === 'notebook') return { kind: 'notebook' }
    if (stored && list.some((item) => item.id === stored)) return { kind: 'interactive', id: stored }
    const notebook = this.notebooks.get(paperId)
    if ((!notebook || !notebook.cells.length) && list[0]) return { kind: 'interactive', id: list[0].id }
    return { kind: 'notebook' }
  }

  // MARK: Interactive artifacts: runtime

  private async html(artifact: InteractiveArtifact, version: number, paperId: string): Promise<string | undefined> {
    const cached = this.htmlCache.get(artifact.id)
    if (cached && cached.version === version) return cached.html
    if (version <= 0) return undefined
    try {
      const html = await this.artifactStore.html(version, artifact.id, paperId)
      this.htmlCache.set(artifact.id, { version, html })
      return html
    } catch {
      return undefined
    }
  }

  private documentContext(artifact: InteractiveArtifact, theme: ArtifactTheme): Parameters<typeof composeArtifact>[1] {
    const pending = this.pendingStates.get(artifact.id)
    const state = pending !== undefined ? pending : artifact.savedState
    const page = artifactPageNumber(artifact)
    return {
      theme,
      artifactId: artifact.id,
      ...(state !== undefined && state !== null ? { initialState: state } : {}),
      citation: { ...(page !== undefined ? { page } : {}), ...(artifact.citation ? { link: artifact.citation } : {}) }
    }
  }

  /** The page as the canvas loads it: the version's HTML inside the sandbox, with the state it saved last. */
  async runtimeDocument(artifactId: string, version: number, theme: ArtifactTheme): Promise<string | undefined> {
    const located = this.located(artifactId)
    if (!located) return undefined
    const html = await this.html(located.artifact, version, located.paperId)
    if (html === undefined) return undefined
    const composed = composeArtifact(html, this.documentContext(located.artifact, theme))
    this.removedResources.set(located.artifact.id, composed.removedResources)
    return composed.html
  }

  /** The current version as a file of its own, for Export. */
  async standaloneDocument(artifactId: string, theme: ArtifactTheme): Promise<string | undefined> {
    await this.saveDraft(artifactId)
    const located = this.located(artifactId)
    if (!located || !artifactHasVersion(located.artifact)) return undefined
    const html = await this.html(located.artifact, located.artifact.currentVersion, located.paperId)
    if (html === undefined) return undefined
    return standaloneArtifact(html, this.documentContext(located.artifact, theme), await this.deps.library()).html
  }

  async currentHTML(artifactId: string): Promise<string | undefined> {
    const located = this.located(artifactId)
    if (!located || !artifactHasVersion(located.artifact)) return undefined
    return this.html(located.artifact, located.artifact.currentVersion, located.paperId)
  }

  /** `index.html` of the artifact, for Show in Folder. */
  documentPath(artifactId: string): string | undefined {
    const located = this.located(artifactId)
    return located ? this.artifactStore.documentPath(artifactId, located.paperId) : undefined
  }

  /** The canvas starts loading a page: what its last run raised no longer applies. */
  pageWillLoad(artifactId: string): void {
    if (this.runtimeErrors.delete(artifactId)) this.publish()
  }

  /** What a page passed to `freddie.saveState`: kept in memory and written 0.8 s after the last
   * call. Never sends new state to the windows. */
  receiveSavedState(artifactId: string, json: string): void {
    const located = this.located(artifactId)
    if (!located || isArtifactReadOnly(located.artifact) || !artifactHasVersion(located.artifact)) return
    const bytes = Buffer.byteLength(json, 'utf8')
    if (bytes > maxSavedStateBytes) {
      this.reportRuntimeError(artifactId, { kind: 'stateTooLarge', message: '', bytes, count: 1 })
      return
    }
    let value: PracticeJSON
    try {
      value = JSON.parse(json) as PracticeJSON
    } catch {
      return
    }
    this.pendingStates.set(artifactId, value)
    clearTimeout(this.stateTimers.get(artifactId))
    this.stateTimers.set(artifactId, setTimeout(() => void this.writeSavedState(artifactId), 800))
  }

  private async writeSavedState(artifactId: string): Promise<void> {
    clearTimeout(this.stateTimers.get(artifactId))
    this.stateTimers.delete(artifactId)
    if (!this.pendingStates.has(artifactId)) return
    const pending = this.pendingStates.get(artifactId)!
    this.pendingStates.delete(artifactId)
    const located = this.located(artifactId)
    if (!located || isArtifactReadOnly(located.artifact) || !artifactHasVersion(located.artifact)) return
    const artifact: InteractiveArtifact = { ...located.artifact }
    if (pending === null) delete artifact.savedState
    else artifact.savedState = pending
    try {
      await this.artifactStore.save(artifact, located.paperId)
      this.store(artifact, located.paperId, false)
    } catch (error) {
      this.report(error)
    }
  }

  private async flushSavedStates(): Promise<void> {
    await Promise.all([...this.pendingStates.keys()].map((id) => this.writeSavedState(id)))
  }

  /** An error the page raised, or a load the sandbox blocked. The same error again only raises
   * its count, so a failing animation does not flood the pane. */
  reportRuntimeError(artifactId: string, error: PracticeRuntimeError): void {
    const errors = [...this.runtimeErrors.get(artifactId) ?? []]
    const index = errors.findIndex((item) => item.kind === error.kind && item.message === error.message && item.line === error.line)
    if (index >= 0) {
      if (errors[index].count >= 99) return
      errors[index] = { ...errors[index], count: errors[index].count + 1 }
    } else {
      errors.push({ ...error, count: 1 })
      if (errors.length > maxRuntimeErrors) errors.splice(0, errors.length - maxRuntimeErrors)
    }
    this.runtimeErrors.set(artifactId, errors)
    this.publish()
  }

  /** A message from the page's sandbox: saved state, or an error to show under the canvas. */
  pageEvent(artifactId: string, event: PracticePageEvent): void {
    if (event.type === 'willLoad') this.pageWillLoad(artifactId)
    else if (event.type === 'saveState') this.receiveSavedState(artifactId, event.json)
    else if (event.type === 'stateTooLarge') this.reportRuntimeError(artifactId, { kind: 'stateTooLarge', message: '', bytes: event.bytes, count: 1 })
    else if (event.type === 'error') this.reportRuntimeError(artifactId, { kind: 'script', message: event.message, ...(event.line ? { line: event.line } : {}), ...(event.column ? { column: event.column } : {}), ...(event.stack ? { stack: event.stack } : {}), count: 1 })
    else this.reportRuntimeError(artifactId, { kind: 'blocked', message: event.directive ? `${event.uri} (${event.directive})` : event.uri, count: 1 })
  }

  runtimeErrorsOf(artifactId: string): PracticeRuntimeError[] {
    return this.runtimeErrors.get(artifactId) ?? []
  }

  dismissRuntimeErrors(artifactId: string): void {
    if (this.runtimeErrors.delete(artifactId)) this.publish()
  }

  /** Loads the page again with its saved state. */
  async reload(artifactId: string): Promise<void> {
    await this.writeSavedState(artifactId)
    this.reloadTokens.set(artifactId, (this.reloadTokens.get(artifactId) ?? 0) + 1)
    this.runtimeErrors.delete(artifactId)
    this.publish()
  }

  /** Forgets what the page saved and loads it fresh. */
  async resetState(artifactId: string): Promise<void> {
    clearTimeout(this.stateTimers.get(artifactId))
    this.stateTimers.delete(artifactId)
    this.pendingStates.delete(artifactId)
    const located = this.located(artifactId)
    if (located && !isArtifactReadOnly(located.artifact) && located.artifact.savedState !== undefined) {
      const artifact = { ...located.artifact }
      delete artifact.savedState
      try {
        await this.artifactStore.save(artifact, located.paperId)
        this.store(artifact, located.paperId, false)
      } catch (error) {
        this.report(error)
      }
    }
    this.reloadTokens.set(artifactId, (this.reloadTokens.get(artifactId) ?? 0) + 1)
    this.runtimeErrors.delete(artifactId)
    this.publish()
  }

  reloadToken(artifactId: string): number {
    return this.reloadTokens.get(artifactId) ?? 0
  }

  // MARK: Interactive artifacts: versions, source, files

  /** Makes another version current; versions are never deleted. */
  async selectVersion(artifactId: string, version: number): Promise<void> {
    const located = this.located(artifactId)
    if (!located || isArtifactReadOnly(located.artifact) || located.artifact.currentVersion === version || this.builds.has(artifactId)) return
    try {
      await this.writeSavedState(artifactId)
      const current = this.located(artifactId)?.artifact ?? located.artifact
      const updated = await this.artifactStore.selectVersion(version, current, located.paperId)
      this.store(updated, located.paperId)
      this.runtimeErrors.delete(artifactId)
    } catch (error) {
      this.report(error)
    }
  }

  /** What the source view shows: the unsaved edit, or the current version. */
  async sourceText(artifactId: string): Promise<string> {
    return this.drafts.get(artifactId) ?? await this.currentHTML(artifactId) ?? ''
  }

  async setDraft(artifactId: string, text: string): Promise<void> {
    const saved = await this.currentHTML(artifactId)
    const had = this.drafts.has(artifactId)
    if (text === saved) this.drafts.delete(artifactId)
    else this.drafts.set(artifactId, text)
    if (had !== this.drafts.has(artifactId)) this.publish()
  }

  discardDraft(artifactId: string): void {
    if (this.drafts.delete(artifactId)) this.publish()
  }

  /** Saves the hand edit as a new version. */
  async saveDraft(artifactId: string): Promise<boolean> {
    const draft = this.drafts.get(artifactId)
    const located = this.located(artifactId)
    if (draft === undefined || this.builds.has(artifactId) || !located || isArtifactReadOnly(located.artifact) || !artifactHasVersion(located.artifact)) return false
    try {
      await this.appendRevision(draft, undefined, undefined, artifactId, located.paperId, 'edited', undefined)
      this.drafts.delete(artifactId)
      this.publish()
      return true
    } catch (error) {
      this.report(error)
      return false
    }
  }

  /** Hand edits are versions-to-be: quitting keeps them as versions instead of losing them. */
  async saveDraftsBeforeQuitting(): Promise<void> {
    for (const artifactId of [...this.drafts.keys()]) await this.saveDraft(artifactId)
  }

  async rename(artifactId: string, title: string): Promise<void> {
    const trimmed = title.trim()
    const located = this.located(artifactId)
    if (!trimmed || !located || isArtifactReadOnly(located.artifact) || !artifactHasVersion(located.artifact) || located.artifact.title === trimmed) return
    const artifact = { ...located.artifact, title: trimmed }
    try {
      await this.artifactStore.save(artifact, located.paperId)
      this.store(artifact, located.paperId)
    } catch (error) {
      this.report(error)
    }
  }

  /** Moves the page's folder to the Trash and shows the next page, or the notebook. */
  async trash(artifactId: string): Promise<void> {
    const located = this.located(artifactId)
    if (!located) return
    const { paperId } = located
    this.buildControllers.get(artifactId)?.abort()
    clearTimeout(this.stateTimers.get(artifactId))
    this.stateTimers.delete(artifactId)
    this.pendingStates.delete(artifactId)
    try {
      await this.artifactStore.trash(artifactId, paperId, this.deps.trash)
    } catch (error) {
      this.report(error)
      return
    }
    const list = this.interactiveArtifacts(paperId)
    const index = Math.max(0, list.findIndex((item) => item.id === artifactId))
    const wasSelected = sameSelection(this.selection(paperId), { kind: 'interactive', id: artifactId })
    this.endBuild(artifactId)
    this.drop(artifactId, paperId)
    if (!wasSelected) return
    const remaining = this.interactiveArtifacts(paperId)
    this.select(remaining.length ? { kind: 'interactive', id: remaining[Math.min(index, remaining.length - 1)].id } : { kind: 'notebook' }, paperId)
  }

  private async appendRevision(html: string, title: string | undefined, summary: string | undefined, artifactId: string, paperId: string, origin: InteractiveRevisionOrigin, note: string | undefined): Promise<void> {
    const current = this.interactiveLists.get(paperId)?.find((item) => item.id === artifactId)
    if (!current) throw new InteractiveArtifactError('notFound')
    let artifact = { ...current }
    // The state the page saved last goes into the same write.
    if (this.pendingStates.has(artifactId)) {
      const pending = this.pendingStates.get(artifactId)!
      this.pendingStates.delete(artifactId)
      clearTimeout(this.stateTimers.get(artifactId))
      this.stateTimers.delete(artifactId)
      if (pending === null) delete artifact.savedState
      else artifact.savedState = pending
    }
    if (title) artifact = { ...artifact, title }
    const saved = await this.artifactStore.appendVersion(html, origin, note, summary || undefined, artifact, paperId)
    this.htmlCache.set(artifactId, { version: saved.currentVersion, html })
    this.store(saved, paperId)
    this.runtimeErrors.delete(artifactId)
  }

  // MARK: Interactive artifacts: writing pages

  cancelPending(token: string): void {
    this.pending.get(token)?.controller.abort()
  }

  cancelBuild(artifactId: string): void {
    this.buildControllers.get(artifactId)?.abort()
  }

  /** Whether anything at all is being written: a routed request, code, a page or a fix. */
  get hasActiveGeneration(): boolean {
    return this.pending.size > 0 || this.builds.size > 0 || this.generating.size > 0 || this.fixing.size > 0 || this.buildControllers.size > 0
  }

  buildOf(artifactId: string): PracticeBuild | undefined {
    return this.builds.get(artifactId)
  }

  /** Asks for a change to the page. The answer becomes a new version; the current one stays a click away. */
  revise(artifactId: string, instruction: string, includesScreen = false): void {
    const text = instruction.trim()
    const located = this.located(artifactId)
    if (text && located) this.startRevision(located.artifact.id, 'revising', text, includesScreen ? this.screenFor(located.paperId) : undefined)
  }

  /** Asks the model to fix the errors the page raised; the fix is a new version too. */
  fix(artifactId: string): void {
    if (this.runtimeErrors.get(artifactId)?.length) this.startRevision(artifactId, 'fixing', undefined, undefined)
  }

  private startRevision(artifactId: string, purpose: 'revising' | 'fixing', instruction: string | undefined, screen: PracticeScreenContext | undefined): void {
    const located = this.located(artifactId)
    if (!located || isArtifactReadOnly(located.artifact) || !artifactHasVersion(located.artifact) || this.builds.has(artifactId)) return
    const { paperId, artifact } = located
    const controller = new AbortController()
    this.buildControllers.set(artifactId, controller)
    this.builds.set(artifactId, { purpose, title: artifact.title, summary: '', lineCount: 0 })
    this.publish()
    void (async () => {
      try {
        const html = await this.html(artifact, artifact.currentVersion, paperId)
        if (html === undefined) throw new InteractiveArtifactError('notFound')
        const context: InteractiveRevisionContext = {
          html,
          version: artifact.currentVersion,
          title: artifact.title,
          ...(artifact.quote ? { quote: artifact.quote } : {}),
          ...(screen ? { screen } : {}),
          errors: (this.runtimeErrors.get(artifactId) ?? []).map(runtimeErrorPromptDescription),
          removedResources: this.removedResources.get(artifactId) ?? [],
          ...(instruction ? { instruction } : {})
        }
        const bookTitle = this.notebooks.get(paperId) ? notebookPaperTitle(this.notebooks.get(paperId)!) ?? '' : ''
        const text = await this.requestText(paperId, false, 1_200_000, (_, languageName) => revisionMessages(context, bookTitle, languageName), (partial) => this.updateBuild(artifactId, partial), controller.signal)
        const page = parseArtifactPage(text)
        if (!page) throw new Error(this.t('The model\'s answer contained no HTML page.'))
        if (!page.isComplete) throw new Error(this.incompletePageMessage())
        // A title the model only echoed does not undo a rename made meanwhile.
        await this.appendRevision(page.html, page.title !== context.title ? page.title : undefined, page.summary, artifactId, paperId, purpose === 'fixing' ? 'fixed' : 'revised', instruction)
      } catch (error) {
        if (!isCancellation(error, controller.signal)) this.errorMessage = this.describe(error)
      } finally {
        this.endBuild(artifactId)
      }
    })()
  }

  private incompletePageMessage(): string {
    return this.t('The page stopped before its end. The model may have run out of output tokens; raise the model\'s output limit in Settings › Models and try again.')
  }

  private endBuild(artifactId: string): void {
    this.builds.delete(artifactId)
    this.buildControllers.delete(artifactId)
    this.publish()
  }

  /** Shows the title, summary and length of a page as it streams in. */
  private updateBuild(artifactId: string, text: string): void {
    const build = this.builds.get(artifactId)
    if (!build) return
    const header = artifactHeader(text)
    const next: PracticeBuild = { ...build }
    if (build.purpose === 'creating' && header.title) next.title = header.title
    if (header.summary) next.summary = header.summary
    const html = partialHTML(text)
    if (html !== undefined) next.lineCount = html.split('\n').length
    this.builds.set(artifactId, next)
    if (build.purpose === 'creating' && (next.title !== build.title || next.summary !== build.summary)) {
      const located = this.located(artifactId)
      if (located) this.store({ ...located.artifact, title: next.title, summary: next.summary }, located.paperId, false)
    }
    this.publish()
  }

  // MARK: Routed requests

  /** One request whose answer is either a page or a Python cell. As soon as the answer names
   * its format (its `ARTIFACT:` line, or failing that its first code block) the pane switches
   * to where it lands: new cells in the notebook, or a new page. */
  private startRouted(request: PracticeGenerationRequest, paperId: string): void {
    const token = randomUUID()
    const state: RoutedGeneration = { token, paperId, request, controller: new AbortController(), lastUpdate: 0 }
    this.pending.set(token, state)
    const previous = this.notebooks.get(paperId)?.cells ?? []
    const notebook = this.notebooks.get(paperId)
    const bookTitle = (notebook ? notebookPaperTitle(notebook) : undefined) ?? seedOf(request)?.paperTitle ?? ''
    this.publish()
    void (async () => {
      try {
        const text = await this.requestText(paperId, true, 1_200_000, (kernelState, languageName) => routedMessages(request, bookTitle, previous, kernelState, languageName), (partial) => this.applyRoutedPartial(partial, state), state.controller.signal)
        await this.finishRouted(text, state)
      } catch (error) {
        this.discardRoutedTarget(state, true)
        if (!isCancellation(error, state.controller.signal)) this.errorMessage = this.describe(error)
      } finally {
        this.pending.delete(token)
        if (request.kind === 'instruction') this.generatingInstruction = false
        this.publish()
      }
    })()
  }

  private applyRoutedPartial(text: string, state: RoutedGeneration): void {
    if (!state.kind) {
      const kind = artifactKind(text)
      if (!kind) return
      this.beginRouted(kind, state, artifactHeader(text))
    }
    // Scanning the whole answer on every chunk adds up for a long page.
    const now = Date.now()
    if (now - state.lastUpdate < 80) return
    state.lastUpdate = now
    if (state.kind === 'python' && state.codeCellId) {
      const code = partialPython(text)
      if (code === undefined) return
      this.mutateCell(state.paperId, state.codeCellId, (cell) => ({ ...cell, source: code }), false)
      this.bumpSource(state.codeCellId)
    } else if (state.kind === 'interactive' && state.artifactId) {
      this.updateBuild(state.artifactId, text)
    }
  }

  private beginRouted(kind: PracticeArtifactKind, state: RoutedGeneration, header: PracticeArtifactHeader): void {
    const { paperId, request } = state
    state.kind = kind
    const seed = seedOf(request)
    if (kind === 'python') {
      if (!this.editable(paperId)) return
      const markdownId = this.insertCell('markdown', seed ? passageMarkdown(seed, '') : instructionNote(request), paperId)
      const codeId = markdownId ? this.insertCell('code', '', paperId, markdownId) : undefined
      if (!markdownId || !codeId) return
      this.mutateCell(paperId, codeId, (cell) => {
        let updated = setCellFreddie(cell, 'origin', 'generated')
        if (seed) {
          updated = setCellFreddie(updated, 'citation', citationLink(seed))
          updated = setCellFreddie(updated, 'quote', seed.quote)
        }
        return updated
      })
      state.markdownCellId = markdownId
      state.codeCellId = codeId
      this.generating.add(codeId)
      this.generationControllers.set(codeId, state.controller)
      this.select({ kind: 'notebook' }, paperId)
      if (this.paperId === paperId) this.requestScroll(markdownId)
    } else {
      const now = isoSeconds()
      const artifact: InteractiveArtifact = {
        version: interactiveFormatVersion,
        id: randomUUID().toUpperCase(),
        title: header.title ?? '',
        summary: header.summary ?? '',
        createdAt: now,
        updatedAt: now,
        ...(seed ? { citation: citationLink(seed), quote: seed.quote } : {}),
        currentVersion: 0,
        versionCount: 0,
        revisions: []
      }
      state.artifactId = artifact.id
      state.previousSelection = this.selection(paperId)
      this.builds.set(artifact.id, { purpose: 'creating', title: artifact.title, summary: artifact.summary, lineCount: 0 })
      this.buildControllers.set(artifact.id, state.controller)
      // In the list right away, so the pane can show it being built; written to disk only with
      // its first version.
      this.store(artifact, paperId)
      this.select({ kind: 'interactive', id: artifact.id }, paperId)
    }
    this.publish()
  }

  private async finishRouted(text: string, state: RoutedGeneration): Promise<void> {
    const answer = parseArtifactAnswer(text)
    if (!answer) throw new Error(this.t('The model\'s answer contained neither an interactive page nor Python code.'))
    const { paperId } = state
    if (state.kind !== answer.kind) {
      // The answer turned out to be the other format after all.
      this.discardRoutedTarget(state, false)
      this.beginRouted(answer.kind, state, artifactHeader(text, true))
    }
    if (answer.kind === 'python') {
      const { codeCellId, markdownCellId } = state
      if (!codeCellId || !markdownCellId) throw new PracticeNotebookError('readOnly')
      this.finishPython(answer.code, state, codeCellId, markdownCellId)
      return
    }
    const page = answer.page
    if (!page.isComplete) throw new Error(this.incompletePageMessage())
    const artifactId = state.artifactId
    const placeholder = artifactId ? this.interactiveLists.get(paperId)?.find((item) => item.id === artifactId) : undefined
    if (!artifactId || !placeholder) throw new InteractiveArtifactError('notFound')
    const artifact: InteractiveArtifact = {
      ...placeholder,
      title: page.title || placeholder.title || this.t('Interactive Artifact'),
      summary: page.summary
    }
    const saved = await this.artifactStore.create(artifact, page.html, noteOf(state.request), paperId)
    this.htmlCache.set(artifactId, { version: saved.currentVersion, html: page.html })
    this.store(saved, paperId)
    this.endBuild(artifactId)
  }

  private finishPython(code: PracticeGeneratedCode, state: RoutedGeneration, codeCellId: string, markdownCellId: string): void {
    const { paperId, request } = state
    this.mutateCell(paperId, codeCellId, (cell) => ({ ...cell, source: code.code }))
    this.bumpSource(codeCellId)
    this.mutateCell(paperId, markdownCellId, (cell) => {
      const seed = seedOf(request)
      if (seed) return { ...cell, source: passageMarkdown(seed, code.explanation) }
      const note = instructionNote(request)
      return { ...cell, source: code.explanation ? `${note}\n\n${code.explanation}` : note }
    })
    this.bumpSource(markdownCellId)
    this.generating.delete(codeCellId)
    this.generationControllers.delete(codeCellId)
    if (this.paperId === paperId) this.requestScroll(codeCellId)
    this.publish()
  }

  /** Takes back what a routed request started: empty cells, or a page that never got its first version. */
  private discardRoutedTarget(state: RoutedGeneration, restoringSelection: boolean): void {
    const { paperId } = state
    if (state.kind === 'python' && state.codeCellId) {
      this.generating.delete(state.codeCellId)
      this.generationControllers.delete(state.codeCellId)
      this.removeIfEmpty(paperId, state.codeCellId, state.markdownCellId)
    } else if (state.kind === 'interactive' && state.artifactId) {
      const artifactId = state.artifactId
      this.endBuild(artifactId)
      const placeholder = this.interactiveLists.get(paperId)?.find((item) => item.id === artifactId)
      if (placeholder && !artifactHasVersion(placeholder)) {
        const wasSelected = sameSelection(this.selections.get(paperId) ?? { kind: 'notebook' }, { kind: 'interactive', id: artifactId })
        this.drop(artifactId, paperId)
        if (restoringSelection && wasSelected) this.select(state.previousSelection ?? { kind: 'notebook' }, paperId)
      }
    }
    state.kind = undefined
    state.codeCellId = undefined
    state.markdownCellId = undefined
    state.artifactId = undefined
  }

  // MARK: Preferences and runtimes

  get currentPreferences(): PracticePreferences {
    return this.preferences
  }

  async savePreferences(patch: Partial<PracticePreferences>): Promise<void> {
    const next: PracticePreferences = { ...this.preferences }
    for (const [key, value] of Object.entries(patch) as Array<[keyof PracticePreferences, unknown]>) {
      if (value === undefined) delete (next as unknown as Record<string, unknown>)[key]
      else (next as unknown as Record<string, unknown>)[key] = value
    }
    this.preferences = next
    await writeJSONFile(join(this.deps.root, 'preferences.json'), next)
    this.publish()
  }

  async saveRemoteToken(token: string): Promise<void> {
    await this.deps.secrets.setPracticeSecret(practiceSecretAccounts.remoteJupyterToken, token)
    this.publish()
  }

  async hasRemoteToken(): Promise<boolean> {
    return Boolean(await this.deps.secrets.practiceSecret(practiceSecretAccounts.remoteJupyterToken))
  }

  /** Lists the kernel specs of the remote server, as a connection test. */
  async testRemote(): Promise<{ ok: boolean; message: string }> {
    const t = this.t
    const text = this.preferences.remoteURL.trim()
    let url: URL
    try {
      url = new URL(text.endsWith('/') ? text : `${text}/`)
      if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error()
    } catch {
      return { ok: false, message: t('The Jupyter server address is not a valid http or https URL.') }
    }
    const endpoint = tokenEndpoint(await this.deps.secrets.practiceSecret(practiceSecretAccounts.remoteJupyterToken), url.toString())
    try {
      const response = await (this.deps.transport ?? defaultJupyterTransport).fetch(new URL('api/kernelspecs', endpoint.baseURL).toString(), {
        method: 'GET', headers: await endpoint.headers(), signal: AbortSignal.timeout(10_000)
      })
      if (response.status !== 200) return { ok: false, message: t('The Jupyter server answered with HTTP %lld.%@', response.status, '') }
      let kernels = ''
      try {
        const json = JSON.parse(await response.text()) as { kernelspecs?: Record<string, unknown> }
        kernels = Object.keys(json.kernelspecs ?? {}).sort().join(', ')
      } catch {
        // Connected all the same.
      }
      return { ok: true, message: t('Connected. Kernels: %@', kernels) }
    } catch (error) {
      return { ok: false, message: errorText(error) }
    }
  }

  async prepareEnvironment(): Promise<void> {
    await this.local.prepareEnvironment()
    this.environmentInstalled = await this.local.isEnvironmentInstalled()
    this.publish()
  }

  async removeEnvironment(): Promise<void> {
    await this.disconnect()
    await this.local.removeEnvironment()
    this.environmentInstalled = false
    this.publish()
  }

  async refreshEnvironmentStatus(): Promise<void> {
    this.environmentInstalled = await this.local.isEnvironmentInstalled()
    this.publish()
  }

  async colabInfo(): Promise<{ specs: Array<{ spec: string; name: string; eligible: boolean }>; tier?: string }> {
    const client = this.account.colabClient()
    const t = this.t
    const [specs, tier] = await Promise.all([client.listRuntimeSpecs(), client.subscriptionTier().catch(() => undefined)])
    return {
      specs: specs.map((option) => ({ spec: colabSpecStorage(option.spec), name: colabSpecName(option.spec, t('High RAM')), eligible: option.eligible })),
      ...(tier ? { tier } : {})
    }
  }

  /** Saves everything, keeps hand edits as versions, and stops kernels and the local server. */
  async shutdown(): Promise<void> {
    await this.saveDraftsBeforeQuitting()
    await this.saveAll()
    for (const controller of [...this.buildControllers.values(), ...this.generationControllers.values()]) controller.abort()
    for (const routed of this.pending.values()) routed.controller.abort()
    await Promise.race([this.disconnect(), new Promise((resolve) => setTimeout(resolve, 2000))])
    this.local.stop()
  }
}

/** The passage's `readpaper://` link, as the cell and page metadata store it. */
const citationLink = (seed: PracticeSelectionSeed): string => citationDestination(seed.citation)

export { citationLink as practiceCitationLink }
