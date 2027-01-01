import { randomUUID } from 'node:crypto'
import { colabSpecName, type ColabRuntimeSpec } from '../../shared/practice'
import type { JupyterEndpoint } from './jupyter'

// A port of native `ColabRuntime.swift`: the Colab REST API (`colaboratory.googleapis.com`)
// assigns and releases runtimes; code runs over the standard Jupyter API at the runtime's
// `connectionInfo`, behind Colab's proxy with a short-lived `X-Colab-Runtime-Proxy-Token`.

export const colabBaseURL = 'https://colaboratory.googleapis.com'

export interface ColabRuntimeSpecOption { spec: ColabRuntimeSpec; eligible: boolean }
export interface ColabConnectionInfo { url: string; token: string; expireTime?: number }
export interface ColabRuntimeRecord { name: string; spec?: ColabRuntimeSpec; connection?: ColabConnectionInfo }

export class ColabAPIError extends Error {
  constructor(
    readonly kind: 'http' | 'operationFailed' | 'operationTimedOut' | 'missingConnectionInfo' | 'invalidResponse',
    message: string,
    readonly status?: number,
    readonly code?: string | number,
    readonly reason?: string
  ) {
    super(message)
  }

  /** Google's `FAILED_PRECONDITION` and `RESOURCE_EXHAUSTED`: no machine of this kind now. */
  get isCapacityRefusal(): boolean {
    if (this.kind === 'operationFailed') return this.code === 9 || this.code === 8
    if (this.kind === 'http') return this.code === 'FAILED_PRECONDITION' || this.code === 'RESOURCE_EXHAUSTED'
    return false
  }
}

export interface ColabMessages {
  http: (status: number, tag: string, message: string) => string
  operationFailed: (reason: string, message: string) => string
  operationTimedOut: string
  missingConnectionInfo: string
  invalidResponse: string
}

export const englishColabMessages: ColabMessages = {
  http: (status, tag, message) => `Colab API error (HTTP ${status}${tag ? `, ${tag}` : ''}): ${message}`,
  operationFailed: (reason, message) => `Colab could not assign a runtime${reason ? ` (${reason})` : ''}: ${message}`,
  operationTimedOut: 'Colab did not finish assigning a runtime in time. Try again in a moment.',
  missingConnectionInfo: 'The Colab runtime has no connection information yet.',
  invalidResponse: 'The Colab API sent a response Freddie cannot read.'
}

type JSONObject = Record<string, unknown>
const isObject = (value: unknown): value is JSONObject => typeof value === 'object' && value !== null && !Array.isArray(value)
const stringOf = (value: unknown): string | undefined => typeof value === 'string' ? value : undefined

export function errorInfoReason(details: unknown): string | undefined {
  if (!Array.isArray(details)) return undefined
  for (const item of details) if (isObject(item) && typeof item.reason === 'string') return item.reason
  return undefined
}

export function specFromJSON(json: unknown): ColabRuntimeSpec | undefined {
  if (!isObject(json) || typeof json.variant !== 'string') return undefined
  return { variant: json.variant, accelerator: stringOf(json.accelerator) ?? 'NONE', shape: stringOf(json.shape) ?? 'SHAPE_STANDARD' }
}

export function runtimeFromJSON(json: unknown): ColabRuntimeRecord | undefined {
  if (!isObject(json) || typeof json.name !== 'string') return undefined
  let connection: ColabConnectionInfo | undefined
  const info = json.connectionInfo
  if (isObject(info) && typeof info.url === 'string' && typeof info.token === 'string') {
    const expire = stringOf(info.expireTime)
    const time = expire ? Date.parse(expire) : NaN
    connection = { url: info.url, token: info.token, ...(Number.isFinite(time) ? { expireTime: time } : {}) }
  }
  const spec = specFromJSON(json.runtimeSpec)
  return { name: json.name, ...(spec ? { spec } : {}), ...(connection ? { connection } : {}) }
}

/** 1–63 characters: starts with a letter, lower-case letters, digits and hyphens. */
export function makeColabRuntimeId(): string {
  return `freddie-${randomUUID().replace(/-/g, '').slice(0, 12)}`
}

export interface ColabAPIClientOptions {
  accessToken: () => Promise<string>
  /** Optional Google Cloud project billed for quota (`x-goog-user-project`). */
  quotaProject?: string
  fetch?: (url: string, init: { method: string; headers: Record<string, string>; body?: string; signal?: AbortSignal }) => Promise<{ status: number; text: () => Promise<string> }>
  sleep?: (milliseconds: number) => Promise<void>
  now?: () => number
  messages?: ColabMessages
}

export class ColabAPIClient {
  private readonly fetcher: NonNullable<ColabAPIClientOptions['fetch']>
  private readonly sleep: (milliseconds: number) => Promise<void>
  readonly now: () => number
  private readonly messages: ColabMessages

  constructor(private readonly options: ColabAPIClientOptions) {
    this.fetcher = options.fetch ?? ((url, init) => fetch(url, init))
    this.sleep = options.sleep ?? ((milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)))
    this.now = options.now ?? Date.now
    this.messages = options.messages ?? englishColabMessages
  }

  async listRuntimeSpecs(): Promise<ColabRuntimeSpecOption[]> {
    const json = await this.send('GET', 'v1beta/runtimespecs')
    if (!Array.isArray(json.runtimeSpecs)) return []
    return json.runtimeSpecs.flatMap((item) => {
      const spec = isObject(item) ? specFromJSON(item.key) : undefined
      return spec ? [{ spec, eligible: isObject(item) && item.eligible === true }] : []
    })
  }

  /** `SUBSCRIPTION_TIER_FREE`, `…_PRO` or `…_PRO_PLUS`. */
  async subscriptionTier(): Promise<string | undefined> {
    return stringOf((await this.send('GET', 'v1beta/subscription')).tier)
  }

  /** Undefined when the runtime no longer exists (released or timed out). */
  async getRuntime(name: string): Promise<ColabRuntimeRecord | undefined> {
    try {
      return runtimeFromJSON(await this.send('GET', `v1beta/${name}`))
    } catch (error) {
      if (error instanceof ColabAPIError && error.kind === 'http' && error.status === 404) return undefined
      throw error
    }
  }

  /** Assigns a runtime and waits until it is ready. Returns its resource name. */
  async createRuntime(spec: ColabRuntimeSpec, runtimeId: string, timeoutMs = 300_000): Promise<string> {
    const name = `runtimes/${runtimeId}`
    let operation = await this.send('POST', 'v1beta/runtimes', { runtimeId, requestId: randomUUID() }, {
      runtimeSpec: { variant: spec.variant, accelerator: spec.accelerator, shape: spec.shape }
    })
    const deadline = this.now() + timeoutMs
    for (;;) {
      if (operation.done === true) {
        const error = operation.error
        if (isObject(error)) {
          const code = typeof error.code === 'number' ? error.code : 2
          // A runtime with this id already exists: it is ours to use.
          if (code === 6) return name
          const reason = errorInfoReason(error.details)
          throw new ColabAPIError('operationFailed', this.messages.operationFailed(reason ?? '', stringOf(error.message) ?? ''), undefined, code, reason)
        }
        return (isObject(operation.response) ? stringOf(operation.response.name) : undefined) ?? name
      }
      const operationName = stringOf(operation.name)
      // The runtime itself rather than an operation: it is ready.
      if (!operationName || operationName.startsWith('runtimes/')) return operationName ?? name
      if (this.now() >= deadline) throw new ColabAPIError('operationTimedOut', this.messages.operationTimedOut)
      await this.sleep(2000)
      operation = await this.send('GET', `v1/${operationName}`)
    }
  }

  async deleteRuntime(name: string): Promise<void> {
    await this.send('DELETE', `v1beta/${name}`, { allowMissing: 'true' })
  }

  async send(method: string, path: string, query: Record<string, string> = {}, body?: unknown): Promise<JSONObject> {
    const url = new URL(path.split('/').map(encodeURIComponent).join('/'), `${colabBaseURL}/`)
    for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value)
    const headers: Record<string, string> = { authorization: `Bearer ${await this.options.accessToken()}` }
    if (this.options.quotaProject) headers['x-goog-user-project'] = this.options.quotaProject
    if (body !== undefined) headers['content-type'] = 'application/json'
    const response = await this.fetcher(url.toString(), {
      method,
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(60_000)
    })
    const text = await response.text()
    let json: unknown
    try { json = text ? JSON.parse(text) : {} } catch { json = undefined }
    if (response.status < 200 || response.status >= 300) {
      const error = isObject(json) && isObject(json.error) ? json.error : undefined
      const code = stringOf(error?.status)
      const reason = errorInfoReason(error?.details)
      const tag = [code, reason].filter(Boolean).join(' · ')
      throw new ColabAPIError('http', this.messages.http(response.status, tag, stringOf(error?.message) ?? text.slice(0, 300)), response.status, code, reason)
    }
    if (!isObject(json)) throw new ColabAPIError('invalidResponse', this.messages.invalidResponse)
    return json
  }
}

/** Keeps the Colab proxy token fresh for one runtime: requests ask it for headers, and it
 * calls `runtimes.get` when the token is about to expire (5 minutes ahead). */
export class ColabConnectionKeeper {
  constructor(private readonly client: ColabAPIClient, readonly runtimeName: string, private connection: ColabConnectionInfo, private readonly messages: ColabMessages = englishColabMessages) {}

  needsRefresh(now = this.client.now(), margin = 300_000): boolean {
    return this.connection.expireTime !== undefined && this.connection.expireTime - now < margin
  }

  async headers(): Promise<Record<string, string>> {
    if (this.needsRefresh()) {
      const refreshed = (await this.client.getRuntime(this.runtimeName))?.connection
      if (!refreshed) throw new ColabAPIError('missingConnectionInfo', this.messages.missingConnectionInfo)
      this.connection = refreshed
    }
    return { 'x-colab-runtime-proxy-token': this.connection.token }
  }

  endpoint(): JupyterEndpoint {
    const base = this.connection.url.endsWith('/') ? this.connection.url : `${this.connection.url}/`
    return { baseURL: base, headers: () => this.headers() }
  }
}

export const colabSpecDisplayName = colabSpecName
