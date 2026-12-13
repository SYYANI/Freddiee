// Keep only prepared markup, never a live document, listeners or a user's selection.
const sources = new Map<string, { key: string; source: Promise<string> }>()

export function invalidateHtmlSource(paperId: string): void {
  sources.delete(paperId)
}

export function preparedHtml(paperId: string, key: string, load: () => Promise<string>): Promise<string> {
  const cached = sources.get(paperId)
  sources.delete(paperId)
  if (cached?.key === key) {
    sources.set(paperId, cached)
    return cached.source
  }
  const source = load()
  sources.set(paperId, { key, source })
  if (sources.size > 2) sources.delete(sources.keys().next().value!)
  const discard = (): void => {
    if (sources.get(paperId)?.source === source) sources.delete(paperId)
  }
  void source.then((html) => { if (html.length > 4_000_000) discard() }, discard)
  return source
}
