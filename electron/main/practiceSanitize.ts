import type { ArtifactTheme } from '../../shared/artifactTheme'
import {
  defaultPracticePreferences,
  maxSavedStateBytes,
  maxScreenCharacters,
  parseColabSpec,
  type PracticeBook,
  type PracticeCellKind,
  type PracticePageEvent,
  type PracticePreferences,
  type PracticeScreenReport,
  type PracticeSelection,
  type PracticeSelectionSeed
} from '../../shared/practice'
import type { PaperCitation } from '../../shared/writing'

// Artifacts requests from a renderer, checked field by field before they reach the service:
// the renderer is never trusted with structure, sizes or identifiers.

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
export const isPracticeUUID = (value: unknown): value is string => typeof value === 'string' && uuidPattern.test(value)
const text = (value: unknown, limit: number): string | undefined => typeof value === 'string' && value.trim() ? value.slice(0, limit) : undefined
const pageIndex = (value: unknown): number | undefined => Number.isInteger(value) && (value as number) >= 0 ? value as number : undefined

export function requirePracticeUUID(value: unknown): string {
  if (!isPracticeUUID(value)) throw new Error('Invalid identifier')
  return value
}

/** A cell id: Freddie writes 8 hex digits; other tools write up to 64 of `[A-Za-z0-9_-]`. */
export function requireCellId(value: unknown): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(value)) throw new Error('Invalid cell')
  return value
}

export const sanitizeCellKind = (value: unknown): PracticeCellKind => value === 'markdown' || value === 'raw' ? value : 'code'

/** Cell sources are code and prose: generous, but bounded. */
export const sanitizeSource = (value: unknown): string => typeof value === 'string' ? value.slice(0, 1_000_000) : ''

export function sanitizeBook(value: unknown): PracticeBook | null {
  const item = value && typeof value === 'object' ? value as Record<string, unknown> : undefined
  if (!item || !isPracticeUUID(item.id)) return null
  return { id: item.id, title: text(item.title, 1000) ?? '' }
}

export function sanitizeSelection(value: unknown): PracticeSelection {
  const item = value && typeof value === 'object' ? value as Record<string, unknown> : {}
  return item.kind === 'interactive' && isPracticeUUID(item.id) ? { kind: 'interactive', id: item.id } : { kind: 'notebook' }
}

function citation(value: unknown, paperId: string): PaperCitation | undefined {
  const item = value && typeof value === 'object' ? value as Record<string, unknown> : undefined
  if (!item || !isPracticeUUID(item.paperId) || item.paperId.toLowerCase() !== paperId.toLowerCase()) return undefined
  return {
    paperId: item.paperId,
    ...(isPracticeUUID(item.attachmentId) ? { attachmentId: item.attachmentId } : {}),
    ...(pageIndex(item.pageIndex) !== undefined ? { pageIndex: pageIndex(item.pageIndex) } : {}),
    ...(text(item.htmlSelector, 2000) ? { htmlSelector: text(item.htmlSelector, 2000)!.trim() } : {}),
    ...(text(item.quotePrefix, 200) ? { quotePrefix: text(item.quotePrefix, 200) } : {})
  }
}

export function sanitizeSeed(value: unknown): PracticeSelectionSeed | undefined {
  const item = value && typeof value === 'object' ? value as Record<string, unknown> : {}
  if (!isPracticeUUID(item.paperId)) return undefined
  const quote = text(item.quote, 8000)
  const cited = citation(item.citation, item.paperId)
  if (!quote || !cited) return undefined
  const localContext = text(item.localContext, 8000)
  return {
    paperId: item.paperId,
    paperTitle: text(item.paperTitle, 1000) ?? '',
    quote,
    ...(localContext ? { localContext } : {}),
    citation: cited,
    isExercise: item.isExercise === true,
    citationLabel: text(item.citationLabel, 400) ?? ''
  }
}

export function sanitizeScreenReport(value: unknown): PracticeScreenReport | null {
  const item = value && typeof value === 'object' ? value as Record<string, unknown> : undefined
  const body = text(item?.text, maxScreenCharacters)
  if (!item || !body || !isPracticeUUID(item.paperId)) return null
  const page = Number.isInteger(item.pageNumber) && (item.pageNumber as number) > 0 ? item.pageNumber as number : undefined
  return { paperId: item.paperId, ...(page !== undefined ? { pageNumber: page } : {}), text: body.trim() }
}

export function sanitizeTheme(value: unknown): ArtifactTheme {
  const item = value && typeof value === 'object' ? value as Record<string, unknown> : {}
  return {
    tone: item.tone === 'dark' || item.tone === 'paper' ? item.tone : 'light',
    accent: typeof item.accent === 'string' && /^#[0-9a-f]{6}$/i.test(item.accent) ? item.accent : '#007aff',
    reducesMotion: item.reducesMotion === true
  }
}

/** What an interactive page's sandbox sent, relayed by its renderer. Saved state is still
 * checked against the limit in the service. */
export function sanitizePageEvent(value: unknown): PracticePageEvent | undefined {
  const item = value && typeof value === 'object' ? value as Record<string, unknown> : {}
  const number = (raw: unknown): number | undefined => Number.isInteger(raw) && (raw as number) > 0 ? raw as number : undefined
  if (item.type === 'willLoad') return { type: 'willLoad' }
  if (item.type === 'saveState' && typeof item.json === 'string') {
    // Over the limit is reported as such, not parsed.
    if (item.json.length > maxSavedStateBytes * 4) return { type: 'stateTooLarge', bytes: item.json.length }
    return { type: 'saveState', json: item.json }
  }
  if (item.type === 'stateTooLarge') return { type: 'stateTooLarge', bytes: number(item.bytes) ?? maxSavedStateBytes + 1 }
  if (item.type === 'error') {
    return {
      type: 'error',
      message: text(item.message, 1000) ?? 'Script error',
      ...(number(item.line) ? { line: number(item.line) } : {}),
      ...(number(item.column) ? { column: number(item.column) } : {}),
      ...(text(item.stack, 2000) ? { stack: text(item.stack, 2000) } : {})
    }
  }
  if (item.type === 'blocked') {
    const directive = text(item.directive, 100)
    return { type: 'blocked', uri: text(item.uri, 500) ?? '', ...(directive ? { directive } : {}) }
  }
  return undefined
}

/** A preferences patch: only known keys, each of the right type. */
export function sanitizePreferences(value: unknown): Partial<PracticePreferences> {
  const item = value && typeof value === 'object' ? value as Record<string, unknown> : {}
  const result: Partial<PracticePreferences> = {}
  if (item.runtime === 'local' || item.runtime === 'remote' || item.runtime === 'colab') result.runtime = item.runtime
  if (typeof item.remoteURL === 'string') result.remoteURL = item.remoteURL.trim().slice(0, 2000)
  if (typeof item.extraPackages === 'string') result.extraPackages = item.extraPackages.slice(0, 2000)
  if (typeof item.colabClientId === 'string') result.colabClientId = item.colabClientId.trim().slice(0, 500)
  if (typeof item.colabQuotaProject === 'string') result.colabQuotaProject = item.colabQuotaProject.trim().slice(0, 200)
  if (typeof item.colabSpec === 'string' && parseColabSpec(item.colabSpec)) result.colabSpec = item.colabSpec
  if ('modelId' in item) result.modelId = isPracticeUUID(item.modelId) ? item.modelId : undefined
  return result
}

export const practicePreferenceKeys = Object.keys(defaultPracticePreferences())
