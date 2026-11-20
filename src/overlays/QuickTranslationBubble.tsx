import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import type { NoteSelectionContext } from '../../shared/types'
import { useT } from '../app/context'
import { errorText } from '../app/native'
import { NoteMarkdown } from '../ui/NoteMarkdown'
import { nearbySelectionContext } from './quickTranslation'

const cache = new Map<string, string>()

export function QuickTranslationBubble({ paperId, selection, language, model, anchor, container }: {
  paperId: string
  selection: NoteSelectionContext
  language: string
  model: string
  anchor?: NoteSelectionContext['rect']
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
        cache.set(key, text)
        if (cache.size > 64) cache.delete(cache.keys().next().value!)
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

  useLayoutEffect(() => {
    const node = bubble.current
    const parent = container.current
    if (!node || !parent || !anchor) return
    const place = (): void => {
      const box = parent.getBoundingClientRect()
      if (anchor.y + anchor.height <= box.top || anchor.y >= box.bottom || anchor.x + anchor.width <= box.left || anchor.x >= box.right) {
        node.style.visibility = 'hidden'
        return
      }
      node.style.visibility = ''
      const width = Math.min(Math.max(0, box.width - 24), Math.max(320, Math.min(560, anchor.width)))
      const top = Math.max(0, anchor.y - box.top)
      const bottom = Math.min(box.height, anchor.y + anchor.height - box.top)
      const above = Math.max(0, top - 18)
      const below = Math.max(0, box.height - bottom - 68)
      const useBelow = node.scrollHeight + 18 <= below || below >= above
      node.style.width = `${width}px`
      node.style.maxHeight = `${useBelow ? below : above}px`
      node.style.left = `${Math.max(12, Math.min(box.width - width - 12, anchor.x - box.left + Math.max(0, (anchor.width - width) / 2)))}px`
      node.style.top = useBelow ? `${bottom + 6}px` : 'auto'
      node.style.bottom = useBelow ? 'auto' : `${box.height - top + 6}px`
      if (Math.max(below, above) < 24) node.style.visibility = 'hidden'
    }
    place()
    const observer = new ResizeObserver(place)
    observer.observe(parent)
    return () => observer.disconnect()
  }, [anchor, container, result])

  if (!anchor || result?.key !== key || !container.current) return null
  return createPortal(<div className={`quick-translation assistant-material ${result.error ? 'error' : ''}`} role="status" ref={bubble}>
    {result.error ? result.text : result.text ? <NoteMarkdown markdown={result.text} /> : t('Translating...')}
  </div>, container.current)
}
