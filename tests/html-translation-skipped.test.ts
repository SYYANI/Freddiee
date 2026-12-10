import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as cheerio from 'cheerio'
import { afterEach, expect, it, vi } from 'vitest'
import type { SecretStore } from '../electron/main/secrets'
import { builtInProviders, FreddieStore } from '../electron/main/store'
import { TranslationService } from '../electron/main/translation'
import { createTranslator } from '../shared/i18n'
import type { TranslationEvent } from '../shared/types'
import { skippedSegmentSelector } from '../src/main-window/translationMenu'

const roots: string[] = []
afterEach(async () => {
  vi.unstubAllGlobals()
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

it('lists the paragraphs an HTML translation skipped in page order, findable by their marker', async () => {
  const root = await mkdtemp(join(tmpdir(), 'freddie-html-skipped-'))
  roots.push(root)
  const store = new FreddieStore(root)
  await store.initialize()
  await store.saveSettings({ htmlModelId: builtInProviders[0].model.id, htmlTranslationConcurrency: 3 })
  const paperId = randomUUID()
  const attachmentId = randomUUID()
  const timestamp = new Date().toISOString()
  const paragraphs = [
    'The first paragraph is long enough to be translated by the pipeline.',
    'The second paragraph is also long enough to be translated by it.',
    'The third paragraph is long enough as well, and it closes the page.'
  ]
  const directory = await store.ensurePaperDirectory(paperId)
  await writeFile(join(directory, 'paper.html'), `<html><body>${paragraphs.map((text) => `<p>${text}</p>`).join('')}</body></html>`)
  await store.addPaper({ id: paperId, title: 'Test paper', abstract: '', authors: [], categories: [], tags: [], isFavorite: false, createdAt: timestamp, modifiedAt: timestamp },
    [{ id: attachmentId, paperId, kind: 'html', source: 'webPage', filename: 'paper.html', createdAt: timestamp }])

  // Every answer repeats the prompt, which the output check rejects, so every paragraph is skipped.
  // The built-in provider speaks the Responses API.
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
    const echoed = JSON.stringify(JSON.parse(String(init.body)).input)
    return new Response(JSON.stringify({ status: 'completed', output_text: echoed }), { status: 200, headers: { 'content-type': 'application/json' } })
  }))

  const events: TranslationEvent[] = []
  const secrets = { key: async () => 'test-key' } as unknown as SecretStore
  await new TranslationService(store, secrets, (event) => events.push(event), () => createTranslator('en')).translateHTML(paperId)

  const finished = events.find((event) => event.type === 'finished')
  expect(finished?.message).toBe('3 segments were skipped because the model returned invalid output. Translate again to retry them.')
  const $ = cheerio.load(await readFile(store.attachmentPath(paperId, attachmentId), 'utf8'))
  expect(finished?.skippedSegmentIds?.map((id) => $(skippedSegmentSelector(id)).text())).toEqual(paragraphs)
})
