// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { usePresence } from '../src/ui/presence'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let root: Root
let shown: { value: string | null; leaving: boolean }

function Probe({ value }: { value: string | null }): null {
  shown = usePresence(value, 260)
  return null
}

const render = (value: string | null): void => { act(() => root.render(createElement(Probe, { value }))) }

beforeEach(() => {
  vi.useFakeTimers()
  root = createRoot(document.createElement('div'))
})

afterEach(() => {
  act(() => root.unmount())
  vi.useRealTimers()
})

describe('usePresence', () => {
  it('keeps the last value while leaving, then drops it', () => {
    render('a')
    expect(shown).toEqual({ value: 'a', leaving: false })
    render(null)
    expect(shown).toEqual({ value: 'a', leaving: true })
    act(() => { vi.advanceTimersByTime(259) })
    expect(shown).toEqual({ value: 'a', leaving: true })
    act(() => { vi.advanceTimersByTime(1) })
    expect(shown).toEqual({ value: null, leaving: false })
  })

  it('shows a new value at once, even mid-exit', () => {
    render('a')
    render(null)
    act(() => { vi.advanceTimersByTime(100) })
    render('b')
    expect(shown).toEqual({ value: 'b', leaving: false })
    act(() => { vi.advanceTimersByTime(500) })
    expect(shown).toEqual({ value: 'b', leaving: false })
  })

  it('never starts leaving without a value', () => {
    render(null)
    expect(shown).toEqual({ value: null, leaving: false })
  })
})
