import { useEffect } from 'react'
import type { PracticeScreenReport } from '../../shared/practice'
import type { Paper } from '../../shared/types'
import { readingFocusStore } from '../learning/stores'

/**
 * What the main window tells Artifacts: the book it shows (the Artifacts window follows it;
 * nothing is read from disk for that) and the text on the reader's screen, for the
 * composer's screen pill. The reader reports only the original side, never a translated PDF.
 */
export function usePracticeBridge(paper: Paper | undefined): void {
  // Test doubles of the bridge may leave Artifacts out, as some leave out the agent.
  const practice = window.freddie.practice as typeof window.freddie.practice | undefined

  useEffect(() => {
    void practice?.follow(paper ? { id: paper.id, title: paper.title } : null)
  }, [practice, paper?.id, paper?.title])

  useEffect(() => {
    if (!practice) return
    let timer: ReturnType<typeof setTimeout> | undefined
    let sent = ''
    const report = (): void => {
      const focus = readingFocusStore.get()
      const text = focus?.blocks.map((block) => block.text).join('\n\n').trim().slice(0, 4000) ?? ''
      const screen: PracticeScreenReport | null = focus && text
        ? { paperId: focus.paperId, ...(focus.pageIndices.length ? { pageNumber: focus.pageIndices[0] + 1 } : {}), text }
        : null
      const key = JSON.stringify(screen)
      if (key === sent) return
      sent = key
      void practice.reportScreen(screen)
    }
    report()
    const off = readingFocusStore.subscribe(() => {
      clearTimeout(timer)
      timer = setTimeout(report, 300)
    })
    return () => {
      off()
      clearTimeout(timer)
    }
  }, [practice])
}
