import { parseCitation, type PaperCitation } from './writing'

// Artifacts: a port of native Freddie's practice notebook (`PracticeNotebook.swift`) and
// interactive HTML artifacts (`InteractiveArtifact.swift`). One Python notebook per book,
// stored as a standard nbformat 4.5 `practice.ipynb`, and any number of interactive pages
// beside it under `Artifacts/{paper}/interactive/{artifact}/`, in native's formats.

/** Any JSON value. Notebook files keep fields Freddie does not use, so saving does not drop them. */
export type PracticeJSON = null | boolean | number | string | PracticeJSON[] | { [key: string]: PracticeJSON }
export type PracticeJSONObject = { [key: string]: PracticeJSON }

export const isJSONObject = (value: unknown): value is PracticeJSONObject =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const stringValue = (value: PracticeJSON | undefined): string | undefined => typeof value === 'string' ? value : undefined
const intValue = (value: PracticeJSON | undefined): number | undefined => typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value) : undefined

/** Text that nbformat may store as one string or as a list of lines. */
export function multilineText(value: PracticeJSON | undefined): string | undefined {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) return value.every((line) => typeof line === 'string') ? (value as string[]).join('') : undefined
  return undefined
}

/** Splits text the way nbformat stores it: every line keeps its newline but the last. */
export function splitLines(text: string): string[] {
  if (!text) return []
  const lines: string[] = []
  let start = 0
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] === '\n') {
      lines.push(text.slice(start, index + 1))
      start = index + 1
    }
  }
  if (start < text.length) lines.push(text.slice(start))
  return lines
}

/** Removes terminal color codes from IPython tracebacks. */
export function stripANSI(text: string): string {
  return text.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '')
}

/** Progress bars rewrite their line with `\r`; keep only the last version of each line. */
export function applyingCarriageReturns(text: string): string {
  if (!text.includes('\r')) return text
  return text.replace(/\r\n/g, '\n').split('\n')
    .map((line) => line.split('\r').filter(Boolean).at(-1) ?? '')
    .join('\n')
}

// MARK: Outputs and cells

/** One output of a code cell, in nbformat 4 terms. Jupyter's IOPub messages carry the same fields. */
export type PracticeOutput =
  | { id: string; kind: 'stream'; name: string; text: string }
  /** `display_data`, or `execute_result` when it has an execution count. */
  | { id: string; kind: 'display'; data: PracticeJSONObject; metadata: PracticeJSONObject; executionCount?: number; displayId?: string }
  | { id: string; kind: 'error'; name: string; value: string; traceback: string[] }

let outputCounter = 0
export const makeOutputId = (): string => `o${Date.now().toString(36)}${(outputCounter++).toString(36)}`

export function isErrorOutput(output: PracticeOutput): output is Extract<PracticeOutput, { kind: 'error' }> {
  return output.kind === 'error'
}

/** Plain text of an output, for the model and for copying. */
export function outputPlainText(output: PracticeOutput): string {
  switch (output.kind) {
    case 'stream': return output.text
    case 'display': {
      const text = multilineText(output.data['text/plain'])
      if (text !== undefined) return text
      if (output.data['image/png'] !== undefined || output.data['image/jpeg'] !== undefined) return '[image]'
      return multilineText(output.data['text/markdown']) ?? ''
    }
    case 'error': {
      const stripped = output.traceback.map(stripANSI).join('\n')
      return stripped || `${output.name}: ${output.value}`
    }
  }
}

export function outputFromJSON(json: PracticeJSON): PracticeOutput | undefined {
  if (!isJSONObject(json)) return undefined
  const type = stringValue(json.output_type)
  switch (type) {
    case 'stream':
      return { id: makeOutputId(), kind: 'stream', name: stringValue(json.name) ?? 'stdout', text: multilineText(json.text) ?? '' }
    case 'display_data':
    case 'execute_result':
      return {
        id: makeOutputId(),
        kind: 'display',
        data: isJSONObject(json.data) ? json.data : {},
        metadata: isJSONObject(json.metadata) ? json.metadata : {},
        ...(type === 'execute_result' ? { executionCount: intValue(json.execution_count) ?? 0 } : {})
      }
    case 'error':
      return {
        id: makeOutputId(),
        kind: 'error',
        name: stringValue(json.ename) ?? 'Error',
        value: stringValue(json.evalue) ?? '',
        traceback: Array.isArray(json.traceback) ? json.traceback.filter((line): line is string => typeof line === 'string') : []
      }
    default:
      return undefined
  }
}

/** nbformat stores text MIME values as line lists; base64 images and JSON stay as they are. */
const storedMIMEValue = (value: PracticeJSON): PracticeJSON => typeof value === 'string' && value.includes('\n') ? splitLines(value) : value

export function outputToJSON(output: PracticeOutput): PracticeJSON {
  switch (output.kind) {
    case 'stream':
      return { output_type: 'stream', name: output.name, text: splitLines(output.text) }
    case 'display': {
      const data: PracticeJSONObject = {}
      for (const [key, value] of Object.entries(output.data)) data[key] = storedMIMEValue(value)
      const object: PracticeJSONObject = {
        output_type: output.executionCount === undefined ? 'display_data' : 'execute_result',
        data,
        metadata: output.metadata
      }
      if (output.executionCount !== undefined) object.execution_count = output.executionCount
      return object
    }
    case 'error':
      return { output_type: 'error', ename: output.name, evalue: output.value, traceback: output.traceback }
  }
}

/** How a cell came to be, kept in its `metadata.freddie`. */
export type PracticeCellOrigin = 'written' | 'generated' | 'exercise'
export type PracticeCellKind = 'code' | 'markdown' | 'raw'

export interface PracticeCell {
  id: string
  kind: PracticeCellKind
  source: string
  outputs: PracticeOutput[]
  executionCount: number | null
  /** Everything in the cell's metadata, including fields of other tools. */
  metadata: PracticeJSONObject
}

/** nbformat 4.5 cell ids: 1–64 characters of letters, digits, `-` and `_`. */
export function makeCellId(): string {
  return crypto.randomUUID().replace(/-/g, '').slice(0, 12)
}

export function makeCell(kind: PracticeCellKind, source = ''): PracticeCell {
  return { id: makeCellId(), kind, source, outputs: [], executionCount: null, metadata: {} }
}

const freddieMetadata = (cell: PracticeCell): PracticeJSONObject => isJSONObject(cell.metadata.freddie) ? cell.metadata.freddie : {}

export function setCellFreddie(cell: PracticeCell, key: string, value: PracticeJSON | undefined): PracticeCell {
  const freddie = { ...freddieMetadata(cell) }
  if (value === undefined) delete freddie[key]
  else freddie[key] = value
  const metadata = { ...cell.metadata }
  if (Object.keys(freddie).length) metadata.freddie = freddie
  else delete metadata.freddie
  return { ...cell, metadata }
}

/** The passage the cell was written for, from its `readpaper://` link. */
export function cellCitation(cell: PracticeCell): PaperCitation | undefined {
  const link = stringValue(freddieMetadata(cell).citation)
  return link ? parseCitation(link, stringValue(freddieMetadata(cell).quote)) : undefined
}

export const cellQuote = (cell: PracticeCell): string | undefined => stringValue(freddieMetadata(cell).quote)
export const cellSolution = (cell: PracticeCell): string | undefined => stringValue(freddieMetadata(cell).solution)
export function cellOrigin(cell: PracticeCell): PracticeCellOrigin {
  const value = stringValue(freddieMetadata(cell).origin)
  return value === 'generated' || value === 'exercise' ? value : 'written'
}
export const cellHasError = (cell: PracticeCell): boolean => cell.outputs.some(isErrorOutput)

function cellFromJSON(json: PracticeJSON): PracticeCell | undefined {
  if (!isJSONObject(json)) return undefined
  const kind = stringValue(json.cell_type)
  if (kind !== 'code' && kind !== 'markdown' && kind !== 'raw') return undefined
  return {
    id: stringValue(json.id) ?? makeCellId(),
    kind,
    source: multilineText(json.source) ?? '',
    metadata: isJSONObject(json.metadata) ? json.metadata : {},
    outputs: Array.isArray(json.outputs) ? json.outputs.map(outputFromJSON).filter((output): output is PracticeOutput => Boolean(output)) : [],
    executionCount: intValue(json.execution_count) ?? null
  }
}

function cellToJSON(cell: PracticeCell): PracticeJSON {
  const object: PracticeJSONObject = {
    cell_type: cell.kind,
    id: cell.id,
    metadata: cell.metadata,
    source: splitLines(cell.source)
  }
  if (cell.kind === 'code') {
    object.outputs = cell.outputs.map(outputToJSON)
    object.execution_count = cell.executionCount
  }
  return object
}

// MARK: Notebook

/** Freddie's own notebook metadata version (`metadata.freddie.version`). */
export const practiceNotebookVersion = 1

export interface PracticeNotebook {
  cells: PracticeCell[]
  metadata: PracticeJSONObject
  nbformatMinor: number
  /** Top-level fields this version does not use. */
  extraFields: PracticeJSONObject
}

export class PracticeNotebookError extends Error {
  constructor(readonly code: 'notANotebook' | 'unsupportedFormat' | 'readOnly') {
    super(code)
  }
}

export function newNotebook(paperId: string, paperTitle: string): PracticeNotebook {
  return {
    cells: [],
    nbformatMinor: 5,
    extraFields: {},
    metadata: {
      kernelspec: { name: 'python3', display_name: 'Python 3', language: 'python' },
      language_info: { name: 'python' },
      freddie: { version: practiceNotebookVersion, paperID: paperId, paperTitle }
    }
  }
}

export function notebookVersion(notebook: PracticeNotebook): number {
  return isJSONObject(notebook.metadata.freddie) ? intValue(notebook.metadata.freddie.version) ?? practiceNotebookVersion : practiceNotebookVersion
}

/** A newer Freddie wrote this file: show it, but do not save over it. */
export const isNotebookReadOnly = (notebook: PracticeNotebook): boolean => notebookVersion(notebook) > practiceNotebookVersion

export function notebookPaperTitle(notebook: PracticeNotebook): string | undefined {
  return isJSONObject(notebook.metadata.freddie) ? stringValue(notebook.metadata.freddie.paperTitle) : undefined
}

export function withNotebookPaperTitle(notebook: PracticeNotebook, title: string): PracticeNotebook {
  const freddie = isJSONObject(notebook.metadata.freddie) ? { ...notebook.metadata.freddie } : {}
  freddie.paperTitle = title
  return { ...notebook, metadata: { ...notebook.metadata, freddie } }
}

export function parseNotebook(text: string): PracticeNotebook {
  let json: unknown
  try {
    json = JSON.parse(text)
  } catch {
    throw new PracticeNotebookError('notANotebook')
  }
  if (!isJSONObject(json)) throw new PracticeNotebookError('notANotebook')
  if (intValue(json.nbformat) !== 4) throw new PracticeNotebookError('unsupportedFormat')
  const extraFields: PracticeJSONObject = { ...json }
  for (const key of ['nbformat', 'nbformat_minor', 'metadata', 'cells']) delete extraFields[key]
  return {
    nbformatMinor: intValue(json.nbformat_minor) ?? 5,
    metadata: isJSONObject(json.metadata) ? json.metadata : {},
    cells: Array.isArray(json.cells) ? json.cells.map(cellFromJSON).filter((cell): cell is PracticeCell => Boolean(cell)) : [],
    extraFields
  }
}

function sortedJSON(value: PracticeJSON): PracticeJSON {
  if (Array.isArray(value)) return value.map(sortedJSON)
  if (isJSONObject(value)) {
    const sorted: PracticeJSONObject = {}
    for (const key of Object.keys(value).sort()) sorted[key] = sortedJSON(value[key])
    return sorted
  }
  return value
}

/** The notebook as Jupyter writes it: sorted keys, one-space indent, a final newline. */
export function encodeNotebook(notebook: PracticeNotebook): string {
  const object: PracticeJSONObject = {
    ...notebook.extraFields,
    nbformat: 4,
    // Cell ids need nbformat 4.5.
    nbformat_minor: Math.max(notebook.nbformatMinor, 5),
    metadata: notebook.metadata,
    cells: notebook.cells.map(cellToJSON)
  }
  return `${JSON.stringify(sortedJSON(object), null, 1)}\n`
}

// MARK: Interactive artifacts

export type InteractiveRevisionOrigin = 'generated' | 'revised' | 'fixed' | 'edited'

/** One saved version. Versions are only ever added: going back moves `currentVersion`. */
export interface InteractiveRevision {
  version: number
  createdAt: string
  origin: InteractiveRevisionOrigin
  /** The reader's request, for generated and revised versions. */
  note?: string
  /** The model's one-line account of what this version changed. */
  summary?: string
}

/** `meta.json` of an interactive page, field for field as native writes it. */
export interface InteractiveArtifact {
  /** The format version; a newer Freddie's artifact is shown but never written. */
  version: number
  id: string
  title: string
  summary: string
  createdAt: string
  updatedAt: string
  /** The passage the page was made for, as a `readpaper://` link. */
  citation?: string
  quote?: string
  /** The version `index.html` holds; 0 while the first version is still being written. */
  currentVersion: number
  versionCount: number
  revisions: InteractiveRevision[]
  savedState?: PracticeJSON
}

export const interactiveFormatVersion = 1
/** The most `freddie.saveState` may store, as UTF-8 JSON. */
export const maxSavedStateBytes = 64 * 1024

export const isArtifactReadOnly = (artifact: InteractiveArtifact): boolean => artifact.version > interactiveFormatVersion
export const artifactHasVersion = (artifact: InteractiveArtifact): boolean => artifact.currentVersion > 0
export const artifactCitation = (artifact: InteractiveArtifact): PaperCitation | undefined =>
  artifact.citation ? parseCitation(artifact.citation, artifact.quote) : undefined
export const artifactPageNumber = (artifact: InteractiveArtifact): number | undefined => {
  const page = artifactCitation(artifact)?.pageIndex
  return page === undefined ? undefined : page + 1
}

/** Dates as Swift's `.iso8601` strategy writes them: whole seconds, `Z`. */
export const isoSeconds = (date = new Date()): string => date.toISOString().replace(/\.\d{3}Z$/, 'Z')

const origins: InteractiveRevisionOrigin[] = ['generated', 'revised', 'fixed', 'edited']

/** Reads `meta.json` leniently, so a newer file still shows what it can; undefined without an id. */
export function artifactFromJSON(json: unknown): InteractiveArtifact | undefined {
  if (!isJSONObject(json) || typeof json.id !== 'string' || !/^[0-9a-f-]{36}$/i.test(json.id)) return undefined
  const currentVersion = intValue(json.currentVersion) ?? 1
  const createdAt = stringValue(json.createdAt) ?? '1970-01-01T00:00:00Z'
  return {
    version: intValue(json.version) ?? interactiveFormatVersion,
    id: json.id,
    title: stringValue(json.title) ?? '',
    summary: stringValue(json.summary) ?? '',
    createdAt,
    updatedAt: stringValue(json.updatedAt) ?? createdAt,
    ...(stringValue(json.citation) ? { citation: stringValue(json.citation) } : {}),
    ...(stringValue(json.quote) ? { quote: stringValue(json.quote) } : {}),
    currentVersion,
    versionCount: intValue(json.versionCount) ?? currentVersion,
    revisions: Array.isArray(json.revisions) ? json.revisions.flatMap((item) => {
      if (!isJSONObject(item) || intValue(item.version) === undefined) return []
      const origin = stringValue(item.origin) as InteractiveRevisionOrigin | undefined
      return [{
        version: intValue(item.version)!,
        createdAt: stringValue(item.createdAt) ?? createdAt,
        // A newer Freddie may add origins; they read as generated.
        origin: origin && origins.includes(origin) ? origin : 'generated',
        ...(stringValue(item.note) ? { note: stringValue(item.note) } : {}),
        ...(stringValue(item.summary) ? { summary: stringValue(item.summary) } : {})
      }]
    }) : [],
    ...(json.savedState !== undefined && json.savedState !== null ? { savedState: json.savedState } : {})
  }
}

/** `meta.json` with sorted keys and a final newline, as native's encoder writes it. */
export function encodeArtifact(artifact: InteractiveArtifact): string {
  const object: PracticeJSONObject = {
    version: artifact.version,
    id: artifact.id,
    title: artifact.title,
    summary: artifact.summary,
    createdAt: artifact.createdAt,
    updatedAt: artifact.updatedAt,
    currentVersion: artifact.currentVersion,
    versionCount: artifact.versionCount,
    revisions: artifact.revisions.map((revision) => {
      const item: PracticeJSONObject = { version: revision.version, createdAt: revision.createdAt, origin: revision.origin }
      if (revision.note) item.note = revision.note
      if (revision.summary) item.summary = revision.summary
      return item
    })
  }
  if (artifact.citation) object.citation = artifact.citation
  if (artifact.quote) object.quote = artifact.quote
  if (artifact.savedState !== undefined && artifact.savedState !== null) object.savedState = artifact.savedState
  return `${JSON.stringify(sortedJSON(object), null, 2)}\n`
}

// MARK: State shared with the renderers

export type PracticeSelection = { kind: 'notebook' } | { kind: 'interactive'; id: string }
export const sameSelection = (a: PracticeSelection, b: PracticeSelection): boolean =>
  a.kind === b.kind && (a.kind === 'notebook' || a.id === (b as { id: string }).id)

export type PracticeRuntimeKind = 'local' | 'remote' | 'colab'
export const practiceRuntimeKinds: readonly PracticeRuntimeKind[] = ['local', 'remote', 'colab']

export type PracticeConnection =
  | { state: 'disconnected' }
  | { state: 'connecting'; message: string }
  | { state: 'connected' }
  | { state: 'failed'; message: string }

export type PracticeLocalServerState =
  | { state: 'stopped' }
  | { state: 'preparing'; message: string }
  | { state: 'running' }
  | { state: 'failed'; message: string }

/** Artifacts preferences. Kept in `Artifacts/preferences.json`, not library.json, as native
 * keeps them in UserDefaults, so older builds keep opening the library. Secrets are elsewhere. */
export interface PracticePreferences {
  runtime: PracticeRuntimeKind
  remoteURL: string
  /** Extra pip packages for the local environment, separated by spaces or commas. */
  extraPackages: string
  colabClientId: string
  colabQuotaProject: string
  /** `variant|accelerator|shape`, as native stores `ColabRuntimeSpec`. */
  colabSpec: string
  colabRuntimeName?: string
  colabAccountEmail?: string
  /** The model that writes artifacts; falls back to the research agent's. */
  modelId?: string
}

export const defaultPracticePreferences = (): PracticePreferences => ({
  runtime: 'local',
  remoteURL: '',
  extraPackages: '',
  colabClientId: '',
  colabQuotaProject: '',
  colabSpec: 'VARIANT_CPU|NONE|SHAPE_STANDARD'
})

/** Package specifiers only: anything starting with `-` would be an installer option. */
export function extraPackageList(text: string): string[] {
  return text.split(/[\s,]+/).filter((item) => item && !item.startsWith('-'))
}

/** The Python version of the local environment. */
export const practicePythonVersionLabel = '3.12'

export interface ColabRuntimeSpec { variant: string; accelerator: string; shape: string }
export const colabCPU: ColabRuntimeSpec = { variant: 'VARIANT_CPU', accelerator: 'NONE', shape: 'SHAPE_STANDARD' }
export const colabSpecStorage = (spec: ColabRuntimeSpec): string => [spec.variant, spec.accelerator, spec.shape].join('|')
export function parseColabSpec(value: string | undefined): ColabRuntimeSpec | undefined {
  const parts = (value ?? '').split('|')
  if (parts.length !== 3 || !parts[0].startsWith('VARIANT_')) return undefined
  return { variant: parts[0], accelerator: parts[1], shape: parts[2] }
}
/** "CPU", "T4 GPU", "v5e-1 TPU · High RAM". */
export function colabSpecName(spec: ColabRuntimeSpec, highRAM = 'High RAM'): string {
  const kind = spec.variant === 'VARIANT_GPU' ? (spec.accelerator === 'NONE' ? 'GPU' : `${spec.accelerator} GPU`)
    : spec.variant === 'VARIANT_TPU' ? (spec.accelerator === 'NONE' ? 'TPU' : `${spec.accelerator} TPU`)
      : 'CPU'
  return spec.shape === 'SHAPE_HIGHMEM' ? `${kind} · ${highRAM}` : kind
}

export interface PracticeAccountState {
  signedIn: boolean
  email?: string
  signInState: 'idle' | 'waitingForBrowser' | 'finishing'
  lastError?: string
  hasClientSecret: boolean
}

/** A page the model is writing: a new artifact's first version, a revision or a fix. */
export interface PracticeBuild {
  purpose: 'creating' | 'revising' | 'fixing'
  title: string
  summary: string
  lineCount: number
}

/** An error a page raised while it ran, or a load the sandbox blocked. */
export interface PracticeRuntimeError {
  kind: 'script' | 'blocked' | 'stateTooLarge'
  message: string
  line?: number
  column?: number
  stack?: string
  /** For `stateTooLarge`. */
  bytes?: number
  /** How many times the same error came in. */
  count: number
}

/** The same error for the model, in English like the rest of the prompt. */
export function runtimeErrorPromptDescription(error: PracticeRuntimeError): string {
  let text: string
  if (error.kind === 'blocked') text = `The sandbox blocked a load (there is no network): ${error.message}`
  else if (error.kind === 'stateTooLarge') text = `freddie.saveState was called with ${Math.ceil((error.bytes ?? 0) / 1024)} KB of state; at most 64 KB is kept`
  else text = error.line && error.line > 0 ? `${error.message} (line ${error.line})` : error.message
  return error.count > 1 ? `${text} (×${error.count})` : text
}

export interface PracticeFixProposal { explanation: string; code: string }
export interface PracticeBook { id: string; title: string }

export interface PracticeState {
  /** The book whose artifacts are loaded and shown. */
  paperId?: string
  /** The book open in the main window, which the Artifacts window follows. */
  followedBook?: PracticeBook
  notebook?: PracticeNotebook
  notebookReadOnly: boolean
  loadError?: string
  errorMessage?: string
  connection: PracticeConnection
  connectedRuntime?: PracticeRuntimeKind
  /** The runtime the kernels run on, such as "Colab · T4 GPU". */
  runtimeDescription?: string
  runningCellId?: string
  queuedCellIds: string[]
  generatingCellIds: string[]
  fixingCellIds: string[]
  proposals: Record<string, PracticeFixProposal>
  /** A cell the pane scrolls to, with a token so repeats are noticed. */
  scrollRequest?: { cellId: string; token: number }
  generatingInstruction: boolean
  interactive: InteractiveArtifact[]
  selection: PracticeSelection
  builds: Record<string, PracticeBuild>
  /** Routed requests whose format the model has not named yet, for this book. */
  pendingIds: string[]
  runtimeErrors: Record<string, PracticeRuntimeError[]>
  reloadTokens: Record<string, number>
  /** Artifacts with a hand edit not saved as a version. */
  draftIds: string[]
  /** Bumped when Freddie (not the reader's typing) rewrites a cell, so its editor reloads. */
  sourceRevisions: Record<string, number>
  /** The main window's screen, for the composer's screen pill; its text stays in the main process. */
  screen?: { paperId: string; pageNumber?: number }
  localServer: PracticeLocalServerState
  localEnvironmentInstalled: boolean
  account: PracticeAccountState
  preferences: PracticePreferences
  windowOpen: boolean
}

/** A message from an interactive page's sandbox, relayed by the renderer that shows it. */
export type PracticePageEvent =
  /** The canvas starts loading the page: errors of its last run no longer apply. */
  | { type: 'willLoad' }
  | { type: 'saveState'; json: string }
  | { type: 'stateTooLarge'; bytes: number }
  | { type: 'error'; message: string; line?: number; column?: number; stack?: string }
  | { type: 'blocked'; uri: string; directive?: string }

/** The passage a routed or exercise request was made for. */
export interface PracticeSelectionSeed {
  paperId: string
  paperTitle: string
  quote: string
  localContext?: string
  citation: PaperCitation
  /** Exercise mode: leave the key lines for the reader and add tests. */
  isExercise: boolean
  /** The citation's link text, e.g. "Goodfellow et al., 2016, p. 12". */
  citationLabel: string
}

/** The original-side text on the reader's screen, sent with a typed request. */
export interface PracticeScreenContext {
  /** One-based; absent for HTML. */
  pageNumber?: number
  text: string
}
export const maxScreenCharacters = 4000
/** What the main window reports of its reader's screen (original side only). */
export interface PracticeScreenReport { paperId: string; pageNumber?: number; text: string }
export function screenContext(text: string, pageNumber?: number): PracticeScreenContext {
  return { ...(pageNumber !== undefined ? { pageNumber } : {}), text: text.trim().slice(0, maxScreenCharacters) }
}

// MARK: Display helpers

export type PracticeDiffLine =
  | { kind: 'context'; text: string }
  | { kind: 'added'; text: string }
  | { kind: 'removed'; text: string }
  | { kind: 'skipped'; count: number }

/** A line diff between a cell and a proposed fix, trimmed to the changes and `context` lines around them. */
export function lineDiff(oldText: string, newText: string, context = 1): PracticeDiffLine[] {
  const a = oldText.split('\n')
  const b = newText.split('\n')
  // Longest common subsequence over lines; cells are short.
  const lcs: number[][] = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0))
  for (let i = a.length - 1; i >= 0; i -= 1) {
    for (let j = b.length - 1; j >= 0; j -= 1) lcs[i][j] = a[i] === b[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1])
  }
  const all: Exclude<PracticeDiffLine, { kind: 'skipped' }>[] = []
  let i = 0
  let j = 0
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      all.push({ kind: 'context', text: b[j] })
      i += 1
      j += 1
    } else if (i < a.length && (j >= b.length || lcs[i + 1][j] >= lcs[i][j + 1])) {
      all.push({ kind: 'removed', text: a[i] })
      i += 1
    } else {
      all.push({ kind: 'added', text: b[j] })
      j += 1
    }
  }
  if (all.every((line) => line.kind === 'context')) return []
  const keep = new Set<number>()
  all.forEach((line, index) => {
    if (line.kind === 'context') return
    for (let near = Math.max(0, index - context); near <= Math.min(all.length - 1, index + context); near += 1) keep.add(near)
  })
  const result: PracticeDiffLine[] = []
  let skipped = 0
  all.forEach((line, index) => {
    if (keep.has(index)) {
      if (skipped) result.push({ kind: 'skipped', count: skipped })
      skipped = 0
      result.push(line)
    } else {
      skipped += 1
    }
  })
  if (skipped) result.push({ kind: 'skipped', count: skipped })
  return result
}

/** A passage cell as Freddie writes it: a block quote, its citation line, then the model's note. */
export interface PracticePassageMarkdown { quote: string; label: string; citation: PaperCitation; note: string }

const unescapeMarkdown = (text: string): string => text.replace(/\\([\\`*_{}[\]()#+\-.!>|<~])/g, '$1')

export function parsePassageMarkdown(markdown: string): PracticePassageMarkdown | undefined {
  const lines = markdown.split('\n')
  const quoteLines: string[] = []
  let citationLine: string | undefined
  let index = 0
  while (index < lines.length && lines[index].startsWith('>')) {
    const body = lines[index].slice(1).trim()
    index += 1
    if (body.startsWith('— [') || body.startsWith('-- [')) {
      citationLine = body
      break
    }
    if (body) quoteLines.push(body)
  }
  if (!citationLine || !quoteLines.length) return undefined
  const match = /\[(.+)\]\((readpaper:\/\/[^ )]+)(?: "(.*)")?\)/.exec(citationLine)
  if (!match) return undefined
  const citation = parseCitation(match[2], match[3])
  if (!citation) return undefined
  return {
    quote: unescapeMarkdown(quoteLines.join(' ')),
    label: unescapeMarkdown(match[1]),
    citation,
    note: lines.slice(index).join('\n').trim()
  }
}
