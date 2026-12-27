import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { NoImageModelError, resolveScannedPageRoute, RouteError } from '../electron/main/llm'
import { builtInProviders, FreddieStore } from '../electron/main/store'
import type { SecretStore } from '../electron/main/secrets'
import { modelAcceptsImages, scannedPageCandidateIds, scannedPageModel, storedAcceptsImages } from '../shared/imageInput'
import { createTranslator } from '../shared/i18n'
import type { AppSettings, ModelProfile } from '../shared/types'

const t = createTranslator('en')
const timestamp = '2026-01-01T00:00:00.000Z'
const [openAI, deepSeek, anthropic] = builtInProviders
const ids = {
  provider: '11111111-1111-4111-8111-111111111111',
  pdf: '22222222-2222-4222-8222-222222222222',
  html: '33333333-3333-4333-8333-333333333333',
  vision: '44444444-4444-4444-8444-444444444444',
  other: '55555555-5555-4555-8555-555555555555'
}

function model(id: string, name: string, extra: Partial<ModelProfile> = {}): ModelProfile {
  return { id, providerId: ids.provider, name, modelName: name.toLowerCase(), isEnabled: true, createdAt: timestamp, modifiedAt: timestamp, ...extra }
}

function fakeStore(models: ModelProfile[], settings: Partial<AppSettings>, providerEnabled = true): FreddieStore {
  return {
    database: {
      settings,
      models,
      providers: [{ id: ids.provider, name: 'Provider', baseURL: 'https://provider.test/v1', apiStyle: 'chat-completions', testModel: '', isEnabled: providerEnabled, createdAt: timestamp, modifiedAt: timestamp }]
    }
  } as unknown as FreddieStore
}

const secrets = (hasKey = true): SecretStore => ({ key: async () => hasKey ? 'key' : undefined }) as unknown as SecretStore

const roots: string[] = []
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

describe('accepts images', () => {
  it('defaults to on for the built-in OpenAI and Anthropic models and the old scanned page model', () => {
    expect(modelAcceptsImages({ id: openAI.model.id }, {})).toBe(true)
    expect(modelAcceptsImages({ id: anthropic.model.id }, {})).toBe(true)
    expect(modelAcceptsImages({ id: deepSeek.model.id }, {})).toBe(false)
    expect(modelAcceptsImages({ id: ids.vision }, {})).toBe(false)
    expect(modelAcceptsImages({ id: ids.vision }, { scannedPageModelId: ids.vision })).toBe(true)
    expect(modelAcceptsImages({ id: openAI.model.id, acceptsImages: false }, {})).toBe(false)
    expect(modelAcceptsImages({ id: ids.vision, acceptsImages: true }, {})).toBe(true)
  })

  it('stores only a value that differs from the default', () => {
    expect(storedAcceptsImages(openAI.model.id, true, {})).toBeUndefined()
    expect(storedAcceptsImages(openAI.model.id, false, {})).toBe(false)
    expect(storedAcceptsImages(ids.vision, false, {})).toBeUndefined()
    expect(storedAcceptsImages(ids.vision, true, {})).toBe(true)
    expect(storedAcceptsImages(ids.vision, true, { scannedPageModelId: ids.vision })).toBeUndefined()
  })

  it('tries routed models first, PDF first, then the rest by name', () => {
    const models = [model(ids.other, 'Model 10'), model(ids.vision, 'Model 9'), model(ids.html, 'A'), model(ids.pdf, 'B')]
    expect(scannedPageCandidateIds({ pdfModelId: ids.pdf, htmlModelId: ids.html, assistantModelId: ids.pdf }, models))
      .toEqual([ids.pdf, ids.html, ids.vision, ids.other])
  })
})

describe('scanned page route', () => {
  it('uses the PDF model when it accepts images', async () => {
    const store = fakeStore([model(ids.pdf, 'PDF', { acceptsImages: true }), model(ids.vision, 'Vision', { acceptsImages: true })], { pdfModelId: ids.pdf })
    await expect(resolveScannedPageRoute(store, secrets(), t)).resolves.toMatchObject({ modelId: ids.pdf, modelName: 'pdf' })
  })

  it('skips unmarked and disabled models for the next marked one', async () => {
    const store = fakeStore([
      model(ids.pdf, 'PDF'),
      model(ids.html, 'HTML', { acceptsImages: true, isEnabled: false }),
      model(ids.vision, 'Vision', { acceptsImages: true })
    ], { pdfModelId: ids.pdf, htmlModelId: ids.html })
    await expect(resolveScannedPageRoute(store, secrets(), t)).resolves.toMatchObject({ modelId: ids.vision })
    expect(scannedPageModel(store.database.settings, store.database.models, [{ id: ids.provider, isEnabled: true, apiKeyConfigured: true }])?.id).toBe(ids.vision)
  })

  it('counts the old scanned page model as marked', async () => {
    const store = fakeStore([model(ids.pdf, 'PDF'), model(ids.vision, 'Vision')], { pdfModelId: ids.pdf, scannedPageModelId: ids.vision })
    await expect(resolveScannedPageRoute(store, secrets(), t)).resolves.toMatchObject({ modelId: ids.vision })
  })

  it('asks for a model that accepts images when none is marked', async () => {
    const store = fakeStore([model(ids.pdf, 'PDF')], { pdfModelId: ids.pdf })
    const error = await resolveScannedPageRoute(store, secrets(), t).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(NoImageModelError)
    expect((error as Error).message).toContain('Accepts images')
    expect(scannedPageModel(store.database.settings, store.database.models, [{ id: ids.provider, isEnabled: true, apiKeyConfigured: true }])).toBeUndefined()
  })

  it('reports why a marked model cannot be used', async () => {
    const store = fakeStore([model(ids.vision, 'Vision', { acceptsImages: true })], {})
    const error = await resolveScannedPageRoute(store, secrets(false), t).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(RouteError)
    expect(error).not.toBeInstanceOf(NoImageModelError)
    expect((error as Error).message).toContain('No API key is saved')
    expect(scannedPageModel(store.database.settings, store.database.models, [{ id: ids.provider, isEnabled: true, apiKeyConfigured: false }])).toBeUndefined()
  })
})

describe('FreddieStore accepts images', () => {
  it('keeps only non-default values and clears the old choice with its model', async () => {
    const root = await mkdtemp(join(tmpdir(), 'freddie-image-input-'))
    roots.push(root)
    const store = new FreddieStore(root)
    await store.initialize()
    const provider = await store.saveProvider({ name: 'Provider', baseURL: 'https://provider.test/v1', apiStyle: 'chat-completions', testModel: '', isEnabled: true })
    const saved = await store.saveModel({ providerId: provider.id, name: 'Vision', modelName: 'vision', isEnabled: true, acceptsImages: true })
    expect(saved.acceptsImages).toBe(true)
    const unticked = await store.saveModel({ id: saved.id, providerId: provider.id, name: 'Vision', modelName: 'vision', isEnabled: true, acceptsImages: false })
    expect('acceptsImages' in unticked).toBe(false)
    await store.setModelAcceptsImages(openAI.model.id, false)
    expect(store.database.models.find((item) => item.id === openAI.model.id)?.acceptsImages).toBe(false)
    await store.setModelAcceptsImages(openAI.model.id, true)
    expect(store.database.models.find((item) => item.id === openAI.model.id)).not.toHaveProperty('acceptsImages')

    await store.saveSettings({ scannedPageModelId: saved.id })
    expect(modelAcceptsImages(store.database.models.find((item) => item.id === saved.id)!, store.database.settings)).toBe(true)
    await store.deleteModel(saved.id)
    expect(store.database.settings.scannedPageModelId).toBeUndefined()

    const reopened = new FreddieStore(root)
    await reopened.initialize()
    expect(reopened.database.models.find((item) => item.id === openAI.model.id)).not.toHaveProperty('acceptsImages')
  })
})
