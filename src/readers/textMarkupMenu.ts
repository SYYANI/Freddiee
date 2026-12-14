import type { AnnotationColorPreset, MenuItemSpec, TextMarkupKind } from '../../shared/types'

/** The annotation palette, shared by the PDF tools menu and the readers' right-click menu. */
export const annotationColors: Array<{ id: AnnotationColorPreset; title: string; color: string }> = [
  { id: 'yellow', title: 'Yellow', color: '#ffd60a' },
  { id: 'green', title: 'Green', color: '#34c759' },
  { id: 'blue', title: 'Blue', color: '#0a84ff' },
  { id: 'red', title: 'Red', color: '#ff3b30' },
  { id: 'purple', title: 'Purple', color: '#af52de' }
]

export const colorPresetFor = (color: string): AnnotationColorPreset =>
  annotationColors.find((item) => item.color.toLowerCase() === color.toLowerCase())?.id ?? 'yellow'
export const colorForPreset = (preset: AnnotationColorPreset): string =>
  annotationColors.find((item) => item.id === preset)?.color ?? annotationColors[0].color

export interface TextMarkupMenuRequest {
  /** Window coordinates of the pointer. */
  position: { x: number; y: number }
  /** A selection that can be marked up. */
  canMarkUp: boolean
  /** Annotations are under the pointer. */
  canRemove: boolean
  /** Text is selected, so Copy is offered: Chromium shows no text menu of its own. */
  canCopy: boolean
}

export type TextMarkupChoice =
  | { action: 'markup'; kind: TextMarkupKind; color: string }
  | { action: 'remove' }
  | { action: 'copy' }

/** Shows the menu and returns what was chosen; provided by the reader pane, which owns the color. */
export type TextMarkupMenu = (request: TextMarkupMenuRequest) => Promise<TextMarkupChoice | null>

/** Native `TextMarkupContextMenu`: markup first, in the current color, then Copy. */
export function textMarkupMenuItems(t: (key: string) => string, color: string, request: Omit<TextMarkupMenuRequest, 'position'>): MenuItemSpec[] {
  const items: MenuItemSpec[] = []
  if (request.canMarkUp) {
    items.push(
      { id: 'markup:highlight', label: t('Highlight') },
      { id: 'markup:underline', label: t('Underline') },
      { id: 'markup:strikeOut', label: t('Strikethrough') },
      {
        label: t('Highlight With Color'),
        submenu: annotationColors.map((item) => ({ id: `color:${item.color}`, label: t(item.title), type: 'checkbox' as const, checked: item.color.toLowerCase() === color.toLowerCase() }))
      }
    )
  }
  if (request.canRemove) items.push({ id: 'remove', label: t('Remove Annotation') })
  if (request.canCopy) {
    if (items.length) items.push({ type: 'separator' })
    items.push({ id: 'copy', label: t('Copy') })
  }
  return items
}

export function textMarkupChoice(id: string | null, color: string): TextMarkupChoice | null {
  if (!id) return null
  if (id === 'remove' || id === 'copy') return { action: id }
  const [kind, value] = id.split(':')
  if (kind === 'markup' && (value === 'highlight' || value === 'underline' || value === 'strikeOut')) return { action: 'markup', kind: value, color }
  if (kind === 'color' && value) return { action: 'markup', kind: 'highlight', color: value }
  return null
}
