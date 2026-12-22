// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { AgentState, AgentThread } from '../shared/agent'
import { citationDestination, inlineCitationMarkdown } from '../shared/writing'
import { AgentPane } from '../src/agent/AgentPane'

vi.mock('../src/app/context', () => {
  const t = (key: string, ...args: unknown[]) => args.reduce<string>((text, value) => text.replace(/%(@|lld)/, String(value)), key)
  return {
    useApp: () => ({ snapshot: { papers: [] }, t, language: 'en' }),
    useLanguage: () => ({ t, language: 'en' }),
    formatDate: () => 'today'
  }
})

const paperId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const cited = { handle: 's1', kind: 'passage' as const, label: 'Vaswani et al., 2017', paperTitle: 'Attention', citation: { paperId, pageIndex: 1, quotePrefix: 'Attention is all' }, quote: 'Attention is all you need, the whole passage.' }
const thread: AgentThread = {
  version: 1, id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', title: 'Attention', isTitleEditedByUser: false, createdAt: '', updatedAt: '',
  turns: [{
    id: 't1', prompt: 'How does attention scale?', createdAt: '', rawAnswer: '', warnings: ['Planning stopped.'], externalSources: [],
    steps: [{ id: 'st', tool: 'search_and_read_passages', title: 'Read source passages', querySummary: 'attention', resultSummary: 'Verified 1 source passages.', registeredHandles: ['s1'], createdAt: '' }],
    answerMarkdown: `Quadratically ${inlineCitationMarkdown(cited.label, cited.citation)}.`, citations: [cited], citedHandles: ['s1'],
    openQuestionRef: { paperId, paperTitle: 'Attention', itemId: 'i1', question: 'Why?', citation: cited.citation }
  }]
}
const baseState: AgentState = { threads: [{ id: thread.id, title: 'Attention', isTitleEditedByUser: false, preview: '', turnCount: 1, entryPoint: 'agentPane', createdAt: '', updatedAt: '' }], currentThread: thread, running: false, liveSteps: [], partialMarkdown: '', pendingPrompt: '', errorSuggestsSetup: false, focusToken: 0, windowOpen: false }

let root: Root
let container: HTMLDivElement
let emitState: (state: AgentState) => void
let emitPartial: (markdown: string) => void
const agent = { state: vi.fn(), onState: vi.fn(), onPartial: vi.fn(), send: vi.fn(), cancel: vi.fn(), openWindow: vi.fn(), closeWindow: vi.fn(), newThread: vi.fn(), select: vi.fn(), launch: vi.fn(), clearPendingSeed: vi.fn(), removeCollected: vi.fn(), followUp: vi.fn(), clearFollowUp: vi.fn(), clearLaunchContext: vi.fn() }
const popupMenu = vi.fn()
const copyText = vi.fn()
const setResolved = vi.fn(async () => {})

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  agent.state.mockResolvedValue(baseState)
  agent.onState.mockImplementation((listener: (state: AgentState) => void) => { emitState = listener; return () => {} })
  agent.onPartial.mockImplementation((listener: (markdown: string) => void) => { emitPartial = listener; return () => {} })
  Object.defineProperty(window, 'freddie', { configurable: true, value: { agent, learning: { setResolved }, shell: { openExternal: vi.fn(), popupMenu, copyText }, settings: { openSettings: vi.fn() } } })
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})

afterEach(async () => {
  await act(async () => root.unmount())
  container.remove()
  vi.clearAllMocks()
  vi.unstubAllGlobals()
})

async function render(presentation: 'inspector' | 'window' = 'inspector', onOpenCitation = vi.fn(), onQuoteInWriting = vi.fn()) {
  await act(async () => root.render(createElement(AgentPane, { presentation, onOpenCitation, onQuoteInWriting })))
  return { onOpenCitation, onQuoteInWriting }
}

it('shows a grounded turn whose citation links open the whole cited passage', async () => {
  const { onOpenCitation, onQuoteInWriting } = await render()
  expect(container.querySelector('.agent-prompt')?.textContent).toBe('How does attention scale?')
  expect(container.querySelector('.agent-warning')?.textContent).toBe('Planning stopped.')
  // react-markdown keeps the readpaper:// link only because the pane allows it. The citation
  // shows as a numbered chip whose tooltip is the author and page label.
  const link = container.querySelector<HTMLAnchorElement>('.agent-answer a.citation-chip')!
  expect(link.dataset.number).toBe('1')
  expect(link.title).toBe('Vaswani et al., 2017')
  expect(link.getAttribute('href')).toBe(`${citationDestination(cited.citation)}&rpCite=1`)
  // The number is drawn by CSS; the text keeps the label for copying.
  expect(container.querySelector('.agent-answer')?.textContent).toBe('Quadratically (Vaswani et al., 2017).')
  await act(async () => link.click())
  expect(onOpenCitation).toHaveBeenLastCalledWith(citationDestination(cited.citation), undefined, cited.quote)
  expect(container.querySelector('.agent-citation-number')?.textContent).toBe('1')
  await act(async () => container.querySelector<HTMLButtonElement>('.agent-citation-open')!.click())
  expect(onOpenCitation).toHaveBeenLastCalledWith(citationDestination(cited.citation), undefined, cited.quote)
  await act(async () => container.querySelector<HTMLButtonElement>('.agent-citation .plain-icon')!.click())
  expect(onQuoteInWriting).toHaveBeenCalledWith(cited)
  expect(container.querySelector('.agent-citations-title')).toBeNull()
  await act(async () => container.querySelector<HTMLButtonElement>('.agent-resolve')!.click())
  expect(setResolved).toHaveBeenCalledWith(paperId, 'i1', true)
  expect(container.querySelector('.agent-resolve')?.textContent).toBe('Marked as Resolved')
})

it('labels sources the answer did not cite as consulted only', async () => {
  agent.state.mockResolvedValue({ ...baseState, currentThread: { ...thread, turns: [{ ...thread.turns[0], citedHandles: [], answerMarkdown: 'No evidence.' }] } })
  await render()
  expect(container.querySelector('.agent-citations-title')?.textContent).toBe('Consulted, not cited in the answer')
})

it('sends with Return, then shows what the agent is looking up and the streamed answer', async () => {
  await render('window')
  const input = container.querySelector<HTMLTextAreaElement>('.agent-input')!
  expect(document.activeElement).toBe(input)
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, 'Which papers compare optimizers?')
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await act(async () => { input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })) })
  expect(agent.send).toHaveBeenCalledWith('Which papers compare optimizers?')
  await act(async () => emitState({ ...baseState, running: true, pendingPrompt: 'Which papers compare optimizers?', progress: { kind: 'tool', step: 1, maxSteps: 4, tool: 'search_and_read_passages', detail: 'optimizer comparison' } }))
  expect(container.querySelector('.agent-progress')?.textContent).toBe('optimizer comparison')
  await act(async () => emitPartial('Adam and **SGD**'))
  expect(container.querySelector('.live .agent-answer')?.textContent).toBe('Adam and SGD')
  await act(async () => container.querySelector<HTMLButtonElement>('.agent-send.stop')!.click())
  expect(agent.cancel).toHaveBeenCalled()
  // A wide window lists the conversations beside the open one.
  await act(async () => root.render(createElement(AgentPane, { presentation: 'window', wide: true, onOpenCitation: vi.fn() })))
  expect([...container.querySelectorAll('.agent-thread-row .agent-thread-title')].map((row) => row.textContent)).toEqual(['Attention'])
})

it('gives way in the Inspector while the agent has its own window, and offers Settings for setup errors', async () => {
  agent.state.mockResolvedValue({ ...baseState, windowOpen: true })
  await render()
  const buttons = [...container.querySelectorAll('button')].map((button) => button.textContent)
  expect(buttons).toEqual(['Move Back Here', 'Show Window'])
  await act(async () => emitState({ ...baseState, currentThread: null, threads: [], error: 'Choose a research agent model in Settings first.', errorSuggestsSetup: true }))
  expect(container.querySelector('.agent-error')?.textContent).toContain('Settings…')
  expect([...container.querySelectorAll('.agent-starter')].map((button) => button.textContent)).toEqual(['Do newer papers answer my open questions?', 'Compare the trade-offs in papers I read recently.'])
  await act(async () => container.querySelector<HTMLButtonElement>('.agent-starter')!.click())
  expect(agent.launch).toHaveBeenCalledWith({ prompt: 'Do newer papers answer my open questions?', seed: { entryPoint: 'agentPane', echoes: [] }, startsNewThread: true })
})

it('shows what goes with the next question above the input: launch context, collected passages and a follow-up', async () => {
  const otherPaper = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
  agent.state.mockResolvedValue({
    ...baseState,
    pendingSeed: {
      entryPoint: 'readerSelection', selectionQuote: 'The selected passage.', echoes: [],
      collectedSelections: [
        { id: 'c1', paperId, paperTitle: 'Attention', quote: 'Heavy hitters dominate.', citation: { paperId } },
        { id: 'c2', paperId: otherPaper, paperTitle: 'KIVI', quote: 'Keys are quantized per channel.', citation: { paperId: otherPaper } }
      ],
      followUpExcerpt: 'Quantization keeps every token.'
    }
  })
  await render()
  const context = container.querySelector('.agent-composer-context')!
  // Just above the input box, not inside the conversation.
  expect(context.nextElementSibling?.classList.contains('agent-composer')).toBe(true)
  expect(context.querySelector('.agent-context-line')?.textContent).toBe('The selected passage.')
  const chip = context.querySelector<HTMLButtonElement>('button.agent-context-chip')!
  expect(chip.textContent).toBe('2 passages')
  expect(context.querySelector('.follow-up')?.textContent).toBe('“Quantization keeps every token.”')
  expect(context.querySelector('.agent-collected-list')).toBeNull()

  await act(async () => chip.click())
  const rows = [...context.querySelectorAll('.agent-collected-list .agent-context-line')]
  expect(rows.map((row) => row.querySelector('.agent-collected-paper')?.textContent)).toEqual(['Attention', 'KIVI'])
  await act(async () => rows[1].querySelector<HTMLButtonElement>('.plain-icon')!.click())
  expect(agent.removeCollected).toHaveBeenCalledWith('c2')
  await act(async () => context.querySelector<HTMLButtonElement>('.follow-up .plain-icon')!.click())
  expect(agent.clearFollowUp).toHaveBeenCalled()
  await act(async () => context.querySelector<HTMLButtonElement>('.agent-context-line > .plain-icon')!.click())
  expect(agent.clearLaunchContext).toHaveBeenCalled()
})

it('follows up on the part of an answer the reader selected, and shows it above that question', async () => {
  popupMenu.mockResolvedValue('follow-up')
  const { onOpenCitation } = await render()
  const answer = container.querySelector('.agent-answer')!
  const range = document.createRange()
  range.selectNodeContents(answer)
  window.getSelection()!.removeAllRanges()
  window.getSelection()!.addRange(range)
  await act(async () => { answer.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 10, clientY: 20 })) })
  expect(popupMenu).toHaveBeenCalledWith([{ id: 'copy', label: 'Copy' }, { type: 'separator' }, { id: 'follow-up', label: 'Follow Up on This' }], { x: 10, y: 20 })
  expect(agent.followUp).toHaveBeenCalledWith('Quadratically (Vaswani et al., 2017).')

  // Without a selection the menu stays out of the way.
  window.getSelection()!.removeAllRanges()
  popupMenu.mockClear()
  await act(async () => { answer.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })) })
  expect(popupMenu).not.toHaveBeenCalled()

  const followed = { ...thread.turns[0], id: 't2', seed: { entryPoint: 'agentPane' as const, echoes: [], followUpExcerpt: 'Quadratically', collectedSelections: [{ id: 'c1', paperId, paperTitle: 'Attention', quote: 'q', citation: { paperId } }] } }
  await act(async () => emitState({ ...baseState, currentThread: { ...thread, turns: [followed] } }))
  const attachments = container.querySelector('.agent-turn-attachments')!
  expect(attachments.nextElementSibling?.classList.contains('agent-prompt')).toBe(true)
  // One or two passages are listed open; each opens where it was selected.
  expect(attachments.querySelector('.agent-turn-collected')?.textContent).toBe('1 passages')
  const passage = attachments.querySelector<HTMLButtonElement>('.agent-turn-passage')!
  expect(passage.textContent).toBe('qAttention')
  await act(async () => passage.click())
  expect(onOpenCitation).toHaveBeenLastCalledWith(citationDestination({ paperId }), undefined, 'q')
  await act(async () => attachments.querySelector<HTMLButtonElement>('.agent-turn-collected')!.click())
  expect(attachments.querySelector('.agent-turn-passage')).toBeNull()

  // While the answer is coming, the running question shows what went with it.
  await act(async () => emitState({ ...baseState, currentThread: { ...thread, turns: [] }, running: true, pendingPrompt: 'Where else?', runningSeed: followed.seed }))
  const live = container.querySelector('.agent-turn.live')!
  expect(live.querySelector('.agent-turn-attachments + .agent-prompt')?.textContent).toBe('Where else?')
  expect(live.querySelector('.agent-turn-passage')?.textContent).toBe('qAttention')
})

it('groups conversations in a wide window by the paper or writing they started from', async () => {
  const summary = (id: string, title: string, updatedAt: string, extra = {}) => ({ id, title, isTitleEditedByUser: false, preview: '', turnCount: 1, entryPoint: 'agentPane' as const, createdAt: updatedAt, updatedAt, ...extra })
  agent.state.mockResolvedValue({ ...baseState, threads: [
    summary(thread.id, 'Attention', '2026-12-03T00:00:00Z', { paperId, paperTitle: 'Attention Is All You Need' }),
    summary('dddddddd-dddd-4ddd-8ddd-dddddddddddd', 'Open questions', '2026-12-02T00:00:00Z')
  ] })
  await act(async () => root.render(createElement(AgentPane, { presentation: 'window', wide: true, onOpenCitation: vi.fn() })))
  const groups = [...container.querySelectorAll('.agent-thread-group')]
  expect(groups.map((group) => group.querySelector('.agent-thread-group-title')?.textContent)).toEqual(['Attention Is All You Need', 'Whole Library'])
  expect(groups.map((group) => [...group.querySelectorAll('.agent-thread-title')].map((row) => row.textContent))).toEqual([['Attention'], ['Open questions']])

  // One group needs no heading.
  await act(async () => emitState(baseState))
  expect(container.querySelector('.agent-thread-group-title')).toBeNull()
})
