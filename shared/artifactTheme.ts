// Freddie's look as CSS custom properties (`--fd-*`) for interactive artifacts, the same
// tokens as native `InteractiveArtifactTheme`. Freddie always draws a light interface and its
// dark-room mode is Paper Tone, so the canvas follows that; the dark tokens serve a dark color
// scheme and exported pages in a dark browser.

export type ArtifactTone = 'light' | 'dark' | 'paper'

export interface ArtifactTheme {
  tone: ArtifactTone
  /** The accent as `#rrggbb`. */
  accent: string
  reducesMotion: boolean
}

export const defaultArtifactAccent = '#007aff'

export const artifactScheme = 'freddie-artifact'
export const artifactMessageSource = 'freddie-artifact'

/** No network, no frames or plugins; inline code and Freddie's own library only. */
export const artifactContentSecurityPolicy = "default-src 'none'; script-src 'unsafe-inline' freddie-artifact:; style-src 'unsafe-inline' freddie-artifact:; img-src data: blob: freddie-artifact:; font-src freddie-artifact:; connect-src 'none'; frame-src 'none'; object-src 'none';"
/** For a page saved on its own: the library is inlined, so nothing is loaded at all. */
export const standaloneContentSecurityPolicy = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'; frame-src 'none'; object-src 'none';"

export const fontSans = '-apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", "Helvetica Neue", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif'
export const fontMono = 'ui-monospace, "SF Mono", SFMono-Regular, Menlo, Consolas, monospace'

function hexToRGB(hex: string): [number, number, number] {
  const match = /^#?([0-9a-f]{6})$/i.exec(hex.trim())
  const value = parseInt(match?.[1] ?? defaultArtifactAccent.slice(1), 16)
  return [(value >> 16) & 255, (value >> 8) & 255, value & 255]
}

export function artifactThemeVariables(theme: ArtifactTheme): Array<[string, string]> {
  const palette: Record<ArtifactTone, Array<[string, string]>> = {
    light: [
      ['--fd-bg', '#f8f8fa'],
      ['--fd-surface', '#ffffff'],
      ['--fd-surface-2', 'rgba(92, 102, 135, 0.09)'],
      ['--fd-text', '#1d1d1f'],
      ['--fd-text-muted', 'rgba(29, 29, 31, 0.62)'],
      ['--fd-border', 'rgba(0, 0, 0, 0.10)'],
      ['--fd-action-bg', '#121317'],
      ['--fd-action-fg', '#ffffff'],
      ['--fd-positive', '#248a3d'],
      ['--fd-negative', '#d70015']
    ],
    dark: [
      ['--fd-bg', '#1c1c1e'],
      ['--fd-surface', '#2c2c2e'],
      ['--fd-surface-2', 'rgba(183, 191, 217, 0.14)'],
      ['--fd-text', '#f2f2f7'],
      ['--fd-text-muted', 'rgba(235, 235, 245, 0.62)'],
      ['--fd-border', 'rgba(255, 255, 255, 0.12)'],
      ['--fd-action-bg', '#f2f3f7'],
      ['--fd-action-fg', '#121317'],
      ['--fd-positive', '#30d158'],
      ['--fd-negative', '#ff453a']
    ],
    paper: [
      ['--fd-bg', 'rgb(246, 242, 231)'],
      ['--fd-surface', 'rgb(250, 248, 240)'],
      ['--fd-surface-2', 'rgba(107, 89, 66, 0.09)'],
      ['--fd-text', 'rgb(33, 27, 20)'],
      ['--fd-text-muted', 'rgba(33, 27, 20, 0.62)'],
      ['--fd-border', 'rgba(85, 75, 59, 0.16)'],
      ['--fd-action-bg', 'rgb(33, 27, 20)'],
      ['--fd-action-fg', 'rgb(253, 251, 246)'],
      ['--fd-positive', '#2f7d3a'],
      ['--fd-negative', '#b3261e']
    ]
  }
  const [red, green, blue] = hexToRGB(theme.accent)
  return [
    ...palette[theme.tone],
    ['--fd-accent', `rgb(${red}, ${green}, ${blue})`],
    ['--fd-accent-soft', `rgba(${red}, ${green}, ${blue}, 0.16)`],
    ['--fd-radius-control', '8px'],
    ['--fd-radius-card', '10px'],
    ['--fd-font-sans', fontSans],
    ['--fd-font-mono', fontMono]
  ]
}

export const artifactColorScheme = (theme: ArtifactTheme): string => theme.tone === 'dark' ? 'dark' : 'light'

/** `:root { … }` with every token and the color scheme. */
export function artifactRootCSS(theme: ArtifactTheme): string {
  const declarations = artifactThemeVariables(theme).map(([name, value]) => `  ${name}: ${value};`).join('\n')
  return `:root {\n${declarations}\n  color-scheme: ${artifactColorScheme(theme)};\n}`
}

/** What the page's `__fdApplyTheme` receives when the appearance changes while it is open. */
export function artifactThemePayload(theme: ArtifactTheme): { tone: ArtifactTone; colorScheme: string; reducesMotion: boolean; css: string; variables: Record<string, string> } {
  return {
    tone: theme.tone,
    colorScheme: artifactColorScheme(theme),
    reducesMotion: theme.reducesMotion,
    css: artifactRootCSS(theme),
    variables: Object.fromEntries(artifactThemeVariables(theme))
  }
}

export function artifactTone(paperTone: boolean, dark = false): ArtifactTone {
  if (paperTone) return 'paper'
  return dark ? 'dark' : 'light'
}

/** The URL the canvas loads; the theme rides along so the first paint is already right. */
export function artifactDocumentURL(artifactId: string, version: number, theme: ArtifactTheme, reload = 0): string {
  const query = new URLSearchParams({ tone: theme.tone, accent: theme.accent.replace('#', ''), motion: theme.reducesMotion ? 'reduce' : 'full', r: String(reload) })
  return `${artifactScheme}://artifact/${artifactId.toLowerCase()}/v${Math.max(0, version)}/index.html?${query}`
}

/** The artifact, version and theme a document URL names. */
export function parseArtifactDocumentURL(value: string): { artifactId: string; version: number; theme: ArtifactTheme } | undefined {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return undefined
  }
  if (url.protocol !== `${artifactScheme}:` || url.hostname !== 'artifact') return undefined
  const parts = url.pathname.split('/').filter(Boolean)
  if (parts.length !== 3 || parts[2] !== 'index.html' || !/^[0-9a-f-]{36}$/i.test(parts[0]) || !/^v\d+$/.test(parts[1])) return undefined
  const tone = url.searchParams.get('tone')
  const accent = url.searchParams.get('accent') ?? ''
  return {
    artifactId: parts[0],
    version: Number(parts[1].slice(1)),
    theme: {
      tone: tone === 'dark' || tone === 'paper' ? tone : 'light',
      accent: /^[0-9a-f]{6}$/i.test(accent) ? `#${accent}` : defaultArtifactAccent,
      reducesMotion: url.searchParams.get('motion') === 'reduce'
    }
  }
}
