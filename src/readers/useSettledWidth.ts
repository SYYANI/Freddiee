import { useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { flushSync } from 'react-dom'
import { columnsMoving, onColumnsSettled } from '../app/columnMotion'

/**
 * The element's `clientWidth`, kept as state. While the Sidebar or Inspector slides it stays at
 * the width the slide started from, so the reader is not laid out again on every frame;
 * `onMoving` sees each frame's width instead, for effects that need no render. When the slide
 * ends the state takes the final width in one synchronous render, and `onSettled` runs right
 * after it, before the frame is painted.
 */
export function useSettledWidth(element: RefObject<HTMLElement>, onMoving?: (width: number) => void, onSettled?: () => void): number {
  const [width, setWidth] = useState(0)
  const callbacks = useRef({ onMoving, onSettled })
  callbacks.current = { onMoving, onSettled }

  useLayoutEffect(() => {
    const node = element.current
    if (!node) return
    let deferred = false
    const observer = new ResizeObserver(() => {
      if (columnsMoving()) {
        deferred = true
        callbacks.current.onMoving?.(node.clientWidth)
        return
      }
      setWidth(node.clientWidth)
    })
    const stop = onColumnsSettled(() => {
      if (!deferred) return
      deferred = false
      flushSync(() => setWidth(node.clientWidth))
      callbacks.current.onSettled?.()
    })
    observer.observe(node)
    setWidth(node.clientWidth)
    return () => {
      observer.disconnect()
      stop()
    }
  }, [])

  return width
}
