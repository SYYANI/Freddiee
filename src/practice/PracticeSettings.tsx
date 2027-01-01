import { useEffect, useMemo, useRef, useState } from 'react'
import { colabSpecName, parseColabSpec, practicePythonVersionLabel, type PracticeRuntimeKind } from '../../shared/practice'
import { useApp, useLanguage } from '../app/context'
import { errorText } from '../app/native'
import { Button, Spinner } from '../ui/controls'
import { FormNote, FormRow, FormSection, MenuPicker, TextInput } from '../ui/form'
import { InfoLabel } from '../ui/InfoButton'
import { runtimeTitle } from './PracticePane'
import { usePracticeState } from './state'

// Native `PracticeSettingsView`: where Artifacts code runs and which model writes artifacts.

export function PracticeSettingsTab(): JSX.Element {
  const { t } = useLanguage()
  const { snapshot } = useApp()
  const state = usePracticeState()
  const models = useMemo(() => snapshot.models
    .map((model) => ({ value: model.id, title: `${snapshot.providers.find((provider) => provider.id === model.providerId)?.name ?? '?'} / ${model.name}` }))
    .sort((a, b) => a.title.localeCompare(b.title)), [snapshot.models, snapshot.providers])

  if (!state) return <div className="settings-form" />
  const preferences = state.preferences
  const runtime = preferences.runtime

  return (
    <div className="settings-form">
      <FormSection title={t('Artifacts')}>
        <FormRow label={t('Run Code On')}>
          <MenuPicker<PracticeRuntimeKind> label={t('Run Code On')} value={runtime}
            options={(['local', 'remote', 'colab'] as const).map((kind) => ({ value: kind, title: runtimeTitle(kind, t) }))}
            onChange={(value) => void window.freddie.practice.savePreferences({ runtime: value })} />
        </FormRow>
        <FormRow label={<InfoLabel title={t('Model')} message={t('Creating an artifact sends the selected passage, the text around it, the notebook\'s earlier cells and the names of variables in the kernel to this model; revising an interactive page also sends its HTML and the errors it raised. Typed requests also send the text on the original side of the reader\'s screen unless you remove the Current Screen chip. Python code only runs when you run it; interactive pages run in a sandbox without network access.')} />}>
          <MenuPicker label={t('Model')} value={preferences.modelId && models.some((model) => model.value === preferences.modelId) ? preferences.modelId : ''}
            options={[{ value: '', title: t('Use Research Agent Model') }, ...(models.length ? [{ separator: true as const }] : []), ...models]}
            onChange={(value) => void window.freddie.practice.savePreferences({ modelId: value || undefined })} />
        </FormRow>
      </FormSection>
      {runtime === 'local' && <LocalSection />}
      {runtime === 'remote' && <RemoteSection />}
      {runtime === 'colab' && <ColabSections />}
    </div>
  )
}

/** A text field that saves shortly after typing stops. */
function useDebouncedPreference(value: string, save: (value: string) => void): [string, (value: string) => void] {
  const [draft, setDraft] = useState(value)
  const timer = useRef<ReturnType<typeof setTimeout>>()
  const focused = useRef(false)
  useEffect(() => { if (!focused.current) setDraft(value) }, [value])
  useEffect(() => () => clearTimeout(timer.current), [])
  return [draft, (next: string) => {
    focused.current = true
    setDraft(next)
    clearTimeout(timer.current)
    timer.current = setTimeout(() => {
      focused.current = false
      save(next)
    }, 500)
  }]
}

function LocalSection(): JSX.Element | null {
  const { t } = useLanguage()
  const state = usePracticeState()
  const [extra, setExtra] = useDebouncedPreference(state?.preferences.extraPackages ?? '', (value) => void window.freddie.practice.savePreferences({ extraPackages: value }))
  useEffect(() => { void window.freddie.practice.refreshEnvironment() }, [])
  if (!state) return null
  const server = state.localServer
  const installed = state.localEnvironmentInstalled
  const preparing = server.state === 'preparing'
  return (
    <FormSection title={t('This Computer')} footer={t('Freddie keeps its own Python environment for Artifacts code, managed with uv. The first run downloads Python and the packages (about 300 MB).')}>
      <FormRow label={t('Python Environment')}>
        <span className={`practice-environment ${server.state === 'failed' ? 'error' : 'secondary'}`}>
          {server.state === 'preparing' && <Spinner size={12} />}
          <span className="selectable">{server.state === 'preparing' ? server.message
            : server.state === 'failed' ? server.message
              : server.state === 'running' ? t('Running')
                : installed ? t('Python %@, installed', practicePythonVersionLabel) : t('Not installed yet')}</span>
        </span>
      </FormRow>
      <FormRow label={<InfoLabel title={t('Extra Packages')} message={t('Installed with numpy, matplotlib and pandas the next time the environment is prepared. A cell can also run %pip install.')} />}>
        <TextInput label={t('Extra Packages')} value={extra} placeholder="scipy, torch" monospaced onChange={setExtra} />
      </FormRow>
      <FormRow>
        <div className="button-row spread">
          <Button destructive disabled={!installed || preparing} onClick={() => void window.freddie.practice.removeEnvironment()}>{t('Remove Environment')}</Button>
          <Button prominent disabled={preparing} onClick={() => void window.freddie.practice.prepareEnvironment().catch(() => undefined)}>{installed ? t('Install Packages') : t('Set Up Now')}</Button>
        </div>
      </FormRow>
    </FormSection>
  )
}

function RemoteSection(): JSX.Element | null {
  const { t } = useLanguage()
  const state = usePracticeState()
  const [url, setURL] = useDebouncedPreference(state?.preferences.remoteURL ?? '', (value) => void window.freddie.practice.savePreferences({ remoteURL: value }))
  const [token, setToken] = useState('')
  const [hasToken, setHasToken] = useState(false)
  const [result, setResult] = useState<{ ok: boolean; message: string }>()
  const [testing, setTesting] = useState(false)
  useEffect(() => { void window.freddie.practice.hasRemoteToken().then(setHasToken) }, [])
  if (!state) return null

  const saveToken = async (): Promise<void> => {
    await window.freddie.practice.saveRemoteToken(token)
    setHasToken(Boolean(token.trim()))
    setToken('')
    setResult({ ok: true, message: t('Token saved.') })
  }

  const test = async (): Promise<void> => {
    setTesting(true)
    try {
      await window.freddie.practice.savePreferences({ remoteURL: url })
      if (token.trim()) await saveToken()
      setResult(await window.freddie.practice.testRemote())
    } catch (error) {
      setResult({ ok: false, message: errorText(error) })
    } finally {
      setTesting(false)
    }
  }

  return (
    <FormSection title={t('Jupyter Server')} footer={t('Any Jupyter Server or JupyterLab you can reach, for example a GPU machine through an SSH tunnel (ssh -L 8888:localhost:8888 host). Code runs there with that server\'s permissions.')}>
      <FormRow label={t('Server URL')}><TextInput label={t('Server URL')} value={url} placeholder="http://127.0.0.1:8888/" monospaced onChange={setURL} /></FormRow>
      <FormRow label={t('Token')}><TextInput label={t('Token')} value={token} placeholder={hasToken ? t('Saved') : ''} secure onChange={setToken} /></FormRow>
      {result && <FormRow stacked><FormNote error={!result.ok}>{result.message}</FormNote></FormRow>}
      <FormRow>
        <div className="button-row spread">
          <Button disabled={testing || !url.trim()} onClick={() => void test()}>{testing ? <Spinner size={12} /> : null}{t('Test Connection')}</Button>
          <Button prominent disabled={!token.trim()} onClick={() => void saveToken()}>{t('Save Token')}</Button>
        </div>
      </FormRow>
    </FormSection>
  )
}

function ColabSections(): JSX.Element | null {
  const { t } = useLanguage()
  const state = usePracticeState()
  const [clientId, setClientId] = useState(state?.preferences.colabClientId ?? '')
  const [clientSecret, setClientSecret] = useState('')
  const [quota, setQuota] = useDebouncedPreference(state?.preferences.colabQuotaProject ?? '', (value) => void window.freddie.practice.savePreferences({ colabQuotaProject: value }))
  const [clientMessage, setClientMessage] = useState<string>()
  const [colabMessage, setColabMessage] = useState<string>()
  const [specs, setSpecs] = useState<Array<{ spec: string; name: string; eligible: boolean }>>([])
  const [tier, setTier] = useState<string>()
  const [loading, setLoading] = useState(false)
  const signedIn = Boolean(state?.account.signedIn)

  useEffect(() => { if (state && !clientId) setClientId(state.preferences.colabClientId) }, [state?.preferences.colabClientId])

  const loadInfo = async (): Promise<void> => {
    setLoading(true)
    try {
      const info = await window.freddie.practice.colabInfo()
      setSpecs([...info.specs].sort((a, b) => a.eligible !== b.eligible ? (a.eligible ? -1 : 1) : a.name.localeCompare(b.name)))
      setTier(info.tier)
      setColabMessage(undefined)
    } catch (error) {
      setColabMessage(errorText(error))
    } finally {
      setLoading(false)
    }
  }
  useEffect(() => { if (signedIn) void loadInfo() }, [signedIn])

  if (!state) return null
  const account = state.account
  const saveClient = async (): Promise<void> => {
    try {
      await window.freddie.practice.saveGoogleClient(clientId, clientSecret || undefined)
      setClientSecret('')
      setClientMessage(t('OAuth client saved.'))
    } catch (error) {
      setClientMessage(errorText(error))
    }
  }
  const tierName = (value: string): string => value === 'SUBSCRIPTION_TIER_FREE' ? t('Free') : value === 'SUBSCRIPTION_TIER_PRO' ? 'Colab Pro' : value === 'SUBSCRIPTION_TIER_PRO_PLUS' ? 'Colab Pro+' : value
  const current = state.preferences.colabSpec
  const options = (specs.length ? specs : [{ spec: 'VARIANT_CPU|NONE|SHAPE_STANDARD', name: 'CPU', eligible: true }])
    .map((option) => ({ value: option.spec, title: option.eligible ? option.name : t('%@ (not available)', option.name) }))
  if (!options.some((option) => option.value === current)) {
    const spec = parseColabSpec(current)
    if (spec) options.push({ value: current, title: colabSpecName(spec, t('High RAM')) })
  }

  return (
    <>
      <FormSection title={t('Google OAuth Client')} footer={t('Colab runs under your own Google Cloud project: enable the Colab API there, set up the OAuth consent screen (add yourself as a test user), and create an OAuth client of type Desktop app. Paste its client ID and secret here.')}>
        <FormRow label={t('Client ID')}><TextInput label={t('Client ID')} value={clientId} placeholder="…apps.googleusercontent.com" monospaced onChange={setClientId} /></FormRow>
        <FormRow label={t('Client Secret')}><TextInput label={t('Client Secret')} value={clientSecret} placeholder={account.hasClientSecret ? t('Saved') : ''} secure onChange={setClientSecret} /></FormRow>
        <FormRow label={<InfoLabel title={t('Quota Project')} message={t('The Google Cloud project ID billed for Colab API quota (sent as x-goog-user-project). Leave empty to use the OAuth client\'s project.')} />}>
          <TextInput label={t('Quota Project')} value={quota} placeholder={t('Optional')} monospaced onChange={setQuota} />
        </FormRow>
        {clientMessage && <FormRow stacked><FormNote>{clientMessage}</FormNote></FormRow>}
        <FormRow>
          <div className="button-row spread">
            <Button onClick={() => void window.freddie.shell.openExternal('https://console.cloud.google.com/apis/credentials')}>{t('Open Google Cloud Console')}</Button>
            <Button prominent disabled={!clientId.trim()} onClick={() => void saveClient()}>{t('Save Client')}</Button>
          </div>
        </FormRow>
      </FormSection>
      <FormSection title={t('Google Colab')} footer={t('Freddie asks Colab for a runtime when you first run a cell and keeps it until you release it or Colab reclaims it after a while without use. Free accounts get CPU and, when available, T4 GPUs.')}>
        {account.signedIn ? (
          <>
            <FormRow label={t('Account')}><span className="selectable truncate">{account.email ?? t('Signed in')}</span></FormRow>
            {tier && <FormRow label={t('Subscription')}>{tierName(tier)}</FormRow>}
            <FormRow label={t('Machine')}>
              <MenuPicker label={t('Machine')} value={current} options={options} onChange={(value) => void window.freddie.practice.savePreferences({ colabSpec: value })} />
            </FormRow>
            {colabMessage && <FormRow stacked><FormNote>{colabMessage}</FormNote></FormRow>}
            <FormRow>
              <div className="button-row spread">
                <Button destructive onClick={() => void window.freddie.practice.disconnect().then(() => window.freddie.practice.signOut())}>{t('Sign Out')}</Button>
                <span className="button-row">
                  <Button onClick={() => void window.freddie.practice.releaseColabRuntime().then(() => setColabMessage(t('The Colab runtime was released.')))}>{t('Release Runtime')}</Button>
                  <Button disabled={loading} onClick={() => void loadInfo()}>{t('Refresh')}</Button>
                </span>
              </div>
            </FormRow>
          </>
        ) : account.signInState !== 'idle' ? (
          <FormRow label={<span className="inline-icon"><Spinner size={12} />{account.signInState === 'finishing' ? t('Finishing sign-in…') : t('Continue in your browser…')}</span>}>
            <Button onClick={() => void window.freddie.practice.cancelSignIn()}>{t('Cancel')}</Button>
          </FormRow>
        ) : (
          <FormRow>
            <div className="button-row end">
              <Button prominent disabled={!clientId.trim() && !state.preferences.colabClientId} onClick={() => void saveClient().then(() => window.freddie.practice.signIn())}>{t('Sign In with Google…')}</Button>
            </div>
          </FormRow>
        )}
        {account.lastError && <FormRow stacked><FormNote error>{account.lastError}</FormNote></FormRow>}
      </FormSection>
    </>
  )
}
