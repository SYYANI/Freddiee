// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { useOptimisticSetting } from '../src/app/useOptimisticSetting'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let root: Root
let container: HTMLDivElement
let shown: string
let update: (value: string) => void
const saves: Array<{ value: string; resolve: () => void }> = []
const save = (value: string): Promise<void> => new Promise((resolve) => { saves.push({ value, resolve }) })

function Probe({ stored }: { stored: string }): null {
  const [value, setValue] = useOptimisticSetting(stored, save)
  shown = value
  update = setValue
  return null
}

const render = (stored: string): void => { act(() => root.render(createElement(Probe, { stored }))) }

beforeEach(() => {
  container = document.createElement('div')
  root = createRoot(container)
  saves.length = 0
})

afterEach(() => {
  act(() => root.unmount())
})

describe('useOptimisticSetting', () => {
  it('does not flicker back to B when A→B→A snapshots arrive late', async () => {
    render('A')
    act(() => update('B'))
    expect(shown).toBe('B')
    act(() => update('A'))
    expect(shown).toBe('A')
    // The save of B finishes and its snapshot arrives before the save of A has.
    await act(async () => { saves[0].resolve() })
    render('B')
    expect(shown).toBe('A')
    await act(async () => { saves[1].resolve() })
    render('A')
    expect(shown).toBe('A')
    // Once settled, the stored value is shown again.
    render('C')
    expect(shown).toBe('C')
  })
})
