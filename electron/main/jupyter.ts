import { randomUUID } from 'node:crypto'
import { isJSONObject, makeOutputId, multilineText, type PracticeJSON, type PracticeJSONObject, type PracticeOutput } from '../../shared/practice'

// A port of native `JupyterKernelClient.swift`: REST to start a kernel and the kernel channels
// WebSocket (messaging protocol 5.3, JSON text framing) to run code on it. Executions are
// matched to replies by message id; one finishes when its `execute_reply` has arrived and
// IOPub is idle again, so output sent after the reply is not lost.

/** A Jupyter server: the local one, a remote server, or a Colab runtime. Headers are fetched
 * per request so a Colab proxy token can be refreshed before it expires. */
export interface JupyterEndpoint {
  baseURL: string
  headers: () => Promise<Record<string, string>>
  /** The kernel's working directory, relative to the server's root. */
  kernelPath?: string
}

/** A server that takes a Jupyter token (`Authorization: token …`). */
export function tokenEndpoint(token: string | undefined, baseURL: string, kernelPath?: string): JupyterEndpoint {
  return {
    baseURL: baseURL.endsWith('/') ? baseURL : `${baseURL}/`,
    ...(kernelPath ? { kernelPath } : {}),
    headers: async (): Promise<Record<string, string>> => token ? { authorization: `token ${token}` } : {}
  }
}

export function endpointURL(endpoint: JupyterEndpoint, path: string): string {
  return new URL(path.split('/').map(encodeURIComponent).join('/'), endpoint.baseURL).toString()
}

/** The kernel channels WebSocket (`ws`/`wss` on the same host and path prefix). */
export function channelsURL(endpoint: JupyterEndpoint, kernelId: string, sessionId: string): string | undefined {
  const url = new URL(endpointURL(endpoint, `api/kernels/${kernelId}/channels`))
  if (url.protocol === 'https:') url.protocol = 'wss:'
  else if (url.protocol === 'http:') url.protocol = 'ws:'
  else return undefined
  url.search = new URLSearchParams({ session_id: sessionId }).toString()
  return url.toString()
}

export type JupyterExecutionEvent =
  | { type: 'started'; executionCount: number }
  | { type: 'output'; output: PracticeOutput }
  /** `update_display_data`: replace the outputs with this display id. */
  | { type: 'updateDisplay'; output: PracticeOutput }
  /** `clear_output`; with `wait`, clear just before the next output arrives. */
  | { type: 'clear'; wait: boolean }

export interface JupyterExecutionReply { status: 'ok' | 'error' | 'aborted'; executionCount?: number }

export type JupyterErrorCode = 'http' | 'invalidResponse' | 'notConnected' | 'connectionClosed' | 'kernelRestarted' | 'invalidServerURL'

export class JupyterError extends Error {
  constructor(readonly code: JupyterErrorCode, message: string, readonly status?: number) {
    super(message)
  }
}

/** A text WebSocket, behind an interface so tests can drive the client without a server. */
export interface JupyterSocket {
  send(text: string): void
  close(): void
  onMessage(listener: (text: string) => void): void
  onClose(listener: () => void): void
  /** Resolves once the socket is open; rejects if it fails first. */
  opened: Promise<void>
}

export interface JupyterTransport {
  fetch: (url: string, init: { method: string; headers: Record<string, string>; body?: string; signal?: AbortSignal }) => Promise<{ status: number; text: () => Promise<string> }>
  openSocket: (url: string, headers: Record<string, string>) => JupyterSocket
}

/** The platform's `fetch` and WebSocket (Node 22+ sends custom headers on the upgrade). */
export const defaultJupyterTransport: JupyterTransport = {
  fetch: (url, init) => fetch(url, init),
  openSocket: (url, headers) => {
    const socket = new WebSocket(url, { headers } as unknown as string[])
    const messageListeners: Array<(text: string) => void> = []
    const closeListeners: Array<() => void> = []
    const opened = new Promise<void>((resolve, reject) => {
      socket.addEventListener('open', () => resolve(), { once: true })
      socket.addEventListener('error', () => reject(new JupyterError('connectionClosed', 'The connection to the kernel was closed.')), { once: true })
    })
    opened.catch(() => undefined)
    socket.addEventListener('message', (event) => {
      const data = typeof event.data === 'string' ? event.data : Buffer.from(event.data as ArrayBuffer).toString('utf8')
      for (const listener of messageListeners) listener(data)
    })
    socket.addEventListener('close', () => { for (const listener of closeListeners) listener() })
    return {
      send: (text) => socket.send(text),
      close: () => socket.close(),
      onMessage: (listener) => { messageListeners.push(listener) },
      onClose: (listener) => { closeListeners.push(listener) },
      opened
    }
  }
}

export const jupyterProtocolVersion = '5.3'

export function jupyterMessage(type: string, channel: string, content: PracticeJSONObject, sessionId: string, messageId: string = randomUUID()): PracticeJSONObject {
  return {
    header: { msg_id: messageId, msg_type: type, username: 'freddie', session: sessionId, date: new Date().toISOString(), version: jupyterProtocolVersion },
    parent_header: {},
    metadata: {},
    content,
    channel,
    buffers: []
  }
}

export function executeRequest(code: string, storeHistory: boolean, sessionId: string, messageId: string): PracticeJSONObject {
  return jupyterMessage('execute_request', 'shell', {
    code, silent: false, store_history: storeHistory, user_expressions: {}, allow_stdin: false, stop_on_error: true
  }, sessionId, messageId)
}

export interface JupyterIncoming { channel: string; type: string; parentId?: string; content: PracticeJSONObject }

export function decodeJupyterMessage(text: string): JupyterIncoming | undefined {
  let json: unknown
  try { json = JSON.parse(text) } catch { return undefined }
  if (!isJSONObject(json) || !isJSONObject(json.header) || typeof json.header.msg_type !== 'string') return undefined
  const parent = isJSONObject(json.parent_header) ? json.parent_header.msg_id : undefined
  return {
    channel: typeof json.channel === 'string' ? json.channel : '',
    type: json.header.msg_type,
    ...(typeof parent === 'string' ? { parentId: parent } : {}),
    content: isJSONObject(json.content) ? json.content : {}
  }
}

const intOf = (value: PracticeJSON | undefined): number | undefined => typeof value === 'number' ? Math.trunc(value) : undefined

/** Turns an IOPub message into an execution event; undefined for messages a cell ignores. */
export function executionEvent(message: JupyterIncoming): JupyterExecutionEvent | undefined {
  const content = message.content
  const transient = isJSONObject(content.transient) ? content.transient : {}
  const displayId = typeof transient.display_id === 'string' ? transient.display_id : undefined
  switch (message.type) {
    case 'execute_input': {
      const count = intOf(content.execution_count)
      return count === undefined ? undefined : { type: 'started', executionCount: count }
    }
    case 'stream':
      return { type: 'output', output: { id: makeOutputId(), kind: 'stream', name: typeof content.name === 'string' ? content.name : 'stdout', text: multilineText(content.text) ?? '' } }
    case 'display_data':
    case 'execute_result':
    case 'update_display_data': {
      const output: PracticeOutput = {
        id: makeOutputId(),
        kind: 'display',
        data: isJSONObject(content.data) ? content.data : {},
        metadata: isJSONObject(content.metadata) ? content.metadata : {},
        ...(message.type === 'execute_result' ? { executionCount: intOf(content.execution_count) ?? 0 } : {}),
        ...(displayId ? { displayId } : {})
      }
      return message.type === 'update_display_data' ? { type: 'updateDisplay', output } : { type: 'output', output }
    }
    case 'error':
      return {
        type: 'output',
        output: {
          id: makeOutputId(),
          kind: 'error',
          name: typeof content.ename === 'string' ? content.ename : 'Error',
          value: typeof content.evalue === 'string' ? content.evalue : '',
          traceback: Array.isArray(content.traceback) ? content.traceback.filter((line): line is string => typeof line === 'string') : []
        }
      }
    case 'clear_output':
      return { type: 'clear', wait: content.wait === true }
    default:
      return undefined
  }
}

interface PendingExecution {
  onEvent: (event: JupyterExecutionEvent) => void
  resolve: (reply: JupyterExecutionReply) => void
  reject: (error: unknown) => void
  reply?: JupyterExecutionReply
  idle: boolean
}

export interface JupyterMessages {
  http: (status: number, message: string) => string
  invalidResponse: string
  notConnected: string
  connectionClosed: string
  kernelRestarted: string
  invalidServerURL: string
}

export const englishJupyterMessages: JupyterMessages = {
  http: (status, message) => `The Jupyter server answered with HTTP ${status}.${message ? ` ${message}` : ''}`,
  invalidResponse: 'The Jupyter server sent a response Freddie cannot read.',
  notConnected: 'No kernel is running. Connect a runtime first.',
  connectionClosed: 'The connection to the kernel was closed.',
  kernelRestarted: 'The kernel restarted before the cell finished.',
  invalidServerURL: 'The Jupyter server address is not a valid http or https URL.'
}

/** One kernel on a Jupyter server: starts it, runs code on it, and interrupts, restarts or
 * shuts it down. Several executions can be queued; the kernel runs them in order. */
export class JupyterKernelClient {
  private readonly sessionId = randomUUID()
  kernelId?: string
  private socket?: JupyterSocket
  private keepAlive?: ReturnType<typeof setInterval>
  private readonly pending = new Map<string, PendingExecution>()

  constructor(
    readonly endpoint: JupyterEndpoint,
    private readonly transport: JupyterTransport = defaultJupyterTransport,
    private readonly messages: JupyterMessages = englishJupyterMessages
  ) {}

  get isConnected(): boolean {
    return this.socket !== undefined
  }

  /** Starts a kernel, or attaches to `existingKernelId` when it is still running. */
  async start(kernelName = 'python3', existingKernelId?: string): Promise<void> {
    if (existingKernelId && await this.kernelExists(existingKernelId)) {
      this.kernelId = existingKernelId
    } else {
      const body: PracticeJSONObject = { name: kernelName }
      if (this.endpoint.kernelPath) body.path = this.endpoint.kernelPath
      const text = await this.send('POST', 'api/kernels', body)
      let id: unknown
      try { id = (JSON.parse(text) as { id?: unknown }).id } catch { id = undefined }
      if (typeof id !== 'string') throw new JupyterError('invalidResponse', this.messages.invalidResponse)
      this.kernelId = id
    }
    await this.openChannels()
  }

  execute(code: string, onEvent: (event: JupyterExecutionEvent) => void, storeHistory = true): Promise<JupyterExecutionReply> {
    const socket = this.socket
    if (!socket) return Promise.reject(new JupyterError('notConnected', this.messages.notConnected))
    const messageId = randomUUID()
    return new Promise((resolve, reject) => {
      this.pending.set(messageId, { onEvent, resolve, reject, idle: false })
      try {
        socket.send(JSON.stringify(executeRequest(code, storeHistory, this.sessionId, messageId)))
      } catch (error) {
        this.pending.delete(messageId)
        reject(error)
      }
    })
  }

  async interrupt(): Promise<void> {
    if (!this.kernelId) throw new JupyterError('notConnected', this.messages.notConnected)
    await this.send('POST', `api/kernels/${this.kernelId}/interrupt`)
  }

  /** Restarts the kernel: variables are lost and queued cells are abandoned. */
  async restart(): Promise<void> {
    if (!this.kernelId) throw new JupyterError('notConnected', this.messages.notConnected)
    await this.send('POST', `api/kernels/${this.kernelId}/restart`)
    this.failAll(new JupyterError('kernelRestarted', this.messages.kernelRestarted))
    this.closeChannels()
    await this.openChannels()
  }

  /** Closes the connection and, unless `keepsKernel`, shuts the kernel down. */
  async shutdown(keepsKernel = false): Promise<void> {
    this.closeChannels()
    const cancelled = new Error('cancelled')
    cancelled.name = 'AbortError'
    this.failAll(cancelled)
    if (!keepsKernel && this.kernelId) await this.send('DELETE', `api/kernels/${this.kernelId}`).catch(() => undefined)
    this.kernelId = undefined
  }

  private async kernelExists(id: string): Promise<boolean> {
    try {
      await this.send('GET', `api/kernels/${id}`)
      return true
    } catch (error) {
      if (error instanceof JupyterError && error.status === 404) return false
      throw error
    }
  }

  private async send(method: string, path: string, body?: PracticeJSON): Promise<string> {
    const headers = { ...await this.endpoint.headers() }
    if (body !== undefined) headers['content-type'] = 'application/json'
    const response = await this.transport.fetch(endpointURL(this.endpoint, path), {
      method,
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(60_000)
    })
    const text = await response.text()
    if (response.status < 200 || response.status >= 300) {
      let message = text.slice(0, 300)
      try {
        const json = JSON.parse(text) as { message?: unknown }
        if (typeof json.message === 'string') message = json.message
      } catch {
        // Keep the raw body.
      }
      throw new JupyterError('http', this.messages.http(response.status, message), response.status)
    }
    return text
  }

  private async openChannels(): Promise<void> {
    const url = this.kernelId ? channelsURL(this.endpoint, this.kernelId, this.sessionId) : undefined
    if (!url) throw new JupyterError('invalidServerURL', this.messages.invalidServerURL)
    const socket = this.transport.openSocket(url, await this.endpoint.headers())
    this.socket = socket
    socket.onMessage((text) => this.handle(text))
    socket.onClose(() => this.socketClosed(socket))
    await socket.opened
    // Proxies (Colab's included) drop WebSockets that stay silent for a while; the WebSocket
    // API cannot send pings, so a harmless request keeps traffic flowing.
    this.keepAlive = setInterval(() => {
      if (this.socket !== socket) return
      try { socket.send(JSON.stringify(jupyterMessage('kernel_info_request', 'shell', {}, this.sessionId))) } catch { /* closed */ }
    }, 25_000)
  }

  private closeChannels(): void {
    clearInterval(this.keepAlive)
    this.keepAlive = undefined
    const socket = this.socket
    this.socket = undefined
    socket?.close()
  }

  private socketClosed(closed: JupyterSocket): void {
    if (this.socket !== closed) return
    this.closeChannels()
    this.failAll(new JupyterError('connectionClosed', this.messages.connectionClosed))
  }

  private handle(text: string): void {
    const message = decodeJupyterMessage(text)
    if (!message?.parentId) return
    const execution = this.pending.get(message.parentId)
    if (!execution) return
    if (message.channel === 'shell' && message.type === 'execute_reply') {
      const status = message.content.status
      execution.reply = {
        status: status === 'ok' || status === 'aborted' ? status : 'error',
        ...(intOf(message.content.execution_count) !== undefined ? { executionCount: intOf(message.content.execution_count) } : {})
      }
    } else if (message.type === 'status') {
      if (message.content.execution_state === 'idle') execution.idle = true
    } else {
      const event = executionEvent(message)
      if (event) execution.onEvent(event)
    }
    // Output can still follow the reply, so wait for idle as well.
    if (execution.reply && execution.idle) {
      this.pending.delete(message.parentId)
      execution.resolve(execution.reply)
    }
  }

  private failAll(error: unknown): void {
    const executions = [...this.pending.values()]
    this.pending.clear()
    for (const execution of executions) execution.reject(error)
  }
}
