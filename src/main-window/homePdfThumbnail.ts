export async function renderHomePdfThumbnail(
  url: string,
  pageIndex: number,
  width = 220
): Promise<string | undefined> {
  if (typeof document === 'undefined' || typeof navigator !== 'undefined' && /jsdom/i.test(navigator.userAgent)) {
    return undefined
  }
  const { openDocument } = await import('../readers/pdfjs')
  const handle = openDocument(url, false)
  try {
    const pdf = await handle.promise
    if (pdf.numPages <= 0) return undefined
    const clampedPage = Math.min(Math.max(pageIndex, 0), pdf.numPages - 1) + 1
    const page = await pdf.getPage(clampedPage)
    const baseViewport = page.getViewport({ scale: 1 })
    if (baseViewport.width <= 0 || baseViewport.height <= 0) return undefined
    const scale = width / baseViewport.width
    const viewport = page.getViewport({ scale })
    const canvas = document.createElement('canvas')
    canvas.width = Math.max(1, Math.round(viewport.width))
    canvas.height = Math.max(1, Math.round(viewport.height))
    const context = canvas.getContext('2d', { alpha: false })
    if (!context) return undefined
    context.fillStyle = '#ffffff'
    context.fillRect(0, 0, canvas.width, canvas.height)
    await page.render({ canvasContext: context, canvas, viewport }).promise
    return canvas.toDataURL('image/jpeg', 0.86)
  } catch {
    return undefined
  } finally {
    handle.release()
  }
}
