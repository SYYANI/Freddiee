import type { ILPage, ILPdfFont } from './il'

export const BabelDocModelMetadata = {
  inputSize: 1024,
  defaultConfidenceThreshold: 0.25,
  defaultFormulaConfidenceThreshold: 0.40,
  bodyFontFormulaConfidenceThreshold: 0.25,
  defaultAlgorithmConfidenceThreshold: 0.45,
  labels: [
    'title', 'plain text', 'abandon', 'figure', 'figure_caption', 'table',
    'table_caption', 'table_footnote', 'isolate_formula', 'formula_caption', 'formula', 'algorithm'
  ]
} as const

function isMathVariableLetter(unicode: string | undefined): boolean {
  if (!unicode || unicode.startsWith('(cid:')) return false
  return /[A-Za-z\u{1D400}-\u{1D6A5}]/u.test(unicode)
}

// PDF resource dictionaries can be shared across pages. Check glyphs and
// resolve Form-local font IDs before falling back to page resources.
// mathastext retains symbol/extension/blackboard fonts (CMSY/CMEX/MSAM/MSBM) and
// Greek letters from CMMI while typesetting Latin variables in body type, so only
// Latin variable letters in dedicated math-variable fonts qualify.
export function usesMathFont(page: ILPage): boolean {
  function fonts(resources: ILPdfFont[] = []): Map<string, boolean> {
    const result = new Map<string, boolean>()
    for (const font of resources) {
      if (font.font_id === undefined) continue
      let name = font.name ?? ''
      if (name.startsWith('BASE64:')) name = Buffer.from(name.slice(7), 'base64').toString('utf8')
      const family = name.slice(name.lastIndexOf('+') + 1).toLowerCase().replace(/[^\p{L}\p{N}]/gu, '')
      result.set(font.font_id, /math|^(cmmi|lmmi)/.test(family))
    }
    return result
  }
  const pageFonts = fonts(page.pdf_font)
  const forms = new Map<number, Map<string, boolean>>()
  for (const form of page.pdf_xobject ?? []) {
    if (form.xobj_id) forms.set(form.xobj_id, fonts(form.pdf_font))
  }
  return (page.pdf_character ?? []).some((character) => {
    const id = character.pdf_style?.font_id
    if (id === undefined) return false
    if (!(forms.get(character.xobj_id ?? 0)?.get(id) ?? pageFonts.get(id))) return false
    return isMathVariableLetter(character.char_unicode)
  })
}

export function documentUsesMathFont(pages: ILPage[]): boolean {
  return pages.some((page) => usesMathFont(page))
}
