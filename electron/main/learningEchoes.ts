import type { LearningConcept, LearningEcho, LearningEvent, LearningQuery } from '../../shared/learning'
import { conceptsMentionedIn, normalizedName } from './learningRecords'
import type { SentenceSimilarity } from './sentenceSimilarity'
import { cjkStopWords, commonResearchWords, stopWords } from './learningTerms'

const cjk = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u
const segmenter = new Intl.Segmenter(undefined, { granularity: 'word' })
export const compact = (text: string): string => text.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '')

function stem(word: string): string {
  if (word.length <= 4 || /[^a-z]/.test(word)) return word
  if (word.endsWith('ies')) return word.slice(0, -3) + 'y'
  if (word.length > 5 && word.endsWith('ing')) return word.slice(0, -3)
  if (/(?:ed|sses|xes|ches|shes)$/.test(word)) return word.slice(0, -2)
  return /[^sui]s$/.test(word) ? word.slice(0, -1) : word
}

export function echoTerms(text: string): Map<string, string> {
  const terms = new Map<string, string>()
  let previous: { key: string; display: string } | undefined
  const normalized = text.normalize('NFKD').replace(/\p{M}/gu, '')
  for (const match of normalized.matchAll(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+|[\p{L}\p{N}]+|[^\p{L}\p{N}\s\-‐]+/gu)) {
    const word = match[0]
    if (cjk.test(word)) {
      previous = undefined
      for (const { segment, isWordLike } of segmenter.segment(word)) {
        if (isWordLike && Array.from(segment).length >= 2 && !cjkStopWords.has(segment)) terms.set(segment, segment)
      }
      continue
    }
    const lower = word.toLowerCase()
    const acronym = word.length >= 2 && /^[A-Z\d]+$/.test(word)
    if ((!acronym && word.length < 3) || !/\p{L}/u.test(word) || stopWords.has(lower)) {
      previous = undefined
      continue
    }
    const key = stem(lower), display = acronym ? word : lower
    if (!terms.has(key)) terms.set(key, display)
    if (previous && previous.key !== key && !terms.has(`${previous.key} ${key}`)) terms.set(`${previous.key} ${key}`, `${previous.display} ${display}`)
    previous = { key, display }
  }
  return terms
}

/** A screen, a paragraph being written, or (for the research agent) a free-text question. */
export type EchoMatchQuery = LearningQuery | { text: string; limit: number }

const priorities = { highlight: 0, translation: 1, explanation: 2, citation: 3, question: 4, note: 5 }
export const echoThreshold = 0.4
const conceptScore = 0.6
const fullStrengthWeight = 3
export const echoLimit = 5

/** A past action prepared for matching: its terms, each part's own words, and the quote
 * without spacing or case, to tell whether it is on screen. */
interface EchoEntry { event: LearningEvent; terms: Map<string, string>; parts: string[][]; quote: string }

export class LearningEchoIndex {
  private readonly entries: EchoEntry[]
  private readonly frequency = new Map<string, number>()

  /** `events` are the latest revisions; `conceptsBySubject` maps a subject to the concepts
   * its events are evidence of. */
  constructor(events: LearningEvent[], private readonly concepts: LearningConcept[] = [],
    private readonly conceptsBySubject: ReadonlyMap<string, ReadonlySet<string>> = new Map()) {
    this.entries = events.flatMap((event) => {
      const parts = [event.quote, event.text].filter((value): value is string => Boolean(value)).map(echoTerms)
      const terms = new Map<string, string>()
      for (const part of parts) for (const [key, display] of part) if (!terms.has(key)) terms.set(key, display)
      for (const term of terms.keys()) this.frequency.set(term, (this.frequency.get(term) ?? 0) + 1)
      const quote = compact(event.quote ?? '')
      return terms.size ? [{ event, terms, parts: parts.map((part) => [...part.keys()].filter((term) => !term.includes(' '))).filter((part) => part.length), quote }] : []
    })
  }

  /** How much a term says about a passage, 0…1. */
  private rawWeight(term: string): number {
    const count = Math.max(this.entries.length, 1)
    return Math.log(1 + count / (this.frequency.get(term) ?? 1)) / Math.log(1 + count)
  }

  /** Everyday research vocabulary counts for less. */
  private weight(term: string): number {
    const words = term.split(' ')
    const common = words.filter((word) => commonResearchWords.has(word)).length
    const discount = common === 0 ? 1 : words.length === 1 ? 0.35 : common === 1 && words.length === 2 ? 0.8 : 0.6
    return this.rawWeight(term) * discount
  }

  /** The past actions most related to the query, best first, as native
   * `LearningEchoIndex.echoes`. `similarity` adds at most 0.1 by meaning: it orders near
   * ties and can lift a borderline match, never an unrelated one. */
  async match(query: EchoMatchQuery, excluded: ReadonlySet<string>, similarity?: SentenceSimilarity): Promise<LearningEcho[]> {
    const reading = 'paperId' in query
    const writing = 'writingId' in query
    const text = (reading ? query.blocks.map((block) => block.text).join('\n') : writing ? query.paragraph : query.text).trim()
    if (!text || !this.entries.length || (writing && Array.from(text).length < 12)) return []
    const terms = echoTerms(text)
    const onScreen = compact(text)
    const conceptNames = new Map(conceptsMentionedIn(text, this.concepts, 8).map((concept) => [concept.id, concept.name]))
    const weighted = (term: string): number => this.weight(term) * (term.includes(' ') ? 1.5 : 1)
    type Candidate = LearningEcho & { score: number; entry: EchoEntry }
    let candidates: Candidate[] = []
    for (const entry of this.entries) {
      const { event, quote, terms: entryTerms, parts } = entry
      if (excluded.has(event.subject)) continue
      if (reading && event.paperID === query.paperId.toUpperCase() && event.pageIndex !== undefined &&
        (!event.attachmentID || event.attachmentID === query.attachmentId.toUpperCase()) && query.pageIndices.includes(event.pageIndex)) continue
      if (writing && event.kind === 'citation' && event.writingID === query.writingId.toUpperCase()) continue
      // Already on screen, or already in the paragraph being written.
      if (quote.length >= 12 && onScreen.includes(quote)) continue

      const shared = [...entryTerms.keys()].filter((term) => terms.has(term))
      const pairs = shared.filter((term) => term.includes(' '))
      const paired = new Set(pairs.flatMap((term) => term.split(' ')))
      const units = [...pairs, ...shared.filter((term) => !term.includes(' ') && !paired.has(term))]
      const sharedSet = new Set(shared)
      let lexical = 0
      if (units.length >= 2) {
        const coverage = Math.max(0, ...parts.map((words) => {
          const total = words.reduce((sum, word) => sum + this.weight(word), 0)
          return total ? words.reduce((sum, word) => sum + (sharedSet.has(word) ? this.weight(word) : 0), 0) / total : 0
        }))
        lexical = Math.sqrt(coverage) * Math.min(1, units.reduce((sum, term) => sum + weighted(term), 0) / fullStrengthWeight)
      }
      const conceptName = [...(this.conceptsBySubject.get(event.subject) ?? [])].flatMap((id) => conceptNames.get(id) ?? []).sort()[0]
      const score = Math.max(lexical, conceptName ? conceptScore : 0)
      if (score < echoThreshold * 0.75) continue
      const shown: string[] = []
      const covered = new Set<string>()
      const ordered = [...shared].sort((a, b) => Number(b.includes(' ')) - Number(a.includes(' ')) || this.rawWeight(b) - this.rawWeight(a) || b.localeCompare(a))
      for (const term of ordered) {
        const words = term.split(' ')
        if (words.some((word) => covered.has(word))) continue
        words.forEach((word) => covered.add(word))
        shown.push(entryTerms.get(term) ?? term)
        if (shown.length === 3) break
      }
      candidates.push({ event, score, sharedTerms: shown, conceptName, entry })
    }

    if (similarity && candidates.length) {
      const meanings = await similarity(Array.from(text).slice(0, 1_200).join(''),
        candidates.map(({ event }) => [event.quote, event.text].filter(Boolean).join(' '))).catch(() => [])
      candidates = candidates.map((candidate, index) => {
        const meaning = meanings[index]
        return meaning === undefined ? candidate : { ...candidate, score: candidate.score + 0.1 * Math.min(Math.max(meaning, 0), 1) }
      })
    }

    // One card per passage: within a few points the reader's own words win.
    const best = new Map<string, Candidate>()
    const rank = (candidate: Candidate): number => candidate.score + 0.02 * priorities[candidate.event.kind]
    for (const candidate of candidates) {
      if (candidate.score < echoThreshold) continue
      const key = candidate.entry.quote ? `${candidate.event.paperID}\n${candidate.entry.quote}` : candidate.event.subject
      const current = best.get(key)
      if (current && rank(current) >= rank(candidate)) continue
      best.set(key, candidate)
    }
    let found = [...best.values()].sort((a, b) => b.score - a.score || b.event.occurredAt.localeCompare(a.event.occurredAt))
    if (!writing) {
      found = found.slice(0, reading ? echoLimit : query.limit)
    } else {
      // A passage the writing already quotes elsewhere is not news.
      const written = compact(query.fullText)
      found = found.slice(0, 8).filter(({ entry }) => entry.quote.length < 12 || !written.includes(entry.quote)).slice(0, echoLimit)
    }
    // The paragraph sharing most of its words, or naming its concept, gets the mark.
    const blocks = reading ? query.blocks.map((block) => ({ ...block, terms: echoTerms(block.text), name: normalizedName(block.text) })) : []
    return found.map(({ event, score, sharedTerms, conceptName, entry }) => {
      let blockId: string | undefined
      let highest = 0
      for (const block of blocks) {
        const strength = [...entry.terms.keys()].reduce((sum, term) => sum + (block.terms.has(term) ? weighted(term) : 0), 0)
          + (conceptName && block.name.includes(normalizedName(conceptName)) ? fullStrengthWeight : 0)
        if (strength > highest) { highest = strength; blockId = block.id }
      }
      return { event, score, sharedTerms, conceptName, blockId }
    })
  }
}
