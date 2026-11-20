import type { LearningConcept, LearningEcho, LearningEvent, LearningQuery } from '../../shared/learning'
import { cjkStopWords, commonResearchWords, stopWords } from './learningTerms'

const cjk = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u
const segmenter = new Intl.Segmenter(undefined, { granularity: 'word' })
export const compact = (text: string): string => text.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '')
export const conceptKey = (text: string): string => text.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()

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

export function mentionsConcept(text: string, concept: Pick<LearningConcept, 'name' | 'aliases'>): boolean {
  const query = ` ${conceptKey(text)} `
  return [concept.name, ...concept.aliases].some((name) => {
    const key = conceptKey(name)
    return Boolean(key && (cjk.test(key) ? query.includes(key) : query.includes(` ${key} `)))
  })
}

const priorities = { highlight: 0, translation: 1, explanation: 2, citation: 3, question: 4, note: 5 }

export class LearningEchoIndex {
  private readonly entries
  private readonly frequency = new Map<string, number>()

  constructor(events: LearningEvent[], private readonly concepts: LearningConcept[] = []) {
    this.entries = events.flatMap((event) => {
      const parts = [event.quote, event.text].filter((value): value is string => Boolean(value)).map(echoTerms)
      const terms = new Map(parts.flatMap((part) => [...part]))
      for (const term of terms.keys()) this.frequency.set(term, (this.frequency.get(term) ?? 0) + 1)
      const quote = compact(event.quote ?? '')
      return terms.size ? [{ event, terms, parts: parts.map((part) => [...part.keys()].filter((term) => !term.includes(' '))), quote }] : []
    })
  }

  private weight(term: string): number {
    const count = this.entries.length
    const words = term.split(' ')
    const common = words.filter((word) => commonResearchWords.has(word)).length
    const discount = common === 0 ? 1 : words.length === 1 ? 0.35 : common === 1 ? 0.8 : 0.6
    return Math.log(1 + count / (this.frequency.get(term) ?? 1)) / Math.log(1 + count) * discount
  }

  match(query: LearningQuery, excluded: ReadonlySet<string>): LearningEcho[] {
    const reading = 'paperId' in query
    const text = reading ? query.blocks.map((block) => block.text).join('\n') : query.paragraph
    if (!text.trim() || !this.entries.length || (!reading && text.trim().length < 12)) return []
    const terms = echoTerms(text)
    const onScreen = compact(text)
    const citations = reading ? [] : query.citations.map(compact)
    const blocks = reading ? query.blocks.map((block) => ({ ...block, terms: echoTerms(block.text) })) : []
    const mentioned = this.concepts.filter((concept) => mentionsConcept(text, concept))
    const conceptBySubject = new Map(mentioned.flatMap((concept) => concept.events.map((event) => [event.subject, concept] as const)))
    const best = new Map<string, LearningEcho & { score: number }>()
    for (const { event, quote, terms: entryTerms, parts } of this.entries) {
      if (excluded.has(event.subject)) continue
      if (reading && event.paperID === query.paperId.toUpperCase() && event.pageIndex !== undefined &&
        (!event.attachmentID || event.attachmentID === query.attachmentId.toUpperCase()) && query.pageIndices.includes(event.pageIndex)) continue
      if (!reading && event.writingID === query.writingId.toUpperCase()) continue
      if (quote.length >= 12 && (onScreen.includes(quote) || citations.some((citation) => citation.includes(quote)))) continue

      const shared = [...entryTerms.keys()].filter((term) => terms.has(term))
      const pairs = shared.filter((term) => term.includes(' '))
      const paired = new Set(pairs.flatMap((term) => term.split(' ')))
      const units = [...pairs, ...shared.filter((term) => !term.includes(' ') && !paired.has(term))]
      const sharedSet = new Set(shared)
      const weight = (term: string): number => this.weight(term) * (term.includes(' ') ? 1.5 : 1)
      let lexical = 0
      if (units.length >= 2) {
        const coverage = Math.max(0, ...parts.map((words) => {
          const total = words.reduce((sum, word) => sum + this.weight(word), 0)
          return total ? words.reduce((sum, word) => sum + (sharedSet.has(word) ? this.weight(word) : 0), 0) / total : 0
        }))
        lexical = Math.sqrt(coverage) * Math.min(1, units.reduce((sum, term) => sum + weight(term), 0) / 3)
      }
      const concept = conceptBySubject.get(event.subject)
      const score = Math.max(lexical, concept ? 0.6 : 0)
      if (score < 0.4) continue
      const key = quote ? `${event.paperID}/${quote}` : event.subject
      const previous = best.get(key)
      if (previous && previous.score + 0.02 * priorities[previous.event.kind] >= score + 0.02 * priorities[event.kind]) continue
      const shown: string[] = []
      const covered = new Set<string>()
      for (const term of shared.sort((a, b) => Number(b.includes(' ')) - Number(a.includes(' ')) || weight(b) - weight(a) || a.localeCompare(b))) {
        const words = term.split(' ')
        if (words.some((word) => covered.has(word))) continue
        words.forEach((word) => covered.add(word))
        shown.push(entryTerms.get(term) ?? term)
        if (shown.length === 3) break
      }
      let blockId: string | undefined
      let highest = 0
      for (const block of blocks) {
        const strength = [...entryTerms.keys()].reduce((sum, term) => sum + (block.terms.has(term) ? weight(term) : 0), 0)
          + (concept && mentionsConcept(block.text, concept) ? 3 : 0)
        if (strength > highest) { highest = strength; blockId = block.id }
      }
      best.set(key, { event, score, sharedTerms: shown, conceptName: concept?.name, blockId })
    }
    return [...best.values()].sort((a, b) => b.score - a.score || b.event.occurredAt.localeCompare(a.event.occurredAt)).slice(0, 5)
      .map(({ event, sharedTerms, conceptName, blockId }) => ({ event, sharedTerms, conceptName, blockId }))
  }
}
