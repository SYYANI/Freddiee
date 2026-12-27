import { afterEach, describe, expect, it, vi } from 'vitest'
import { checkScannedPageModel, detectImageInput, FreddieRebuildModelClient, type RebuildCompletionRequest } from '../RebuildPDFKit'
import type { ResolvedRoute } from '../electron/main/llm'
import { createTranslator } from '../shared/i18n'

vi.mock('node:crypto', async (original) => ({ ...await original<typeof import('node:crypto')>(), randomInt: () => 7352 }))

const route: ResolvedRoute = {
  apiStyle: 'chat-completions', baseURL: 'https://provider.test/v1', apiKey: 'key',
  providerId: 'provider', providerName: 'Provider', modelId: 'model', modelName: 'custom-alias'
}
const t = createTranslator('zh-Hans')
const page: RebuildCompletionRequest = {
  label: 'typeset-page-0001', maxTokens: 32768,
  messages: [{ role: 'user', parts: [{ type: 'text', text: 'private page' }, { type: 'jpeg', data: new Uint8Array([9]) }] }]
}

function client(signal = new AbortController().signal): FreddieRebuildModelClient {
  return new FreddieRebuildModelClient(route, signal, () => checkScannedPageModel(route, signal, t))
}

function reply(content: string): Response {
  return Response.json({ choices: [{ message: { content } }] })
}

describe('scanned page image input', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('checks the actual model once before concurrent page requests, using only a synthetic JPEG', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(reply('The number is ７３５２.'))
      .mockImplementation(async () => reply('transcribed'))
    vi.stubGlobal('fetch', fetch)
    const model = client()
    await Promise.all([model.complete(page), model.complete(page)])
    expect(fetch).toHaveBeenCalledTimes(3)
    const [url, options] = fetch.mock.calls[0]
    expect(url).toBe('https://provider.test/v1/chat/completions')
    const probe = JSON.parse(String(options?.body))
    expect(probe.model).toBe(route.modelName)
    expect(probe.messages[0].content[0].text).not.toMatch(/7352|private page/)
    expect(probe.messages[0].content[1].image_url.url).toMatch(/^data:image\/jpeg;base64,\/9j\//)
    for (const [, request] of fetch.mock.calls.slice(1)) expect(String(request?.body)).toContain('private page')
  })

  it.each(['I cannot see images.', '7353', ''])('stops all pages when the image was not read (%s)', async (answer) => {
    const fetch = vi.fn().mockResolvedValueOnce(reply(answer))
    vi.stubGlobal('fetch', fetch)
    const model = client()
    await Promise.all([1, 2].map(() => expect(model.complete(page)).rejects.toThrow(/custom-alias.*支持图像输入/)))
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it.each(['responses', 'anthropic-messages'] as const)('uses the selected %s protocol for the check', async (apiStyle) => {
    const json = apiStyle === 'responses' ? { output_text: '7352' } : { content: [{ type: 'text', text: '7352' }] }
    const fetch = vi.fn().mockResolvedValueOnce(Response.json(json))
    vi.stubGlobal('fetch', fetch)
    await checkScannedPageModel({ ...route, apiStyle }, new AbortController().signal, t)
    const body = JSON.parse(fetch.mock.calls[0][1].body)
    if (apiStyle === 'responses') {
      expect(body.input[0].content[1]).toMatchObject({ type: 'input_image', image_url: expect.stringMatching(/^data:image\/jpeg/) })
    } else {
      expect(body.messages[0].content[1]).toMatchObject({ type: 'image', source: { type: 'base64', media_type: 'image/jpeg' } })
    }
  })

  it('preserves provider diagnostics and lets the user retry in the next run', async () => {
    const fetch = vi.fn().mockResolvedValueOnce(new Response('rate limited', { status: 429 }))
      .mockResolvedValueOnce(reply('7352')).mockResolvedValueOnce(reply('transcribed'))
    vi.stubGlobal('fetch', fetch)
    await expect(client().complete(page)).rejects.toThrow(/无法验证.*HTTP 429: rate limited/)
    await expect(client().complete(page)).resolves.toMatchObject({ text: 'transcribed' })
  })

  it('skips the probe for text-only work and respects cancellation', async () => {
    const fetch = vi.fn().mockResolvedValueOnce(reply('translated'))
    vi.stubGlobal('fetch', fetch)
    await client().complete({ ...page, messages: [{ role: 'user', parts: [{ type: 'text', text: 'Translate this.' }] }] })
    expect(String(fetch.mock.calls[0][1].body)).not.toContain('image_url')
    const controller = new AbortController()
    controller.abort(new Error('cancelled'))
    await expect(client(controller.signal).complete(page)).rejects.toThrow('cancelled')
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it('tells a model that reads images from one that does not, and a turned-down image from other errors', async () => {
    const signal = new AbortController().signal
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(reply('7352')))
    await expect(detectImageInput(route, signal)).resolves.toEqual({ result: 'accepts-images' })
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(reply('I see a picture of 1234.')))
    await expect(detectImageInput(route, signal)).resolves.toEqual({ result: 'cannot-read-image', answer: 'I see a picture of 1234.' })
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(new Response('image input is not supported', { status: 400 })))
    await expect(detectImageInput(route, signal)).resolves.toMatchObject({ result: 'rejected', message: expect.stringContaining('image input is not supported') })
    for (const status of [401, 403, 429, 500]) {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(new Response('nope', { status })))
      await expect(detectImageInput(route, signal)).rejects.toThrow(`HTTP ${status}`)
    }
    vi.stubGlobal('fetch', vi.fn().mockRejectedValueOnce(new TypeError('fetch failed')))
    await expect(detectImageInput(route, signal)).rejects.toThrow('fetch failed')
  })

  it('stops the run with the server message when the marked model turns the image down', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(new Response('images are not supported', { status: 400 })))
    await expect(client().complete(page)).rejects.toThrow(/custom-alias.*支持图像输入.*images are not supported/)
  })
})
