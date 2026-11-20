import { buildMatcher, type FindOptions } from './find'

function indexedText(source: string, compact: boolean): { text: string; starts: number[]; ends: number[] } {
  let text = '', offset = 0
  const starts: number[] = [], ends: number[] = []
  for (let index = 0; index < source.length;) {
    const character = String.fromCodePoint(source.codePointAt(index)!)
    index += character.length
    // Line separators are virtual: the PDF text layer uses <br> or SVG positions.
    const virtual = character === '\n'
    const start = offset
    if (!virtual) offset += character.length
    if (character === '\u00ad' || (character === '-' && source[index] === '\n' &&
      /\p{L}/u.test(source[index - 2] ?? '') && /\p{L}/u.test(source[index + 1] ?? ''))) {
      if (character === '-') index += 1
      continue
    }
    for (const normalized of character.normalize('NFKC')) {
      const space = /\s/u.test(normalized)
      if (space && (compact || text.endsWith(' '))) continue
      const value = space ? ' ' : normalized
      text += value
      for (let unit = 0; unit < value.length; unit += 1) {
        starts.push(start)
        ends.push(offset)
      }
    }
  }
  return { text, starts, ends }
}

function lowerBound(values: number[], target: number): number {
  let low = 0, high = values.length
  while (low < high) {
    const mid = Math.floor((low + high) / 2)
    if (values[mid] < target) low = mid + 1
    else high = mid
  }
  return low
}

export function findPDFMatches(source: string, query: string, options: FindOptions): Array<{ start: number; end: number }> {
  const needle = query.normalize('NFKC').replace(/\u00ad/g, '').trim()
  if (!needle) return []
  const exact = indexedText(source, false)
  const matches = new Map<number, number>()
  for (const match of exact.text.matchAll(buildMatcher(needle, options))) {
    const index = match.index ?? 0
    matches.set(exact.starts[index], exact.ends[index + match[0].length - 1])
  }
  const squashed = needle.replace(/\s/g, '')
  // Short searches inside ordinary words would otherwise match arbitrary letter pairs.
  if (squashed.length >= 8 && /\p{L}/u.test(squashed)) {
    const tight = indexedText(source, true)
    for (const match of tight.text.matchAll(buildMatcher(squashed, { ...options, wholeWords: false }))) {
      const index = match.index ?? 0
      const start = tight.starts[index], end = tight.ends[index + match[0].length - 1]
      if (matches.has(start)) continue
      const left = lowerBound(exact.starts, start)
      const right = lowerBound(exact.ends, end + 1)
      if (/[\p{L}\p{N}_]/u.test(exact.text[left - 1] ?? '') || /[\p{L}\p{N}_]/u.test(exact.text[right] ?? '')) continue
      matches.set(start, end)
    }
  }
  return [...matches].sort(([a], [b]) => a - b).map(([start, end]) => ({ start, end }))
}
