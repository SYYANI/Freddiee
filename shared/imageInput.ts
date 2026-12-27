import type { AppSettings, ModelProfile } from './types'

/**
 * Whether a model accepts images (scanned page images today), as native Freddie's
 * `LLMImageInputStore`. There is no separate scanned-page model to choose: the scanned-PDF
 * route takes the first model marked as accepting images, starting with the PDF model
 * (`scannedPageCandidateIds`). Not guessed from the model name: built-in models carry a
 * default, the model chosen in the old "Scanned Page Model" setting counts as marked, and
 * everything else is unmarked until the person ticks it or Detect confirms it.
 *
 * `ModelProfile.acceptsImages` is stored only when it differs from that default, so a
 * built-in model follows later changes to its default until the person changes it.
 */

/** The built-in OpenAI and Anthropic models; the same identifiers as native Freddie. */
const builtInModelsAcceptingImages = new Set([
  '5b97c710-ab92-48a1-93cb-f31bdf4c79a1',
  '6fceac56-f86c-4300-915a-45029950510f'
])

type ImageInputSettings = Pick<AppSettings, 'scannedPageModelId'>
type CandidateSettings = Pick<AppSettings, 'pdfModelId' | 'htmlModelId' | 'assistantModelId' | 'agentModelId' | 'learningModelId' | 'scannedPageModelId'>

export function defaultAcceptsImages(modelId: string, settings: ImageInputSettings): boolean {
  return builtInModelsAcceptingImages.has(modelId) || settings.scannedPageModelId === modelId
}

export function modelAcceptsImages(model: Pick<ModelProfile, 'id' | 'acceptsImages'>, settings: ImageInputSettings): boolean {
  return model.acceptsImages ?? defaultAcceptsImages(model.id, settings)
}

/** The value to store for `acceptsImages`: undefined when it equals the default. */
export function storedAcceptsImages(modelId: string, acceptsImages: boolean | undefined, settings: ImageInputSettings): boolean | undefined {
  if (acceptsImages === undefined || acceptsImages === defaultAcceptsImages(modelId, settings)) return undefined
  return acceptsImages
}

/** Every model, routed ones first: PDF, HTML, reading assistant, research agent, learning
 * records; then the rest by name (native also tries its practice model, which this app lacks). */
export function scannedPageCandidateIds(settings: CandidateSettings, models: Array<Pick<ModelProfile, 'id' | 'name'>>): string[] {
  const routed = [settings.pdfModelId, settings.htmlModelId, settings.assistantModelId, settings.agentModelId, settings.learningModelId]
    .filter((id): id is string => Boolean(id))
  const others = [...models]
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map((model) => model.id)
  return [...new Set([...routed, ...others])]
}

/** The model scanned pages go to, picked as the main process's `resolveScannedPageRoute`
 * does, from what the renderer knows (whether a key is saved), so it never reads a key. */
export function scannedPageModel<Model extends Pick<ModelProfile, 'id' | 'name' | 'providerId' | 'isEnabled' | 'acceptsImages'>>(
  settings: CandidateSettings,
  models: Model[],
  providers: Array<{ id: string; isEnabled: boolean; apiKeyConfigured: boolean }>
): Model | undefined {
  const byId = new Map(models.map((model) => [model.id, model]))
  for (const id of scannedPageCandidateIds(settings, models)) {
    const model = byId.get(id)
    if (!model || !model.isEnabled || !modelAcceptsImages(model, settings)) continue
    const provider = providers.find((item) => item.id === model.providerId)
    if (provider?.isEnabled && provider.apiKeyConfigured) return model
  }
  return undefined
}
