import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { LearningEvent, LearningQuery } from '../shared/learning'
import { LearningEchoIndex } from '../electron/main/learningEchoes'
import { isMostlyLatin, loadOnDeviceEmbedding, scoreSimilarities, similarityFromDistance, type SentenceSimilarity } from '../electron/main/sentenceSimilarity'

const paperID = '11111111-1111-4111-8111-111111111111'
const event = (id: string, quote: string): LearningEvent => ({ id, subject: id, paperID, kind: 'highlight', occurredAt: '2026-10-01T00:00:00Z', isBackfilled: false, quote })
const reading = (text: string): LearningQuery => ({ paperId: '22222222-2222-4222-8222-222222222222', attachmentId: '33333333-3333-4333-8333-333333333333', pageIndices: [], blocks: [{ id: 'b', text }] })

describe('sentence similarity', () => {
  it('maps distances as native Freddie does and only scores mostly Latin text', () => {
    expect(similarityFromDistance(1.3)).toBe(0)
    expect(similarityFromDistance(1.2)).toBeCloseTo(0.5)
    expect(similarityFromDistance(0.6)).toBe(1)
    expect(isMostlyLatin('Gradient descent')).toBe(true)
    expect(isMostlyLatin('梯度下降 descent')).toBe(false)
    const distance = (first: string, second: string): number => first === second ? 1.1 : 1.25
    expect(scoreSimilarities(distance, 'query text', ['query text', 'other', '中文笔记'])).toEqual([expect.closeTo(1), expect.closeTo(0.25), undefined])
    expect(scoreSimilarities(distance, '中文查询', ['query'])).toEqual([undefined])
  })

  it('adds at most 0.1: it lifts a borderline match, never an unrelated one', async () => {
    // About 0.39 by its words alone: just under the 0.4 threshold.
    const borderline = event('borderline', 'Momentum dynamics in recurrent networks vision speech corpora tabular labels regularization dropout.')
    const index = new LearningEchoIndex([borderline, event('unrelated', 'The museum opens at nine.'), event('other', 'Optimization noise matters.')])
    const query = reading('Saddle escape dynamics are studied for deep networks trained with momentum.')
    expect(await index.match(query, new Set())).toEqual([])
    const scored: string[] = []
    const always: SentenceSimilarity = async (_, texts) => { scored.push(...texts); return texts.map(() => 1) }
    const [lifted] = await index.match(query, new Set(), always)
    expect(lifted.event.id).toBe('borderline')
    expect(lifted.score).toBeGreaterThanOrEqual(0.4)
    expect(lifted.score).toBeLessThan(0.5)
    // Only candidates of at least 0.3 by their words are scored by meaning.
    expect(scored).toEqual([borderline.quote])
    const never: SentenceSimilarity = async (_, texts) => texts.map(() => undefined)
    expect(await index.match(query, new Set(), never)).toEqual([])
    const failing: SentenceSimilarity = async () => { throw new Error('worker stopped') }
    expect(await index.match(query, new Set(), failing)).toEqual([])
  })

  it.skipIf(process.platform !== 'darwin')('uses the system English sentence embedding on macOS', () => {
    const distance = loadOnDeviceEmbedding(join(process.cwd(), 'package.json'))
    expect(distance).toBeDefined()
    const [related, unrelated] = scoreSimilarities(distance!, 'Curvature near a saddle determines how gradient trajectories escape the basin.', [
      'Gradient trajectories near a saddle escape the basin when the curvature is negative.',
      'The museum opens at nine on weekdays and closes early on holidays.'
    ])
    expect(related).toBeGreaterThan(0.5)
    expect(unrelated).toBe(0)
  })
})
