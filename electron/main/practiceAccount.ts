import type { PracticeAccountState, PracticePreferences } from '../../shared/practice'
import { ColabAPIClient, type ColabMessages } from './colab'
import {
  authorizationCode,
  authorizationURL,
  englishOAuthMessages,
  GoogleOAuthClient,
  GoogleOAuthError,
  GoogleOAuthLoopbackReceiver,
  isCompleteClient,
  pkce,
  tokensAreFresh,
  type GoogleOAuthMessages,
  type GoogleOAuthTokens,
  type OAuthFetch
} from './googleOAuth'

// A port of native `PracticeGoogleAccount`: the Google account Colab runs under. Signing in
// opens Google's consent page in the browser and waits for the redirect on a loopback port;
// the refresh token is kept (encrypted) so later sessions need no browser.

export const practiceSecretAccounts = {
  remoteJupyterToken: 'remote-jupyter-token',
  googleClientSecret: 'google-oauth-client-secret',
  googleRefreshToken: 'google-oauth-refresh-token'
} as const

/** Named secrets for Artifacts, encrypted by the operating system. */
export interface PracticeSecretStorage {
  practiceSecret(account: string): Promise<string | undefined>
  setPracticeSecret(account: string, value: string): Promise<void>
  removePracticeSecret(account: string): Promise<void>
}

export interface PracticeAccountDependencies {
  secrets: PracticeSecretStorage
  preferences: () => PracticePreferences
  savePreferences: (patch: Partial<PracticePreferences>) => Promise<void>
  openURL: (url: string) => void
  onChange: () => void
  fetch?: OAuthFetch
  messages?: () => GoogleOAuthMessages
  colabMessages?: () => ColabMessages
}

export class PracticeGoogleAccount {
  private signedIn = false
  private hasSecret = false
  private signInState: PracticeAccountState['signInState'] = 'idle'
  private lastError?: string
  private tokens?: GoogleOAuthTokens
  private refreshing?: Promise<GoogleOAuthTokens>
  private signInController?: AbortController
  private receiver?: GoogleOAuthLoopbackReceiver

  constructor(private readonly deps: PracticeAccountDependencies) {}

  /** Reads what is saved; call once at startup. */
  async initialize(): Promise<void> {
    this.signedIn = Boolean(await this.deps.secrets.practiceSecret(practiceSecretAccounts.googleRefreshToken))
    this.hasSecret = Boolean(await this.deps.secrets.practiceSecret(practiceSecretAccounts.googleClientSecret))
  }

  state(): PracticeAccountState {
    const email = this.deps.preferences().colabAccountEmail
    return {
      signedIn: this.signedIn,
      ...(email ? { email } : {}),
      signInState: this.signInState,
      ...(this.lastError ? { lastError: this.lastError } : {}),
      hasClientSecret: this.hasSecret
    }
  }

  get isSignedIn(): boolean {
    return this.signedIn
  }

  private messages(): GoogleOAuthMessages {
    return this.deps.messages?.() ?? englishOAuthMessages
  }

  /** Saves the OAuth client. A different client invalidates the current sign-in. */
  async saveClient(clientId: string, clientSecret?: string): Promise<void> {
    const trimmed = clientId.trim()
    if (trimmed !== this.deps.preferences().colabClientId && this.signedIn) await this.forgetSignIn()
    await this.deps.savePreferences({ colabClientId: trimmed })
    const secret = clientSecret?.trim()
    if (secret) {
      await this.deps.secrets.setPracticeSecret(practiceSecretAccounts.googleClientSecret, secret)
      this.hasSecret = true
    }
    this.deps.onChange()
  }

  private async client(): Promise<GoogleOAuthClient> {
    const configuration = {
      clientId: this.deps.preferences().colabClientId,
      clientSecret: (await this.deps.secrets.practiceSecret(practiceSecretAccounts.googleClientSecret)) ?? ''
    }
    if (!isCompleteClient(configuration)) throw new GoogleOAuthError('missingClient', this.messages().missingClient)
    return new GoogleOAuthClient(configuration, this.deps.fetch, this.messages())
  }

  signIn(): void {
    if (this.signInState !== 'idle') return
    this.lastError = undefined
    const controller = new AbortController()
    this.signInController = controller
    void this.runSignIn(controller.signal)
  }

  cancelSignIn(): void {
    this.signInController?.abort()
    this.receiver?.stop()
  }

  private async runSignIn(signal: AbortSignal): Promise<void> {
    try {
      const client = await this.client()
      const receiver = new GoogleOAuthLoopbackReceiver(this.messages())
      this.receiver = receiver
      await receiver.start()
      const challenge = pkce()
      const state = pkce().verifier
      this.signInState = 'waitingForBrowser'
      this.deps.onChange()
      this.deps.openURL(authorizationURL(client.configuration, receiver.redirectURI, challenge, state))
      const callback = await receiver.callback(300_000, signal)
      const code = authorizationCode(callback, state, this.messages())
      this.signInState = 'finishing'
      this.deps.onChange()
      const tokens = await client.exchange(code, receiver.redirectURI, challenge)
      if (!tokens.refreshToken) throw new GoogleOAuthError('invalidTokenResponse', this.messages().invalidTokenResponse)
      await this.deps.secrets.setPracticeSecret(practiceSecretAccounts.googleRefreshToken, tokens.refreshToken)
      this.tokens = tokens
      await this.deps.savePreferences({ colabAccountEmail: tokens.email })
      this.signedIn = true
    } catch (error) {
      if (!(error instanceof Error && error.name === 'AbortError')) this.lastError = error instanceof Error ? error.message : String(error)
    } finally {
      this.signInState = 'idle'
      this.receiver?.stop()
      this.receiver = undefined
      this.signInController = undefined
      this.deps.onChange()
    }
  }

  /** Revokes the grant at Google and forgets it here. */
  async signOut(): Promise<void> {
    const token = await this.deps.secrets.practiceSecret(practiceSecretAccounts.googleRefreshToken)
    await this.forgetSignIn()
    if (token) {
      const client = await this.client().catch(() => undefined)
      await client?.revoke(token)
    }
    this.deps.onChange()
  }

  private async forgetSignIn(): Promise<void> {
    await this.deps.secrets.removePracticeSecret(practiceSecretAccounts.googleRefreshToken)
    await this.deps.savePreferences({ colabAccountEmail: undefined, colabRuntimeName: undefined })
    this.tokens = undefined
    this.refreshing = undefined
    this.signedIn = false
  }

  /** A valid access token, refreshed when it is about to expire. */
  async accessToken(): Promise<string> {
    if (this.tokens && tokensAreFresh(this.tokens)) return this.tokens.accessToken
    if (this.refreshing) return (await this.refreshing).accessToken
    const refreshToken = await this.deps.secrets.practiceSecret(practiceSecretAccounts.googleRefreshToken)
    if (!refreshToken) {
      this.signedIn = false
      throw new GoogleOAuthError('notSignedIn', this.messages().notSignedIn)
    }
    const client = await this.client()
    this.refreshing = client.refresh(refreshToken)
    try {
      const refreshed = await this.refreshing
      this.tokens = refreshed
      if (refreshed.refreshToken && refreshed.refreshToken !== refreshToken) {
        await this.deps.secrets.setPracticeSecret(practiceSecretAccounts.googleRefreshToken, refreshed.refreshToken).catch(() => undefined)
      }
      return refreshed.accessToken
    } catch (error) {
      if (error instanceof GoogleOAuthError && error.code === 'tokenRequestFailed' && (error.status === 400 || error.status === 401)) {
        // `invalid_grant`: revoked or expired (Testing-mode projects expire after 7 days).
        await this.forgetSignIn()
        this.lastError = error.message
        this.deps.onChange()
        throw new GoogleOAuthError('notSignedIn', this.messages().notSignedIn)
      }
      throw error
    } finally {
      this.refreshing = undefined
    }
  }

  colabClient(): ColabAPIClient {
    const quotaProject = this.deps.preferences().colabQuotaProject.trim()
    return new ColabAPIClient({
      accessToken: () => this.accessToken(),
      ...(quotaProject ? { quotaProject } : {}),
      ...(this.deps.colabMessages ? { messages: this.deps.colabMessages() } : {})
    })
  }
}
