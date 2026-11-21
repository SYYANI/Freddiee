// Closeness in meaning between two passages from Apple's on-device English sentence
// embedding (`NLEmbedding.sentenceEmbedding(for: .english)`), the model native Freddie's
// `LearningEchoSimilarity.onDevice` uses. Only macOS has it; elsewhere nothing can tell,
// as native Freddie cannot for text that is not English, and echoes rely on words alone.
import { createRequire } from 'node:module'

/** 0…1 for each text against the query, or undefined when it cannot tell. */
export type SentenceSimilarity = (query: string, texts: string[]) => Promise<Array<number | undefined>>

/** Measured cosine distances: about 1.14 for related academic sentences and 1.26 for
 * unrelated ones. The band 1.3 … 1.1 maps to 0 … 1, as in native Freddie. */
export function similarityFromDistance(distance: number): number {
  return Math.min(Math.max((1.3 - distance) / 0.2, 0), 1)
}

export function isMostlyLatin(text: string): boolean {
  const letters = Array.from(text).filter((character) => /\p{L}/u.test(character))
  return letters.length > 0 && letters.filter((character) => character.charCodeAt(0) < 128).length / letters.length > 0.8
}

type Pointer = unknown

/** The embedding through the Objective-C runtime. Synchronous: call it off the main thread.
 * Returns undefined when the framework or the English model is unavailable. */
export function loadOnDeviceEmbedding(requireFrom = __filename): ((first: string, second: string) => number | undefined) | undefined {
  if (process.platform !== 'darwin') return undefined
  try {
    const koffi = createRequire(requireFrom)('koffi') as typeof import('koffi')
    const lib = koffi.load('/usr/lib/libobjc.A.dylib')
    koffi.load('/System/Library/Frameworks/NaturalLanguage.framework/NaturalLanguage')
    const sel = lib.func('void* sel_registerName(const char*)') as (name: string) => Pointer
    const cls = lib.func('void* objc_getClass(const char*)') as (name: string) => Pointer
    const push = lib.func('void* objc_autoreleasePoolPush()') as () => Pointer
    const pop = lib.func('void objc_autoreleasePoolPop(void*)') as (pool: Pointer) => void
    const send = lib.func('objc_msgSend', 'void*', ['void*', 'void*']) as (target: Pointer, selector: Pointer) => Pointer
    const sendPointer = lib.func('objc_msgSend', 'void*', ['void*', 'void*', 'void*']) as (target: Pointer, selector: Pointer, argument: Pointer) => Pointer
    const sendString = lib.func('objc_msgSend', 'void*', ['void*', 'void*', 'const char*']) as (target: Pointer, selector: Pointer, argument: string) => Pointer
    // NLDistance is a double; NLDistanceTypeCosine is 0.
    const sendDistance = lib.func('objc_msgSend', 'double', ['void*', 'void*', 'void*', 'void*', 'long']) as (target: Pointer, selector: Pointer, first: Pointer, second: Pointer, type: number) => number
    const NSString = cls('NSString'), NLEmbedding = cls('NLEmbedding')
    if (!NSString || !NLEmbedding) return undefined
    const selectors = {
      string: sel('stringWithUTF8String:'), retain: sel('retain'), sentence: sel('sentenceEmbeddingForLanguage:'),
      vector: sel('vectorForString:'), distance: sel('distanceBetweenString:andString:distanceType:')
    }
    const string = (value: string): Pointer => sendString(NSString, selectors.string, value)
    const pool = push()
    let embedding: Pointer
    try {
      const found = sendPointer(NLEmbedding, selectors.sentence, string('en'))
      embedding = found ? send(found, selectors.retain) : undefined
    } finally {
      pop(pool)
    }
    if (!embedding) return undefined
    return (first, second) => {
      const pool = push()
      try {
        const a = string(first), b = string(second)
        if (!a || !b || !sendPointer(embedding, selectors.vector, a) || !sendPointer(embedding, selectors.vector, b)) return undefined
        const distance = sendDistance(embedding, selectors.distance, a, b, 0)
        return Number.isFinite(distance) ? distance : undefined
      } finally {
        pop(pool)
      }
    }
  } catch {
    return undefined
  }
}

/** Scores one query against several texts, as native `OnDeviceSentenceEmbedding.similarity`. */
export function scoreSimilarities(distance: (first: string, second: string) => number | undefined, query: string, texts: string[]): Array<number | undefined> {
  if (!isMostlyLatin(query)) return texts.map(() => undefined)
  return texts.map((text) => {
    if (!isMostlyLatin(text)) return undefined
    const value = distance(query, text)
    return value === undefined ? undefined : similarityFromDistance(value)
  })
}
