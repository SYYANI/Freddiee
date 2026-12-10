import { useEffect, useState } from 'react'
import type { AgentEchoSeed, AgentSeedContext, AgentSelectionSeed, AgentState } from '../../shared/agent'
import type { Translator } from '../../shared/i18n'
import type { LearningEcho } from '../../shared/learning'
import type { NoteSelectionContext, Paper } from '../../shared/types'
import { citationFromSelection } from '../../shared/writing'
import { eventCitation } from '../learning/preview'
import { readingFocusStore } from '../learning/stores'

/** The agent's state as the main process broadcasts it, with the streamed answer merged in. */
export function useAgentState(): AgentState | null {
  const [state, setState] = useState<AgentState | null>(null)
  useEffect(() => {
    let active = true
    const offState = window.freddie.agent.onState(setState)
    const offPartial = window.freddie.agent.onPartial((partialMarkdown) => setState((current) => current?.running ? { ...current, partialMarkdown } : current))
    void window.freddie.agent.state().then((initial) => { if (active) setState((current) => current ?? initial) })
    return () => {
      active = false
      offState()
      offPartial()
    }
  }, [])
  return state
}

export function echoSeeds(echoes: LearningEcho[], papers: Paper[], t: Translator): AgentEchoSeed[] {
  return echoes.map(({ event, conceptName }) => ({
    eventId: event.id,
    paperId: event.paperID.toLowerCase(),
    paperTitle: papers.find((paper) => paper.id.toUpperCase() === event.paperID)?.title ?? t('Deleted Paper'),
    quote: event.quote,
    userText: event.text,
    conceptName,
    citation: eventCitation(event)
  }))
}

/** Echoes compared with what is on screen: the prompt says "what I am reading now", so the
 * screen goes along, as context the agent cannot cite. */
export function echoLaunch(echoes: LearningEcho[], paper: Paper | undefined, papers: Paper[], t: Translator): { prompt: string; seed: AgentSeedContext } {
  const focus = readingFocusStore.get()
  const onScreen = paper && focus?.paperId === paper.id ? focus : undefined
  return {
    prompt: echoes.length === 1
      ? t('Compare this echo with what I am reading now—do they share the same assumptions or diverge?')
      : t('Compare these %lld echoes with what I am reading now, and highlight agreements, tensions, or answered questions.', echoes.length),
    seed: {
      entryPoint: 'readerEchoes',
      paperId: paper?.id,
      paperTitle: paper?.title,
      readingFocusText: onScreen?.blocks.map((block) => block.text).join('\n') || undefined,
      readingFocusPageIndex: onScreen?.pageIndices[0],
      echoes: echoSeeds(echoes, papers, t)
    }
  }
}

/** A selection taken to the agent, with the reader's question when there is one. */
export function selectionLaunch(selection: NoteSelectionContext, paper: Paper, question: string | undefined, t: Translator): { prompt: string; seed: AgentSeedContext } {
  const quote = selection.quote.trim()
  return {
    prompt: question?.trim() || (quote ? t('How does this passage relate to other papers, concepts, and notes in my library?\n\n“%@”', Array.from(quote).slice(0, 320).join('')) : ''),
    seed: {
      entryPoint: 'readerSelection',
      paperId: paper.id,
      paperTitle: paper.title,
      selectionQuote: quote || undefined,
      selectionLocalContext: selection.context,
      selectionCitation: citationFromSelection(paper.id, selection),
      echoes: []
    }
  }
}

/** A selection set aside for the agent's next question (Option-click Ask Agent). */
export function selectionToCollect(selection: NoteSelectionContext, paper: Paper): Omit<AgentSelectionSeed, 'id'> | undefined {
  const quote = selection.quote.trim()
  if (!quote) return undefined
  return {
    paperId: paper.id,
    paperTitle: paper.title,
    quote,
    ...(selection.context ? { localContext: selection.context } : {}),
    citation: citationFromSelection(paper.id, selection)
  }
}

/** A writing taken to the agent: the paragraph at the caret when there is one. */
export function writingLaunch(writing: { id: string; title: string }, paragraph: string | undefined, echoes: LearningEcho[], papers: Paper[], t: Translator): { prompt: string; seed: AgentSeedContext } {
  const title = writing.title || t('Untitled Writing')
  const focused = paragraph?.trim() || undefined
  return {
    prompt: focused
      ? t('Find supporting passages, assumptions, and potential counter-examples in my library for this draft paragraph:\n\n%@', focused)
      : t('Find supporting passages and missing perspectives in my library for my writing “%@”.', title),
    seed: { entryPoint: 'writingCompanion', echoes: echoSeeds(echoes, papers, t), writingId: writing.id, writingTitle: title, writingParagraph: focused }
  }
}
