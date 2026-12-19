/**
 * While the Sidebar or Inspector slides, the reader column changes width on every frame.
 * Readers that lay out in script follow that width once the slide ends instead of on every
 * frame; CSS keeps their pages centered meanwhile. Live window and divider resizing is not a
 * slide and is followed as it happens.
 */

/** A slide ends this long after its CSS transition should have, so its last frame is in. */
const settleMargin = 60

let timer: ReturnType<typeof setTimeout> | undefined
const settledListeners = new Set<() => void>()

export function columnsMoving(): boolean {
  return timer !== undefined
}

/** Starts, or extends, a slide of the given length. A zero length, as with Reduce Motion, is no slide. */
export function beginColumnMotion(durationMs: number): void {
  if (!(durationMs > 0)) return
  clearTimeout(timer)
  timer = setTimeout(() => {
    timer = undefined
    for (const listener of [...settledListeners]) listener()
  }, durationMs + settleMargin)
}

/** Calls the listener each time a slide ends. */
export function onColumnsSettled(listener: () => void): () => void {
  settledListeners.add(listener)
  return () => { settledListeners.delete(listener) }
}

/** The longest duration in a computed `transition-duration` list, such as "0.28s, 0.28s". */
export function transitionMilliseconds(durations: string): number {
  return durations.split(',').reduce((longest, value) => {
    const amount = parseFloat(value)
    if (!Number.isFinite(amount)) return longest
    return Math.max(longest, value.trim().endsWith('ms') ? amount : amount * 1000)
  }, 0)
}
