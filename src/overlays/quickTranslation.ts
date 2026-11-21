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

export const bubblePlacement = { margin: 12, gap: 6, narrowWidthLimit: 320, wideWidthLimit: 560, bottomInset: 64 }

export interface BubbleRect { x: number; y: number; width: number; height: number }

/** Where the bubble goes, in the container's coordinates (origin at the top left), as native
 * `QuickTranslationBubblePlacement`: just under the selection (centred when narrower than it,
 * from its leading edge when wider), above it when there is no room below, never outside.
 * `measure` gives the bubble's size for a width limit and an optional height limit. */
export function bubbleFrame(anchor: BubbleRect, container: { width: number; height: number },
  measure: (maximumWidth: number, maximumHeight?: number) => { width: number; height: number }): BubbleRect {
  const { margin, gap, narrowWidthLimit, wideWidthLimit, bottomInset } = bubblePlacement
  const availableWidth = Math.max(0, container.width - margin * 2)
  const widthLimit = Math.min(availableWidth, Math.max(narrowWidthLimit, Math.min(anchor.width, wideWidthLimit)))
  const spaceBelow = container.height - bottomInset - (anchor.y + anchor.height + gap)
  const spaceAbove = anchor.y - gap - margin
  let size = measure(widthLimit)
  const below = size.height <= spaceBelow || spaceBelow >= spaceAbove
  const availableHeight = Math.max(0, below ? spaceBelow : spaceAbove)
  if (size.height > availableHeight) {
    size = measure(widthLimit, availableHeight)
    size = { width: size.width, height: Math.min(size.height, availableHeight) }
  }
  const width = Math.min(size.width, widthLimit)
  const maximumX = Math.max(margin, container.width - margin - width)
  const preferredX = width <= anchor.width ? anchor.x + anchor.width / 2 - width / 2 : anchor.x
  return {
    x: Math.min(Math.max(preferredX, margin), maximumX),
    y: below ? anchor.y + anchor.height + gap : anchor.y - gap - size.height,
    width,
    height: size.height
  }
}
