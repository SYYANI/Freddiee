/** Paragraphs shorter than this take the one before them along (a heading, a sentence just begun). */
export const shortParagraph = 80

/** The line around `location` with its line break, as `NSString.paragraphRange(for:)` gives it. */
function paragraphRange(text: string, location: number): [number, number] {
  const start = location > 0 ? text.lastIndexOf('\n', location - 1) + 1 : 0
  const newline = text.indexOf('\n', location)
  return [start, newline < 0 ? text.length : newline + 1]
}

/** Markdown link targets are addresses rather than words. */
export function withoutLinkTargets(markdown: string): string {
  return markdown.replace(/\]\([^)\s]*(\s+"[^"]*")?\)/g, ']')
}

/** The part of a writing that echoes are searched for, as native `WritingEchoFocus.paragraph`:
 * the paragraph at the caret, with the one before it when it is short. */
export function writingEchoFocus(markdown: string, caret: number): string {
  const location = Math.max(0, Math.min(markdown.length, caret))
  const [start, end] = paragraphRange(markdown, location)
  let focus = markdown.slice(start, end)
  if (Array.from(focus.trim()).length < shortParagraph && start > 0) {
    const [previous] = paragraphRange(markdown, start - 1)
    focus = markdown.slice(previous, start) + focus
  }
  return withoutLinkTargets(focus)
}
