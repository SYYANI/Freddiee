import { useEffect, useState } from 'react'

/**
 * Keeps the last non-null `value` for `exitMs` after it turns null, so an overlay can play
 * its exit animation instead of disappearing at once (SwiftUI's removal transition).
 * `leaving` is true from the render where `value` becomes null until the overlay goes.
 */
export function usePresence<T>(value: T | null | undefined, exitMs: number): { value: T | null; leaving: boolean } {
  const [kept, setKept] = useState<T | null>(value ?? null)
  useEffect(() => {
    if (value != null) {
      setKept(value)
      return
    }
    const timer = setTimeout(() => setKept(null), exitMs)
    return () => clearTimeout(timer)
  }, [value, exitMs])
  if (value != null) return { value, leaving: false }
  return { value: kept, leaving: kept != null }
}
