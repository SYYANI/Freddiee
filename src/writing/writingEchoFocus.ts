/** Include the prior paragraph when the caret is in a heading or a short new passage. */
export function writingEchoFocus(markdown: string, caret: number): string {
  const position = Math.max(0, Math.min(markdown.length, caret))
  const previous = position >= 2 ? markdown.lastIndexOf('\n\n', position - 2) : -1
  const start = previous < 0 ? 0 : previous + 2
  const separator = markdown.indexOf('\n\n', position)
  const end = separator < 0 ? markdown.length : separator
  const paragraph = markdown.slice(start, end)
  const priorSeparator = previous > 0 ? markdown.lastIndexOf('\n\n', previous - 1) : -1
  const before = start > 0 && paragraph.trim().length < 80 ? (priorSeparator < 0 ? 0 : priorSeparator + 2) : start
  return markdown.slice(before, end).replace(/\]\([^\s)]*(?:\s+"(?:\\.|[^"\\])*")?\)/g, ']').trim().slice(0, 4_000)
}
