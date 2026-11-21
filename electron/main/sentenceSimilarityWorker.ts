import { parentPort } from 'node:worker_threads'
import { loadOnDeviceEmbedding, scoreSimilarities } from './sentenceSimilarity'

export type SentenceSimilarityRequest = { id: number; query: string; texts: string[] }
export type SentenceSimilarityResponse = { id: number; scores: Array<number | null> } | { id: -1; unavailable: true }

const port = parentPort
if (!port) throw new Error('The sentence similarity worker requires a parent port.')
const distance = loadOnDeviceEmbedding()
if (!distance) port.postMessage({ id: -1, unavailable: true } satisfies SentenceSimilarityResponse)
port.on('message', (request: SentenceSimilarityRequest) => {
  const scores = distance ? scoreSimilarities(distance, request.query, request.texts) : request.texts.map(() => undefined)
  port.postMessage({ id: request.id, scores: scores.map((score) => score ?? null) } satisfies SentenceSimilarityResponse)
})
