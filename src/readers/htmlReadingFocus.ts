import { elementPath, resolveElementPath } from './htmlAnchors'
import { limitedReadingBlocks, type EchoMark } from './readingFocus'

const selector = 'p,li,h1,h2,h3,h4,h5,h6,blockquote,figcaption,dd,dt,td,th,pre,div.ltx_para'
const hidden = '.rp-translation-block, [data-rp-translation="true"], [data-rp-hidden="true"], [hidden], [data-rp-reader], nav, script, style'

export function htmlReadingBlocks(document: Document): ReturnType<typeof limitedReadingBlocks> {
  const height = document.defaultView?.innerHeight ?? 0
  const width = document.defaultView?.innerWidth ?? 0
  const blocks = []
  let length = 0
  for (const block of document.body.querySelectorAll<HTMLElement>(selector)) {
    if (block.closest(hidden) || block.querySelector(selector)) continue
    const rect = block.getBoundingClientRect()
    if (rect.bottom <= 0 || rect.right <= 0 || rect.top >= height || rect.left >= width || !rect.width || !rect.height) continue
    if (document.defaultView?.getComputedStyle(block).visibility !== 'visible') continue
    const id = elementPath(block)
    if (!id) continue
    const content = block.cloneNode(true) as HTMLElement
    content.querySelectorAll(`${hidden}, .rp-tex-math, math, .katex`).forEach((element) => element.remove())
    const text = (content.textContent ?? '').replace(/\s+/g, ' ').trim()
    if (!text) continue
    blocks.push({ id, text })
    length += text.length
    if (length >= 4_000 || blocks.length >= 80) break
  }
  return limitedReadingBlocks(blocks)
}

/** Keep the chrome outside the body so search, region editing and note paths never see it. */
export function showHtmlEchoMarks(frame: HTMLIFrameElement, marks: ReadonlyMap<string, EchoMark>, open?: (id: string, rect: DOMRect) => void): () => void {
  const document = frame.contentDocument
  const view = frame.contentWindow
  if (!document || !view || !marks.size) return () => {}
  const style = document.createElement('style')
  style.dataset.rpReader = 'true'
  style.textContent = `
    .rp-echo-layer { position: absolute; inset: 0 auto auto 0; width: 0; height: 0; z-index: 9999; pointer-events: none; }
    .rp-echo-mark { position: absolute; width: 18px; height: 18px; margin: 0; padding: 0; border: 0;
       background: transparent; cursor: pointer; pointer-events: auto; opacity: .7;
       transition: opacity .18s ease, transform .18s ease; -webkit-user-select: none; user-select: none; }
    .rp-echo-mark::before { content: ''; position: absolute; left: 6px; top: 6px; width: 6px; height: 6px; border-radius: 50%; background: rgb(10, 132, 255); }
    .rp-echo-mark::after { content: ''; position: absolute; left: 3px; top: 3px; width: 12px; height: 12px; box-sizing: border-box; border-radius: 50%; border: 1px solid rgba(10, 132, 255, .45); }
    .rp-echo-mark:hover, .rp-echo-mark:focus-visible { opacity: 1; transform: scale(1.18); }
    .rp-echo-mark[data-seen="true"] { opacity: .3; }
    .rp-echo-mark[data-seen="true"]:hover { opacity: .8; }
    @media (prefers-reduced-motion: reduce) { .rp-echo-mark { transition-property: opacity; } }
    @media print { .rp-echo-layer { display: none !important; } }`
  const layer = document.createElement('div')
  layer.className = 'rp-echo-layer'
  layer.dataset.rpReader = 'true'
  document.head.appendChild(style)
  document.documentElement.appendChild(layer)
  const buttons = [...marks.values()].flatMap((mark) => {
    const block = resolveElementPath(document, mark.id)
    if (!block) return []
    const button = document.createElement('button')
    button.type = 'button'
    button.className = 'rp-echo-mark'
    button.dataset.seen = String(mark.seen)
    button.title = mark.label
    button.setAttribute('aria-label', mark.label)
    button.addEventListener('pointerdown', (event) => { event.preventDefault(); event.stopPropagation() })
    button.addEventListener('mousedown', (event) => event.preventDefault())
    button.addEventListener('click', (event) => {
      event.stopPropagation()
      const host = frame.getBoundingClientRect()
      const rect = button.getBoundingClientRect()
      open?.(mark.id,
        new DOMRect(host.left + rect.left, host.top + rect.top, rect.width, rect.height))
    })
    layer.appendChild(button)
    return [{ block, button }]
  })
  const layout = (): void => {
    for (const { block, button } of buttons) {
      const rect = block.getBoundingClientRect()
      button.hidden = !rect.width || !rect.height || Boolean(block.closest(hidden))
      if (button.hidden) continue
      const line = parseFloat(view.getComputedStyle(block).lineHeight) || 20
      const left = rect.left > 27 ? rect.left - 26 : rect.right + 26 < view.innerWidth ? rect.right + 8 : rect.left + 2
      button.style.left = `${left + view.scrollX}px`
      button.style.top = `${rect.top + view.scrollY + Math.min(line, rect.height) / 2 - 9}px`
    }
  }
  const observer = new ResizeObserver(layout)
  observer.observe(document.body)
  view.addEventListener('resize', layout)
  layout()
  return () => { observer.disconnect(); view.removeEventListener('resize', layout); layer.remove(); style.remove() }
}
