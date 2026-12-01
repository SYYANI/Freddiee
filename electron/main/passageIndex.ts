import * as cheerio from 'cheerio'
import type { Element } from 'domhandler'

// The research agent's passage index, a port of native `PaperFullTextSearchService`: HTML
// semantic blocks with their section path, or one block per PDF page as a lower-confidence
// fallback. Native writes block IDs into paper.html; here a block's anchor is the reader's
// own `rp-path:`, so the paper file is never rewritten.

export type PassageBlockKind = 'heading' | 'paragraph' | 'figureCaption' | 'blockquote' | 'listItem' | 'pdfPage'

export interface PassageBlock {
  id: string
  kind: PassageBlockKind
  text: string
  sectionPath: string[]
  attachmentId: string
  pageIndex?: number
  htmlSelector?: string
  ordinal: number
}

export const passageIndexVersion = 1

export interface PassageIndex {
  version: number
  paperId: string
  /** The source attachment, its size and modification time. */
  fingerprint: string
  blocks: PassageBlock[]
  createdAt: string
}

export interface PassageHit {
  block: PassageBlock
  previous: PassageBlock[]
  next: PassageBlock[]
  score: number
}

const semanticSelector = 'h1, h2, h3, h4, h5, h6, p, figcaption, blockquote, li'
const translationSelector = '.rp-translation-block, [data-rp-translation="true"]'
const hiddenSelector = '[data-rp-hidden], [data-rp-region-hidden="true"]'
const whitespace = (value: string): string => value.split(/\s+/).filter(Boolean).join(' ')

/** The reader's path to an element: indices among original children from <body>. Each
 * parent's children are listed once, so a long flat page stays linear. */
function elementPath($: cheerio.CheerioAPI, element: Element, children: Map<Element, Map<Element, number>>): string | undefined {
  const parts: number[] = []
  let current: Element | null = element
  while (current && current.tagName?.toLowerCase() !== 'body') {
    const parent = current.parent as Element | null
    if (!parent || parent.type !== 'tag') return undefined
    let positions = children.get(parent)
    if (!positions) {
      const original = $(parent).children().toArray().filter((child) => !$(child).hasClass('rp-translation-block') && $(child).attr('data-rp-reader') === undefined)
      children.set(parent, positions = new Map(original.map((child, index) => [child, index])))
    }
    const position = positions.get(current)
    if (position === undefined) return undefined
    parts.unshift(position)
    current = parent
  }
  return current ? `rp-path:${parts.join('/')}` : undefined
}

function headingLevel(tag: string): number | undefined {
  const match = /^h([1-6])$/.exec(tag)
  return match ? Number(match[1]) : undefined
}

function blockKind(tag: string): PassageBlockKind {
  if (headingLevel(tag)) return 'heading'
  return tag === 'figcaption' ? 'figureCaption' : tag === 'blockquote' ? 'blockquote' : tag === 'li' ? 'listItem' : 'paragraph'
}

export function htmlPassageBlocks(html: string, attachmentId: string): PassageBlock[] {
  const $ = cheerio.load(html)
  const excluded = (element: Element): boolean => $(element).is(translationSelector) || $(element).closest(`.rp-translation-block, ${hiddenSelector}`).length > 0
  const blocks: PassageBlock[] = []
  const sections: string[] = []
  const children = new Map<Element, Map<Element, number>>()
  for (const element of $(semanticSelector).toArray()) {
    if (excluded(element)) continue
    // The innermost semantic element is the block.
    if ($(element).find(semanticSelector).toArray().some((descendant) => !excluded(descendant))) continue
    const clone = $(element).clone()
    clone.find(`${translationSelector}, ${hiddenSelector}`).remove()
    const text = whitespace(clone.text())
    const tag = element.tagName.toLowerCase()
    if (Array.from(text).length < (tag.startsWith('h') ? 2 : 4)) continue
    const level = headingLevel(tag)
    if (level) {
      sections.splice(level - 1)
      while (sections.length < level - 1) sections.push('')
      sections.push(text)
    }
    const path = elementPath($, element, children)
    if (!path) continue
    blocks.push({ id: path, kind: blockKind(tag), text, sectionPath: sections.filter(Boolean), attachmentId, htmlSelector: path, ordinal: blocks.length })
  }
  return blocks
}

export function pdfPassageBlocks(pageTexts: string[], attachmentId: string): PassageBlock[] {
  return pageTexts.flatMap((page, pageIndex) => {
    const text = whitespace(page)
    return Array.from(text).length < 4 ? [] : [{ id: `pdf-${attachmentId}-${pageIndex}`, kind: 'pdfPage' as const, text, sectionPath: [], attachmentId, pageIndex, ordinal: pageIndex }]
  })
}

// MARK: Search

const stopWords = new Set(['a', 'an', 'and', 'are', 'as', 'at', 'be', 'by', 'did', 'do', 'does', 'for', 'from', 'how', 'in', 'is', 'it', 'of', 'on', 'or', 'that', 'the', 'this', 'to', 'was', 'what', 'when', 'where', 'which', 'who', 'why', 'with'])

/** Whitespace, case and diacritics folded, as native's search compares text. */
export function normalizedSearchText(value: string): string {
  const collapsed = whitespace(value)
  // Folding diacritics is the expensive part, and plain ASCII has none.
  return /[^\x00-\x7f]/.test(collapsed) ? collapsed.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase() : collapsed.toLowerCase()
}

const normalizedCache = new WeakMap<PassageBlock, { text: string; section: string }>()
function normalizedBlock(block: PassageBlock): { text: string; section: string } {
  let cached = normalizedCache.get(block)
  if (!cached) normalizedCache.set(block, cached = { text: normalizedSearchText(block.text), section: normalizedSearchText(block.sectionPath.join(' ')) })
  return cached
}

export function searchTerms(query: string): string[] {
  const result: string[] = []
  const seen = new Set<string>()
  for (const term of normalizedSearchText(query).split(/[^\p{L}\p{M}\p{N}]+/u)) {
    const scalars = Array.from(term)
    if (scalars.length < 2 || stopWords.has(term)) continue
    if (!seen.has(term)) { seen.add(term); result.push(term) }
    // Text without ASCII letters or digits (Chinese, Japanese) also matches by character pairs.
    if (!/[a-z0-9]/i.test(term) && scalars.length > 2) {
      for (let index = 0; index < scalars.length - 1; index += 1) {
        const pair = scalars[index] + scalars[index + 1]
        if (!seen.has(pair)) { seen.add(pair); result.push(pair) }
      }
    }
  }
  return result
}

function occurrences(needle: string, haystack: string): number {
  if (!needle || !haystack) return 0
  let count = 0
  for (let index = haystack.indexOf(needle); index >= 0; index = haystack.indexOf(needle, index + needle.length)) count += 1
  return count
}

type TermCounts = Array<readonly [number, number]>

/** Each term's occurrences in a block's text and section path. */
function termCounts(terms: string[], blocks: PassageBlock[]): TermCounts[] {
  return blocks.map((block) => {
    const { text, section } = normalizedBlock(block)
    return terms.map((term) => [occurrences(term, text), occurrences(term, section)] as const)
  })
}

/** Keyword search over blocks, as native `PaperFullTextSearchService.search`: term rarity across
 * the blocks, section titles count more, headings a little more, PDF pages less, and a hit's
 * neighbours (in its own attachment) are returned as context. */
export function searchPassages(query: string, blocks: PassageBlock[], topK = 4, adjacent = 1, precounted?: TermCounts[]): PassageHit[] {
  const limit = Math.max(1, Math.min(topK, 12))
  const terms = searchTerms(query)
  if (!terms.length || !blocks.length) return []
  // Each block is counted once; the counts give both term rarity and the scores.
  const counts = precounted ?? termCounts(terms, blocks)
  const documentFrequency = terms.map((_, term) => counts.reduce((total, block) => total + (block[term][0] || block[term][1] ? 1 : 0), 0))
  const wholeQuery = normalizedSearchText(query)
  const ranked: Array<{ block: PassageBlock; score: number }> = []
  blocks.forEach((block, index) => {
    const { text } = normalizedBlock(block)
    let score = 0
    counts[index].forEach(([frequency, sectionFrequency], term) => {
      if (!frequency && !sectionFrequency) return
      const idf = Math.log((blocks.length + 1) / (documentFrequency[term] + 1)) + 1
      score += idf * (Math.min(frequency, 4) + sectionFrequency * 1.8)
    })
    if (Array.from(wholeQuery).length >= 4 && text.includes(wholeQuery)) score += 8
    if (block.kind === 'heading') score *= 1.15
    // PDF page text can have a broken reading order, so it ranks below structured HTML.
    if (block.kind === 'pdfPage') score *= 0.82
    if (score > 0) ranked.push({ block, score })
  })
  ranked.sort((a, b) => b.score - a.score || a.block.ordinal - b.block.ordinal)
  const selected: typeof ranked = []
  for (const candidate of ranked) {
    if (!selected.some(({ block }) => block.attachmentId === candidate.block.attachmentId && Math.abs(block.ordinal - candidate.block.ordinal) <= adjacent)) selected.push(candidate)
    if (selected.length === limit) break
  }
  const neighbours = Math.max(0, Math.min(adjacent, 2))
  return selected.map(({ block, score }) => {
    const siblings = blocks.filter((item) => item.attachmentId === block.attachmentId)
    const position = siblings.indexOf(block)
    if (position < 0) return { block, previous: [], next: [], score }
    return { block, previous: siblings.slice(Math.max(0, position - neighbours), position), next: siblings.slice(position + 1, position + neighbours + 1), score }
  })
}

/** Searches several papers as one corpus, so term rarity is judged across the library rather
 * than inside each paper, then keeps at most `perPaperLimit` passages per paper. */
export async function rankedPassageHits(query: string, indexes: PassageIndex[], limit: number, perPaperLimit: number, signal?: AbortSignal): Promise<Array<{ paperId: string; hit: PassageHit }>> {
  const paperByAttachment = new Map<string, string>()
  const blocks: PassageBlock[] = []
  for (const index of indexes) {
    for (const block of index.blocks) {
      paperByAttachment.set(block.attachmentId, index.paperId)
      blocks.push(block)
    }
  }
  if (!blocks.length) return []
  // A library can hold tens of thousands of blocks: count them in slices so the main process
  // keeps answering between them.
  const terms = searchTerms(query)
  const counts: TermCounts[] = []
  for (let start = 0; start < blocks.length; start += 2000) {
    counts.push(...termCounts(terms, blocks.slice(start, start + 2000)))
    await new Promise((resolve) => setImmediate(resolve))
    signal?.throwIfAborted()
  }
  const perPaper = new Map<string, number>()
  const result: Array<{ paperId: string; hit: PassageHit }> = []
  // The search returns at most 12; spread them across papers.
  for (const hit of searchPassages(query, blocks, 12, 1, counts)) {
    const paperId = paperByAttachment.get(hit.block.attachmentId)
    if (!paperId || (perPaper.get(paperId) ?? 0) >= perPaperLimit) continue
    perPaper.set(paperId, (perPaper.get(paperId) ?? 0) + 1)
    result.push({ paperId, hit })
    if (result.length === limit) break
  }
  return result
}
