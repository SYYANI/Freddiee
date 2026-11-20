import type { NoteSelectionContext } from '../../shared/types'

export function quickTranslationEligible(selection: NoteSelectionContext, language: string): boolean {
  const quote = selection.quote.trim()
  const count = Array.from(quote).length
  if (selection.translated || count < 2 || count > 2_000 || !/\p{L}/u.test(quote)) return false
  // Use script proportions for Chinese and common English words for longer selections.
  // A short or ambiguous Latin-script passage can still be translated.
  const letters = quote.match(/\p{L}/gu) ?? []
  if (language.toLowerCase().startsWith('zh')) {
    const han = quote.match(/\p{Script=Han}/gu) ?? []
    return han.length / letters.length < 0.65 || /[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(quote)
  }
  if (language.toLowerCase() === 'en') {
    const words = quote.toLowerCase().match(/[a-z]+/g) ?? []
    const common = words.filter((word) => /^(a|an|the|is|are|of|to|and|or|this|that|for|with|from|by|at|in|as|we|our|has|have|was|were|can|will)$/.test(word))
    return words.length < 4 || common.length < 2 || common.length / words.length < 0.25
  }
  return true
}

export function nearbySelectionContext(quote: string, context?: string): string | undefined {
  const text = context?.replace(/\s+/g, ' ').trim()
  if (!text) return undefined
  const offset = text.indexOf(quote.replace(/\s+/g, ' ').trim().slice(0, 32))
  return offset < 0 ? (text.length <= 1_000 ? text : undefined) : text.slice(Math.max(0, offset - 500), offset + quote.length + 500)
}
