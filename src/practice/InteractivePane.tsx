import { useEffect, useMemo, useRef, useState } from 'react'
import { artifactDocumentURL, artifactMessageSource, artifactThemePayload, type ArtifactTheme } from '../../shared/artifactTheme'
import type { Translator } from '../../shared/i18n'
import { artifactHasVersion, isArtifactReadOnly, type InteractiveArtifact, type PracticeBuild, type PracticeRuntimeError, type PracticeState } from '../../shared/practice'
import { useLanguage } from '../app/context'
import { Button, IconButton, Spinner } from '../ui/controls'
import { Icon } from '../ui/Icon'
import { CodeEditor } from './CodeEditor'

// Native `InteractiveArtifactPane`: the running page (or its source) between the pane's header
// and composer, a strip while a new version is written, and a bar for the errors it raised.

/** One line for the error bar, as native `InteractiveArtifactRuntimeError.summary`. */
export function runtimeErrorSummary(error: PracticeRuntimeError, t: Translator): string {
  if (error.kind === 'blocked') return t('Blocked by the sandbox: %@', error.message)
  if (error.kind === 'stateTooLarge') return t('The page tried to save %lld KB of state; at most 64 KB is kept.', Math.ceil((error.bytes ?? 0) / 1024))
  return error.line && error.line > 0 ? t('%@ (line %lld)', error.message, error.line) : error.message
}

export function InteractivePane({ artifact, state, theme, showsSource, onOpenCitation }: {
  artifact: InteractiveArtifact
  state: PracticeState
  theme: ArtifactTheme
  showsSource: boolean
  onOpenCitation: (destination: string, quote?: string) => void
}): JSX.Element {
  const { t } = useLanguage()
  const build = state.builds[artifact.id]
  const errors = state.runtimeErrors[artifact.id] ?? []
  const readOnly = isArtifactReadOnly(artifact)
  const hasVersion = artifactHasVersion(artifact)

  return (
    <div className="interactive-pane">
      {!hasVersion ? (
        <BuildingView artifact={artifact} build={build} onStop={() => void window.freddie.practice.cancelBuild(artifact.id)} />
      ) : showsSource ? (
        <SourceView artifact={artifact} editable={!readOnly && !build} hasDraft={state.draftIds.includes(artifact.id)} />
      ) : (
        <InteractiveCanvas artifact={artifact} theme={theme} reloadToken={state.reloadTokens[artifact.id] ?? 0} onOpenCitation={onOpenCitation} />
      )}
      <div className="interactive-overlay top">
        {readOnly && <div className="interactive-notice floating-surface">{t('This artifact was saved by a newer version of Freddie. It is read-only here.')}</div>}
        {hasVersion && build && (
          <div className="interactive-revision floating-surface" title={build.summary}>
            <Spinner size={13} />
            <span className="interactive-revision-title">{build.purpose === 'fixing' ? t('Fixing · v%lld', artifact.versionCount + 1) : t('Revising · v%lld', artifact.versionCount + 1)}</span>
            <LineCount build={build} />
            <Button small onClick={() => void window.freddie.practice.cancelBuild(artifact.id)}>{t('Stop')}</Button>
          </div>
        )}
      </div>
      {hasVersion && !showsSource && !build && errors.length > 0 && (
        // The first error is usually the cause of the ones after it.
        <div className="interactive-overlay bottom">
          <div className="interactive-error floating-surface" title={errors.map((error) => runtimeErrorSummary(error, t)).join('\n')}>
            <Icon name="exclamationmark.triangle" size={15} className="interactive-error-icon" />
            <span className="interactive-error-text">{runtimeErrorSummary(errors[0], t)}</span>
            {errors.length > 1 && <span className="secondary" aria-label={t('%lld more errors', errors.length - 1)}>+{errors.length - 1}</span>}
            {!readOnly && (
              <Button small glass prominent title={t('Asks the model for a fixed version. The current version stays in the version menu.')} onClick={() => void window.freddie.practice.fix(artifact.id)}>
                {t('Fix with Agent')}
              </Button>
            )}
            {/* Clearing the errors is what a fresh load does too. */}
            <IconButton icon="xmark" size={13} label={t('Close')} onClick={() => void window.freddie.practice.pageEvent(artifact.id, { type: 'willLoad' })} />
          </div>
        </div>
      )}
    </div>
  )
}

/** "Writing the page · 128 lines". */
function LineCount({ build }: { build?: PracticeBuild }): JSX.Element | null {
  const { t } = useLanguage()
  if (!build) return null
  return <span className="interactive-line-count">{build.lineCount > 0 ? t('Writing the page · %lld lines', build.lineCount) : t('Writing the page…')}</span>
}

function BuildingView({ artifact, build, onStop }: { artifact: InteractiveArtifact; build?: PracticeBuild; onStop: () => void }): JSX.Element {
  const { t } = useLanguage()
  const title = build?.title || artifact.title
  const summary = build?.summary || artifact.summary
  return (
    <div className="interactive-building">
      <Icon name="rectangle.and.hand.point.up.left" size={28} weight={1.3} className="interactive-building-icon" />
      <h2>{title || t('Building an interactive page…')}</h2>
      {summary && <p>{summary}</p>}
      {build && (
        <>
          <div className="interactive-building-progress"><Spinner size={13} /><LineCount build={build} /></div>
          <Button small onClick={onStop}>{t('Stop')}</Button>
        </>
      )}
    </div>
  )
}

/** The page's HTML, editable by hand. An edit is a draft until it is saved as a version
 * (switching back to the page saves it too). */
function SourceView({ artifact, editable, hasDraft }: { artifact: InteractiveArtifact; editable: boolean; hasDraft: boolean }): JSX.Element {
  const { t } = useLanguage()
  const [text, setText] = useState<string | null>(null)
  const [revision, setRevision] = useState(0)
  const draftTimer = useRef<ReturnType<typeof setTimeout>>()
  const latest = useRef('')

  // Load the text when the source opens, and again when the version changes or a draft is dropped.
  useEffect(() => {
    let active = true
    if (hasDraft) return
    void window.freddie.practice.sourceText(artifact.id).then((source) => {
      if (!active) return
      latest.current = source
      setText(source)
      setRevision((value) => value + 1)
    })
    return () => { active = false }
  }, [artifact.id, artifact.currentVersion, hasDraft])

  useEffect(() => () => {
    clearTimeout(draftTimer.current)
  }, [])

  const change = (value: string): void => {
    latest.current = value
    clearTimeout(draftTimer.current)
    draftTimer.current = setTimeout(() => void window.freddie.practice.setDraft(artifact.id, value), 250)
  }

  const flush = async (): Promise<void> => {
    clearTimeout(draftTimer.current)
    await window.freddie.practice.setDraft(artifact.id, latest.current)
  }

  return (
    <div className="interactive-source">
      <div className="interactive-source-scroll">
        {text !== null && <CodeEditor value={text} revision={revision} language="html" editable={editable} label={t('Page Source')} onChange={change} />}
      </div>
      {hasDraft && (
        <div className="interactive-source-bar">
          <span className="caption secondary">{t('Unsaved changes')}</span>
          <span className="spacer" />
          <Button small onClick={() => { clearTimeout(draftTimer.current); void window.freddie.practice.discardDraft(artifact.id) }}>{t('Discard')}</Button>
          <Button small prominent disabled={!editable} onClick={() => void flush().then(() => window.freddie.practice.saveDraft(artifact.id))}>
            {t('Save as v%lld', artifact.versionCount + 1)}
          </Button>
        </div>
      )}
    </div>
  )
}

/**
 * The running page: a sandboxed frame with an opaque origin (scripts and forms only; no
 * same-origin, popups or top navigation) showing `freddie-artifact://`, which the main
 * process serves under the fixed policy. The page's `window.freddie` bridge talks to this
 * view with `postMessage`; appearance changes go the other way without reloading it.
 */
export function InteractiveCanvas({ artifact, theme, reloadToken, onOpenCitation }: {
  artifact: InteractiveArtifact
  theme: ArtifactTheme
  reloadToken: number
  onOpenCitation: (destination: string, quote?: string) => void
}): JSX.Element {
  const frame = useRef<HTMLIFrameElement>(null)
  const themeRef = useRef(theme)
  themeRef.current = theme
  const citationRef = useRef({ link: artifact.citation, quote: artifact.quote, open: onOpenCitation })
  citationRef.current = { link: artifact.citation, quote: artifact.quote, open: onOpenCitation }
  // The theme rides along on the first load only; later changes are sent to the page.
  const source = useMemo(() => artifactDocumentURL(artifact.id, artifact.currentVersion, themeRef.current, reloadToken), [artifact.id, artifact.currentVersion, reloadToken])

  useEffect(() => {
    void window.freddie.practice.pageEvent(artifact.id, { type: 'willLoad' })
  }, [artifact.id, source])

  useEffect(() => {
    frame.current?.contentWindow?.postMessage({ source: 'freddie-host', type: 'theme', payload: artifactThemePayload(theme) }, '*')
  }, [theme.tone, theme.accent, theme.reducesMotion])

  useEffect(() => {
    const receive = (event: MessageEvent): void => {
      if (!frame.current || event.source !== frame.current.contentWindow) return
      const data = event.data as Record<string, unknown> | null
      if (!data || typeof data !== 'object' || data.source !== artifactMessageSource) return
      switch (data.type) {
        case 'saveState':
        case 'stateTooLarge':
        case 'error':
        case 'blocked':
          void window.freddie.practice.pageEvent(artifact.id, data as never)
          break
        case 'openCitation':
          if (citationRef.current.link) citationRef.current.open(citationRef.current.link, citationRef.current.quote)
          break
        case 'openLink':
          if (typeof data.href === 'string' && /^readpaper:\/\//i.test(data.href)) citationRef.current.open(data.href)
          break
        default:
          // previewCitation: the reader has no passage preview in this app.
          break
      }
    }
    window.addEventListener('message', receive)
    return () => window.removeEventListener('message', receive)
  }, [artifact.id])

  return (
    <iframe
      ref={frame}
      key={source}
      className="interactive-canvas"
      title={artifact.title}
      src={source}
      sandbox="allow-scripts allow-forms"
      referrerPolicy="no-referrer"
      allow=""
    />
  )
}
