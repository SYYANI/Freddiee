import { join } from 'node:path'
import { Worker } from 'node:worker_threads'
import type { SentenceSimilarity } from './sentenceSimilarity'
import type { SentenceSimilarityRequest, SentenceSimilarityResponse } from './sentenceSimilarityWorker'

/** The on-device embedding in a long-lived worker, so scoring echoes never blocks the main
 * process. Undefined off macOS. A request that takes too long, or a worker that fails,
 * scores nothing: echoes then rely on their words, as when the embedding cannot tell. */
export function workerSentenceSimilarity(workerPath = join(__dirname, 'sentenceSimilarityWorker.cjs'), timeoutMs = 3_000): SentenceSimilarity | undefined {
  if (process.platform !== 'darwin') return undefined
  let worker: Worker | undefined
  let unavailable = false
  let nextId = 0
  const pending = new Map<number, (scores: Array<number | undefined>) => void>()
  const settleAll = (): void => {
    for (const [id, resolve] of pending) { pending.delete(id); resolve([]) }
  }
  const start = (): Worker => {
    const created = new Worker(workerPath)
    created.unref()
    created.on('message', (message: SentenceSimilarityResponse) => {
      if ('unavailable' in message) {
        unavailable = true
        settleAll()
        void created.terminate()
        return
      }
      const resolve = pending.get(message.id)
      pending.delete(message.id)
      resolve?.(message.scores.map((score) => score ?? undefined))
    })
    const stop = (): void => {
      unavailable = true
      worker = undefined
      settleAll()
    }
    created.once('error', stop)
    created.once('exit', stop)
    return created
  }
  return async (query, texts) => {
    if (unavailable || !texts.length) return texts.map(() => undefined)
    worker ??= start()
    const id = nextId++
    const scores = await new Promise<Array<number | undefined>>((resolve) => {
      const timer = setTimeout(() => { pending.delete(id); resolve([]) }, timeoutMs)
      timer.unref()
      pending.set(id, (result) => { clearTimeout(timer); resolve(result) })
      worker!.postMessage({ id, query, texts } satisfies SentenceSimilarityRequest)
    })
    return texts.map((_, index) => scores[index])
  }
}
