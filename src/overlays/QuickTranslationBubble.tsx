import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import type { NoteSelectionContext } from '../../shared/types'
import { useT } from '../app/context'
import { errorText } from '../app/native'
import { selectionAnchorStore } from '../learning/stores'
import { Icon } from '../ui/Icon'
import { Spinner } from '../ui/controls'
import { bubbleFrame, nearbySelectionContext } from './quickTranslation'

/** The latest translations, in memory only. Nothing is saved. */
const cache = new Map<string, string>()
export const quickTranslationCacheLimit = 40

export function QuickTranslationBubble({ paperId, selection, language, model, container }: {
  paperId: string
  selection: NoteSelectionContext
  language: string
  model: string
  container: RefObject<HTMLDivElement>
}): JSX.Element | null {
  const t = useT()
  const context = nearbySelectionContext(selection.quote, selection.context)
  const key = JSON.stringify([paperId, selection.attachmentId, selection.quote, context, language, model])
  const [result, setResult] = useState<{ key: string; text: string; error?: boolean }>()
  const bubble = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const cached = cache.get(key)
    if (cached !== undefined) {
      setResult({ key, text: cached })
      return
    }
    let requestId: string | undefined
    const unsubscribe = window.freddie.assistant.onEvent((event) => {
      if (event.requestId !== requestId) return
      if (event.type === 'progress') return
      const text = event.text ?? ''
      setResult({ key, text, error: event.type === 'error' })
      if (event.type === 'done') {
        cache.delete(key)
        cache.set(key, text)
        if (cache.size > quickTranslationCacheLimit) cache.delete(cache.keys().next().value!)
      }
      if (event.type !== 'partial') requestId = undefined
    })
    const timer = setTimeout(() => {
      const id = crypto.randomUUID()
      requestId = id
      setResult({ key, text: '' })
      void window.freddie.assistant.run({
        requestId: id, paperId, action: 'translate', selectionMode: 'bubble',
        selection: { attachmentId: selection.attachmentId, quote: selection.quote, context }, conversation: []
      }).catch((reason: unknown) => {
        if (requestId !== id) return
        requestId = undefined
        setResult({ key, text: errorText(reason), error: true })
      })
    }, 250)
    return () => {
      clearTimeout(timer)
      unsubscribe()
      if (requestId) void window.freddie.assistant.stop(requestId)
      requestId = undefined
    }
  }, [key])

  // Follows the selection as the reader scrolls without re-rendering anything else.
  useLayoutEffect(() => {
    const node = bubble.current
    const parent = container.current
    if (!node || !parent) return
    const fallback = selection.rect
    const place = (): void => {
      const stored = selectionAnchorStore.get()
      const anchor = stored && stored.attachmentId === selection.attachmentId ? stored.rect : fallback
      const box = parent.getBoundingClientRect()
      if (!anchor || anchor.y + anchor.height <= box.top || anchor.y >= box.bottom || anchor.x + anchor.width <= box.left || anchor.x >= box.right) {
        node.style.visibility = 'hidden'
        return
      }
      const frame = bubbleFrame({ x: anchor.x - box.left, y: anchor.y - box.top, width: anchor.width, height: anchor.height }, { width: box.width, height: box.height },
        (maximumWidth, maximumHeight) => {
          node.style.width = 'max-content'
          node.style.maxWidth = `${maximumWidth}px`
          node.style.maxHeight = maximumHeight === undefined ? 'none' : `${maximumHeight}px`
          return { width: Math.ceil(node.getBoundingClientRect().width), height: node.scrollHeight }
        })
      node.style.width = `${frame.width}px`
      node.style.maxHeight = `${frame.height}px`
      node.style.left = `${frame.x}px`
      node.style.top = `${frame.y}px`
      node.style.visibility = frame.height < 24 ? 'hidden' : ''
    }
    place()
    const observer = new ResizeObserver(place)
    observer.observe(parent)
    const unsubscribe = selectionAnchorStore.subscribe(place)
    return () => { observer.disconnect(); unsubscribe() }
  }, [container, selection.attachmentId, selection.rect, result])

  if (result?.key !== key || !container.current) return null
  // As native Freddie's bubble: a small spinner until text arrives, the translation as plain
  // text, and a failure in secondary color with a warning sign.
  const label = result.error ? result.text : result.text ? t('Translation: %@', result.text) : t('Translating...')
  return createPortal(<div className={`quick-translation ${result.error ? 'error' : ''}`} role="status" aria-label={label} ref={bubble}>
    {result.error
      ? <span className="quick-translation-failure"><Icon name="exclamationmark.triangle" size={13} /><span>{result.text}</span></span>
      : result.text ? result.text : <Spinner size={13} />}
  </div>, container.current)
}
