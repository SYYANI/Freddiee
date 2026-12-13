import { useCallback, useEffect, useState } from 'react'

/**
 * Shows a setting change immediately instead of after the save, the library
 * change notification and the next snapshot. The local value stays until its
 * own save has finished and the snapshot reports it, or the save fails. Waiting
 * for the save matters for A→B→A: the stored A matches at once, but the snapshot
 * written by the save of B is still on its way and would flicker back to B.
 */
export function useOptimisticSetting<T>(
  stored: T,
  save: (value: T) => Promise<unknown>,
  same: (a: T, b: T) => boolean = Object.is
): [T, (value: T) => void] {
  const [pending, setPending] = useState<{ value: T; saved: boolean }>()

  useEffect(() => {
    if (pending?.saved && same(pending.value, stored)) setPending(undefined)
  }, [stored, pending, same])

  const update = useCallback((value: T): void => {
    const request = { value, saved: false }
    setPending(request)
    save(value).then(() => {
      setPending((current) => (current === request ? { value, saved: true } : current))
    }, (error) => {
      console.error('Unable to save setting', error)
      setPending((current) => (current === request ? undefined : current))
    })
  }, [save])

  return [pending ? pending.value : stored, update]
}

export const sameStringList = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((item, index) => item === b[index])
