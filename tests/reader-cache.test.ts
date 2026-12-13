import { afterEach, describe, expect, it, vi } from 'vitest'
import { invalidateHtmlSource, preparedHtml } from '../src/readers/htmlSource'
import { openDocument } from '../src/readers/pdfjs'

const load = vi.hoisted(() => vi.fn(() => ({
  promise: Promise.resolve({}), destroy: vi.fn(async () => {})
})))
vi.mock('pdfjs-dist', () => ({ GlobalWorkerOptions: {}, getDocument: load }))

afterEach(() => {
  if (vi.isFakeTimers()) vi.runAllTimers()
  vi.useRealTimers()
  load.mockClear()
})

describe('reader caches', () => {
  it('shares an active PDF across a split view and evicts only idle documents', async () => {
    vi.useFakeTimers()
    const active = openDocument('active')
    const split = openDocument('active')
    await active.promise
    active.release()
    active.release()
    for (const url of ['A', 'B', 'A', 'C']) {
      const reader = openDocument(url)
      await reader.promise
      reader.release()
    }
    expect(load).toHaveBeenCalledTimes(4)
    const [main, a, b, c] = load.mock.results.map((result) => result.value.destroy)
    expect(b).toHaveBeenCalledOnce()
    expect(a).not.toHaveBeenCalled()
    vi.advanceTimersByTime(45_000)
    expect(a).toHaveBeenCalledOnce()
    expect(c).toHaveBeenCalledOnce()
    expect(main).not.toHaveBeenCalled()
    split.release()
    vi.advanceTimersByTime(45_000)
    expect(main).toHaveBeenCalledOnce()
  })

  it('releases abandoned loads and does not retain thumbnails', async () => {
    vi.useFakeTimers()
    const abandoned = openDocument('abandoned')
    abandoned.release()
    vi.advanceTimersByTime(1)
    expect(load.mock.results[0].value.destroy).toHaveBeenCalledOnce()
    const thumbnail = openDocument('thumbnail', false)
    await thumbnail.promise
    thumbnail.release()
    expect(load.mock.results[1].value.destroy).toHaveBeenCalledOnce()
  })

  it('reuses prepared markup while dropping invalidated, replaced or failed entries', async () => {
    const read = vi.fn(async () => 'original')
    const first = preparedHtml('paper', 'v1', read)
    expect(preparedHtml('paper', 'v1', read)).toBe(first)
    expect(await first).toBe('original')
    invalidateHtmlSource('paper')
    read.mockResolvedValueOnce('synced')
    expect(await preparedHtml('paper', 'v1', read)).toBe('synced')
    read.mockRejectedValueOnce(new Error('interrupted'))
    await expect(preparedHtml('paper', 'v2', read)).rejects.toThrow('interrupted')
    expect(await preparedHtml('paper', 'v2', read)).toBe('original')
    expect(read).toHaveBeenCalledTimes(4)
  })
})
