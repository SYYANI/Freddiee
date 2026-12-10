import { useEffect, useMemo, useRef, useState } from 'react'
import { classifyHomeInput } from '../../shared/home'
import type { ImportProgress, Paper } from '../../shared/types'
import { useT } from '../app/context'
import { errorText } from '../app/native'
import { Button, Checkbox, ProgressBar, Sheet } from '../ui/controls'
import { Icon } from '../ui/Icon'

export function ImportProgressView({ progress }: { progress: ImportProgress }): JSX.Element {
  return (
    <div className="import-progress">
      <div className="import-progress-top">
        <span className="caption-medium secondary">{progress.stepLabel}</span>
        <span className="caption secondary tabular">{Math.round(progress.fraction * 100)}%</span>
      </div>
      <ProgressBar value={progress.fraction} />
      <div className="import-progress-title">{progress.title}</div>
      {progress.detail && <div className="import-progress-detail secondary">{progress.detail}</div>}
    </div>
  )
}

export function AddPaperSheet({ onClose, onImported }: { onClose: () => void; onImported: (paper: Paper) => void }): JSX.Element {
  const t = useT()
  const [input, setInput] = useState('')
  const [includeHTML, setIncludeHTML] = useState(false)
  const [importing, setImporting] = useState(false)
  const [progress, setProgress] = useState<ImportProgress | null>(null)
  const [error, setError] = useState<string>()
  const operation = useRef<string>()
  const inputField = useRef<HTMLInputElement>(null)

  const trimmed = input.trim()
  const intent = useMemo(() => classifyHomeInput(trimmed), [trimmed])
  const isArxivCandidate = intent.kind === 'arxiv' || trimmed.toLowerCase().startsWith('arxiv')
  const isWebCandidate = intent.kind === 'webPage' || (!isArxivCandidate && trimmed.includes('.') && !trimmed.includes(' '))

  const primaryLabel = intent.kind === 'arxiv'
    ? t('Add Paper')
    : isWebCandidate
      ? t('Save Page')
      : t('Import')

  useEffect(() => {
    inputField.current?.focus()
    return window.freddie.library.onImportProgress((value) => {
      if (value.operationId === operation.current) setProgress(value)
    })
  }, [])

  const run = async (request: () => Promise<Paper | null>): Promise<void> => {
    setImporting(true)
    setError(undefined)
    setProgress(null)
    try {
      const paper = await request()
      if (paper) onImported(paper)
    } catch (reason) {
      setError(errorText(reason))
    } finally {
      setImporting(false)
      setProgress(null)
      operation.current = undefined
    }
  }

  const submitInput = (): void => {
    if (importing || !trimmed) return
    const operationId = crypto.randomUUID()
    operation.current = operationId
    if (isWebCandidate) {
      const url = intent.kind === 'webPage' ? intent.url : trimmed
      void run(() => window.freddie.library.importPaper({ type: 'web', url, operationId }))
    } else {
      const value = intent.kind === 'arxiv' ? intent.queryId : trimmed
      void run(() => window.freddie.library.importPaper({ type: 'arxiv', value, includeHTML, operationId }))
    }
  }

  const cancel = (): void => {
    if (operation.current) void window.freddie.library.cancelImport(operation.current)
    onClose()
  }

  return (
    <Sheet width={520} onCancel={cancel} label={t('Add a paper')}>
      <div className="add-paper">
        <div className="add-paper-header">
          <h1>{t('Add a paper')}</h1>
          <p className="add-paper-subtitle">{t('Add an arXiv ID, arXiv URL, web page URL, or a local PDF.')}</p>
        </div>

        <div className="add-paper-input-group">
          <div className="add-paper-omnibar field-well">
            <Icon name="link" size={14} className="secondary" />
            <input
              id="import-omnibar"
              ref={inputField}
              type="text"
              className="add-paper-input"
              value={input}
              disabled={importing}
              placeholder={t('2303.08774 or https://example.com/paper')}
              aria-label={t('arXiv ID or URL')}
              onChange={(event) => {
                setInput(event.target.value)
                if (error) setError(undefined)
              }}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                  event.preventDefault()
                  submitInput()
                }
              }}
            />
            {input && !importing && (
              <button
                type="button"
                className="home-omnibar-clear"
                title={t('Clear')}
                aria-label={t('Clear')}
                onClick={() => {
                  setInput('')
                  setError(undefined)
                  inputField.current?.focus()
                }}
              >
                <Icon name="xmark.circle.fill" size={14} />
              </button>
            )}
          </div>

          {isArxivCandidate && (
            <label
              className="import-html-option"
              title={t('Adds a localized HTML copy for HTML reading and translation. Import may take longer.')}
            >
              <Checkbox checked={includeHTML} onChange={setIncludeHTML} disabled={importing} label={t('Download HTML version')} />
              <span>{t('Download HTML version')}</span>
            </label>
          )}
        </div>

        {importing && (progress ? <ImportProgressView progress={progress} /> : <ProgressBar />)}
        {error && <div className="import-error selectable">{error}</div>}

        <div className="add-paper-actions">
          <Button
            disabled={importing}
            onClick={() => void run(() => window.freddie.library.importPaper({ type: 'pdf', operationId: crypto.randomUUID() }))}
          >
            <Icon name="doc.badge.plus" size={14} />
            <span>{t('Choose PDF…')}</span>
          </Button>
          <span className="spacer" />
          <Button onClick={cancel}>{importing ? t('Cancel') : t('Close')}</Button>
          <Button prominent disabled={importing || !trimmed} onClick={submitInput}>{primaryLabel}</Button>
        </div>
      </div>
    </Sheet>
  )
}
