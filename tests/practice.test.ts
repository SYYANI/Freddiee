import { createHash } from 'node:crypto'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createTranslator } from '../shared/i18n'
import {
  encodeArtifact,
  encodeNotebook,
  extraPackageList,
  isArtifactReadOnly,
  isNotebookReadOnly,
  lineDiff,
  parseNotebook,
  parsePassageMarkdown,
  type InteractiveArtifact
} from '../shared/practice'
import { artifactHeader, artifactKind, codeBlocks, parseArtifactAnswer, parseArtifactPage, revisionMessages, routedMessages } from '../shared/practicePrompt'
import { artifactContentSecurityPolicy, artifactDocumentURL, parseArtifactDocumentURL } from '../shared/artifactTheme'
import { composeArtifact, standaloneArtifact } from '../electron/main/artifactSandbox'
import { ColabAPIClient } from '../electron/main/colab'
import { authorizationURL, parseOAuthCallback, pkce } from '../electron/main/googleOAuth'
import { JupyterKernelClient, tokenEndpoint, type JupyterExecutionEvent, type JupyterSocket, type JupyterTransport } from '../electron/main/jupyter'
import { serverArguments } from '../electron/main/practiceLocal'
import { InteractiveArtifactStore } from '../electron/main/practiceStore'
import { PracticeService } from '../electron/main/practice'
import { sanitizePageEvent, sanitizePreferences, sanitizeSeed } from '../electron/main/practiceSanitize'
import type { CompletionRequest, CompletionResponse, ResolvedRoute } from '../electron/main/llm'

const paperId = '3f2b6d1c-8a4e-4f0b-9c7d-1e2f3a4b5c6d'
const theme = { tone: 'light' as const, accent: '#007aff', reducesMotion: false }
const page = (body: string, title = 'Softmax'): string => `<!DOCTYPE html>\n<html><head><title>${title}</title></head><body>${body}</body></html>`
const interactiveAnswer = (body = '<p>Slide the temperature.</p>', title = 'Softmax temperature'): string =>
  `ARTIFACT: interactive\nTITLE: ${title}\nSUMMARY: Drag the slider to see the distribution change.\n\`\`\`html\n${page(body, title)}\n\`\`\`\n`

describe('Artifacts notebook format', () => {
  it('reads and writes nbformat 4.5, keeping what other tools wrote', () => {
    const text = JSON.stringify({
      nbformat: 4,
      nbformat_minor: 4,
      metadata: { kernelspec: { name: 'python3' }, jupytext: { formats: 'ipynb' } },
      custom_top_level: true,
      cells: [
        { cell_type: 'code', id: 'a1', source: ['print(1)\n', 'x = 2'], metadata: { tags: ['keep'] }, outputs: [{ output_type: 'stream', name: 'stdout', text: ['1\n'] }], execution_count: 3 },
        { cell_type: 'markdown', id: 'b2', source: '# Title', metadata: {} }
      ]
    })
    const notebook = parseNotebook(text)
    expect(notebook.cells.map((cell) => cell.source)).toEqual(['print(1)\nx = 2', '# Title'])
    const again = JSON.parse(encodeNotebook(notebook))
    expect(again.nbformat_minor).toBe(5)
    expect(again.custom_top_level).toBe(true)
    expect(again.metadata.jupytext).toEqual({ formats: 'ipynb' })
    expect(again.cells[0].metadata.tags).toEqual(['keep'])
    expect(again.cells[0].execution_count).toBe(3)
    expect(isNotebookReadOnly(notebook)).toBe(false)
    expect(isNotebookReadOnly({ ...notebook, metadata: { freddie: { version: 2 } } })).toBe(true)
  })

  it('finds the passage in a cell Freddie wrote and diffs a proposed fix', () => {
    const passage = parsePassageMarkdown(`> The softmax turns scores into probabilities.\n>\n> — [Goodfellow et al., 2016, p. 12](readpaper://paper/${paperId.toUpperCase()}?p=12 "The softmax")\n\nA note.`)
    expect(passage?.citation.pageIndex).toBe(11)
    expect(passage?.note).toBe('A note.')
    const diff = lineDiff('a\nb\nc\nd\ne', 'a\nb\nC\nd\ne')
    expect(diff).toEqual([{ kind: 'skipped', count: 1 }, { kind: 'context', text: 'b' }, { kind: 'removed', text: 'c' }, { kind: 'added', text: 'C' }, { kind: 'context', text: 'd' }, { kind: 'skipped', count: 1 }])
  })
})

describe('Artifact routing', () => {
  it('names the format as soon as the ARTIFACT line is complete', () => {
    expect(artifactKind('ARTIFACT: inter')).toBeUndefined()
    expect(artifactKind('ARTIFACT: interactive\n')).toBe('interactive')
    expect(artifactKind('**ARTIFACT：** Python\n')).toBe('python')
    expect(artifactHeader('<think>hm</think>ARTIFACT: interactive\nTITLE: Demo\n').title).toBe('Demo')
  })

  it('falls back to the first code block that says what it is', () => {
    expect(artifactKind('Here you go:\n```bash\npip install x\n```\n```python\nprint(1)\n')).toBe('python')
    expect(artifactKind('```\n<!DOCTYPE html>\n<html>')).toBe('interactive')
  })

  it('keeps the page whole when its own <pre> holds a fence, and refuses a cut-off page', () => {
    const body = '<pre>```python\nprint(1)\n```</pre>'
    const answer = parseArtifactAnswer(interactiveAnswer(body))
    expect(answer?.kind).toBe('interactive')
    if (answer?.kind === 'interactive') {
      expect(answer.page.html).toContain('print(1)')
      expect(answer.page.isComplete).toBe(true)
      expect(answer.page.title).toBe('Softmax temperature')
    }
    const truncated = parseArtifactPage('ARTIFACT: interactive\n```html\n<!DOCTYPE html><html><body><p>half')
    expect(truncated?.isComplete).toBe(false)
    expect(codeBlocks('```html\n<html></html>\n```\ntrailing').length).toBe(1)
  })

  it('goes by the code when it contradicts the header', () => {
    expect(parseArtifactAnswer('ARTIFACT: python\n```html\n<!DOCTYPE html><html><body></body></html>\n```')?.kind).toBe('interactive')
  })

  it('asks in one request and sends the whole page when revising', () => {
    const routed = routedMessages({ kind: 'instruction', text: 'Show softmax' }, 'Deep Learning', [], undefined, 'English')
    expect(routed[0].content).toContain('ARTIFACT: interactive')
    expect(routed[0].content).toContain('ARTIFACT: python')
    expect(routed[1].content).toContain('Show softmax')
    const revision = revisionMessages({ html: page('<p>old</p>'), version: 1, title: 'Softmax', errors: ['x is not defined (line 3)'], removedResources: ['https://cdn.example/lib.js'], instruction: 'Make it blue' }, 'Deep Learning', 'English')
    const text = revision.map((message) => message.content).join('\n')
    expect(text).toContain('<p>old</p>')
    expect(text).toContain('x is not defined (line 3)')
    expect(text).toContain('https://cdn.example/lib.js')
    expect(text).toContain('Make it blue')
  })
})

describe('Artifact sandbox', () => {
  it('puts the policy first and takes out what would load from elsewhere', () => {
    const composed = composeArtifact(`<!doctype html><html><head><script src="https://cdn.example/d3.js"></script><link rel="stylesheet" href="https://cdn.example/a.css"><base href="https://evil.example/"><meta http-equiv="refresh" content="0;url=https://evil.example"></head><body><iframe src="https://evil.example"></iframe><p>Hi</p></body></html>`, { theme, artifactId: 'A', initialState: { step: 2 } })
    const head = composed.html.slice(composed.html.indexOf('<head>'), composed.html.indexOf('</head>'))
    expect(head.indexOf('Content-Security-Policy')).toBeLessThan(head.indexOf('<script'))
    const policy = /http-equiv="Content-Security-Policy" content="([^"]+)"/.exec(composed.html)?.[1]
    expect(policy?.replace(/&#x27;|&#39;|&apos;/g, "'")).toBe(artifactContentSecurityPolicy)
    expect(composed.html).not.toContain('cdn.example')
    expect(composed.html).not.toContain('<iframe')
    expect(composed.html).not.toContain('evil.example')
    expect(composed.removedResources).toEqual(['https://cdn.example/d3.js', 'https://cdn.example/a.css'])
    expect(composed.html).toContain('window.freddie')
    expect(composed.html).toContain('"step":2')
    expect(composed.html).toContain('id="fd-theme"')
  })

  it('exports one file with the library inlined and no network', () => {
    const standalone = standaloneArtifact(page('<p>Hi</p>'), { theme, artifactId: 'A' }, { katexScript: 'window.katex = {};' })
    expect(standalone.html).toContain('window.katex = {};')
    expect(standalone.html).not.toContain('freddie-artifact://')
    expect(standalone.html).toContain('prefers-color-scheme: dark')
  })

  it('carries the artifact, version and theme in its URL', () => {
    const url = artifactDocumentURL('ABCDEF01-2345-6789-ABCD-EF0123456789', 3, { tone: 'paper', accent: '#ff9500', reducesMotion: true }, 2)
    expect(parseArtifactDocumentURL(url)).toEqual({ artifactId: 'abcdef01-2345-6789-abcd-ef0123456789', version: 3, theme: { tone: 'paper', accent: '#ff9500', reducesMotion: true } })
    expect(parseArtifactDocumentURL('freddie-artifact://artifact/../etc/v1/index.html')).toBeUndefined()
    expect(parseArtifactDocumentURL('https://artifact/abcdef01-2345-6789-abcd-ef0123456789/v1/index.html')).toBeUndefined()
  })
})

describe('Artifact store', () => {
  let root: string
  beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'freddie-artifacts-')) })
  afterEach(async () => { await rm(root, { recursive: true, force: true }) })

  const artifact = (id: string): InteractiveArtifact => ({ version: 1, id, title: 'Demo', summary: '', createdAt: '2027-01-01T00:00:00Z', updatedAt: '2027-01-01T00:00:00Z', currentVersion: 0, versionCount: 0, revisions: [] })

  it('appends versions, switches back without deleting, and keeps a newer file as it is', async () => {
    const store = new InteractiveArtifactStore(root)
    const id = 'ABCDEF01-2345-6789-ABCD-EF0123456789'
    let saved = await store.create(artifact(id), page('v1'), 'Make a demo', paperId)
    saved = await store.appendVersion(page('v2'), 'revised', 'Bigger', 'Made it bigger.', saved, paperId)
    expect(saved.currentVersion).toBe(2)
    expect(saved.revisions.map((revision) => revision.origin)).toEqual(['generated', 'revised'])
    saved = await store.selectVersion(1, saved, paperId)
    expect(await readFile(store.documentPath(id, paperId), 'utf8')).toContain('v1')
    saved = await store.appendVersion(page('v3'), 'edited', undefined, undefined, saved, paperId)
    expect(saved.currentVersion).toBe(3)
    expect((await store.list(paperId))[0].versionCount).toBe(3)
    const newer = { ...saved, version: 2 }
    await writeFile(store.metaPath(id, paperId), encodeArtifact(newer))
    const loaded = (await store.list(paperId))[0]
    expect(isArtifactReadOnly(loaded)).toBe(true)
    await expect(store.appendVersion(page('v4'), 'revised', undefined, undefined, loaded, paperId)).rejects.toThrow()
  })
})

describe('Jupyter kernel client', () => {
  it('finishes a cell only when its reply has come and the kernel is idle again', async () => {
    const sent: string[] = []
    let deliver: (text: string) => void = () => undefined
    const socket: JupyterSocket = {
      send: (text) => sent.push(text),
      close: () => undefined,
      onMessage: (listener) => { deliver = listener },
      onClose: () => undefined,
      opened: Promise.resolve()
    }
    const transport: JupyterTransport = {
      fetch: async (url, init) => ({ status: 201, text: async () => (url.endsWith('api/kernels') && init.method === 'POST' ? JSON.stringify({ id: 'k1' }) : '{}') }),
      openSocket: (url, headers) => {
        expect(url).toMatch(/^ws:\/\/127\.0\.0\.1:8888\/api\/kernels\/k1\/channels\?session_id=/)
        expect(headers.authorization).toBe('token secret')
        return socket
      }
    }
    const client = new JupyterKernelClient(tokenEndpoint('secret', 'http://127.0.0.1:8888/'), transport)
    await client.start()
    const events: JupyterExecutionEvent[] = []
    const running = client.execute('print(1)', (event) => events.push(event))
    const request = JSON.parse(sent[0])
    const parent = { msg_id: request.header.msg_id }
    const message = (channel: string, type: string, content: object): string => JSON.stringify({ channel, header: { msg_type: type }, parent_header: parent, content })
    let finished = false
    void running.then(() => { finished = true })
    deliver(message('iopub', 'status', { execution_state: 'busy' }))
    deliver(message('iopub', 'execute_input', { execution_count: 1 }))
    deliver(message('iopub', 'stream', { name: 'stdout', text: '1\n' }))
    deliver(message('shell', 'execute_reply', { status: 'ok', execution_count: 1 }))
    await Promise.resolve()
    expect(finished).toBe(false)
    deliver(message('iopub', 'stream', { name: 'stdout', text: 'late\n' }))
    deliver(message('iopub', 'status', { execution_state: 'idle' }))
    await expect(running).resolves.toEqual({ status: 'ok', executionCount: 1 })
    expect(events.filter((event) => event.type === 'output').length).toBe(2)
  })

  it('keeps the local server on the loopback interface with its token out of the arguments', () => {
    const args = serverArguments(51234, '/tmp/Artifacts')
    expect(args).toContain('--ServerApp.ip=127.0.0.1')
    expect(args.join(' ')).not.toMatch(/token/i)
  })
})

describe('Google sign-in and Colab', () => {
  it('uses PKCE S256 and asks for offline access', () => {
    const verifier = 'dBjftJeZ4CVP-mJ92bJJ2ZUu2M4ONhK3dyF6FBbA1S0'
    expect(pkce(verifier).challenge).toBe(createHash('sha256').update(verifier).digest('base64url'))
    expect(pkce().verifier).toMatch(/^[A-Za-z0-9_-]{43}$/)
    const url = new URL(authorizationURL({ clientId: 'id.apps.googleusercontent.com', clientSecret: 's' }, 'http://127.0.0.1:5000/', pkce('v'), 'state1'))
    expect(url.searchParams.get('code_challenge_method')).toBe('S256')
    expect(url.searchParams.get('access_type')).toBe('offline')
    expect(url.searchParams.get('scope')).toContain('https://www.googleapis.com/auth/colaboratory')
    expect(parseOAuthCallback('/?code=abc&state=state1')).toEqual({ code: 'abc', state: 'state1' })
  })

  it('waits for the operation that assigns a runtime', async () => {
    const calls: string[] = []
    const client = new ColabAPIClient({
      accessToken: async () => 'token',
      quotaProject: 'my-project',
      sleep: async () => undefined,
      fetch: async (url, init) => {
        calls.push(`${init.method} ${new URL(url).pathname}`)
        expect(init.headers.authorization).toBe('Bearer token')
        expect(init.headers['x-goog-user-project']).toBe('my-project')
        if (init.method === 'POST') return { status: 200, text: async () => JSON.stringify({ name: 'operations/op1', done: false }) }
        return { status: 200, text: async () => JSON.stringify({ name: 'operations/op1', done: true, response: { name: 'runtimes/r1' } }) }
      }
    })
    await expect(client.createRuntime({ variant: 'VARIANT_GPU', accelerator: 'T4', shape: 'SHAPE_STANDARD' }, 'r1')).resolves.toBe('runtimes/r1')
    expect(calls).toEqual(['POST /v1beta/runtimes', 'GET /v1/operations/op1'])
  })
})

describe('Artifacts requests from a renderer', () => {
  it('accepts only well-formed seeds, page events and preferences', () => {
    const seed = { paperId, paperTitle: 'Book', quote: 'Softmax', citation: { paperId, pageIndex: 3 }, isExercise: true, citationLabel: 'A, 2016, p. 4' }
    expect(sanitizeSeed(seed)?.isExercise).toBe(true)
    expect(sanitizeSeed({ ...seed, citation: { paperId: '00000000-0000-0000-0000-000000000000' } })).toBeUndefined()
    expect(sanitizeSeed({ ...seed, quote: ' ' })).toBeUndefined()
    expect(sanitizePageEvent({ type: 'saveState', json: 'x'.repeat(300_000) })?.type).toBe('stateTooLarge')
    expect(sanitizePageEvent({ type: 'navigate', url: 'https://evil.example' })).toBeUndefined()
    expect(sanitizePreferences({ runtime: 'colab', colabSpec: 'bogus', shell: 'rm -rf /' })).toEqual({ runtime: 'colab' })
    expect(extraPackageList('scipy, --index-url=https://evil.example torch')).toEqual(['scipy', 'torch'])
  })
})

describe('Artifacts service', () => {
  let root: string
  let answers: Array<string | ((request: CompletionRequest, onText: (text: string) => void) => Promise<CompletionResponse>)>
  let requests: CompletionRequest[]
  let service: PracticeService

  const route: ResolvedRoute = { providerId: 'p', providerName: 'P', modelId: 'm', modelName: 'model', baseURL: 'https://api.example/v1', apiStyle: 'chat-completions', apiKey: 'k' }

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'freddie-practice-'))
    answers = []
    requests = []
    const secrets = new Map<string, string>()
    service = new PracticeService({
      root: join(root, 'Artifacts'),
      toolRoot: join(root, 'Tools', 'Practice'),
      secrets: {
        practiceSecret: async (account) => secrets.get(account),
        setPracticeSecret: async (account, value) => { secrets.set(account, value) },
        removePracticeSecret: async (account) => { secrets.delete(account) }
      },
      resolveRoute: async () => route,
      completeStreaming: async (request, onText) => {
        requests.push(request)
        const next = answers.shift()
        if (typeof next === 'function') return next(request, onText)
        const text = next ?? ''
        onText(text.slice(0, Math.floor(text.length / 2)))
        onText(text)
        return { text, sources: [] }
      },
      translator: () => createTranslator('en'),
      languageName: () => 'English',
      emit: () => undefined,
      openURL: () => undefined,
      trash: async (path) => { await rm(path, { recursive: true, force: true }) },
      library: async () => ({ katexScript: '' }),
      publishDelay: 0
    })
    await service.open(paperId, 'Deep Learning')
  })
  afterEach(async () => {
    await service.saveAll()
    await rm(root, { recursive: true, force: true })
  })

  const settled = async (): Promise<void> => {
    for (let index = 0; index < 200 && service.hasActiveGeneration; index += 1) await new Promise((resolve) => setTimeout(resolve, 5))
    expect(service.hasActiveGeneration).toBe(false)
  }

  it('follows the main window without reading anything', () => {
    const other = '9f2b6d1c-8a4e-4f0b-9c7d-1e2f3a4b5c6d'
    service.follow({ id: other, title: 'Other' })
    expect(service.hasLoadedArtifacts(other)).toBe(false)
    expect(service.snapshot().followedBook?.id).toBe(other)
  })

  it('makes an interactive page from one routed request and shows it', async () => {
    answers.push(interactiveAnswer())
    service.generateInstruction('Show how temperature changes softmax')
    await settled()
    const [artifact] = service.interactiveArtifacts(paperId)
    expect(artifact.title).toBe('Softmax temperature')
    expect(artifact.currentVersion).toBe(1)
    expect(artifact.revisions[0]).toMatchObject({ origin: 'generated', note: 'Show how temperature changes softmax' })
    expect(service.selection(paperId)).toEqual({ kind: 'interactive', id: artifact.id })
    expect(service.notebook(paperId)?.cells).toHaveLength(0)
    const document = await service.runtimeDocument(artifact.id.toLowerCase(), 1, theme)
    expect(document).toContain('Content-Security-Policy')
    expect(document).toContain('Slide the temperature.')
  })

  it('writes Python into new cells when the model chooses code', async () => {
    answers.push('ARTIFACT: python\nSUMMARY: A quick check.\nThis prints the mean.\n```python\nimport numpy as np\nprint(np.mean([1, 2, 3]))\n```\n')
    service.generateInstruction('Compute a mean')
    await settled()
    const cells = service.notebook(paperId)!.cells
    expect(cells.map((cell) => cell.kind)).toEqual(['markdown', 'code'])
    expect(cells[1].source).toContain('np.mean')
    expect(service.selection(paperId)).toEqual({ kind: 'notebook' })
    // Generated code is never run by itself.
    expect(cells[1].outputs).toEqual([])
    expect(service.isBusy).toBe(false)
  })

  it('revises the page into a new version with its HTML and errors in the request', async () => {
    answers.push(interactiveAnswer('<p>first</p>'))
    service.generateInstruction('Demo')
    await settled()
    const [artifact] = service.interactiveArtifacts(paperId)
    service.pageEvent(artifact.id, { type: 'error', message: 'x is not defined', line: 7 })
    service.pageEvent(artifact.id, { type: 'error', message: 'x is not defined', line: 7 })
    expect(service.runtimeErrorsOf(artifact.id)).toEqual([expect.objectContaining({ message: 'x is not defined', count: 2 })])
    answers.push(interactiveAnswer('<p>second</p>'))
    service.fix(artifact.id)
    await settled()
    const prompt = requests.at(-1)!.messages.map((message) => String(message.content)).join('\n')
    expect(prompt).toContain('<p>first</p>')
    expect(prompt).toContain('x is not defined (line 7) (×2)')
    const fixed = service.interactiveArtifact(artifact.id)!
    expect(fixed.currentVersion).toBe(2)
    expect(fixed.revisions[1].origin).toBe('fixed')
    expect(service.runtimeErrorsOf(artifact.id)).toEqual([])
    await service.selectVersion(artifact.id, 1)
    expect(service.interactiveArtifact(artifact.id)?.currentVersion).toBe(1)
  })

  it('takes back a page that was stopped before its first version', async () => {
    answers.push(async (request, onText) => {
      onText('ARTIFACT: interactive\nTITLE: Half\n```html\n<!DOCTYPE html><html><body>')
      await new Promise((_, reject) => request.signal!.addEventListener('abort', () => reject(Object.assign(new Error('cancelled'), { name: 'AbortError' }))))
      return { text: '', sources: [] }
    })
    service.generateInstruction('Demo')
    for (let index = 0; index < 100 && !service.interactiveArtifacts(paperId).length; index += 1) await new Promise((resolve) => setTimeout(resolve, 5))
    const [placeholder] = service.interactiveArtifacts(paperId)
    expect(placeholder.currentVersion).toBe(0)
    service.cancelBuild(placeholder.id)
    await settled()
    expect(service.interactiveArtifacts(paperId)).toEqual([])
    expect(service.selection(paperId)).toEqual({ kind: 'notebook' })
    expect(service.lastError).toBeUndefined()
  })

  it('keeps what a page saved, up to 64 KB, in meta.json', async () => {
    answers.push(interactiveAnswer())
    service.generateInstruction('Demo')
    await settled()
    const [artifact] = service.interactiveArtifacts(paperId)
    service.pageEvent(artifact.id, { type: 'saveState', json: JSON.stringify({ temperature: 1.5 }) })
    service.pageEvent(artifact.id, { type: 'saveState', json: JSON.stringify({ big: 'x'.repeat(70_000) }) })
    expect(service.runtimeErrorsOf(artifact.id)[0].kind).toBe('stateTooLarge')
    await service.saveAll()
    const meta = JSON.parse(await readFile(service.artifactStore.metaPath(artifact.id, paperId), 'utf8'))
    expect(meta.savedState).toEqual({ temperature: 1.5 })
  })

  it('shows a page from a newer Freddie but never writes it', async () => {
    const id = 'ABCDEF01-2345-6789-ABCD-EF0123456789'
    const directory = service.artifactStore.directory(id, paperId)
    await mkdir(join(directory, 'versions'), { recursive: true })
    await writeFile(join(directory, 'index.html'), page('<p>future</p>'))
    await writeFile(service.artifactStore.metaPath(id, paperId), JSON.stringify({ version: 2, id, title: 'Future', summary: '', createdAt: '2027-01-01T00:00:00Z', updatedAt: '2027-01-01T00:00:00Z', currentVersion: 1, versionCount: 1, revisions: [] }))
    const other = '9f2b6d1c-8a4e-4f0b-9c7d-1e2f3a4b5c6d'
    await service.open(other, 'Other')
    await service.open(paperId, 'Deep Learning')
    // The list was loaded before the file appeared; a fresh service reads it.
    const fresh = new PracticeService({ ...(service as unknown as { deps: ConstructorParameters<typeof PracticeService>[0] }).deps })
    await fresh.open(paperId, 'Deep Learning')
    const [artifact] = fresh.interactiveArtifacts(paperId)
    expect(isArtifactReadOnly(artifact)).toBe(true)
    await fresh.rename(id, 'Renamed')
    expect(JSON.parse(await readFile(fresh.artifactStore.metaPath(id, paperId), 'utf8')).title).toBe('Future')
  })
})
