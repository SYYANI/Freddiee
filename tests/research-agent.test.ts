import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { JSDOM } from 'jsdom'
import { afterEach, describe, expect, it } from 'vitest'
import { agentThreadGroups, defaultThreadTitle, hasExplicitExternalIntent, maxCollectedSelections, neutralizeHandles, renderCitationChips, stripPaperLinks, threadSummary, verifyCitations, type AgentCitation, type AgentState, type AgentThreadSummary } from '../shared/agent'
import { looksLikeAgentQuestion, submitsToAgent } from '../shared/home'
import type { LearningEvent, PaperLearningRecord } from '../shared/learning'
import type { Attachment, Paper } from '../shared/types'
import { citationDestination, inlineCitationMarkdown } from '../shared/writing'
import { AgentService, decodePlan, plannerMaxTokens, runAgentTurn, sanitizeAgentLaunch, sanitizeAgentSelection, type AgentModel } from '../electron/main/agent'
import { AgentStore } from '../electron/main/agentStore'
import { AgentCitationRegistry, AgentToolkit, memoryMatchScore, PassageIndexStore, type AgentToolExecutor, type AgentToolkitDependencies } from '../electron/main/agentToolkit'
import { LearningEchoIndex } from '../electron/main/learningEchoes'
import { RouteError, resolveAgentRoute, type CompletionRequest, type ResolvedRoute } from '../electron/main/llm'
import { htmlPassageBlocks, pdfPassageBlocks, rankedPassageHits, searchPassages, type PassageIndex } from '../electron/main/passageIndex'
import type { PassageBlockBuilder } from '../electron/main/passageIndexClient'
import type { SecretStore } from '../electron/main/secrets'
import { builtInProviders, FreddieStore, migrateDatabase } from '../electron/main/store'
import { resolveElementPath } from '../src/readers/htmlAnchors'

const ids = {
  paperA: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  paperB: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  html: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
  pdf: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
}
const date = '2026-11-01T00:00:00.000Z'
const roots: string[] = []
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))) })
async function temporaryRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'freddie-agent-'))
  roots.push(root)
  return root
}

const citation = (overrides: Partial<AgentCitation> = {}): AgentCitation => ({
  handle: 's1', kind: 'passage', label: 'Vaswani et al., 2017, p. 2', paperTitle: 'Attention', citation: { paperId: ids.paperA, pageIndex: 1, quotePrefix: 'Attention is all' }, quote: 'Attention is all you need.', ...overrides
})
const route: ResolvedRoute = { providerId: 'p', providerName: 'P', modelId: 'm', modelName: 'model-x', baseURL: 'https://example.org/v1', apiStyle: 'chat-completions', apiKey: 'secret' }
const t = (key: string, ...args: unknown[]): string => args.reduce<string>((text, value) => text.replace(/%(\d\$)?(@|lld|d)/, String(value)), key)

describe('citation grounding', () => {
  it('links known handles, removes invented ones and links the model wrote itself', () => {
    const registry = [citation(), citation({ handle: 's2', label: 'Hinton, 2015', citation: { paperId: ids.paperB } })]
    const raw = 'Attention helps [s1, s2]. A made-up claim [s99]. See [the paper](readpaper://paper/' + ids.paperB + '?p=3 "x") and <readpaper://paper/' + ids.paperA + '>.\n[1]: readpaper://paper/' + ids.paperA + '\nDone [s2].'
    const verified = verifyCitations(raw, registry)
    expect(verified.citedHandles).toEqual(['s1', 's2'])
    expect(verified.strippedHandles).toEqual(['s99'])
    expect(verified.strippedLinkCount).toBe(3)
    expect(verified.markdown).toContain(`[Vaswani et al., 2017, p. 2](${citationDestination(registry[0].citation)} "Attention is all")`)
    expect(verified.markdown).toContain('A made-up claim.')
    expect(verified.markdown).toContain('See the paper and .')
    expect(verified.markdown).not.toContain('[1]:')
    // Only links made from handles remain.
    expect(verified.markdown.match(/readpaper:\/\//g)).toHaveLength(3)
    expect(verified.orderedCitations.map((item) => item.handle)).toEqual(['s1', 's2'])
  })

  it('keeps uncited citations after the cited ones and leaves an existing link alone', () => {
    const registry = [citation(), citation({ handle: 's2' })]
    const verified = verifyCitations('Only [s2]. And [s1](https://example.org).', registry)
    expect(verified.citedHandles).toEqual(['s2'])
    expect(verified.orderedCitations.map((item) => item.handle)).toEqual(['s2', 's1'])
    expect(verified.markdown).toContain('[s1](https://example.org)')
  })

  it('turns an earlier turn’s handles into labels before the model sees them again', () => {
    expect(neutralizeHandles('As shown [s1], and [s7].', [citation()])).toBe('As shown (Vaswani et al., 2017, p. 2), and.')
    expect(stripPaperLinks('[x](readpaper://paper/abc)').text).toBe('x')
  })
})

describe('citation chips', () => {
  it('numbers citations by place, collapses repeats and keeps the label as the title', () => {
    const page47 = { paperId: ids.paperA, pageIndex: 46, quotePrefix: 'x is shifted' }
    const page47Again = { paperId: ids.paperA, pageIndex: 46, quotePrefix: 'another passage' }
    const page48 = { paperId: ids.paperA, pageIndex: 47, quotePrefix: 'two tensors' }
    const whole = { paperId: ids.paperB }
    const markdown = 'Targets shift right ' + inlineCitationMarkdown('塞巴斯蒂安·拉施卡, p. 47', page47) + ' '
      + inlineCitationMarkdown('塞巴斯蒂安·拉施卡, p. 47', page47Again) + '. Two tensors ' + inlineCitationMarkdown('Raschka, p. 48', page48)
      + ' ' + inlineCitationMarkdown('Other "quoted"', whole) + '; again ' + inlineCitationMarkdown('Raschka [ed.], p. 47', page47) + '.'

    const rendered = renderCitationChips(markdown)

    expect(rendered.numbers.get(citationDestination(page47))).toBe(1)
    expect(rendered.numbers.get(citationDestination(page48))).toBe(2)
    expect(rendered.numbers.get(citationDestination(whole))).toBe(3)
    expect(rendered.markdown).toBe(
      `Targets shift right [1](${citationDestination(page47)}&rpCite=1 "塞巴斯蒂安·拉施卡, p. 47"). `
      + `Two tensors [2](${citationDestination(page48)}&rpCite=2 "Raschka, p. 48") `
      + `[3](${citationDestination(whole)}?rpCite=3 "Other \\"quoted\\""); `
      + `again [1](${citationDestination(page47)}&rpCite=1 "Raschka [ed.], p. 47").`
    )
    expect(renderCitationChips('No citations [here](https://example.org).').markdown).toBe('No citations [here](https://example.org).')
  })
})

describe('planning', () => {
  it('reads a plan from fenced or wrapped JSON and drops unknown tools', () => {
    expect(decodePlan('Sure:\n```json\n{"done":false,"calls":[{"tool":"find_papers","query":"saddle"},{"tool":"delete_everything"}]}\n```'))
      .toEqual({ done: false, needExternalSearch: undefined, calls: [{ tool: 'find_papers', query: 'saddle', paperId: undefined, writingId: undefined }] })
    expect(decodePlan('no plan here')).toBeUndefined()
    expect(decodePlan('[1, 2]')).toBeUndefined()
  })

  it('gives plans a small budget unless the model reasons first', () => {
    expect(plannerMaxTokens({})).toBe(1200)
    expect(plannerMaxTokens({ maxTokens: 8000 })).toBe(2000)
    expect(plannerMaxTokens({ maxTokens: 8000, thinkingMode: 'enabled' })).toBe(8000)
    expect(plannerMaxTokens({ reasoningEffort: 'high' })).toBeUndefined()
  })

  it('opens the web only when the reader asks for it', () => {
    expect(hasExplicitExternalIntent('请联网找找最新论文')).toBe(true)
    expect(hasExplicitExternalIntent('Search the web for follow-ups')).toBe(true)
    expect(hasExplicitExternalIntent('这项研究的外部效度如何？')).toBe(false)
  })

  it('titles a thread with the first line of the prompt', () => {
    expect(defaultThreadTitle('  How   does\nattention scale? ')).toBe('How does attention scale?')
    expect(defaultThreadTitle('x'.repeat(60))).toBe('x'.repeat(48) + '…')
  })
})

describe('Home', () => {
  it('sends questions to the agent but not pasted titles', () => {
    expect(looksLikeAgentQuestion('attention')).toBe(false)
    expect(looksLikeAgentQuestion('How do these papers differ')).toBe(true)
    expect(looksLikeAgentQuestion('哪些论文讨论了鞍点？')).toBe(true)
    const titles = ['What Matters in Transformers? Not All Attention Is Needed']
    expect(submitsToAgent('What matters in transformers?', titles)).toBe(false)
    expect(submitsToAgent('Which papers compare optimizers?', titles)).toBe(true)
  })
})

describe('passage index', () => {
  const html = `<html><head><title>x</title></head><body>
    <h1>Attention</h1>
    <section><h2>Method</h2>
      <p>Scaled dot-product attention divides by the square root of the key dimension.</p>
      <p class="rp-translation-block">缩放点积注意力。</p>
      <div data-rp-hidden="true"><p>Hidden paragraph about attention.</p></div>
      <ul><li><p>Nested item paragraph about heads.</p></li></ul>
    </section>
    <h2>Results</h2><p>Multi-head attention improves translation quality.</p>
  </body></html>`

  it('extracts semantic blocks with the reader’s own anchors and section paths', () => {
    const blocks = htmlPassageBlocks(html, ids.html)
    expect(blocks.map((block) => [block.kind, block.text, block.sectionPath])).toEqual([
      ['heading', 'Attention', ['Attention']],
      ['heading', 'Method', ['Attention', 'Method']],
      ['paragraph', 'Scaled dot-product attention divides by the square root of the key dimension.', ['Attention', 'Method']],
      ['paragraph', 'Nested item paragraph about heads.', ['Attention', 'Method']],
      ['heading', 'Results', ['Attention', 'Results']],
      ['paragraph', 'Multi-head attention improves translation quality.', ['Attention', 'Results']]
    ])
    // The reader resolves each anchor to the same element.
    const document = new JSDOM(html).window.document
    for (const block of blocks) expect(resolveElementPath(document, block.htmlSelector!)?.textContent?.replace(/\s+/g, ' ').trim()).toBe(block.text)
  })

  it('ranks across papers by library-wide rarity and spreads hits over papers', async () => {
    const a: PassageIndex = { version: 1, paperId: ids.paperA, fingerprint: '', createdAt: date, blocks: htmlPassageBlocks(html, ids.html) }
    const b: PassageIndex = { version: 1, paperId: ids.paperB, fingerprint: '', createdAt: date, blocks: pdfPassageBlocks(['Saddle points slow gradient descent.', 'Attention to saddle points.', 'x'], ids.pdf) }
    expect(b.blocks).toHaveLength(2)
    const hits = await rankedPassageHits('saddle points', [a, b], 6, 1)
    expect(hits.map(({ paperId, hit }) => [paperId, hit.block.pageIndex])).toEqual([[ids.paperB, 0]])
    const single = searchPassages('square root', a.blocks)
    expect(single[0].block.text).toContain('square root')
    expect(single[0].previous.map((block) => block.text)).toEqual(['Method'])
    expect(searchPassages('', a.blocks)).toEqual([])
  })
})

it('scores memory by whole query or word coverage, never by one common word', () => {
  expect(memoryMatchScore('Saddle points are unstable', 'saddle points')).toBe(1)
  expect(memoryMatchScore('Escaping saddles needs noise', 'saddle noise')).toBe(1)
  expect(memoryMatchScore('The model is large', 'model curvature escape')).toBe(0)
  expect(memoryMatchScore('', 'x')).toBe(0)
})

it('matches a question against past actions, still not on one shared phrase', async () => {
  const event: LearningEvent = { id: 'e', subject: 'e', paperID: ids.paperA.toUpperCase(), kind: 'note', occurredAt: date, isBackfilled: false, quote: 'Curvature near a saddle determines escape.', text: 'Saddle curvature' }
  const index = new LearningEchoIndex([event])
  expect(await index.match({ text: 'Does curvature decide the escape from a saddle?', limit: 6 }, new Set())).toHaveLength(1)
  expect(await index.match({ text: 'saddle curvature', limit: 6 }, new Set())).toEqual([])
})

// MARK: Turns

function stubModel(plans: Array<string | Error>, answer: string): AgentModel & { requests: CompletionRequest[] } {
  const requests: CompletionRequest[] = []
  return {
    requests,
    complete: async (request) => {
      requests.push(request)
      const next = plans.shift() ?? '{"done":true,"calls":[]}'
      if (next instanceof Error) throw next
      return { text: next, sources: [] }
    },
    completeStreaming: async (request, onText) => {
      requests.push(request)
      onText(answer.slice(0, 10))
      return { text: answer, sources: [{ url: 'https://example.org', title: 'Example' }] }
    }
  }
}

function stubToolkit(calls: string[]): AgentToolExecutor {
  return {
    bootstrap: () => '',
    execute: async (call, registry) => {
      calls.push(call.tool)
      const handle = call.tool === 'search_and_read_passages' ? registry.register('passage', 'Vaswani et al., 2017', 'Attention', { paperId: ids.paperA, pageIndex: 0 }, 'Attention is all you need.') : undefined
      return { step: { id: call.tool, tool: call.tool, title: call.tool, querySummary: call.query ?? '', resultSummary: '', registeredHandles: handle ? [handle] : [], createdAt: date }, observation: handle ? `[${handle}] passage` : 'nothing' }
    }
  }
}

async function turn(model: AgentModel, calls: string[], overrides: Partial<Parameters<typeof runAgentTurn>[0]> = {}) {
  return runAgentTurn({
    prompt: 'How does attention scale?', priorTurns: [], toolkit: stubToolkit(calls), route, languageName: 'English',
    externalSearchAllowed: false, model, t, signal: new AbortController().signal,
    onProgress: () => {}, onStep: () => {}, onPartial: () => {}, ...overrides
  })
}

describe('turns', () => {
  it('plans, runs tools, and grounds the streamed answer in what the tools read', async () => {
    const model = stubModel(['{"done":false,"calls":[{"tool":"search_and_read_passages","query":"attention scaling"},{"tool":"search_and_read_passages","query":"attention scaling"}]}'], 'It scales quadratically [s1]. Not [s9].')
    const calls: string[] = []
    const result = await turn(model, calls)
    // The repeated call runs once; the second plan defaults to done.
    expect(calls).toEqual(['search_and_read_passages'])
    expect(result.citedHandles).toEqual(['s1'])
    expect(result.answerMarkdown).toMatch(/^It scales quadratically \[Vaswani et al\., 2017\]\(readpaper:/)
    expect(result.answerMarkdown).toContain('Not.')
    expect(result.externalSources).toEqual([{ url: 'https://example.org', title: 'Example' }])
    // A plan's sampling is fixed; the answer gets the default.
    expect(model.requests[0].temperature).toBe(0.1)
    expect(model.requests[0].maxTokens).toBe(1200)
    expect(model.requests.at(-1)?.temperature).toBe(0.2)
    expect(model.requests.at(-1)?.webSearch).toBe(false)
    expect(JSON.stringify(model.requests.at(-1)?.messages)).toContain('[s1] Vaswani et al., 2017')
  })

  it('falls back to memory and full text when a model cannot plan, and warns when later planning fails', async () => {
    const calls: string[] = []
    await turn(stubModel(['I will look into it.'], 'Answer.'), calls, { seed: { entryPoint: 'writingCompanion', echoes: [], writingId: ids.paperA } })
    expect(calls).toEqual(['read_writing_context', 'recall_reader_memory', 'search_and_read_passages'])
    const later = await turn(stubModel(['{"calls":[{"tool":"find_papers","query":"x"}]}', new Error('offline')], 'Answer.'), [])
    expect(later.warnings).toEqual(['The agent stopped planning early and answered from the evidence gathered so far.'])
    await expect(turn(stubModel([new Error('unauthorized')], 'x'), [])).rejects.toThrow('unauthorized')
  })

  it('uses web search only when allowed, asked for, and supported by the protocol', async () => {
    const asked = '{"done":true,"need_external_search":true,"calls":[]}'
    expect((await turn(stubModel([asked], 'a'), [])).warnings).toEqual(['External search is disabled for the research agent in Settings.'])
    expect((await turn(stubModel([asked], 'a'), [], { externalSearchAllowed: true })).warnings).toEqual(['Live web search requires the selected agent model to use the Responses API or the Anthropic Messages API.'])
    const model = stubModel([asked], 'a')
    await turn(model, [], { externalSearchAllowed: true, route: { ...route, apiStyle: 'responses' } })
    expect(model.requests.at(-1)?.webSearch).toBe(true)
  })

  it('stops when cancelled', async () => {
    const controller = new AbortController()
    controller.abort()
    await expect(turn(stubModel([], 'a'), [], { signal: controller.signal })).rejects.toThrow()
  })
})

describe('conversations', () => {
  async function service(model: AgentModel, options: { resolveRoute?: () => Promise<ResolvedRoute> } = {}) {
    const root = await temporaryRoot()
    const store = new AgentStore(join(root, 'Agent'))
    const states: AgentState[] = []
    const partials: string[] = []
    const agent = new AgentService({
      store, settings: () => ({ targetLanguage: 'zh-CN', agentWebSearch: false }), resolveRoute: options.resolveRoute ?? (async () => route),
      makeToolkit: () => stubToolkit([]), model, translator: () => t,
      emit: (channel, payload) => { if (channel === 'agent:state') states.push(payload as AgentState); else partials.push(payload as string) }
    })
    const settled = async (): Promise<AgentState> => {
      for (let attempt = 0; attempt < 200 && (await agent.state()).running; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 5))
      return agent.state()
    }
    return { root, store, agent, states, partials, settled }
  }

  it('launches into a new thread, saves the turn and restores the open thread', async () => {
    const { root, agent, partials, settled } = await service(stubModel(['{"done":false,"calls":[{"tool":"search_and_read_passages","query":"q"}]}'], 'Answer [s1].'))
    await agent.launch({ prompt: 'Which papers discuss attention?', seed: { entryPoint: 'homeOmnibar', echoes: [] } })
    const state = await settled()
    expect(state.error).toBeUndefined()
    expect(state.currentThread?.title).toBe('Which papers discuss attention?')
    expect(state.currentThread?.turns).toHaveLength(1)
    expect(state.currentThread?.turns[0].seed?.entryPoint).toBe('homeOmnibar')
    expect(state.threads).toHaveLength(1)
    expect(partials.length).toBeGreaterThan(0)
    const reopened = new AgentStore(join(root, 'Agent'))
    expect(await reopened.selectedThreadId()).toBe(state.currentThread?.id)
    expect((await reopened.load(state.currentThread!.id)).turns[0].citedHandles).toEqual(['s1'])
  })

  it('keeps the context for the next question when launched without a prompt', async () => {
    const { agent, settled } = await service(stubModel([], 'Answer.'))
    const seed = { entryPoint: 'readerSelection' as const, selectionQuote: 'A passage.', echoes: [] }
    await agent.launch({ prompt: '', seed })
    const waiting = await agent.state()
    expect(waiting.pendingSeed).toEqual(seed)
    expect(waiting.focusToken).toBe(1)
    await agent.send('And then?')
    const done = await settled()
    expect(done.pendingSeed).toBeUndefined()
    expect(done.currentThread?.turns[0].seed).toEqual(seed)
  })

  it('reports a missing model as a setup problem and replaces a running turn', async () => {
    const failing = await service(stubModel([], 'x'), { resolveRoute: async () => { throw new RouteError('Choose a research agent model in Settings first.') } })
    await failing.agent.send('Hello?')
    expect(await failing.agent.state()).toMatchObject({ error: 'Choose a research agent model in Settings first.', errorSuggestsSetup: true, running: false })

    let release!: () => void
    const blocked = new Promise<void>((resolve) => { release = resolve })
    const slow: AgentModel = {
      complete: async () => { await blocked; return { text: '{"done":true,"calls":[]}', sources: [] } },
      completeStreaming: async () => ({ text: 'Second answer.', sources: [] })
    }
    const { agent, settled } = await service(slow)
    await agent.launch({ prompt: 'First?', seed: { entryPoint: 'agentPane', echoes: [] } })
    const first = (await agent.state()).currentThread!.id
    await agent.launch({ prompt: 'Second?', seed: { entryPoint: 'agentPane', echoes: [] } })
    release()
    const state = await settled()
    expect(state.currentThread?.id).not.toBe(first)
    expect(state.currentThread?.turns.map((item) => item.answerMarkdown)).toEqual(['Second answer.'])
    await agent.select(first)
    expect((await agent.state()).currentThread?.turns).toEqual([])
  })

  it('collects passages once each, keeps them across conversations and sends them with the next question', async () => {
    const { agent, states, settled } = await service(stubModel([], 'Answer.'))
    const passage = (quote: string) => ({ id: crypto.randomUUID(), paperId: ids.paperA, paperTitle: 'Attention', quote, citation: { paperId: ids.paperA, pageIndex: 1 } })
    agent.collect(passage('First passage.'))
    agent.collect(passage('  First passage.  '))
    agent.collect(passage('Second passage.'))
    agent.collect(passage('   '))
    expect((await agent.state()).pendingSeed?.collectedSelections?.map((item) => item.quote)).toEqual(['First passage.', 'Second passage.'])

    // Starting or switching conversations keeps what the reader gathered.
    await agent.newThread()
    const first = (await agent.state()).currentThread!.id
    await agent.newThread()
    await agent.select(first)
    expect((await agent.state()).pendingSeed?.collectedSelections).toHaveLength(2)

    // A launch from another surface takes the collection along.
    await agent.launch({ prompt: '', seed: { entryPoint: 'readerEchoes', paperId: ids.paperB, paperTitle: 'Saddle Points', echoes: [] } })
    expect((await agent.state()).pendingSeed).toMatchObject({ entryPoint: 'readerEchoes', paperId: ids.paperB })
    expect((await agent.state()).pendingSeed?.collectedSelections).toHaveLength(2)

    // Removing the launch context keeps the collection and the follow-up.
    agent.followUp('  the last point  ')
    expect((await agent.state()).pendingSeed?.followUpExcerpt).toBe('the last point')
    agent.clearLaunchContext()
    const kept = (await agent.state()).pendingSeed
    expect(kept?.paperId).toBeUndefined()
    expect(kept?.collectedSelections).toHaveLength(2)
    expect(kept?.followUpExcerpt).toBe('the last point')

    await agent.send('How do they compare?')
    const done = await settled()
    // The running turn shows what went with the question until the answer keeps it.
    const running = states.find((state) => state.running && state.pendingPrompt === 'How do they compare?')
    expect(running?.pendingSeed).toBeUndefined()
    expect(running?.runningSeed?.collectedSelections?.map((item) => item.quote)).toEqual(['First passage.', 'Second passage.'])
    expect(done.runningSeed).toBeUndefined()
    expect(done.pendingSeed).toBeUndefined()
    expect(done.currentThread?.turns[0].seed?.collectedSelections).toHaveLength(2)
    expect(done.currentThread?.turns[0].seed?.followUpExcerpt).toBe('the last point')

    for (let index = 0; index < maxCollectedSelections + 3; index += 1) agent.collect(passage(`Passage ${index}`))
    expect((await agent.state()).pendingSeed?.collectedSelections).toHaveLength(maxCollectedSelections)
    for (const item of (await agent.state()).pendingSeed!.collectedSelections!) agent.removeCollected(item.id)
    expect((await agent.state()).pendingSeed).toBeUndefined()
  })

  it('rebuilds an older index so conversations carry the paper they started from', async () => {
    const { root, store } = await service(stubModel([], 'x'))
    const thread = await store.create({ entryPoint: 'readerSelection', paperId: ids.paperA, paperTitle: 'Attention', echoes: [] }, 'About attention')
    const legacy = { ...threadSummary(thread), paperId: undefined, paperTitle: undefined }
    await writeFile(join(root, 'Agent', 'index.json'), JSON.stringify({ version: 1, threads: [legacy] }))
    expect((await store.list()).map((summary) => [summary.paperId, summary.paperTitle])).toEqual([[ids.paperA, 'Attention']])
  })

  it('renames, deletes, and never overwrites a conversation from a newer version', async () => {
    const { root, store, agent } = await service(stubModel([], 'x'))
    await agent.newThread()
    const id = (await agent.state()).currentThread!.id
    await agent.rename(id, '  Saddles  ')
    expect((await agent.state()).currentThread).toMatchObject({ title: 'Saddles', isTitleEditedByUser: true })
    const path = join(root, 'Agent', 'threads', `${id}.json`)
    await writeFile(path, JSON.stringify({ ...JSON.parse(await readFile(path, 'utf8')), version: 2 }))
    await agent.rename(id, 'Other')
    expect((await agent.state()).error).toBe('This conversation was saved by a newer version of Freddie and cannot be modified.')
    await agent.remove(id)
    expect(await agent.state()).toMatchObject({ currentThread: null, threads: [] })
    expect(await store.list()).toEqual([])
  })
})

it('checks launch requests from a renderer field by field', () => {
  const request = sanitizeAgentLaunch({
    prompt: 42, startsNewThread: false,
    seed: { entryPoint: 'evil', paperId: 'not-a-uuid', selectionQuote: 'x'.repeat(9000), echoes: [{ paperId: ids.paperA.toUpperCase(), citation: { paperId: ids.paperA, pageIndex: -1 } }, { paperId: ids.paperB }], openQuestion: { paperId: ids.paperA, question: '' } }
  })
  expect(request).toMatchObject({ prompt: '', startsNewThread: false, seed: { entryPoint: 'agentPane', paperId: undefined, openQuestion: undefined } })
  expect(request.seed.selectionQuote).toHaveLength(8000)
  expect(request.seed.echoes).toEqual([{ eventId: '', paperId: ids.paperA, paperTitle: '', citation: { paperId: ids.paperA, attachmentId: undefined, pageIndex: undefined, htmlSelector: undefined, quotePrefix: undefined }, quote: undefined, userText: undefined, conceptName: undefined }])
})

it('checks collected passages from a renderer field by field', () => {
  expect(sanitizeAgentSelection({ paperId: 'nope', quote: 'x', citation: { paperId: ids.paperA } })).toBeUndefined()
  expect(sanitizeAgentSelection({ paperId: ids.paperA, quote: '  ', citation: { paperId: ids.paperA } })).toBeUndefined()
  const selection = sanitizeAgentSelection({ id: 'chosen-by-page', paperId: ids.paperA.toUpperCase(), paperTitle: 7, quote: 'q'.repeat(9000), citation: { paperId: ids.paperA, pageIndex: 2 } })
  expect(selection).toMatchObject({ paperId: ids.paperA, paperTitle: '', citation: { paperId: ids.paperA, pageIndex: 2 } })
  expect(selection?.id).not.toBe('chosen-by-page')
  expect(selection?.quote).toHaveLength(8000)
})

it('groups conversations by the paper or writing they started from, newest group first', () => {
  const summary = (seconds: number, extra: Partial<AgentThreadSummary> = {}): AgentThreadSummary => ({
    id: `t${seconds}`, title: `T${seconds}`, isTitleEditedByUser: false, preview: '', turnCount: 1, entryPoint: 'agentPane',
    createdAt: new Date(seconds * 1000).toISOString(), updatedAt: new Date(seconds * 1000).toISOString(), ...extra
  })
  const groups = agentThreadGroups([
    summary(50, { paperId: ids.paperA, paperTitle: 'Renamed Later' }),
    summary(40),
    summary(30, { writingId: ids.html, writingTitle: 'Draft' }),
    summary(20, { paperId: ids.paperA, paperTitle: 'Original Title' }),
    summary(10)
  ])
  expect(groups.map((group) => group.key)).toEqual([`paper:${ids.paperA}`, 'library', `writing:${ids.html}`])
  expect(groups[0]).toMatchObject({ kind: 'paper', title: 'Renamed Later' })
  expect(groups[0].threads.map((item) => item.title)).toEqual(['T50', 'T20'])
  expect(groups[1].title).toBeUndefined()
  expect(groups[1].threads.map((item) => item.title)).toEqual(['T40', 'T10'])
  expect(groups[2].title).toBe('Draft')
})

it('hands collected passages to the model as citable passages and a follow-up as context only', () => {
  const toolkit = new AgentToolkit({
    papers: [], attachments: [], notes: [], attachmentPath: () => '', memory: async () => ({ events: [], records: [] }), memoryEchoes: async () => [],
    outline: async () => undefined, writings: { loadAll: async () => [], loadMarkdown: async () => '' },
    passages: new PassageIndexStore(join(tmpdir(), 'unused'), async () => []), translator: t
  })
  const registry = new AgentCitationRegistry()
  const observation = toolkit.bootstrap({
    entryPoint: 'readerSelection', echoes: [],
    collectedSelections: [
      { id: '1', paperId: ids.paperA, paperTitle: 'Paper A', quote: 'Heavy hitters dominate attention mass.', localContext: 'Section 3 explains why.', citation: { paperId: ids.paperA, pageIndex: 2 } },
      { id: '2', paperId: ids.paperB, paperTitle: 'Paper B', quote: 'Quantized caches lose recall on long inputs.', citation: { paperId: ids.paperB, pageIndex: 0 } }
    ],
    followUpExcerpt: 'the second trade-off you listed'
  }, registry)
  expect(registry.items.map((item) => [item.handle, item.citation.paperId])).toEqual([['s1', ids.paperA], ['s2', ids.paperB]])
  expect(observation).toContain('Passages the reader collected for this question (2):')
  expect(observation).toContain('Reader selection [s1] (Paper A): "Heavy hitters dominate attention mass."')
  expect(observation).toContain('Nearby context: Section 3 explains why.')
  expect(observation).toContain('Reader selection [s2] (Paper B)')
  // Same lines as native Freddie, so both apps give the model the same context.
  expect(observation).toContain('The reader is following up on this part of your previous answer — context only, not citable: "the second trade-off you listed"')
})

// MARK: Tools over a real library

describe('toolkit', () => {
  async function library() {
    const root = await temporaryRoot()
    const store = new FreddieStore(root)
    await store.initialize()
    const paper = (id: string, title: string): Paper => ({ id, title, authors: ['Ashish Vaswani', 'Noam Shazeer', 'Niki Parmar'], categories: [], tags: [], abstract: `${title} abstract.`, isFavorite: false, publishedAt: '2017-06-12T00:00:00Z', createdAt: date, modifiedAt: date })
    const htmlAttachment: Attachment = { id: ids.html, paperId: ids.paperA, kind: 'html', source: 'arxivHTML', filename: 'paper.html', createdAt: date }
    await store.addPaper(paper(ids.paperA, 'Attention Is All You Need'), [htmlAttachment])
    await store.addPaper(paper(ids.paperB, 'Saddle Points'), [])
    await mkdir(store.paperDirectory(ids.paperA), { recursive: true })
    await writeFile(store.attachmentPath(ids.paperA, ids.html), '<html><body><h1>Intro</h1><p>Self-attention relates positions of a single sequence.</p><h2>Model</h2><p>The encoder maps an input sequence to continuous representations.</p></body></html>')
    let builds = 0
    const builder: PassageBlockBuilder = async (source, attachmentId) => {
      builds += 1
      return source.kind === 'html' ? htmlPassageBlocks(source.html, attachmentId) : []
    }
    const passages = new PassageIndexStore(join(root, 'Agent', 'passages'), builder)
    const events: LearningEvent[] = [{ id: 'q1', subject: 'q1', paperID: ids.paperB.toUpperCase(), kind: 'question', occurredAt: date, isBackfilled: false, quote: 'Saddle points slow descent.', text: 'Why are saddle points slow?', pageIndex: 3 }]
    const records: PaperLearningRecord[] = [{ version: 1, paperID: ids.paperB.toUpperCase(), processedEventIDs: ['q1'], nextItemNumber: 2, items: [{ id: 'i1', kind: 'question', title: 'Why are saddle points slow?', isResolved: false, isResolvedByUser: false, evidence: ['q1'], createdAt: date, updatedAt: date }] }]
    const deps = (): AgentToolkitDependencies => ({
      papers: [...store.database.papers], attachments: [...store.database.attachments], notes: [],
      attachmentPath: (attachment) => store.attachmentPath(attachment.paperId, attachment.id),
      memory: async () => ({ events, records }), memoryEchoes: async () => [],
      outline: async () => undefined,
      writings: { loadAll: async () => [], loadMarkdown: async () => '' },
      passages, translator: t
    })
    return { root, deps, builds: () => builds }
  }

  it('searches the library, registers the hit block only, and stores the index outside the paper folder', async () => {
    const { root, deps, builds } = await library()
    const registry = new AgentCitationRegistry()
    const output = await new AgentToolkit(deps()).execute({ tool: 'search_and_read_passages', query: 'encoder sequence' }, registry, new AbortController().signal)
    expect(output.step.registeredHandles[0]).toBe('s1')
    expect(registry.items[0]).toMatchObject({ handle: 's1', label: 'Vaswani et al., 2017', paperTitle: 'Attention Is All You Need', quote: 'The encoder maps an input sequence to continuous representations.' })
    expect(registry.items[0].citation).toMatchObject({ paperId: ids.paperA, attachmentId: ids.html, htmlSelector: 'rp-path:3' })
    expect(output.observation).toContain('Surrounding context (not covered by [s1])')
    expect(JSON.parse(await readFile(join(root, 'Agent', 'passages', `${ids.paperA}.json`), 'utf8')).blocks).toHaveLength(4)
    // A later turn reads the stored index instead of building it again.
    await new AgentToolkit(deps()).execute({ tool: 'search_and_read_passages', query: 'self-attention' }, new AgentCitationRegistry(), new AbortController().signal)
    expect(builds()).toBe(1)
    const outline = await new AgentToolkit(deps()).execute({ tool: 'read_paper_outline', paperId: ids.paperA }, new AgentCitationRegistry(), new AbortController().signal)
    expect(outline.observation).toContain('- Intro\n  - Model')
  })

  it('recalls open questions from the records and finds papers by metadata', async () => {
    const { deps } = await library()
    const registry = new AgentCitationRegistry()
    const toolkit = new AgentToolkit(deps())
    const memory = await toolkit.execute({ tool: 'recall_reader_memory', query: 'saddle points' }, registry, new AbortController().signal)
    expect(memory.observation).toContain('(open question) in "Saddle Points"')
    expect(registry.items[0]).toMatchObject({ kind: 'openQuestion', citation: { paperId: ids.paperB, pageIndex: 3 } })
    const found = await toolkit.execute({ tool: 'find_papers', query: 'saddle' }, registry, new AbortController().signal)
    expect(found.observation).toContain(`paper_id: ${ids.paperB}`)
    expect(found.observation).not.toContain(ids.paperA)
  })
})

describe('settings', () => {
  it('migrates to schema 12 with the agent’s web search off and falls back through the models', async () => {
    expect(migrateDatabase({ schemaVersion: 11, settings: {} }).database.settings.agentWebSearch).toBe(false)
    const root = await temporaryRoot()
    const store = new FreddieStore(root)
    await store.initialize()
    const secrets = { key: async () => 'k' } as unknown as SecretStore
    const [first, second] = builtInProviders.map((provider) => provider.model.id)
    await store.saveSettings({ htmlModelId: undefined, pdfModelId: undefined, assistantModelId: undefined, agentModelId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee' })
    await expect(resolveAgentRoute(store, secrets, t)).rejects.toThrow('could not be found')
    await store.saveSettings({ assistantModelId: second })
    expect((await resolveAgentRoute(store, secrets, t)).modelId).toBe(second)
    await store.saveSettings({ agentModelId: first })
    expect((await resolveAgentRoute(store, secrets, t)).modelId).toBe(first)
    await store.saveSettings({ agentModelId: undefined, assistantModelId: undefined })
    await expect(resolveAgentRoute(store, secrets, t)).rejects.toThrow('Choose a research agent model in Settings first.')
  })
})

describe('passage index worker', () => {
  it('parses PDF pages and HTML blocks on the built worker, and stops when cancelled', async () => {
    const { build } = await import('esbuild')
    const { PDFDocument, StandardFonts } = await import('pdf-lib')
    const { buildPassageBlocksInWorker } = await import('../electron/main/passageIndexClient')
    // Inside the project, so the bundle resolves its external packages (cheerio) as Electron's does.
    await mkdir(join(process.cwd(), 'node_modules', '.cache'), { recursive: true })
    const root = await mkdtemp(join(process.cwd(), 'node_modules', '.cache', 'freddie-agent-worker-'))
    roots.push(root)
    const workerPath = join(root, 'passageIndexWorker.cjs')
    await build({ entryPoints: ['electron/main/passageIndexWorker.ts'], outfile: workerPath, bundle: true, platform: 'node', format: 'cjs', packages: 'external', logLevel: 'silent' })
    const pdf = await PDFDocument.create()
    const font = await pdf.embedFont(StandardFonts.Helvetica)
    for (const text of ['Saddle points slow gradient descent.', 'Noise helps escape them.']) pdf.addPage([400, 400]).drawText(text, { x: 30, y: 300, size: 12, font })
    const blocks = await buildPassageBlocksInWorker({ kind: 'pdf', pdf: new Uint8Array(await pdf.save()) }, ids.pdf, new AbortController().signal, workerPath)
    expect(blocks.map((block) => [block.pageIndex, block.text, block.kind])).toEqual([[0, 'Saddle points slow gradient descent.', 'pdfPage'], [1, 'Noise helps escape them.', 'pdfPage']])
    const html = await buildPassageBlocksInWorker({ kind: 'html', html: '<body><h1>Title</h1><p>A paragraph of text.</p></body>' }, ids.html, new AbortController().signal, workerPath)
    expect(html.map((block) => block.htmlSelector)).toEqual(['rp-path:0', 'rp-path:1'])
    const controller = new AbortController()
    const pending = buildPassageBlocksInWorker({ kind: 'html', html: '<p>x</p>' }, ids.html, controller.signal, workerPath)
    controller.abort()
    await expect(pending).rejects.toBeDefined()
  }, 30000)
})
