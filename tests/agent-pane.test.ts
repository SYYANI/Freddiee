// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { AgentState, AgentThread } from '../shared/agent'
import { citationDestination, inlineCitationMarkdown } from '../shared/writing'
import { AgentPane } from '../src/agent/AgentPane'

vi.mock('../src/app/context', () => ({
  useApp: () => ({ snapshot: { papers: [] }, t: (key: string, ...args: unknown[]) => args.reduce<string>((text, value) => text.replace(/%(@|lld)/, String(value)), key), language: 'en' }),
  formatDate: () => 'today'
}))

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
const agent = { state: vi.fn(), onState: vi.fn(), onPartial: vi.fn(), send: vi.fn(), cancel: vi.fn(), openWindow: vi.fn(), closeWindow: vi.fn(), newThread: vi.fn(), select: vi.fn(), launch: vi.fn(), clearPendingSeed: vi.fn() }
const setResolved = vi.fn(async () => {})

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  agent.state.mockResolvedValue(baseState)
  agent.onState.mockImplementation((listener: (state: AgentState) => void) => { emitState = listener; return () => {} })
  agent.onPartial.mockImplementation((listener: (markdown: string) => void) => { emitPartial = listener; return () => {} })
  Object.defineProperty(window, 'freddie', { configurable: true, value: { agent, learning: { setResolved }, shell: { openExternal: vi.fn() }, settings: { openSettings: vi.fn() } } })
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
  // react-markdown keeps the readpaper:// link only because the pane allows it.
  const link = container.querySelector<HTMLAnchorElement>('.agent-answer a.citation-link')!
  expect(link.getAttribute('href')).toBe(citationDestination(cited.citation))
  await act(async () => link.click())
  expect(onOpenCitation).toHaveBeenLastCalledWith(citationDestination(cited.citation), 'Attention is all', cited.quote)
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
  expect(buttons).toEqual(['Show Window', 'Move Back Here'])
  await act(async () => emitState({ ...baseState, currentThread: null, threads: [], error: 'Choose a research agent model in Settings first.', errorSuggestsSetup: true }))
  expect(container.querySelector('.agent-error')?.textContent).toContain('Settings…')
  expect([...container.querySelectorAll('.agent-starter')].map((button) => button.textContent)).toEqual(['Do newer papers answer my open questions?', 'Compare the trade-offs in papers I read recently.'])
  await act(async () => container.querySelector<HTMLButtonElement>('.agent-starter')!.click())
  expect(agent.launch).toHaveBeenCalledWith({ prompt: 'Do newer papers answer my open questions?', seed: { entryPoint: 'agentPane', echoes: [] }, startsNewThread: true })
})
