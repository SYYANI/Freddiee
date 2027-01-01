import { createHash, randomBytes } from 'node:crypto'
import { createServer, type Server } from 'node:http'

// A port of native `GoogleOAuth.swift`: Google's OAuth 2.0 for installed apps, with a loopback
// redirect and PKCE (S256), using the reader's own Google Cloud "Desktop app" client. Freddie
// ships no client of its own: Colab API access is granted to the reader's project.

export const googleAuthorizationEndpoint = 'https://accounts.google.com/o/oauth2/v2/auth'
export const googleTokenEndpoint = 'https://oauth2.googleapis.com/token'
export const googleRevokeEndpoint = 'https://oauth2.googleapis.com/revoke'
export const colabScope = 'https://www.googleapis.com/auth/colaboratory'
/** `openid email` only so settings can say which account is connected. */
export const googleScopes = ['openid', 'email', colabScope]

export interface GoogleOAuthTokens {
  accessToken: string
  expiresAt: number
  refreshToken?: string
  email?: string
}

export const tokensAreFresh = (tokens: GoogleOAuthTokens, now = Date.now(), margin = 120_000): boolean => tokens.expiresAt - now > margin

export type GoogleOAuthErrorCode = 'missingClient' | 'denied' | 'stateMismatch' | 'missingCode' | 'timedOut' | 'listenerFailed' | 'tokenRequestFailed' | 'invalidTokenResponse' | 'notSignedIn'

export class GoogleOAuthError extends Error {
  constructor(readonly code: GoogleOAuthErrorCode, message: string, readonly status?: number) {
    super(message)
  }
}

export interface GoogleOAuthMessages {
  missingClient: string
  denied: (reason: string) => string
  stateMismatch: string
  missingCode: string
  timedOut: string
  listenerFailed: (reason: string) => string
  tokenRequestFailed: (status: number, message: string) => string
  invalidTokenResponse: string
  notSignedIn: string
  signedInPage: string
  notCompletedPage: string
}

export const englishOAuthMessages: GoogleOAuthMessages = {
  missingClient: 'Enter the OAuth client ID and client secret of your Google Cloud project first.',
  denied: (reason) => `Google sign-in was not completed: ${reason}`,
  stateMismatch: 'The Google sign-in response did not match this request. Try again.',
  missingCode: 'Google did not return an authorization code.',
  timedOut: 'Google sign-in timed out. Try again.',
  listenerFailed: (reason) => `Freddie could not wait for the Google sign-in response: ${reason}`,
  tokenRequestFailed: (status, message) => `Google rejected the token request (HTTP ${status}): ${message}`,
  invalidTokenResponse: 'Google sent a token response Freddie cannot read.',
  notSignedIn: 'Sign in with Google to use Colab.',
  signedInPage: 'Signed in. You can close this tab and return to Freddie.',
  notCompletedPage: 'Sign-in was not completed. You can close this tab and return to Freddie.'
}

const base64URL = (buffer: Buffer): string => buffer.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')

/** Proof Key for Code Exchange (RFC 7636), S256. */
export interface GoogleOAuthPKCE { verifier: string; challenge: string }
export function pkce(verifier = base64URL(randomBytes(32))): GoogleOAuthPKCE {
  return { verifier, challenge: base64URL(createHash('sha256').update(verifier).digest()) }
}

export interface GoogleOAuthClientConfiguration { clientId: string; clientSecret: string }
export const isCompleteClient = (configuration: GoogleOAuthClientConfiguration): boolean => Boolean(configuration.clientId.trim() && configuration.clientSecret.trim())

export function authorizationURL(configuration: GoogleOAuthClientConfiguration, redirectURI: string, challenge: GoogleOAuthPKCE, state: string): string {
  const url = new URL(googleAuthorizationEndpoint)
  url.search = new URLSearchParams({
    client_id: configuration.clientId,
    redirect_uri: redirectURI,
    response_type: 'code',
    scope: googleScopes.join(' '),
    code_challenge: challenge.challenge,
    code_challenge_method: 'S256',
    state,
    // A refresh token, so Colab keeps working after the hour-long access token.
    access_type: 'offline',
    prompt: 'consent'
  }).toString()
  return url.toString()
}

/** The `email` claim of an ID token. It came straight from Google's token endpoint over TLS,
 * so it is only decoded, not verified. */
export function emailFromIDToken(token: string): string | undefined {
  const parts = token.split('.')
  if (parts.length < 2) return undefined
  try {
    const json = JSON.parse(Buffer.from(parts[1].replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8')) as { email?: unknown }
    return typeof json.email === 'string' ? json.email : undefined
  } catch {
    return undefined
  }
}

export function tokensFromJSON(json: unknown, now: number, messages = englishOAuthMessages): GoogleOAuthTokens {
  const value = (typeof json === 'object' && json !== null ? json : {}) as Record<string, unknown>
  if (typeof value.access_token !== 'string' || !value.access_token) throw new GoogleOAuthError('invalidTokenResponse', messages.invalidTokenResponse)
  const lifetime = typeof value.expires_in === 'number' ? value.expires_in : 3600
  const email = typeof value.id_token === 'string' ? emailFromIDToken(value.id_token) : undefined
  return {
    accessToken: value.access_token,
    expiresAt: now + lifetime * 1000,
    ...(typeof value.refresh_token === 'string' ? { refreshToken: value.refresh_token } : {}),
    ...(email ? { email } : {})
  }
}

export type OAuthFetch = (url: string, init: { method: string; headers: Record<string, string>; body: string; signal?: AbortSignal }) => Promise<{ status: number; text: () => Promise<string> }>

export class GoogleOAuthClient {
  private readonly fetcher: OAuthFetch

  constructor(readonly configuration: GoogleOAuthClientConfiguration, fetcher?: OAuthFetch, private readonly messages = englishOAuthMessages) {
    this.fetcher = fetcher ?? ((url, init) => fetch(url, init))
  }

  exchange(code: string, redirectURI: string, challenge: GoogleOAuthPKCE, now = Date.now()): Promise<GoogleOAuthTokens> {
    return this.tokenRequest({
      grant_type: 'authorization_code', code, redirect_uri: redirectURI, code_verifier: challenge.verifier,
      client_id: this.configuration.clientId, client_secret: this.configuration.clientSecret
    }, now)
  }

  async refresh(refreshToken: string, now = Date.now()): Promise<GoogleOAuthTokens> {
    const tokens = await this.tokenRequest({
      grant_type: 'refresh_token', refresh_token: refreshToken,
      client_id: this.configuration.clientId, client_secret: this.configuration.clientSecret
    }, now)
    // Google only sometimes rotates the refresh token.
    return { ...tokens, refreshToken: tokens.refreshToken ?? refreshToken }
  }

  async revoke(token: string): Promise<void> {
    await this.fetcher(googleRevokeEndpoint, {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ token }).toString()
    }).catch(() => undefined)
  }

  private async tokenRequest(fields: Record<string, string>, now: number): Promise<GoogleOAuthTokens> {
    const response = await this.fetcher(googleTokenEndpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(Object.entries(fields).sort(([a], [b]) => a.localeCompare(b))).toString(),
      signal: AbortSignal.timeout(30_000)
    })
    const text = await response.text()
    let json: unknown
    try { json = JSON.parse(text) } catch { json = undefined }
    if (response.status < 200 || response.status >= 300) {
      const value = (json ?? {}) as { error_description?: unknown; error?: unknown }
      const message = typeof value.error_description === 'string' ? value.error_description : typeof value.error === 'string' ? value.error : text.slice(0, 200)
      throw new GoogleOAuthError('tokenRequestFailed', this.messages.tokenRequestFailed(response.status, message), response.status)
    }
    return tokensFromJSON(json, now, this.messages)
  }
}

/** What Google's redirect carried back to the loopback address. */
export interface GoogleOAuthCallback { code?: string; state?: string; error?: string }

/** Parses the redirect's request target (`/?code=…&state=…`); undefined for other requests, such as `/favicon.ico`. */
export function parseOAuthCallback(target: string): GoogleOAuthCallback | undefined {
  let url: URL
  try { url = new URL(target, 'http://127.0.0.1') } catch { return undefined }
  if (url.pathname !== '/' && url.pathname !== '') return undefined
  const code = url.searchParams.get('code') ?? undefined
  const error = url.searchParams.get('error') ?? undefined
  if (!code && !error) return undefined
  return { ...(code ? { code } : {}), ...(url.searchParams.get('state') ? { state: url.searchParams.get('state')! } : {}), ...(error ? { error } : {}) }
}

export function authorizationCode(callback: GoogleOAuthCallback, expectedState: string, messages = englishOAuthMessages): string {
  if (callback.error) throw new GoogleOAuthError('denied', messages.denied(callback.error))
  if (callback.state !== expectedState) throw new GoogleOAuthError('stateMismatch', messages.stateMismatch)
  if (!callback.code) throw new GoogleOAuthError('missingCode', messages.missingCode)
  return callback.code
}

function completionPage(message: string): string {
  const escaped = message.replace(/&/g, '&amp;').replace(/</g, '&lt;')
  return `<!DOCTYPE html><html><head><meta charset="UTF-8"><title>Freddie</title><style>body{font:15px -apple-system,"Segoe UI",sans-serif;display:flex;height:90vh;align-items:center;justify-content:center;color:#333}</style></head><body><p>${escaped}</p></body></html>`
}

/** Waits on 127.0.0.1 for Google's redirect after the reader signs in in their browser. The
 * port is picked by the system; the listener accepts only local connections and stops after
 * the first redirect. */
export class GoogleOAuthLoopbackReceiver {
  private server?: Server
  private settle?: (result: { callback?: GoogleOAuthCallback; error?: unknown }) => void
  private result?: { callback?: GoogleOAuthCallback; error?: unknown }
  port = 0

  constructor(private readonly messages = englishOAuthMessages) {}

  get redirectURI(): string {
    return `http://127.0.0.1:${this.port}`
  }

  start(): Promise<void> {
    return new Promise((resolve, reject) => {
      const server = createServer((request, response) => {
        const callback = request.method === 'GET' ? parseOAuthCallback(request.url ?? '') : undefined
        if (!callback) {
          response.writeHead(404, { 'content-type': 'text/html; charset=utf-8', connection: 'close' })
          response.end()
          return
        }
        const body = completionPage(callback.error ? this.messages.notCompletedPage : this.messages.signedInPage)
        response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-length': Buffer.byteLength(body), connection: 'close' })
        response.end(body)
        this.finish({ callback })
      })
      server.once('error', (error) => reject(new GoogleOAuthError('listenerFailed', this.messages.listenerFailed(error.message))))
      server.listen(0, '127.0.0.1', () => {
        const address = server.address()
        this.port = typeof address === 'object' && address ? address.port : 0
        resolve()
      })
      this.server = server
    })
  }

  /** Waits for the redirect, at most `timeoutMs`, or until `signal` aborts. */
  callback(timeoutMs = 300_000, signal?: AbortSignal): Promise<GoogleOAuthCallback> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.finish({ error: new GoogleOAuthError('timedOut', this.messages.timedOut) }), timeoutMs)
      const abort = (): void => {
        const error = new Error('cancelled')
        error.name = 'AbortError'
        this.finish({ error })
      }
      signal?.addEventListener('abort', abort, { once: true })
      const deliver = (result: { callback?: GoogleOAuthCallback; error?: unknown }): void => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', abort)
        if (result.callback) resolve(result.callback)
        else reject(result.error)
      }
      if (this.result) deliver(this.result)
      else this.settle = deliver
    })
  }

  stop(): void {
    this.server?.close()
    this.server?.closeAllConnections?.()
    this.server = undefined
  }

  private finish(result: { callback?: GoogleOAuthCallback; error?: unknown }): void {
    if (this.result) return
    this.result = result
    this.settle?.(result)
    setTimeout(() => this.stop(), 100)
  }
}
