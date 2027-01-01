import { useEffect, useState } from 'react'
import type { ArtifactTheme } from '../../shared/artifactTheme'
import type { PracticeState } from '../../shared/practice'

/** The Artifacts state from the main process. Only views that use it listen, because it
 * carries whole notebooks. */
export function usePracticeState(): PracticeState | null {
  const [state, setState] = useState<PracticeState | null>(null)
  useEffect(() => {
    let active = true
    let received = false
    const off = window.freddie.practice.onState((next) => {
      received = true
      setState(next)
    })
    void window.freddie.practice.state().then((initial) => {
      if (active && !received) setState(initial)
    })
    return () => {
      active = false
      off()
    }
  }, [])
  return state
}

function prefersReducedMotion(): boolean {
  return typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches
}

/** Freddie's windows are always light; Paper Tone is its dark-room look, so a page follows it. */
export function useArtifactTheme(appearance: 'default' | 'paper'): ArtifactTheme {
  const [reducesMotion, setReducesMotion] = useState(prefersReducedMotion)
  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return
    const query = window.matchMedia('(prefers-reduced-motion: reduce)')
    const change = (): void => setReducesMotion(query.matches)
    query.addEventListener('change', change)
    return () => query.removeEventListener('change', change)
  }, [])
  const accent = (typeof getComputedStyle === 'function' ? getComputedStyle(document.documentElement).getPropertyValue('--accent').trim() : '') || '#007aff'
  return {
    tone: appearance === 'paper' ? 'paper' : 'light',
    accent: /^#[0-9a-f]{6}$/i.test(accent) ? accent : '#007aff',
    reducesMotion
  }
}
