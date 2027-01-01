import { useEffect, useMemo, useRef, useState } from 'react'
import type { SyncConflictChoice, SyncStatus } from '../../shared/sync'
import type { AppSettings, LatexToolchainStatus, LLMAPIStyle, LLMReasoningEffort, LLMThinkingMode, ModelProfile, ProviderProfile } from '../../shared/types'
import { defaultDigestTemplate, digestPlaceholders } from '../../shared/digest'
import { modelAcceptsImages, scannedPageModel } from '../../shared/imageInput'
import { formatDate, useApp, useLanguage } from '../app/context'
import { confirmDestructive, errorText, popupMenu } from '../app/native'
import { Button, Checkbox, ProgressBar, Spinner, Switch } from '../ui/controls'
import { Disclosure, FieldRow, FormNote, FormRow, FormSection, MenuPicker, Stepper, TextInput } from '../ui/form'
import { Icon } from '../ui/Icon'
import { InfoLabel } from '../ui/InfoButton'
import { PracticeSettingsTab } from '../practice/PracticeSettings'

type Tab = 'general' | 'reader' | 'sync' | 'latex' | 'digest' | 'practice' | 'providers' | 'models'

const tabs: Array<{ id: Tab; title: string; icon: string }> = [
  { id: 'general', title: 'General', icon: 'gearshape' },
  { id: 'reader', title: 'Reader', icon: 'book.closed' },
  { id: 'sync', title: 'Sync', icon: 'arrow.triangle.2.circlepath' },
  { id: 'latex', title: 'LaTeX', icon: 'text.document' },
  { id: 'digest', title: 'Digest', icon: 'doc.plaintext' },
  { id: 'practice', title: 'Artifacts', icon: 'chevron.left.forwardslash.chevron.right' },
  { id: 'providers', title: 'Providers', icon: 'network' },
  { id: 'models', title: 'Models', icon: 'sparkles.rectangle.stack' }
]

// Built-in providers, in the order the quick setup lists them.
const quickSetupProviders = [
  { id: '1c613f2b-6209-4e63-b9e1-9dfb415b6cd3', name: 'OpenAI', model: 'OpenAI GPT-5.6 Terra', keyPage: 'https://platform.openai.com/api-keys' },
  { id: '71c0bb1c-d797-431f-8bd0-96e0a8c579b5', name: 'DeepSeek', model: 'DeepSeek V4 Flash', keyPage: 'https://platform.deepseek.com/api_keys' },
  { id: 'e92e2d96-5184-4522-8fb5-df1fc53621ac', name: 'Anthropic', model: 'Claude Opus 5.5', keyPage: 'https://console.anthropic.com/settings/keys' }
]

function save(patch: Partial<AppSettings>): void {
  void window.freddie.settings.save(patch)
}

function isErrorMessage(message: string): boolean {
  return /(error|failed|invalid|unable|cannot|must|HTTP \d|错误|失败|无效|无法|必须|不能)/i.test(message)
}

function StatusLabel({ message }: { message?: string | null }): JSX.Element | null {
  if (!message) return null
  return <FormNote error={isErrorMessage(message)}>{message}</FormNote>
}

export function SettingsWindow(): JSX.Element {
  const { t } = useLanguage()
  const [tab, setTab] = useState<Tab>(() => (tabs.some((item) => item.id === window.freddie.route.settingsTab) ? window.freddie.route.settingsTab as Tab : 'general'))
  const [modelReveal, setModelReveal] = useState<ModelReveal | undefined>(() => {
    const modelId = window.freddie.route.settingsModelId
    return modelId ? { modelId, token: 1 } : undefined
  })

  useEffect(() => {
    const bridge = (window as unknown as { freddieSettingsTab?: { onSelect(listener: (tab: string) => void): () => void; onRevealModel(listener: (modelId: string) => void): () => void } }).freddieSettingsTab
    const unsubscribeTab = bridge?.onSelect((value) => {
      if (tabs.some((item) => item.id === value)) setTab(value as Tab)
    })
    const unsubscribeModel = bridge?.onRevealModel((modelId) => setModelReveal((current) => ({ modelId, token: (current?.token ?? 0) + 1 })))
    return () => {
      unsubscribeTab?.()
      unsubscribeModel?.()
    }
  }, [])

  const title = t(tabs.find((item) => item.id === tab)!.title)
  useEffect(() => {
    window.freddie.shell.setWindowTitle(title)
  }, [title])

  return (
    <div className="settings-window">
      <div className="settings-titlebar drag-region">
        <div className="settings-title">{title}</div>
        <div className="settings-tabs no-drag" role="tablist">
          {tabs.map((item) => (
            <button key={item.id} type="button" role="tab" aria-selected={item.id === tab} className={`settings-tab ${item.id === tab ? 'selected' : ''}`} onClick={() => setTab(item.id)}>
              <Icon name={item.icon} size={22} weight={1.5} />
              <span>{t(item.title)}</span>
            </button>
          ))}
        </div>
      </div>
      <div className="settings-content">
        {tab === 'general' && <GeneralTab />}
        {tab === 'reader' && <ReaderTab />}
        {tab === 'sync' && <SyncTab />}
        {tab === 'latex' && <LatexTab />}
        {tab === 'digest' && <DigestTab />}
        {tab === 'practice' && <PracticeSettingsTab />}
        {tab === 'providers' && <ProvidersTab />}
        {tab === 'models' && <ModelsTab reveal={modelReveal} />}
      </div>
    </div>
  )
}

function useModelChoices(): Array<{ value: string; title: string }> {
  const { snapshot } = useApp()
  return useMemo(() => snapshot.models
    .map((model) => ({ value: model.id, title: `${snapshot.providers.find((provider) => provider.id === model.providerId)?.name ?? '?'} / ${model.name}` }))
    .sort((a, b) => a.title.localeCompare(b.title)), [snapshot.models, snapshot.providers])
}

// MARK: General

function GeneralTab(): JSX.Element {
  const { snapshot, t } = useApp()
  const settings = snapshot.settings
  const [glossary, setGlossary] = useState(settings.translationGlossary)
  const glossaryTimer = useRef<ReturnType<typeof setTimeout>>()

  const updateGlossary = (value: string): void => {
    setGlossary(value)
    clearTimeout(glossaryTimer.current)
    glossaryTimer.current = setTimeout(() => save({ translationGlossary: value }), 400)
  }

  const clearGlossary = async (): Promise<void> => {
    if (await confirmDestructive(t('Clear Glossary?'), t('All terms will be removed. This can’t be undone.'), t('Clear glossary'), t('Cancel'))) updateGlossary('')
  }

  return (
    <div className="settings-form">
      <FormSection title={t('Getting Started')} plain={settings.quickSetupHidden}>
        {settings.quickSetupHidden ? (
          <Button onClick={() => save({ quickSetupHidden: false })}>{t('Show Guide Again')}</Button>
        ) : (
          <GettingStarted />
        )}
      </FormSection>

      <FormSection title={t('Language')}>
        <FormRow label={t('App language')}>
          <MenuPicker
            label={t('App language')}
            value={settings.appLanguage}
            onChange={(value) => save({ appLanguage: value })}
            options={[{ value: 'system', title: t('Follow System') }, { value: 'en', title: 'English' }, { value: 'zh-Hans', title: '简体中文' }]}
          />
        </FormRow>
        <FormRow label={t('Open at Launch')}>
          <MenuPicker
            label={t('Open at Launch')}
            value={settings.openAtLaunch ?? 'home'}
            onChange={(value) => save({ openAtLaunch: value })}
            options={[{ value: 'home', title: t('Home') }, { value: 'lastOpenedPaper', title: t('Last Opened Paper') }]}
          />
        </FormRow>
      </FormSection>

      <FormSection title={t('Translation')}>
        <FormRow label={t('Target language')}>
          <MenuPicker label={t('Target language')} value={settings.targetLanguage} onChange={(value) => save({ targetLanguage: value })} options={[{ value: 'EN', title: 'English' }, { value: 'zh-CN', title: '中文（简体）' }]} />
        </FormRow>
        <FormRow label={t('Use arXiv LaTeX structure for PDF translation')} help={t('When enabled, Freddie uses available arXiv source to improve BabelDOC structure and translation context. No TeX installation is required, and failures fall back to PDF-only analysis.')}>
          <Switch label={t('Use arXiv LaTeX structure for PDF translation')} checked={settings.babelDocSemanticHintsEnabled} onChange={(value) => save({ babelDocSemanticHintsEnabled: value })} />
        </FormRow>
        <FormRow label={t('Translate text inside figures')} help={t('When off, PDF translation leaves chart labels, legends and tick values in figures exactly as they are. When on, figure titles and legends are translated too.')}>
          <Switch label={t('Translate text inside figures')} checked={settings.babelDocTranslatesFigureText} onChange={(value) => save({ babelDocTranslatesFigureText: value })} />
        </FormRow>
        <FormRow stacked label={<InfoLabel title={t('Optional glossary')} message={t('One term per line, for example “large language model = 大语言模型”.')} />}>
          <textarea aria-label={t('Optional glossary')} className="field-well template-editor small" value={glossary} onChange={(event) => updateGlossary(event.target.value)} spellCheck={false} />
        </FormRow>
        <FormRow>
          <Button destructive disabled={!glossary} onClick={() => void clearGlossary()}>{t('Clear glossary')}</Button>
        </FormRow>
      </FormSection>

      <FormSection title={t('Advanced')}>
        <FormRow stacked>
          <Disclosure title={t('Translation Performance')}>
            <div className="stepper-row">
              <span>{t('HTML concurrency: %d', settings.htmlTranslationConcurrency)}</span>
              <Stepper value={settings.htmlTranslationConcurrency} min={1} max={12} onChange={(value) => save({ htmlTranslationConcurrency: value })} />
            </div>
            <div className="stepper-row">
              <span>{t('BabelDOC QPS: %d', settings.babelDocQPS)}</span>
              <Stepper value={settings.babelDocQPS} min={1} max={20} onChange={(value) => save({ babelDocQPS: value })} />
            </div>
            <div className="stepper-row">
              <span>{t('PDF pages per batch: %d', settings.pdfTranslationBatchSize)}</span>
              <Stepper value={settings.pdfTranslationBatchSize} min={1} max={50} onChange={(value) => save({ pdfTranslationBatchSize: value })} />
            </div>
          </Disclosure>
        </FormRow>
      </FormSection>

      {/* macOS reaches About from the app menu; elsewhere the menu bar is hidden. */}
      {window.freddie.platform !== 'darwin' && (
        <FormSection>
          <FormRow label={<span className="secondary">{t('Version %@', __APP_VERSION__)}</span>}>
            <Button onClick={() => void window.freddie.settings.openAbout()}>{`${t('About Freddie')}…`}</Button>
          </FormRow>
        </FormSection>
      )}
    </div>
  )
}

function GettingStarted(): JSX.Element {
  const { snapshot, t } = useApp()
  const settings = snapshot.settings
  const modelName = (id?: string): string | undefined => {
    const model = snapshot.models.find((item) => item.id === id)
    if (!model) return undefined
    return `${snapshot.providers.find((provider) => provider.id === model.providerId)?.name ?? '?'} / ${model.name}`
  }
  const ready = Boolean(modelName(settings.htmlModelId) && modelName(settings.pdfModelId))
  const [showForm, setShowForm] = useState(false)
  const [providerId, setProviderId] = useState(quickSetupProviders[0].id)
  const [apiKey, setAPIKey] = useState('')
  const [running, setRunning] = useState(false)
  const [status, setStatus] = useState<string | null>(null)
  const descriptor = quickSetupProviders.find((provider) => provider.id === providerId)!
  const hasStoredKey = snapshot.providers.find((provider) => provider.id === providerId)?.apiKeyConfigured ?? false
  const summary = settings.htmlModelId === settings.pdfModelId
    ? t('HTML and PDF translation use %@.', modelName(settings.htmlModelId) ?? '')
    : t('HTML translation uses %1$@; PDF translation uses %2$@.', modelName(settings.htmlModelId) ?? '', modelName(settings.pdfModelId) ?? '')

  const runQuickSetup = async (): Promise<void> => {
    setRunning(true)
    setStatus(null)
    try {
      const result = await window.freddie.settings.quickSetup(providerId, apiKey)
      if (result.ok) {
        setStatus(t('Connected. HTML and PDF translation now use %@.', descriptor.model))
        setShowForm(false)
        setAPIKey('')
      } else setStatus(result.message)
    } catch (error) {
      setStatus(errorText(error))
    } finally {
      setRunning(false)
    }
  }

  return (
    <>
      <FormRow stacked>
        {ready && !showForm ? (
          <div className="quick-setup">
            <span className="inline-icon secondary"><Icon name="checkmark.circle.fill" size={15} />{summary}</span>
            <StatusLabel message={status} />
            <div><Button onClick={() => { setStatus(null); setShowForm(true) }}>{t('Use Another Provider')}</Button></div>
          </div>
        ) : (
          <div className="quick-setup">
            <div className="native-segmented" role="radiogroup" aria-label={t('Provider')}>
              {quickSetupProviders.map((provider) => (
                <button key={provider.id} type="button" role="radio" aria-checked={provider.id === providerId} className={provider.id === providerId ? 'selected' : ''} disabled={running} onClick={() => { setProviderId(provider.id); setAPIKey(''); setStatus(null) }}>
                  {provider.name}
                </button>
              ))}
            </div>
            <FieldRow label={t('API key')}>
              <TextInput label={t('API key')} secure value={apiKey} onChange={setAPIKey} placeholder={hasStoredKey && !apiKey ? '••••••••••••' : ''} />
            </FieldRow>
            <div><button type="button" className="link-button small" onClick={() => void window.freddie.shell.openExternal(descriptor.keyPage)}>{t('Get an API Key')}</button></div>
            <div className="button-row">
              {ready && <Button disabled={running} onClick={() => { setAPIKey(''); setStatus(null); setShowForm(false) }}>{t('Cancel')}</Button>}
              <Button prominent disabled={running || (!apiKey.trim() && !hasStoredKey)} onClick={() => void runQuickSetup()}>{running ? t('Testing connection...') : t('Test and Use for Translation')}</Button>
              {running && <Spinner />}
            </div>
            <StatusLabel message={status} />
          </div>
        )}
      </FormRow>
      <FormRow>
        <Button onClick={() => save({ quickSetupHidden: true })}>{t('Skip')}</Button>
      </FormRow>
    </>
  )
}

// MARK: Reader

function ReaderTab(): JSX.Element {
  const { snapshot, t } = useApp()
  const settings = snapshot.settings
  const choices = useModelChoices()
  const scannedModel = scannedPageModel(settings, snapshot.models, snapshot.providers)
  const modelTitle = (model: ModelProfile): string => `${snapshot.providers.find((provider) => provider.id === model.providerId)?.name ?? '?'} / ${model.name}`
  return (
    <div className="settings-form">
      <FormSection title={t('HTML Typography')}>
        <FormRow label={t('HTML Font Size')}>
          <span className="secondary tabular">{settings.htmlFontSize}</span>
          <Stepper value={settings.htmlFontSize} min={13} max={28} onChange={(value) => save({ htmlFontSize: value })} />
        </FormRow>
        <FormRow>
          <Button disabled={settings.htmlFontSize === 17} onClick={() => save({ htmlFontSize: 17 })}>{t('Reset Font Size')}</Button>
        </FormRow>
      </FormSection>
      <FormSection title={t('Reader Appearance')}>
        <FormRow label={t('Reader Appearance')} help={t('System appearance changes automatically select Default for Light Mode and Paper Tone for Dark Mode. You can switch either option manually afterward.')}>
          <div className="native-segmented" role="radiogroup">
            {(['default', 'paper'] as const).map((value) => (
              <button key={value} type="button" role="radio" aria-checked={settings.readerAppearance === value} className={settings.readerAppearance === value ? 'selected' : ''} onClick={() => save({ readerAppearance: value })}>
                {value === 'default' ? t('Default') : t('Paper Tone')}
              </button>
            ))}
          </div>
        </FormRow>
      </FormSection>
      <FormSection title={t('Reader Controls')}>
        <FormRow label={t('Enable PDF hand tool')} help={t('Drag to pan over images and blank areas; selectable text keeps the text-selection cursor. When disabled, non-text areas use the standard arrow cursor.')}>
          <Switch label={t('Enable PDF hand tool')} checked={settings.pdfHandToolEnabled} onChange={(value) => save({ pdfHandToolEnabled: value })} />
        </FormRow>
        <FormRow label={t('Show PDF zoom buttons')} help={t('Adds zoom-out and zoom-in buttons to the PDF reader toolbar.')}>
          <Switch label={t('Show PDF zoom buttons')} checked={settings.showPDFZoomControls} onChange={(value) => save({ showPDFZoomControls: value })} />
        </FormRow>
      </FormSection>
      <FormSection title={t('Translation Routes')}>
        <FormRow label={t('HTML Model')}>
          <MenuPicker label={t('HTML Model')} value={settings.htmlModelId ?? ''} onChange={(value) => save({ htmlModelId: value || undefined })} options={[{ value: '', title: t('Not Selected') }, ...choices]} />
        </FormRow>
        <FormRow label={t('PDF/BabelDOC Model')}>
          <MenuPicker label={t('PDF/BabelDOC Model')} value={settings.pdfModelId ?? ''} onChange={(value) => save({ pdfModelId: value || undefined })} options={[{ value: '', title: t('Not Selected') }, ...choices]} />
        </FormRow>
        <FormRow label={<InfoLabel title={t('Scanned Pages')} message={t('Translating a scanned PDF sends each page image to the first model marked “Accepts images” in Models, starting with the PDF/BabelDOC model; the PDF/BabelDOC model then translates the transcribed text.')} />}>
          <span className="secondary">{scannedModel ? modelTitle(scannedModel) : t('No model accepts images')}</span>
        </FormRow>
        <FormRow label={t('Reading Assistant Model')}>
          <MenuPicker label={t('Reading Assistant Model')} value={settings.assistantModelId ?? ''} onChange={(value) => save({ assistantModelId: value || undefined })} options={[{ value: '', title: t('Use HTML Model') }, ...choices]} />
        </FormRow>
        <FormRow label={t('Allow external search for the reading assistant')} help={t("Uses the selected model's server-side web search (Responses API or Anthropic Messages API).")}>
          <Switch label={t('Allow external search for the reading assistant')} checked={settings.assistantWebSearch} onChange={(value) => save({ assistantWebSearch: value })} />
        </FormRow>
        {/* The two switches exclude each other: both answer the same selection. */}
        <FormRow label={t('Show a translation next to text when I select it')} help={t('Shortly after you select text, show its translation next to it. Nothing is saved.')}>
          <Switch label={t('Show a translation next to text when I select it')} checked={settings.selectionAutoAction === 'translate'} onChange={(value) => save({ selectionAutoAction: value ? 'translate' : 'off' })} />
        </FormRow>
        <FormRow label={t('Translate and explain text when I select it in a PDF')} help={t('Shortly after you select a passage in the source PDF, show its translation and a plain-language explanation.')}>
          <Switch label={t('Translate and explain text when I select it in a PDF')} checked={settings.selectionAutoAction === 'gloss'} onChange={(value) => save({ selectionAutoAction: value ? 'gloss' : 'off' })} />
        </FormRow>
        <FormRow label={<InfoLabel title={t('Learning Record Model')} message={t("Organizing a learning record sends the passages you highlighted, your notes, and your questions with their answers to this model. The paper's full text is not sent.")} />}>
          <MenuPicker label={t('Learning Record Model')} value={settings.learningModelId ?? ''} onChange={(value) => save({ learningModelId: value || undefined })} options={[{ value: '', title: t('Use Reading Assistant Model') }, ...choices]} />
        </FormRow>
        <FormRow label={t('Organize learning records automatically')} help={t('Learning records are organized after you leave a paper, switch away from Freddie or open Echoes, once there are a few new events.')}>
          <Switch label={t('Organize learning records automatically')} checked={settings.learningAutoOrganize} onChange={(value) => save({ learningAutoOrganize: value })} />
        </FormRow>
      </FormSection>
      <FormSection title={t('Research Agent')}>
        <FormRow label={t('Model')}>
          <MenuPicker label={t('Research Agent Model')} value={settings.agentModelId ?? ''} onChange={(value) => save({ agentModelId: value || undefined })} options={[{ value: '', title: t('Use Reading Assistant Model') }, ...choices]} />
        </FormRow>
        <FormRow label={t('Web Search')} help={t('The model may use your notes and draft excerpts in its search queries.')}>
          <Switch label={t('Web Search')} checked={settings.agentWebSearch} onChange={(value) => save({ agentWebSearch: value })} />
        </FormRow>
      </FormSection>
    </div>
  )
}

// MARK: LaTeX

function LatexTab(): JSX.Element {
  const { snapshot, t } = useApp()
  const settings = snapshot.settings
  const texDistribution = window.freddie.platform === 'darwin'
    ? { title: 'MacTeX', downloadLabel: 'Download MacTeX', url: 'https://tug.org/mactex/mactex-download.html' }
    : { title: 'TeX Live', downloadLabel: 'Download TeX Live', url: 'https://tug.org/texlive/' }
  const [status, setStatus] = useState<LatexToolchainStatus | null>(null)
  const refresh = async (): Promise<void> => setStatus(await window.freddie.settings.latexStatus())
  useEffect(() => {
    void refresh()
  }, [settings.latexToolchainDirectory])

  return (
    <div className="settings-form">
      <FormSection title={t('LaTeX Translation')}>
        <FormRow label={t('Enable arXiv LaTeX translation')} help={t("When enabled, Translate arXiv LaTeX appears in the reader's Translate menu. It downloads the paper source, translates its semantic units, and uses the selected external TeX distribution to compile the translated PDF.")}>
          <Switch label={t('Enable arXiv LaTeX translation')} checked={settings.latexTranslationEnabled} onChange={(value) => save({ latexTranslationEnabled: value })} />
        </FormRow>
        {settings.latexTranslationEnabled && status && !status.healthy && (
          <FormRow stacked><FormNote error>{window.freddie.platform === 'darwin'
            ? t('LaTeX translation is enabled, but the selected toolchain is not ready. Install MacTeX or choose a directory that contains latexmk and a PDF engine.')
            : t('LaTeX translation is enabled, but the selected toolchain is not ready. Install TeX Live or MiKTeX, or choose a directory that contains latexmk and a PDF engine.')}</FormNote></FormRow>
        )}
      </FormSection>
      <FormSection title={texDistribution.title}>
        <FormRow>
          <button type="button" className="link-button" onClick={() => void window.freddie.shell.openExternal(texDistribution.url)}>
            {t(texDistribution.downloadLabel)}
          </button>
        </FormRow>
      </FormSection>
      <FormSection title={t('LaTeX Installation')}>
        <FormRow label={t('Toolchain directory')} help={t("Automatic detection checks the app's PATH and common TeX Live, MacTeX, MiKTeX, Homebrew, and system locations. A manually selected directory takes precedence and must contain an executable latexmk.")}>
          <MenuPicker
            label={t('Toolchain directory')}
            value={settings.latexToolchainDirectory ?? ''}
            onChange={(value) => save({ latexToolchainDirectory: value || undefined })}
            options={[
              { value: '', title: status?.automaticDirectory ? t('Automatic (%@)', status.automaticDirectory) : t('Automatic (not found)') },
              ...(status?.installations ?? []).map((installation) => ({ value: installation.directory, title: installation.directory }))
            ]}
          />
        </FormRow>
        <FormRow>
          <div className="button-row">
            <Button onClick={() => void refresh()}>{t('Refresh')}</Button>
            <Button onClick={() => void window.freddie.settings.chooseDirectory('latex')}>{t('Choose Folder')}</Button>
            <Button disabled={!settings.latexToolchainDirectory} onClick={() => save({ latexToolchainDirectory: undefined })}>{t('Use Automatic Detection')}</Button>
          </div>
        </FormRow>
      </FormSection>
      <FormSection title={t('Current LaTeX Toolchain')}>
        <FormRow label={t('Location on Disk')}>
          <span className={status?.active ? 'selectable truncate' : 'secondary'}>{status?.active?.directory ?? t('Not found')}</span>
        </FormRow>
        {status?.active ? (
          <>
            <FormRow stacked><span className={`inline-icon ${status.healthy ? 'green' : 'red'}`}><Icon name={status.healthy ? 'checkmark.circle.fill' : 'xmark.circle.fill'} size={14} />{status.healthy ? t('Basic health check passed') : t('Basic health check failed')}</span></FormRow>
            <FormRow stacked>
              <div className="executables">
                {status.active.executables.map(({ name, isAvailable }) => (
                  <span key={name} className={`inline-icon ${isAvailable ? 'green' : 'secondary'}`}><Icon name={isAvailable ? 'checkmark.circle.fill' : 'xmark.circle'} size={13} />{name}</span>
                ))}
              </div>
            </FormRow>
          </>
        ) : (
          <FormRow stacked><span className="secondary">{t('No usable LaTeX installation was found. Install a TeX distribution for your platform, refresh detection, or choose the TeX binary directory manually.')}</span></FormRow>
        )}
      </FormSection>
    </div>
  )
}

// MARK: Digest

function DigestTab(): JSX.Element {
  const { snapshot, t } = useApp()
  const settings = snapshot.settings
  const [template, setTemplate] = useState(settings.digestTemplate)
  const [status, setStatus] = useState<string | null>(null)
  const editor = useRef<HTMLTextAreaElement>(null)
  const timer = useRef<ReturnType<typeof setTimeout>>()

  const update = (value: string): void => {
    setTemplate(value)
    clearTimeout(timer.current)
    timer.current = setTimeout(() => save({ digestTemplate: value }), 400)
  }

  const insertPlaceholder = async (anchor: HTMLElement): Promise<void> => {
    const choice = await popupMenu(digestPlaceholders.map((token) => ({ id: token, label: token })), anchor)
    if (!choice) return
    const field = editor.current
    const start = field?.selectionStart ?? template.length
    const end = field?.selectionEnd ?? template.length
    update(template.slice(0, start) + choice + template.slice(end))
    requestAnimationFrame(() => {
      field?.focus()
      field?.setSelectionRange(start + choice.length, start + choice.length)
    })
  }

  return (
    <div className="settings-form">
      <FormSection title={t('Digest Export')}>
        <FormRow label={t('Export directory')}>
          <span className={settings.digestExportDirectory ? 'selectable truncate' : 'secondary'}>{settings.digestExportDirectory ?? t('Not configured')}</span>
        </FormRow>
        <FormRow>
          <div className="button-row">
            <Button destructive disabled={!settings.digestExportDirectory} onClick={() => {
              save({ digestExportDirectory: undefined })
              setStatus(t('Export directory cleared.'))
            }}>{t('Clear')}</Button>
            <Button prominent onClick={async () => {
              const path = await window.freddie.settings.chooseDirectory('digest')
              if (path) setStatus(t('Export directory saved.'))
            }}>{t('Choose Folder')}</Button>
          </div>
        </FormRow>
      </FormSection>
      <FormSection title={t('Markdown Template')}>
        <FormRow stacked>
          <textarea ref={editor} aria-label={t('Markdown Template')} className="field-well template-editor mono" value={template} spellCheck={false} onChange={(event) => update(event.target.value)} />
        </FormRow>
        <FormRow>
          <div className="button-row">
            <Button onClick={(event) => void insertPlaceholder(event.currentTarget)}><Icon name="plus" size={12} /> {t('Insert Placeholder')}</Button>
            <Button onClick={() => {
              update(defaultDigestTemplate)
              setStatus(t('Default digest template restored.'))
            }}>{t('Reset Default Template')}</Button>
          </div>
        </FormRow>
        {status && <FormRow stacked><StatusLabel message={status} /></FormRow>}
      </FormSection>
    </div>
  )
}

// MARK: Providers

const apiStyles: LLMAPIStyle[] = ['chat-completions', 'responses', 'anthropic-messages']

function apiStyleLabel(style: LLMAPIStyle, t: (key: string) => string): string {
  return style === 'responses' ? t('Responses API') : style === 'chat-completions' ? t('Chat Completions') : t('Anthropic Messages API')
}

function EntityList<Item extends { id: string }>({ title, items, selectedId, onSelect, onNew, onDelete, newLabel, row }: {
  title: string
  items: Item[]
  selectedId?: string
  onSelect: (id: string) => void
  onNew: () => void
  onDelete: () => void
  newLabel: string
  row: (item: Item) => JSX.Element
}): JSX.Element {
  const { t } = useLanguage()
  return (
    <div className="entity-list">
      <div className="entity-list-header">
        <strong>{title}</strong>
        <span className="count-badge">{items.length}</span>
      </div>
      <div className="entity-list-items">
        {items.map((item, index) => (
          <div key={item.id}>
            <div className={`entity-row ${item.id === selectedId ? 'selected' : ''}`} onClick={() => onSelect(item.id)}>{row(item)}</div>
            {index < items.length - 1 && <div className="entity-divider" />}
          </div>
        ))}
      </div>
      <div className="entity-list-toolbar">
        <button type="button" title={newLabel} aria-label={newLabel} onClick={onNew}><Icon name="plus" size={14} /></button>
        <button type="button" title={t('Delete')} aria-label={t('Delete')} disabled={!selectedId} onClick={onDelete}><Icon name="trash" size={13} /></button>
      </div>
    </div>
  )
}

function ProvidersTab(): JSX.Element {
  const { snapshot, t } = useApp()
  const providers = useMemo(() => [...snapshot.providers].sort((a, b) => a.name.localeCompare(b.name)), [snapshot.providers])
  const [selectedId, setSelectedId] = useState<string | undefined>(providers[0]?.id)
  const selected = providers.find((provider) => provider.id === selectedId)
  const blank = { name: '', baseURL: 'https://api.openai.com/v1', apiStyle: 'chat-completions' as LLMAPIStyle, testModel: '', isEnabled: true }
  const [form, setForm] = useState(blank)
  const [apiKey, setAPIKey] = useState('')
  const [status, setStatus] = useState<string | null>(null)
  const [searchStatus, setSearchStatus] = useState<string | null>(null)
  const [testing, setTesting] = useState<'basic' | 'search' | null>(null)

  const apply = (provider?: ProviderProfile): void => {
    setForm(provider ? { name: provider.name, baseURL: provider.baseURL, apiStyle: provider.apiStyle, testModel: provider.testModel, isEnabled: provider.isEnabled } : blank)
    setAPIKey('')
    setStatus(null)
    setSearchStatus(null)
  }

  useEffect(() => apply(selected), [selectedId])

  const saveProvider = async (): Promise<void> => {
    try {
      const saved = await window.freddie.settings.saveProvider({ id: selectedId, ...form }, apiKey)
      setSelectedId(saved.id)
      setAPIKey('')
      setStatus(t('Provider saved.'))
    } catch (error) {
      setStatus(errorText(error))
    }
  }

  const test = async (webSearch: boolean): Promise<void> => {
    setTesting(webSearch ? 'search' : 'basic')
    if (webSearch) setSearchStatus(t('Testing web search...'))
    else setStatus(t('Testing provider...'))
    const result = await window.freddie.settings.testProvider({ id: selectedId, baseURL: form.baseURL, apiStyle: form.apiStyle, testModel: form.testModel }, apiKey, webSearch)
    const message = result.ok ? t('Provider test passed in %d ms.', result.elapsedMs ?? 0) : result.message
    if (webSearch) setSearchStatus(message)
    else setStatus(message)
    setTesting(null)
  }

  const remove = async (): Promise<void> => {
    if (!selected) return
    if (!(await confirmDestructive(t('Delete Provider?'), t('The models that use “%@” and its saved API key will also be deleted. Translation routes that use them will be cleared.', selected.name), t('Delete'), t('Cancel')))) return
    await window.freddie.settings.deleteProvider(selected.id)
    setSelectedId(undefined)
    apply(undefined)
    setStatus(t('Provider deleted.'))
  }

  return (
    <div className="llm-workspace">
      <EntityList
        title={t('Providers')}
        items={providers}
        selectedId={selectedId}
        onSelect={setSelectedId}
        onNew={() => { setSelectedId(undefined); apply(undefined) }}
        onDelete={() => void remove()}
        newLabel={t('New Provider')}
        row={(provider) => (
          <div className={`entity-row-content ${provider.isEnabled ? '' : 'disabled'}`}>
            <div className="entity-row-top">
              <span className="entity-name">{provider.name}</span>
              <span className="spacer" />
              {provider.apiKeyConfigured && <span className="key-icon" title={t('API key')}>⚿</span>}
              <Icon name={provider.isEnabled ? 'checkmark.circle.fill' : 'xmark.circle.fill'} size={13} className={provider.isEnabled ? 'green' : 'secondary'} />
            </div>
            <div className="caption secondary truncate">{provider.baseURL}</div>
            <div className="caption2 tertiary">{apiStyleLabel(provider.apiStyle, t)}</div>
          </div>
        )}
      />
      <div className="settings-form detail">
        <FormSection>
          <FormRow stacked><FieldRow label={t('Display name')}><TextInput label={t('Display name')} value={form.name} onChange={(name) => setForm({ ...form, name })} /></FieldRow></FormRow>
          <FormRow stacked><FieldRow label={t('Base URL')}><TextInput label={t('Base URL')} value={form.baseURL} onChange={(baseURL) => setForm({ ...form, baseURL })} /></FieldRow></FormRow>
          <FormRow stacked><FieldRow label={t('API protocol')}><MenuPicker label={t('API protocol')} value={form.apiStyle} onChange={(apiStyle) => setForm({ ...form, apiStyle })} options={apiStyles.map((style) => ({ value: style, title: apiStyleLabel(style, t) }))} /></FieldRow></FormRow>
          <FormRow stacked><FieldRow label={t('API key')} help={t('API keys are encrypted with the operating system’s credential storage. Leaving the API key field blank while editing keeps the saved key.')}><TextInput label={t('API key')} secure value={apiKey} onChange={setAPIKey} placeholder={selected?.apiKeyConfigured ? '••••••••••••' : ''} /></FieldRow></FormRow>
          <FormRow stacked><FieldRow label={t('Test model')}><TextInput label={t('Test model')} value={form.testModel} onChange={(testModel) => setForm({ ...form, testModel })} /></FieldRow></FormRow>
          <FormRow stacked><FieldRow label={t('Enabled')}><Checkbox label={t('Enabled')} checked={form.isEnabled} onChange={(isEnabled) => setForm({ ...form, isEnabled })} /></FieldRow></FormRow>
        </FormSection>
        <div className="detail-actions">
          <div className="button-row">
            <Button onClick={() => apply(selected)}>{t('Reset')}</Button>
            <Button disabled={testing !== null} onClick={() => void test(false)}>{testing === 'basic' ? t('Testing...') : t('Test')}</Button>
            <Button
              disabled={testing !== null || form.apiStyle === 'chat-completions'}
              title={form.apiStyle === 'chat-completions' ? t('Web search testing requires the Responses API or the Anthropic Messages API.') : t('Test server-side web search and capture its complete trace.')}
              onClick={() => void test(true)}
            >
              {testing === 'search' ? t('Testing web search...') : t('Test Web Search')}
            </Button>
            <Button prominent onClick={() => void saveProvider()}>{t('Save')}</Button>
          </div>
          <StatusLabel message={status} />
          <StatusLabel message={searchStatus} />
        </div>
      </div>
    </div>
  )
}

// MARK: Models

/** A request from the reader to show one model's Advanced Parameters; `token` repeats it. */
interface ModelReveal {
  modelId: string
  token: number
}

function ModelsTab({ reveal }: { reveal?: ModelReveal }): JSX.Element {
  const { snapshot, t, language } = useApp()
  const providerName = (id: string): string => snapshot.providers.find((provider) => provider.id === id)?.name ?? t('Unknown Provider')
  const models = useMemo(() => [...snapshot.models].sort((a, b) => `${providerName(a.providerId)} ${a.name}`.localeCompare(`${providerName(b.providerId)} ${b.name}`)), [snapshot.models, snapshot.providers])
  const [selectedId, setSelectedId] = useState<string | undefined>(models[0]?.id)
  const selected = models.find((model) => model.id === selectedId)
  interface ModelForm { providerId: string; name: string; modelName: string; isEnabled: boolean; acceptsImages: boolean; thinkingMode: LLMThinkingMode | ''; reasoningEffort: LLMReasoningEffort | ''; temperature: string; topP: string; maxTokens: string }
  const blank: ModelForm = { providerId: '', name: '', modelName: '', isEnabled: true, acceptsImages: false, thinkingMode: '', reasoningEffort: '', temperature: '', topP: '', maxTokens: '' }
  const [form, setForm] = useState<ModelForm>(blank)
  const [status, setStatus] = useState<string | null>(null)
  const [testing, setTesting] = useState(false)
  const [detecting, setDetecting] = useState(false)

  const apply = (model?: ModelProfile): void => {
    setForm(model ? {
      providerId: model.providerId,
      name: model.name,
      modelName: model.modelName,
      isEnabled: model.isEnabled,
      acceptsImages: modelAcceptsImages(model, snapshot.settings),
      thinkingMode: model.thinkingMode ?? '',
      reasoningEffort: model.reasoningEffort ?? '',
      temperature: model.temperature?.toString() ?? '',
      topP: model.topP?.toString() ?? '',
      maxTokens: model.maxTokens?.toString() ?? ''
    } : blank)
    setStatus(null)
  }

  useEffect(() => apply(selected), [selectedId])

  // Selecting the model that is already selected keeps unsaved edits in the form.
  useEffect(() => {
    if (reveal && models.some((model) => model.id === reveal.modelId)) setSelectedId(reveal.modelId)
  }, [reveal?.token])

  const parsed = (): Omit<ModelProfile, 'id' | 'createdAt' | 'modifiedAt' | 'lastTestedAt'> => {
    const number = (value: string, label: string, integer: boolean): number | undefined => {
      if (!value.trim()) return undefined
      const result = Number(value)
      if (!Number.isFinite(result) || (integer && !Number.isInteger(result))) throw new Error(integer ? t('%@ must be an integer.', label) : t('%@ must be a number.', label))
      return result
    }
    return {
      providerId: form.providerId,
      name: form.name,
      modelName: form.modelName,
      isEnabled: form.isEnabled,
      acceptsImages: form.acceptsImages,
      thinkingMode: form.thinkingMode || undefined,
      reasoningEffort: form.thinkingMode === 'disabled' ? undefined : form.reasoningEffort || undefined,
      temperature: number(form.temperature, t('Temperature'), false),
      topP: number(form.topP, t('Top-P'), false),
      maxTokens: number(form.maxTokens, t('Max tokens'), true)
    }
  }

  const saveModel = async (): Promise<void> => {
    try {
      const saved = await window.freddie.settings.saveModel({ id: selectedId, ...parsed() })
      setSelectedId(saved.id)
      setStatus(t('Model saved.'))
    } catch (error) {
      setStatus(errorText(error))
    }
  }

  const test = async (): Promise<void> => {
    setTesting(true)
    setStatus(t('Testing model...'))
    try {
      const result = await window.freddie.settings.testModel({ id: selectedId, ...parsed() })
      setStatus(result.ok ? t('Model test passed in %d ms.', result.elapsedMs ?? 0) : result.message)
    } catch (error) {
      setStatus(errorText(error))
    } finally {
      setTesting(false)
    }
  }

  const detectImages = async (): Promise<void> => {
    setDetecting(true)
    setStatus(t('Sending a test image...'))
    try {
      const detection = await window.freddie.settings.detectImageInput({ id: selectedId, ...parsed() })
      if (detection.result === 'error') {
        setStatus(detection.message)
        return
      }
      const message = detection.result === 'accepts-images'
        ? t('The model read the number in the test image, so it accepts images.')
        : detection.result === 'cannot-read-image'
          ? t('The model answered without the number in the test image, so it does not read images.')
          : t('The server turned down the test image, so the model does not accept images: %@', detection.message)
      setForm((current) => ({ ...current, acceptsImages: detection.result === 'accepts-images' }))
      setStatus(detection.saved ? message : `${message} ${t('Save the model to keep this setting.')}`)
    } catch (error) {
      setStatus(errorText(error))
    } finally {
      setDetecting(false)
    }
  }

  const remove = async (): Promise<void> => {
    if (!selected) return
    if (!(await confirmDestructive(t('Delete Model?'), t('Translation routes that use “%@” will be cleared.', selected.name), t('Delete'), t('Cancel')))) return
    await window.freddie.settings.deleteModel(selected.id)
    setSelectedId(undefined)
    apply(undefined)
    setStatus(t('Model deleted.'))
  }

  const providerOptions = [{ value: '', title: t('Select Provider') }, ...snapshot.providers.map((provider) => ({ value: provider.id, title: provider.name }))]

  return (
    <div className="llm-workspace">
      <EntityList
        title={t('Models')}
        items={models}
        selectedId={selectedId}
        onSelect={setSelectedId}
        onNew={() => { setSelectedId(undefined); apply(undefined) }}
        onDelete={() => void remove()}
        newLabel={t('New Model')}
        row={(model) => (
          <div className={`entity-row-content ${model.isEnabled ? '' : 'disabled'}`}>
            <div className="entity-row-top">
              <span className="entity-name">{model.name}</span>
              <span className="spacer" />
              {model.lastTestedAt && <Icon name="checkmark.circle.fill" size={13} className="secondary" />}
              <Icon name={model.isEnabled ? 'checkmark.circle.fill' : 'xmark.circle.fill'} size={13} className={model.isEnabled ? 'green' : 'secondary'} />
            </div>
            <div className="caption secondary truncate">{providerName(model.providerId)}</div>
            <div className="caption2 secondary truncate">{model.modelName}</div>
          </div>
        )}
      />
      <div className="settings-form detail">
        <FormSection>
          <FormRow stacked><FieldRow label={t('Provider')}><MenuPicker label={t('Provider')} value={form.providerId} onChange={(providerId) => setForm({ ...form, providerId })} options={providerOptions} /></FieldRow></FormRow>
          <FormRow stacked><FieldRow label={t('Profile name')}><TextInput label={t('Profile name')} value={form.name} onChange={(name) => setForm({ ...form, name })} /></FieldRow></FormRow>
          <FormRow stacked><FieldRow label={t('Model name')} help={t('Profile name is only for display inside Freddie. Model name must match the real model identifier accepted by your provider.')}><TextInput label={t('Model name')} value={form.modelName} onChange={(modelName) => setForm({ ...form, modelName })} /></FieldRow></FormRow>
          <FormRow stacked>
            <FieldRow label={t('Accepts images')} help={t('Turn this on for a model that reads images. Scanned PDFs are translated by reading each page image, so they need one such model; the first one in your routes is used. Detect sends one small image with a number and checks that the model reads it back.')}>
              <div className="button-row">
                <Checkbox label={t('Accepts images')} checked={form.acceptsImages} onChange={(acceptsImages) => setForm({ ...form, acceptsImages })} />
                <Button disabled={detecting || testing} title={t('Send one small image to find out whether this model reads images.')} onClick={() => void detectImages()}>{detecting ? t('Detecting...') : t('Detect')}</Button>
              </div>
            </FieldRow>
          </FormRow>
          <FormRow stacked><FieldRow label={t('Enabled')}><Checkbox label={t('Enabled')} checked={form.isEnabled} onChange={(isEnabled) => setForm({ ...form, isEnabled })} /></FieldRow></FormRow>
          <FormRow stacked>
            <Disclosure key={reveal?.token ?? 0} title={t('Advanced Parameters')} initiallyOpen={reveal !== undefined}>
              <FieldRow label={t('Thinking Mode')}>
                <MenuPicker label={t('Thinking Mode')} value={form.thinkingMode} onChange={(thinkingMode) => setForm({ ...form, thinkingMode })} options={[{ value: '', title: t('Default') }, { value: 'enabled', title: t('Enabled') }, { value: 'disabled', title: t('Disabled') }]} />
              </FieldRow>
              <FieldRow label={t('Reasoning Effort')}>
                <MenuPicker label={t('Reasoning Effort')} disabled={form.thinkingMode === 'disabled'} value={form.reasoningEffort} onChange={(reasoningEffort) => setForm({ ...form, reasoningEffort })} options={[{ value: '', title: t('Default') }, { value: 'low', title: t('Low') }, { value: 'high', title: t('High') }, { value: 'max', title: t('Max') }]} />
              </FieldRow>
              <FieldRow label={t('Temperature')}><TextInput label={t('Temperature')} value={form.temperature} onChange={(temperature) => setForm({ ...form, temperature })} /></FieldRow>
              <FieldRow label={t('Top-P')}><TextInput label={t('Top-P')} value={form.topP} onChange={(topP) => setForm({ ...form, topP })} /></FieldRow>
              <FieldRow label={t('Max tokens')} help={t('Limits output tokens, including reasoning tokens. Leave blank to use the default limit. If a response is cut off, increase this value or lower Reasoning Effort.')}><TextInput label={t('Max tokens')} value={form.maxTokens} onChange={(maxTokens) => setForm({ ...form, maxTokens })} /></FieldRow>
            </Disclosure>
          </FormRow>
        </FormSection>
        <div className="detail-actions">
          <div className="button-row">
            <Button onClick={() => apply(selected)}>{t('Reset')}</Button>
            <Button disabled={testing || detecting} onClick={() => void test()}>{testing ? t('Testing...') : t('Test')}</Button>
            <Button prominent onClick={() => void saveModel()}>{t('Save')}</Button>
          </div>
          {selected?.lastTestedAt && <FormNote>{t('Last tested: %@', formatDate(selected.lastTestedAt, language))}</FormNote>}
          <StatusLabel message={status} />
        </div>
      </div>
    </div>
  )
}

// MARK: Sync

function SyncTab(): JSX.Element {
  const { t, language } = useLanguage()
  const [status, setStatus] = useState<SyncStatus | null>(null)

  useEffect(() => {
    void window.freddie.sync.status().then(setStatus)
    return window.freddie.sync.onStatus(setStatus)
  }, [])

  if (!status) return <div className="settings-form" />
  const busy = status.isSyncing
  const resolve = (id: string, choice: SyncConflictChoice): void => void window.freddie.sync.resolve(id, choice)
  const reviewHistory = async (): Promise<void> => {
    const response = await window.freddie.shell.messageBox({
      type: 'warning',
      message: t('Review Server History?'),
      detail: t('Your local library will be kept. Freddie will fetch the server history again and ask you to review conflicting changes.'),
      buttons: [t('Review Changes'), t('Cancel')],
      defaultId: 0,
      cancelId: 1
    })
    if (response !== 0) return
    await window.freddie.sync.reviewHistory()
    await window.freddie.sync.syncNow()
  }
  const reasons = { missing: 'Missing on this device', unreadable: 'Link or unreadable', outsideLibrary: 'Outside the Freddie library' } as const

  return (
    <div className="settings-form">
      <FormSection
        title={<InfoLabel title={t('Library Sync')} message={t('Syncs papers, files, annotations, reading positions, and writings across your own devices. Use a separate device credential on each device; your library stays available offline. Credentials are encrypted by the operating system, and LLM API keys and device preferences are not synced. The sync server can read uploaded content.')} />}
        plain={!status.configuration}
      >
        {status.configuration ? (
          <>
            <FormRow label={t('Server')}><span className="selectable truncate">{status.configuration.server}</span></FormRow>
            <FormRow label={t('This device')}><span className="truncate">{status.configuration.label}</span></FormRow>
            <FormRow label={t('Automatically sync')}>
              <Switch label={t('Automatically sync')} checked={status.configuration.isEnabled} disabled={busy} onChange={(value) => void window.freddie.sync.setAutomatic(value)} />
            </FormRow>
            <FormRow>
              <div className="button-row">
                <Button disabled={busy} onClick={() => void window.freddie.sync.importCredential()}>{t('Change Device Credential…')}</Button>
                <Button destructive disabled={busy} onClick={() => void window.freddie.sync.removeCredential()}>{t('Remove Device Credential…')}</Button>
              </div>
            </FormRow>
          </>
        ) : (
          <Button prominent disabled={busy} onClick={() => void window.freddie.sync.importCredential()}>{t('Import Device Credential and Connect…')}</Button>
        )}
      </FormSection>

      {(status.configuration || status.errorMessage) && (
        <FormSection>
          {status.configuration && (
            <>
              <FormRow label={<span className="inline-icon">{busy && status.progressTotal === 0 && <Spinner size={12} />}{t(status.statusKey)}</span>}>
                <Button disabled={busy} onClick={() => void window.freddie.sync.syncNow()}><Icon name="arrow.triangle.2.circlepath" size={14} />{t('Sync Now')}</Button>
              </FormRow>
              {busy && status.progressTotal > 0 && (
                <FormRow stacked>
                  <div className="sync-progress">
                    <ProgressBar value={status.progressCompleted / status.progressTotal} />
                    <span className="secondary">{status.progressCompleted} / {status.progressTotal}</span>
                  </div>
                </FormRow>
              )}
              {status.lastSuccess && <FormRow label={t('Last successful sync')}>{formatDate(status.lastSuccess, language)}</FormRow>}
              {status.pendingCount > 0 && <FormRow label={t('Pending changes')}>{status.pendingCount}</FormRow>}
            </>
          )}
          {status.errorMessage && <FormRow stacked><FormNote error>{status.errorMessage}</FormNote></FormRow>}
          {status.needsHistoryReview && (
            <FormRow><Button disabled={busy} onClick={() => void reviewHistory()}>{t('Review Changed Server History…')}</Button></FormRow>
          )}
        </FormSection>
      )}

      {status.unavailableAttachments.length > 0 && (
        <FormSection title={<InfoLabel title={t('Attachments Not Synced')} message={t('These attachments are skipped while their files are unavailable. Copies on other devices are kept, and a newer version from another device restores the file here.')} />}>
          {status.unavailableAttachments.map((item) => (
            <FormRow key={item.id} label={<span className="sync-attachment"><strong>{item.filename}</strong>{item.paperTitle && <span className="secondary truncate">{item.paperTitle}</span>}<span className="secondary">{t(reasons[item.reason])}</span></span>}>
              {item.reason !== 'missing' && <Button small onClick={() => void window.freddie.sync.revealUnavailable(item.id)}>{t('Show in File Manager')}</Button>}
            </FormRow>
          ))}
        </FormSection>
      )}

      {status.conflicts.length > 0 && (
        <FormSection title={<InfoLabel title={t('Changes to Review')} message={t('Both versions are preserved until you choose. Replacing local changes also keeps a recovery copy on this device.')} />}>
          {status.conflicts.map((conflict) => (
            <FormRow key={conflict.id} stacked>
              <div className="sync-conflict">
                <strong>{conflict.title}</strong>
                {conflict.remoteDeleted && <span className="secondary">{t('This item was deleted on another device.')}</span>}
                {!conflict.remoteDeleted && conflict.localDeleted && <span className="secondary">{t('This item was deleted here and changed on another device.')}</span>}
                <div className="button-row">
                  <Button disabled={busy} onClick={() => resolve(conflict.id, 'thisDevice')}>{t('Keep This Device')}</Button>
                  {conflict.remoteDeleted
                    ? <Button destructive disabled={busy} onClick={() => resolve(conflict.id, 'server')}>{t('Accept Deletion')}</Button>
                    : <Button disabled={busy} onClick={() => resolve(conflict.id, 'server')}>{t('Use Server Version')}</Button>}
                  {conflict.isWriting && <Button disabled={busy} onClick={() => resolve(conflict.id, 'keepBoth')}>{t('Keep Both Writings')}</Button>}
                </div>
              </div>
            </FormRow>
          ))}
        </FormSection>
      )}
    </div>
  )
}
