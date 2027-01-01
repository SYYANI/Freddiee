import { quoteCitationMarkdown } from './writing'
import type { PracticeCell, PracticeScreenContext, PracticeSelectionSeed } from './practice'

// Prompts and answer parsing for Artifacts, the same text and rules as native
// `PracticeAgent.swift` and `InteractiveArtifactPrompt.swift`.

export interface LLMPromptMessage { role: 'system' | 'user'; content: string }

/** What the generator asks the model for. */
export type PracticeGenerationRequest =
  /** Code for a passage, or an exercise on it (routed unless an exercise). */
  | { kind: 'passage'; seed: PracticeSelectionSeed }
  /** A free-form request typed in the pane, with the screen when the reader left it attached. */
  | { kind: 'instruction'; text: string; screen?: PracticeScreenContext }
  /** Repair a cell that raised an error. */
  | { kind: 'fix'; code: string; error: string }

// MARK: Kernel state

export interface PracticeKernelVariable { name: string; type: string; shape?: string; module?: string }
export interface PracticeKernelState { pythonVersion?: string; variables: PracticeKernelVariable[] }

/** Runs in the kernel without touching its history; prints one marked JSON line. */
export const kernelProbeCode = `def __freddie_state():
    import json as _j, sys as _s, types as _t
    _ns = get_ipython().user_ns
    _skip = {'In', 'Out', 'exit', 'quit', 'get_ipython', 'open'}
    _out = []
    for _k, _v in list(_ns.items()):
        if _k.startswith('_') or _k in _skip:
            continue
        _d = {'n': _k}
        if isinstance(_v, _t.ModuleType):
            _d['t'] = 'module'; _d['m'] = _v.__name__
        elif isinstance(_v, type):
            _d['t'] = 'class'
        elif isinstance(_v, (_t.FunctionType, _t.BuiltinFunctionType)):
            _d['t'] = 'function'
        else:
            _d['t'] = type(_v).__name__
            _sh = getattr(_v, 'shape', None)
            if _sh is not None:
                try:
                    _d['s'] = str(tuple(_sh))
                except Exception:
                    pass
        _out.append(_d)
    print('__FREDDIE_STATE__' + _j.dumps({'py': _s.version.split()[0], 'vars': _out[:80]}))
__freddie_state()
del __freddie_state`

const kernelStateMarker = '__FREDDIE_STATE__'

/** Reads the probe's output; undefined when the marker is missing. */
export function parseKernelState(output: string): PracticeKernelState | undefined {
  const line = output.split('\n').find((item) => item.startsWith(kernelStateMarker))
  if (!line) return undefined
  try {
    const json = JSON.parse(line.slice(kernelStateMarker.length)) as { py?: unknown; vars?: unknown }
    const variables = Array.isArray(json.vars) ? json.vars.flatMap((item): PracticeKernelVariable[] => {
      if (typeof item !== 'object' || item === null || typeof (item as { n?: unknown }).n !== 'string') return []
      const value = item as { n: string; t?: unknown; s?: unknown; m?: unknown }
      return [{
        name: value.n,
        type: typeof value.t === 'string' ? value.t : 'object',
        ...(typeof value.s === 'string' ? { shape: value.s } : {}),
        ...(typeof value.m === 'string' ? { module: value.m } : {})
      }]
    }) : []
    return { ...(typeof json.py === 'string' ? { pythonVersion: json.py } : {}), variables }
  } catch {
    return undefined
  }
}

export function kernelStateSummary(state: PracticeKernelState): string {
  const lines: string[] = []
  if (state.pythonVersion) lines.push(`Python ${state.pythonVersion}`)
  if (!state.variables.length) lines.push('(no user variables yet)')
  for (const variable of state.variables) {
    if (variable.module) lines.push(`- ${variable.name}: module ${variable.module}`)
    else if (variable.shape) lines.push(`- ${variable.name}: ${variable.type}, shape ${variable.shape}`)
    else lines.push(`- ${variable.name}: ${variable.type}`)
  }
  return lines.join('\n')
}

// MARK: Python cells

export const maxPreviousCodeCharacters = 8000
export const maxErrorCharacters = 4000

/** The rules every Python cell follows; the artifact router sends the same list. */
export function pythonRules(languageName: string): string {
  return [
    '- Reuse variables, functions and imports that already exist in the kernel when they fit; do not redefine them without reason.',
    '- Prefer the standard library, numpy, matplotlib and pandas. If another package is needed, make the first line `%pip install -q <package>`.',
    '- Keep it small and quick: it should finish within a minute on a laptop CPU. Use small synthetic data instead of downloading datasets unless the passage needs a specific dataset.',
    '- Make the result visible: print values or draw a plot with matplotlib, and check the outcome against what the passage says (an assert or a printed comparison) when possible.',
    `- Name things after the book's notation so the reader can map code to text. Comments in ${languageName}, short.`,
    '- Never read environment variables, credentials or files outside the current working directory, and never send data over the network except to install packages.'
  ].join('\n')
}

export function pythonSystemPrompt(request: PracticeGenerationRequest, languageName: string): string {
  let rules = `You write Python for a reader who is working through a technical book in a reading app. Your code runs in the reader's Jupyter (IPython) kernel, next to the cells they already ran.

Rules:
${pythonRules(languageName)}`
  if (request.kind === 'passage' && request.seed.isExercise) {
    rules += `

This is an exercise. Answer with:
1. At most two sentences in ${languageName} describing the task.
2. One \`\`\`python block: the scaffold. Leave the key lines the passage teaches for the reader, marked \`# TODO\` and ending in \`raise NotImplementedError\`. Below them, tests with assert statements that pass only when the TODOs are done correctly, then \`print("All tests passed")\`.
3. A second \`\`\`python block: the same cell with the TODOs completed (the reference solution).`
  } else if (request.kind === 'fix') {
    rules += `

A cell failed. Answer with one sentence in ${languageName} saying what was wrong, then the corrected full cell as one \`\`\`python block. Change only what the fix needs.`
  } else {
    rules += `

Answer with at most three sentences in ${languageName} explaining what the code shows, then exactly one \`\`\`python block.`
  }
  return rules
}

/** The most recent code cells that fit the budget, oldest first. */
export function previousCode(cells: PracticeCell[]): string {
  let budget = maxPreviousCodeCharacters
  const blocks: string[] = []
  for (const cell of [...cells].reverse()) {
    if (cell.kind !== 'code') continue
    const source = cell.source.trim()
    if (!source) continue
    const clipped = source.length > 1500 ? `${source.slice(0, 1500)}\n# …` : source
    if (clipped.length > budget) break
    budget -= clipped.length
    blocks.push(`\`\`\`python\n${clipped}\n\`\`\``)
  }
  return blocks.reverse().join('\n')
}

function screenSection(screen: PracticeScreenContext, refersTo: string): string {
  const page = screen.pageNumber !== undefined ? `, page ${screen.pageNumber}` : ''
  return `What the reader has on screen right now (the book's original text${page}). ${refersTo}:\n"""\n${screen.text}\n"""`
}

export function pythonUserPrompt(request: PracticeGenerationRequest, bookTitle: string, previousCells: PracticeCell[], kernelState?: PracticeKernelState): string {
  const sections = [`Book: ${bookTitle}`]
  sections.push(kernelState ? `Kernel state:\n${kernelStateSummary(kernelState)}` : 'Kernel state: not connected yet; assume a fresh kernel.')
  const previous = previousCode(previousCells)
  if (previous) sections.push(`Cells already in the notebook (oldest first):\n${previous}`)
  if (request.kind === 'passage') {
    sections.push(`Passage the reader selected:\n"""\n${request.seed.quote}\n"""`)
    const context = request.seed.localContext
    if (context && context !== request.seed.quote) sections.push(`Text around it:\n"""\n${context.slice(0, 3000)}\n"""`)
    sections.push(request.seed.isExercise
      ? 'Write an exercise that makes the reader implement what this passage describes.'
      : 'Write code that implements or demonstrates what this passage describes.')
  } else if (request.kind === 'instruction') {
    sections.push(request.screen
      ? screenSection(request.screen, '"This", "the formula above" and similar words in the request refer to it')
      : 'The reader\'s screen is not included with this request. If the request depends on what they are looking at, say so briefly and ask them to select the passage.')
    sections.push(`The reader asks:\n${request.text}`)
  } else {
    sections.push(`Failing cell:\n\`\`\`python\n${request.code}\n\`\`\``)
    sections.push(`Error:\n\`\`\`\n${request.error.slice(-maxErrorCharacters)}\n\`\`\``)
  }
  return sections.join('\n\n')
}

export function pythonMessages(request: PracticeGenerationRequest, bookTitle: string, previousCells: PracticeCell[], kernelState: PracticeKernelState | undefined, languageName: string): LLMPromptMessage[] {
  return [
    { role: 'system', content: pythonSystemPrompt(request, languageName) },
    { role: 'user', content: pythonUserPrompt(request, bookTitle, previousCells, kernelState) }
  ]
}

/** The Markdown cell placed above generated code: the passage, its citation and the model's note. */
export function passageMarkdown(seed: PracticeSelectionSeed, explanation: string): string {
  const quote = quoteCitationMarkdown(seed.quote, seed.citationLabel, seed.citation)
  return explanation ? `${quote}\n\n${explanation}` : quote
}

// MARK: Answers

export interface PracticeGeneratedCode { explanation: string; code: string; solution?: string }
export type PracticeArtifactKind = 'interactive' | 'python'
export interface PracticeArtifactHeader { kind?: PracticeArtifactKind; title?: string; summary?: string }
export interface InteractivePage { title: string; summary: string; html: string; isComplete: boolean }
export type PracticeArtifactAnswer = { kind: 'interactive'; page: InteractivePage } | { kind: 'python'; code: PracticeGeneratedCode }

const htmlLanguages = new Set(['html', 'htm', 'xhtml', 'html5'])
const pythonLanguages = new Set(['python', 'py', 'python3', 'ipython', 'ipython3'])

export interface CodeBlock { language: string; body: string; isClosed: boolean }

const trimTrailingNewlines = (text: string): string => text.replace(/[\r\n]+$/, '')

export function startsWithMarkup(text: string): boolean {
  const trimmed = text.replace(/^\s+/, '')
  return trimmed[0] === '<' && (trimmed[1] === '!' || /\p{L}/u.test(trimmed[1] ?? ''))
}

const isHTMLBlock = (block: CodeBlock): boolean => htmlLanguages.has(block.language) || (!pythonLanguages.has(block.language) && startsWithMarkup(block.body))
/** A block marked as Python, or an unmarked one that is not markup. Other languages are neither. */
const isPythonBlock = (block: CodeBlock): boolean => pythonLanguages.has(block.language) || (!block.language && !isHTMLBlock(block))

function openingFenceLanguage(line: string): string | undefined {
  const trimmed = line.replace(/^[ \t]+/, '')
  if (!trimmed.startsWith('```') && !trimmed.startsWith('~~~')) return undefined
  const info = trimmed.replace(/^[`~]+/, '').trim().toLowerCase()
  return (info.split(/[ {}]/)[0] ?? '').replace(/^\.+|\.+$/g, '')
}

const isClosingFence = (line: string): boolean => {
  const trimmed = line.trim()
  return (trimmed.startsWith('```') || trimmed.startsWith('~~~')) && /^[`~]+$/.test(trimmed)
}

/** Fenced code blocks in order. An HTML block closes at the first fence after its `</html>`,
 * so a fence inside the page does not end it. An unterminated last block still counts, as open. */
export function codeBlocks(text: string): CodeBlock[] {
  const lines = text.split('\n')
  const blocks: CodeBlock[] = []
  let index = 0
  while (index < lines.length) {
    const language = openingFenceLanguage(lines[index])
    if (language === undefined) {
      index += 1
      continue
    }
    const bodyStart = index + 1
    const firstCodeLine = lines.slice(bodyStart).find((line) => line.trim())
    const isHTML = htmlLanguages.has(language) || (!pythonLanguages.has(language) && firstCodeLine !== undefined && startsWithMarkup(firstCodeLine))
    let searchStart = bodyStart
    if (isHTML) {
      const end = lines.findIndex((line, lineIndex) => lineIndex >= bodyStart && /<\/html>/i.test(line))
      if (end >= 0) searchStart = end + 1
    }
    const close = lines.findIndex((line, lineIndex) => lineIndex >= searchStart && isClosingFence(line))
    const bodyEnd = close >= 0 ? close : lines.length
    blocks.push({ language, body: bodyStart < bodyEnd ? lines.slice(bodyStart, bodyEnd).join('\n') : '', isClosed: close >= 0 })
    index = (close >= 0 ? close : lines.length) + 1
  }
  return blocks
}

/** Python blocks only, for the notebook's own prompts (exercise, fix). */
export function parseCode(text: string): PracticeGeneratedCode | undefined {
  const blocks = codeBlocks(text).filter((block) => ['', ...pythonLanguages].includes(block.language))
  const first = blocks[0]
  if (!first) return undefined
  const fence = text.search(/^[ \t]*(```|~~~)/m)
  return {
    explanation: (fence >= 0 ? text.slice(0, fence) : '').trim(),
    code: trimTrailingNewlines(first.body),
    ...(blocks.length > 1 ? { solution: trimTrailingNewlines(blocks[1].body) } : {})
  }
}

/** The code written so far in a streamed answer. */
export function partialCode(text: string): string | undefined {
  const opening = text.indexOf('```')
  if (opening < 0) return undefined
  const afterFence = text.slice(opening + 3)
  const lineEnd = afterFence.indexOf('\n')
  if (lineEnd < 0) return ''
  const body = afterFence.slice(lineEnd + 1)
  const closing = body.indexOf('```')
  return closing >= 0 ? trimTrailingNewlines(body.slice(0, closing)) : body
}

/** The answer without a leading `<think>…</think>` block some local models print. */
export function answerText(text: string): string {
  const trimmed = text.replace(/^\s+/, '')
  if (!trimmed.toLowerCase().startsWith('<think>')) return text
  const end = trimmed.toLowerCase().indexOf('</think>')
  return end < 0 ? '' : trimmed.slice(end + '</think>'.length)
}

function preamble(text: string): { text: string; endsAtFence: boolean } {
  const lines = text.split('\n')
  const fence = lines.findIndex((line) => openingFenceLanguage(line) !== undefined)
  return fence < 0 ? { text, endsAtFence: false } : { text: lines.slice(0, fence).join('\n'), endsAtFence: true }
}

const headerPattern = /^[\s>*_#-]*(artifact|title|summary)[\s*_]*[:：][\s*_]*(.*?)[\s*_]*$/i

function headerField(line: string): [string, string] | undefined {
  const match = headerPattern.exec(line)
  return match ? [match[1].toLowerCase(), match[2].trim()] : undefined
}

export function artifactKindNamed(value: string): PracticeArtifactKind | undefined {
  const lower = value.toLowerCase()
  if (lower.includes('interactive') || lower.includes('html')) return 'interactive'
  if (lower.includes('python') || lower.includes('notebook') || lower.includes('code')) return 'python'
  return undefined
}

/** Header lines before the first code block. While streaming only finished lines count. */
export function artifactHeader(text: string, isFinal = false): PracticeArtifactHeader {
  const { text: before, endsAtFence } = preamble(answerText(text))
  const lines = before.split('\n')
  if (!endsAtFence && !isFinal && lines.length) lines.pop()
  const header: PracticeArtifactHeader = {}
  let inSummary = false
  for (const line of lines) {
    const trimmed = line.trim()
    const field = headerField(trimmed)
    if (field) {
      inSummary = false
      const [key, value] = field
      if (key === 'artifact') header.kind ??= artifactKindNamed(value)
      else if (key === 'title' && header.title === undefined && value) header.title = value
      else if (key === 'summary' && header.summary === undefined) {
        header.summary = value
        inSummary = true
      }
    } else if (inSummary && trimmed) {
      header.summary = [header.summary ?? '', trimmed].filter(Boolean).join(' ')
    } else if (!trimmed) {
      inSummary = false
    }
  }
  if (header.summary === '') delete header.summary
  return header
}

const unfencedHTMLStart = (text: string): number => {
  for (const marker of [/<!doctype html/i, /<html/i]) {
    const index = text.search(marker)
    if (index >= 0) return index
  }
  return -1
}

/** The format, as soon as the answer so far settles it. */
export function artifactKind(text: string, isFinal = false): PracticeArtifactKind | undefined {
  const headerKind = artifactHeader(text, isFinal).kind
  if (headerKind) return headerKind
  const answer = answerText(text)
  const blocks = codeBlocks(answer)
  for (const block of blocks) {
    if (htmlLanguages.has(block.language)) return 'interactive'
    if (pythonLanguages.has(block.language)) return 'python'
    if (startsWithMarkup(block.body)) return 'interactive'
    // A block in another language (a `bash` line) does not decide anything.
    if (block.language) continue
    const lines = block.body.split('\n')
    const index = lines.findIndex((line) => line.trim())
    if (index < 0) return undefined
    const finished = block.isClosed || isFinal || index < lines.length - 1
    return finished || lines[index].trim().length >= 2 ? 'python' : undefined
  }
  if (!blocks.length && unfencedHTMLStart(answer) >= 0) return 'interactive'
  return undefined
}

/** The Python written so far, for streaming it into its cell. */
export function partialPython(text: string): string | undefined {
  const block = codeBlocks(answerText(text)).find(isPythonBlock)
  return block ? trimTrailingNewlines(block.body) : undefined
}

/** The page written so far, for showing its progress. */
export function partialHTML(text: string): string | undefined {
  const answer = answerText(text)
  const blocks = codeBlocks(answer)
  const block = blocks.find(isHTMLBlock)
  if (block) return block.body
  const start = unfencedHTMLStart(answer)
  return !blocks.length && start >= 0 ? answer.slice(start) : undefined
}

/** `<title>`, else the first `<h1>`, as plain text. */
export function documentTitle(html: string): string | undefined {
  for (const pattern of [/<title[^>]*>([\s\S]*?)<\/title>/i, /<h1[^>]*>([\s\S]*?)<\/h1>/i]) {
    const match = pattern.exec(html)
    if (!match) continue
    const text = match[1].replace(/<[^>]+>/g, '')
      .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, '\'').replace(/&nbsp;/g, ' ')
      .split(/\s+/).filter(Boolean).join(' ')
    if (text) return text
  }
  return undefined
}

function htmlPage(answer: string, blocks: CodeBlock[], header: PracticeArtifactHeader): InteractivePage | undefined {
  let html: string
  let isClosed: boolean
  const block = blocks.find(isHTMLBlock)
  if (block) {
    html = block.body
    isClosed = block.isClosed
  } else {
    const start = unfencedHTMLStart(answer)
    if (blocks.length || start < 0) return undefined
    let page = answer.slice(start)
    const end = page.toLowerCase().lastIndexOf('</html>')
    if (end >= 0) page = page.slice(0, end + '</html>'.length)
    html = page
    isClosed = false
  }
  // `</html>```` on one line: the fence is not part of the page.
  const trimmed = html.trim().replace(/[`~]+$/, '').trim()
  if (!trimmed) return undefined
  return {
    title: header.title ?? documentTitle(trimmed) ?? '',
    summary: header.summary ?? '',
    html: trimmed,
    isComplete: /<\/html>/i.test(trimmed) || isClosed
  }
}

function pythonCode(answer: string, blocks: CodeBlock[], header: PracticeArtifactHeader): PracticeGeneratedCode | undefined {
  const python = blocks.filter(isPythonBlock)
  const first = python[0]
  if (!first) return undefined
  const code = trimTrailingNewlines(first.body)
  if (!code.trim()) return undefined
  const prose = preamble(answer).text.split('\n').filter((line) => !headerField(line.trim())).join('\n').trim()
  return {
    explanation: header.summary ?? prose,
    code,
    ...(python.length > 1 ? { solution: trimTrailingNewlines(python[1].body) } : {})
  }
}

export function parseArtifactAnswer(text: string): PracticeArtifactAnswer | undefined {
  const answer = answerText(text)
  const header = artifactHeader(answer, true)
  const blocks = codeBlocks(answer)
  const page = htmlPage(answer, blocks, header)
  const python = pythonCode(answer, blocks, header)
  const kind = header.kind ?? artifactKind(answer, true)
  if (kind === 'python') {
    if (python) return { kind: 'python', code: python }
    return page ? { kind: 'interactive', page } : undefined
  }
  if (page) return { kind: 'interactive', page }
  return python ? { kind: 'python', code: python } : undefined
}

/** The page of a revision's answer, which must be HTML. */
export function parseArtifactPage(text: string): InteractivePage | undefined {
  const answer = answerText(text)
  return htmlPage(answer, codeBlocks(answer), artifactHeader(answer, true))
}

// MARK: Routed and revision prompts

/** How a page must be built to run in Freddie's panel and look like it belongs there. */
export function interactiveRules(languageName: string): string {
  return [
    '- One complete HTML document with inline <style> and <script>. The panel has no network: external scripts, stylesheets, fonts and images are removed, and fetch, XMLHttpRequest, WebSocket, workers and iframes are blocked. Write everything yourself; draw with inline SVG or the Canvas 2D API.',
    '- Math is typeset for you: write TeX between \\( and \\) inline or \\[ and \\] for display, also in text the script inserts later (call freddie.renderMath(element) after changing it). Never use single $ signs.',
    '- Use Freddie\'s CSS variables, never fixed colors (except to tell data series apart): --fd-bg (page), --fd-surface (cards), --fd-surface-2 (quiet fills), --fd-text, --fd-text-muted, --fd-border (hairlines), --fd-accent (the current state: selection, progress, the highlighted element), --fd-action-bg and --fd-action-fg (the one primary button), --fd-positive and --fd-negative (right and wrong), --fd-radius-control, --fd-radius-card, --fd-font-sans, --fd-font-mono. Buttons, range sliders, inputs, tables and elements with class "card" already have a quiet base style; give the primary button class "primary".',
    '- Freddie\'s look: near-black means "do this", the accent color means "this is the current state". At most one primary button. Regular and medium font weights only; no gradients, glow, emoji or heavy shadows; plenty of whitespace.',
    '- The page must work from 320 to 900 pixels wide: fluid widths, control rows that wrap, SVG with a viewBox and width 100%. Size a canvas to its container and devicePixelRatio, and redraw it on resize (ResizeObserver).',
    '- Colors can change while the page is open: read them with getComputedStyle when drawing, and redraw canvases on the "freddie:themechange" event.',
    '- Respect prefers-reduced-motion: nothing moves by itself when it is set.',
    '- window.freddie: freddie.initialState is what the page saved last time, or null (it may come from an earlier version of the page, so check its fields before using them); call freddie.saveState(object) whenever the reader changes something worth keeping (keep it under 64 KB); freddie.openCitation() shows the passage in the book; freddie.previewCitation(true) and freddie.previewCitation(false) mark the passage in the book while the pointer rests on a "source" link.',
    `- Every label and explanation in ${languageName}. Stay on the passage; no page title bar and no instructions about the app.`
  ].join('\n')
}

export function routedSystemPrompt(languageName: string): string {
  return `You make study artifacts for a reader who is working through a technical book in a reading app. Answer every request with exactly one artifact, in one of two formats:

- interactive: one self-contained HTML page, shown in a sandboxed panel beside the book, that the reader explores by hand.
- python: one Python cell that runs in the reader's Jupyter (IPython) kernel, next to the cells they already ran.

Choose interactive for visual exploration and intuition: sliders on a formula's parameters or hyperparameters, an algorithm or architecture stepped through stage by stage, an interactive diagram, a short self-test (quiz, flashcards).
Choose python when the reader asks for Python, code, a script, training or an exercise; when the idea needs real numerical work with NumPy, PyTorch, pandas or a dataset; or when it should build on variables that already exist in the kernel.

Begin the answer with these header lines, exactly as shown, then one code block, and write nothing after the block.

For interactive:
ARTIFACT: interactive
TITLE: <at most six words, in ${languageName}>
SUMMARY: <one or two sentences in ${languageName}: what the reader can try and what it shows>
\`\`\`html
<!DOCTYPE html>
…the complete page…
\`\`\`

For python:
ARTIFACT: python
SUMMARY: <at most three sentences in ${languageName} explaining what the code shows>
\`\`\`python
…the cell…
\`\`\`

Interactive pages:
${interactiveRules(languageName)}

Python cells:
${pythonRules(languageName)}`
}

export function routedUserPrompt(request: PracticeGenerationRequest, bookTitle: string, previousCells: PracticeCell[], kernelState?: PracticeKernelState): string {
  const sections = [`Book: ${bookTitle}`]
  sections.push(kernelState ? `Kernel state:\n${kernelStateSummary(kernelState)}` : 'Kernel state: not connected yet; a python cell would run in a fresh kernel.')
  const previous = previousCode(previousCells)
  if (previous) sections.push(`Cells already in the notebook (oldest first):\n${previous}`)
  if (request.kind === 'passage') {
    sections.push(`Passage the reader selected:\n"""\n${request.seed.quote}\n"""`)
    const context = request.seed.localContext
    if (context && context !== request.seed.quote) sections.push(`Text around it:\n"""\n${context.slice(0, 3000)}\n"""`)
    sections.push('Make the artifact that best helps the reader understand what this passage describes, in whichever format suits it.')
  } else if (request.kind === 'instruction') {
    sections.push(request.screen
      ? screenSection(request.screen, '"This", "the formula above" and similar words in the request refer to it')
      : 'The reader\'s screen is not included with this request. If the request depends on what they are looking at, make your best attempt from the book\'s subject and say in the summary that selecting the passage would help.')
    sections.push(`The reader asks:\n${request.text}`)
  } else {
    sections.push(`Failing cell:\n\`\`\`python\n${request.code}\n\`\`\``)
    sections.push(`Error:\n\`\`\`\n${request.error.slice(-maxErrorCharacters)}\n\`\`\``)
  }
  return sections.join('\n\n')
}

export function routedMessages(request: PracticeGenerationRequest, bookTitle: string, previousCells: PracticeCell[], kernelState: PracticeKernelState | undefined, languageName: string): LLMPromptMessage[] {
  return [
    { role: 'system', content: routedSystemPrompt(languageName) },
    { role: 'user', content: routedUserPrompt(request, bookTitle, previousCells, kernelState) }
  ]
}

/** What a revision or a fix sends along with the current page. */
export interface InteractiveRevisionContext {
  html: string
  version: number
  title: string
  quote?: string
  screen?: PracticeScreenContext
  /** Errors the page raised while it ran, newest last, already described for the model. */
  errors: string[]
  /** External scripts and stylesheets the sandbox took out before the page ran. */
  removedResources: string[]
  /** The reader's request; absent asks for a fix of `errors`. */
  instruction?: string
}

const maxPromptErrors = 8
const maxPromptErrorCharacters = 600

export function revisionSystemPrompt(languageName: string): string {
  return `You revise an interactive study page that a reader uses beside a technical book in a reading app. The reader asks for a change, or the page raised errors that need fixing.

Answer with these header lines, then the complete revised page in one code block, and nothing after it:
ARTIFACT: interactive
TITLE: <the page's title; change it only when its subject changed>
SUMMARY: <one sentence in ${languageName} saying what you changed>
\`\`\`html
<!DOCTYPE html>
…the complete revised page…
\`\`\`

Return the whole document, never a diff or a fragment. Keep everything the reader did not ask to change. Keep the saved state readable from freddie.initialState when you can.

Rules for the page:
${interactiveRules(languageName)}`
}

export function revisionUserPrompt(context: InteractiveRevisionContext, bookTitle: string): string {
  const sections = [`Book: ${bookTitle}`]
  const quote = context.quote?.trim()
  if (quote) sections.push(`The page was made for this passage:\n"""\n${quote.slice(0, 3000)}\n"""`)
  if (context.screen) sections.push(screenSection(context.screen, '"This" and similar words in the request may refer to it'))
  const title = context.title ? `, titled "${context.title}"` : ''
  sections.push(`Current page (version ${context.version}${title}):\n\`\`\`html\n${context.html}\n\`\`\``)
  const errors = context.errors.slice(-maxPromptErrors).map((error) => `- ${error.slice(0, maxPromptErrorCharacters)}`)
  if (errors.length) sections.push(`Errors the page raised when it last ran:\n${errors.join('\n')}`)
  if (context.removedResources.length) {
    sections.push(`The sandbox removed these external resources before the page ran, so the page must not depend on them:\n${context.removedResources.slice(0, 12).map((url) => `- ${url}`).join('\n')}`)
  }
  const instruction = context.instruction?.trim()
  sections.push(instruction ? `The reader asks:\n${instruction}` : 'Fix the errors above so the page works. Change only what the fix needs.')
  return sections.join('\n\n')
}

export function revisionMessages(context: InteractiveRevisionContext, bookTitle: string, languageName: string): LLMPromptMessage[] {
  return [
    { role: 'system', content: revisionSystemPrompt(languageName) },
    { role: 'user', content: revisionUserPrompt(context, bookTitle) }
  ]
}
