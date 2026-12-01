import { useEffect, useState } from 'react'
import type { AgentCitation } from '../../shared/agent'
import { parseCitation, quoteCitationMarkdown } from '../../shared/writing'
import { AgentPane } from '../agent/AgentPane'
import { useAgentState } from '../agent/seeds'
import { useApp } from '../app/context'
import { alertError, errorText } from '../app/native'

/** The separate agent window, for a large screen: the same conversations as the Inspector's
 * Agent tab, with the list of conversations beside them when there is room. */
export function AgentWindow(): JSX.Element {
  const { snapshot, t } = useApp()
  const state = useAgentState()
  const [wide, setWide] = useState(() => window.innerWidth >= 640)
  useEffect(() => {
    const resize = (): void => setWide(window.innerWidth >= 640)
    window.addEventListener('resize', resize)
    return () => window.removeEventListener('resize', resize)
  }, [])
  const title = state?.currentThread?.title.trim() || t('Research Agent')
  useEffect(() => { window.freddie.shell.setWindowTitle(title) }, [title])

  const missing = (paperId: string): boolean => {
    if (snapshot.papers.some((paper) => paper.id === paperId)) return false
    void alertError(t('Unable to Open Citation'), t('The cited paper is no longer in your library.'), t('OK'))
    return true
  }

  const openCitation = (destination: string, linkTitle?: string, quote?: string): void => {
    const citation = parseCitation(destination, linkTitle)
    // The main window opens the cited paper at the passage.
    if (citation && !missing(citation.paperId)) void window.freddie.writings.sendCitation({ id: crypto.randomUUID(), ...citation, quote: quote ?? citation.quotePrefix })
  }

  const quoteInWriting = async (item: AgentCitation): Promise<void> => {
    if (!item.quote || missing(item.citation.paperId)) return
    try {
      if (!snapshot.writings.length) await window.freddie.writings.create('', false)
      // The writing window inserts it when open, otherwise the main window does.
      await window.freddie.writings.sendCommand({ type: 'insert-citation', markdown: quoteCitationMarkdown(item.quote, item.label, item.citation) })
      if (await window.freddie.writings.isWindowOpen()) await window.freddie.writings.sendCommand({ type: 'focus' })
    } catch (error) {
      await alertError(t('Unable to Update Writing'), errorText(error), t('OK'))
    }
  }

  return (
    <div className={`agent-window appearance-${snapshot.settings.readerAppearance}`}>
      <AgentPane presentation="window" wide={wide} onOpenCitation={openCitation} onQuoteInWriting={(item) => void quoteInWriting(item)} />
    </div>
  )
}
