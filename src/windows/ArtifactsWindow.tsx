import { useEffect } from 'react'
import { parseCitation } from '../../shared/writing'
import { useApp } from '../app/context'
import { alertError } from '../app/native'
import { PracticePane } from '../practice/PracticePane'
import { usePracticeState } from '../practice/state'

/** The Artifacts in their own window, for a big screen, as native `PracticeWindowView`: it
 * shows the book open in the main window and follows it when the reader switches books. */
export function ArtifactsWindow(): JSX.Element {
  const { snapshot, t } = useApp()
  const state = usePracticeState()
  const book = state?.followedBook
  const title = book ? `${t('Artifacts')} · ${book.title}` : t('Artifacts')
  useEffect(() => { window.freddie.shell.setWindowTitle(title) }, [title])

  const openCitation = (destination: string, quote?: string): void => {
    const citation = parseCitation(destination)
    if (!citation) return
    if (!snapshot.papers.some((paper) => paper.id.toLowerCase() === citation.paperId.toLowerCase())) {
      void alertError(t('Unable to Open Citation'), t('The cited paper is no longer in your library.'), t('OK'))
      return
    }
    // The main window opens the cited paper at the passage.
    void window.freddie.writings.sendCitation({ id: crypto.randomUUID(), ...citation, quote: quote ?? citation.quotePrefix })
  }

  return (
    <div className={`practice-window appearance-${snapshot.settings.readerAppearance}`}>
      <PracticePane presentation="window" book={book} onOpenCitation={openCitation} />
    </div>
  )
}
