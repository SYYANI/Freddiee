import type { LearningQuery } from '../../shared/learning'
import { annotationEvents, conversationEvents, htmlAnnotationEvents, LearningService, noteEvent, writingEvents } from './learning'
import { workerSentenceSimilarity } from './sentenceSimilarityClient'
import electron from 'electron'
import type { BrowserWindowConstructorOptions, IpcMainInvokeEvent, MenuItemConstructorOptions, WebContents } from 'electron'
import { access, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { delimiter, join, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { randomUUID } from 'node:crypto'
import type {
  AppSettings,
  HtmlAnnotationRecord,
  ImportRequest,
  ImportProgress,
  LibrarySnapshot,
  MenuAction,
  MenuItemSpec,
  MessageBoxSpec,
  ModelProfile,
  NoteSelectionContext,
  PdfAnnotationRecord,
  ProviderProfile,
  ProviderTestResult,
  ImageInputDetection,
  ReadingState,
  TranslationDisplayMode,
  WindowRoute,
  WritingCommand,
  AssistantConversation,
  AssistantRequest,
  Paper,
  NativeLibraryImportEvent
} from '../../shared/types'
import { createTranslator, resolveLanguage, type Translator } from '../../shared/i18n'
import { firstAttachment, resolveItemTypes } from '../../shared/library'
import { digestFileName, makeDigestContent, makeDigestMarkdown } from '../../shared/digest'
import { parseCitation } from '../../shared/writing'
import { AnnotationStore } from './annotations'
import { HtmlAnnotationStore } from './htmlAnnotations'
import { DocumentOutlineService } from './documentOutline'
import { PdfRasterService, parseRasterParameters } from './pdfRaster'
import { outlineSources, type DocumentOutlineSource } from '../../shared/outline'
import { AssistantService } from './assistant'
import { safeFileName, atomicWriteFile } from './files'
import { ImportError, PaperImporter, readPDFMetadata } from './importer'
import { complete, completeStreaming, LLMError, resolveAgentRoute, resolveLearningRoute, resolvePracticeRoute, routeFor } from './llm'
import { PracticeService } from './practice'
import { isPracticeUUID, requireCellId, requirePracticeUUID, sanitizeBook, sanitizeCellKind, sanitizePageEvent, sanitizePreferences, sanitizeScreenReport, sanitizeSeed, sanitizeSelection, sanitizeSource, sanitizeTheme } from './practiceSanitize'
import { artifactLibraryFile, type ArtifactLibrary } from './artifactSandbox'
import { artifactContentSecurityPolicy, artifactScheme, parseArtifactDocumentURL } from '../../shared/artifactTheme'
import { detectImageInput, type ImageInputProbeResult } from '../../RebuildPDFKit'
import { AgentService, sanitizeAgentLaunch, sanitizeAgentSelection } from './agent'
import { AgentStore } from './agentStore'
import { AgentToolkit, PassageIndexStore } from './agentToolkit'
import { SecretStore } from './secrets'
import { builtInProviders, FreddieStore } from './store'
import { TranslationService, translationDisplayCSS } from './translation'
import { latestLatexSourcePath } from '../../LaTeXTransKit'
import { WritingStore } from './writings'
import { SyncActivity } from './sync/activity'
import { SyncController } from './sync/controller'
import type { SyncConflictChoice } from '../../shared/sync'
import { importNativeLibrary, nativeLibraryExists, type NativeImportStage, type NativeImportUpdate } from './nativeLibrary'
import { applyLiquidGlass, applyUnifiedToolbar, isIntelMac, reducedWindowEffects, supportsLiquidGlass } from './windowChrome'
import { applyWindowsBackdrop, windowsBackdrop } from './windowsBackdrop'
import { applyHiddenRegions, readableProseColorCSS, readableProseLayoutCSS } from './localizer'
import { detectLatexToolchainStatus } from './latexToolchain'
import { AuthorExtractionService } from './authorExtraction'
import { PaperSummaryService } from './paperSummary'
import { clipperPort, macLinkScheme, readpaperLink, startClipperServer } from './clipperServer'
import * as cheerio from 'cheerio'

const { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, nativeTheme, net, protocol, shell, systemPreferences } = electron
type Window = InstanceType<typeof BrowserWindow>

protocol.registerSchemesAsPrivileged([
  { scheme: 'freddie', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true, corsEnabled: true } },
  // Interactive artifact pages: a sandboxed iframe with an opaque origin, no fetch and no CORS.
  { scheme: artifactScheme, privileges: { standard: true, secure: true } }
])

app.setName('Freddie')
// Chromium keeps a dual-GPU Intel Mac on its integrated GPU, which cannot keep up with the
// reader; ask for the discrete GPU. Macs without one ignore the switch.
if (isIntelMac()) app.commandLine.appendSwitch('force_high_performance_gpu')
// Freddie, like the native app, always draws a light interface; "Paper Tone" is its dark-room mode.
nativeTheme.themeSource = 'light'

const isMac = process.platform === 'darwin'
const isWindows = process.platform === 'win32'
// Windows and Linux start a new process for each readpaper:// link; it hands the link to the
// running one (`second-instance`) and quits without opening the library. Development runs
// skip the lock so they can start beside an installed Freddie.
const isSecondInstance = !isMac && app.isPackaged && !app.requestSingleInstanceLock()
if (isSecondInstance) app.quit()

let store: FreddieStore
let secrets: SecretStore
let writings: WritingStore
let importer: PaperImporter
let authorExtraction: AuthorExtractionService
let summaries: PaperSummaryService
let translations: TranslationService
let assistant: AssistantService
let learning: LearningService
let annotations: AnnotationStore
let htmlAnnotations: HtmlAnnotationStore
let sync: SyncController
/** Writings with unsaved edits in an editor; sync leaves them alone until they are saved. */
const dirtyWritings = new Map<number, Set<string>>()
/** Readers, Inspectors and note editors in every window, keyed by `{webContents id}:{editor id}`. */
const syncActivity = new SyncActivity()
const syncActivitySenders = new Set<number>()
let outlines: DocumentOutlineService
let agent: AgentService
let practice: PracticeService
/** Windows that show Artifacts; only they receive its state, which carries whole notebooks. */
const practiceSubscribers = new Set<number>()
let passages: PassageIndexStore
let pdfRaster: PdfRasterService
let translator: Translator = createTranslator('en')
let htmlTranslatedPaperIds: string[] = []
let hasNativeLibrary = false
let nativeImportRunning = false
let mainWindowSnapshotReady = false
let pendingCitationURL: string | undefined

const initialStartupLink = process.argv.slice(1).find((argument) => /^(readpaper|freddie-general):\/\//i.test(argument))
if (initialStartupLink) pendingCitationURL = readpaperLink(initialStartupLink)

const windows: { main?: Window; settings?: Window; writing?: Window; about?: Window; agent?: Window; artifacts?: Window } = {}

app.whenReady().then(async () => {
  if (isSecondInstance) return
  // Packaged builds take the icon from the bundle; unpackaged runs would otherwise show Electron's.
  if (isMac && !app.isPackaged) app.dock?.setIcon(join(app.getAppPath(), 'public/icon.png'))
  // FREDDIE_DATA_DIR keeps development and test runs away from the real library.
  const root = process.env.FREDDIE_DATA_DIR || join(app.getPath('appData'), 'Freddie')
  store = new FreddieStore(root)
  const initialization = await store.initialize()
  secrets = new SecretStore(root)
  if (initialization.legacyApiKeyProviderId) await secrets.migrateLegacyKey(initialization.legacyApiKeyProviderId)
  writings = new WritingStore(store.writingsRoot)
  annotations = new AnnotationStore(store)
  htmlAnnotations = new HtmlAnnotationStore(store)
  updateTranslator()
  outlines = new DocumentOutlineService(store, secrets, () => translator)
  pdfRaster = new PdfRasterService(store)
  app.on('will-quit', () => { void pdfRaster.close() })
  synchronizeAppearance()

  importer = new PaperImporter(store, (progress) => broadcast('import:progress', progress), () => translator)
  authorExtraction = new AuthorExtractionService(store, secrets, () => translator)
  // Native Freddie serves the same API on the same port; when it runs, it gets the clips.
  const clipper = startClipperServer({
    version: app.getVersion(),
    folders: () => store.database.folders.map((folder) => ({ id: folder.id, name: folder.name })),
    save: async (clip) => {
      const result = await importer.importClip(clip)
      if (!result.existing) void authorExtraction.extractAuthorsIfNeeded(result.paper)
      return result
    }
  }, clipperPort, (error) => console.warn(`Browser clipper is unavailable: ${error.message}`))
  app.on('will-quit', () => clipper.close())
  summaries = new PaperSummaryService(store, secrets)
  translations = new TranslationService(store, secrets, (event) => {
    broadcast('translation:event', event)
    if (event.type === 'finished' || event.type === 'failed' || event.type === 'cancelled') void refreshTranslatedIds()
  }, () => translator, () => app.getAppPath())
  assistant = new AssistantService(store, secrets, (event) => windows.main?.webContents.send('assistant:event', event), () => translator)
  learning = new LearningService(store, annotations, assistant, writings, () => broadcast('learning:changed'), {
    resolveRoute: () => resolveLearningRoute(store, secrets, translator),
    complete,
    translator: () => translator,
    allowAutomatic: true
  }, workerSentenceSimilarity())
  assistant.setLearningContext((text) => learning.assistantSources(text, translator))
  passages = new PassageIndexStore(join(root, 'Agent', 'passages'))
  agent = new AgentService({
    store: new AgentStore(join(root, 'Agent')),
    settings: () => store.database.settings,
    resolveRoute: () => resolveAgentRoute(store, secrets, translator),
    makeToolkit: () => {
      const database = store.database
      return new AgentToolkit({
        papers: [...database.papers].sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt)),
        attachments: [...database.attachments],
        notes: [...database.notes],
        currentWritingId: database.settings.currentWritingId,
        attachmentPath: (attachment) => store.attachmentPath(attachment.paperId, attachment.id),
        memory: () => learning.agentMemory(),
        memoryEchoes: (text) => learning.memoryEchoes(text),
        outline: async (paperId, attachmentId, signal) => {
          const operationId = randomUUID()
          const cancel = (): void => outlines.cancel(operationId)
          signal.addEventListener('abort', cancel, { once: true })
          try { return await outlines.run({ paperId, attachmentId }, operationId, 'load') } finally { signal.removeEventListener('abort', cancel) }
        },
        writings,
        passages,
        translator
      })
    },
    model: { complete, completeStreaming },
    translator: () => translator,
    emit: (channel, payload) => broadcast(channel, payload)
  })
  practice = new PracticeService({
    root: join(root, 'Artifacts'),
    toolRoot: join(root, 'Tools', 'Practice'),
    secrets,
    resolveRoute: () => resolvePracticeRoute(practice.currentPreferences.modelId, store, secrets, translator),
    completeStreaming,
    translator: () => translator,
    languageName: () => store.database.settings.targetLanguage === 'EN' ? 'English' : '简体中文',
    emit: (state) => {
      for (const window of ownedWindows()) if (practiceSubscribers.has(window.webContents.id)) window.webContents.send('practice:state', state)
    },
    openURL: (url) => {
      if (/^https:\/\//i.test(url)) void shell.openExternal(url)
    },
    trash: (path) => shell.trashItem(path),
    library: artifactLibrary
  })
  void practice.initialize().catch((error: unknown) => console.warn('Unable to read the Artifacts preferences', error))
  recordLearning(learning.initialize())
  void refreshTranslatedIds()
  sync = new SyncController({
    root,
    store,
    writings,
    tokens: secrets,
    translator: () => translator,
    busyPapers: () => new Set([...translations.runningPaperIds(), ...syncActivity.busyPaperIds()]),
    busyWritings: () => new Set([...dirtyWritings.values()].flatMap((ids) => [...ids])),
    openPapers: () => syncActivity.openPaperIds(),
    editingNotes: () => syncActivity.editingNoteIds(),
    onStatus: (status) => broadcast('sync:status', status),
    onApplied: (paperIds, writingIds) => {
      recordLearning(learning.refresh(paperIds, writingIds))
      broadcast('sync:applied', { paperIds, writingIds })
      broadcast('library:changed')
      void refreshTranslatedIds()
    }
  })
  await sync.initialize()

  store.onChange(() => {
    updateTranslator()
    broadcast('library:changed')
  })

  registerProtocol()
  registerArtifactProtocol()
  registerIpc()
  hasNativeLibrary = await nativeLibraryExists()
  createMenu()
  createMainWindow()
  // The reader usually reopens a PDF; load the raster worker's PDF.js while the window loads.
  pdfRaster.warm()
  if (process.env.FREDDIE_IMPORT_NATIVE === '1' && hasNativeLibrary) void runNativeImport(false)
  sync.start(() => BrowserWindow.getFocusedWindow() !== null)
  app.on('browser-window-focus', () => sync.foregrounded())
  app.on('will-quit', () => sync.stop())

  if (isMac) {
    systemPreferences.subscribeNotification('AppleInterfaceThemeChangedNotification', () => {
      synchronizeAppearance()
      broadcast('library:changed')
    })
  }

  app.on('activate', () => {
    if (!windows.main || windows.main.isDestroyed()) createMainWindow()
    else windows.main.show()
  })
}).catch(showFatalError)

app.on('window-all-closed', () => {
  if (!isMac) app.quit()
})

// Wait for native translation work and document parser workers to stop on every quit path.
let backgroundStopped = false
let stoppingBackground: Promise<void> | undefined
app.on('before-quit', (event) => {
  if (backgroundStopped || !store) return
  event.preventDefault()
  stoppingBackground ??= Promise.allSettled([store.flushSelection(), translations?.shutdown(), outlines?.shutdown(), practice?.shutdown()]).then(() => {
    backgroundStopped = true
    app.quit()
  })
})

// MARK: Appearance and language

function systemDarkMode(): boolean {
  if (isMac) return systemPreferences.getUserDefault('AppleInterfaceStyle', 'string') === 'Dark'
  return false
}

/** Dark mode selects Paper Tone and light mode Default, but only when the system changes. */
function synchronizeAppearance(): void {
  const isDark = systemDarkMode()
  const settings = store.database.settings
  const previous = settings.lastSynchronizedSystemDarkMode
  const shouldSynchronize = previous === undefined ? settings.readerAppearance !== 'paper' && isDark : previous !== isDark
  const patch: Partial<AppSettings> = { lastSynchronizedSystemDarkMode: isDark }
  if (shouldSynchronize) patch.readerAppearance = isDark ? 'paper' : 'default'
  if (previous !== isDark || shouldSynchronize) void store.saveSettings(patch)
}

let currentLanguage: 'en' | 'zh-Hans' | undefined

function updateTranslator(): void {
  const language = resolveLanguage(store.database.settings.appLanguage, app.getLocale())
  if (language === currentLanguage) return
  currentLanguage = language
  translator = createTranslator(language)
  if (app.isReady() && windows.main) createMenu()
}

async function refreshTranslatedIds(): Promise<void> {
  htmlTranslatedPaperIds = await translations.htmlTranslatedPaperIds()
  broadcast('library:changed')
}

// MARK: Windows

function rendererURL(route: WindowRoute): { url?: string; file?: string; hash: string } {
  const hash = route.kind === 'main' ? '' : `${route.kind}${route.settingsTab ? `/${route.settingsTab}` : ''}`
  if (process.env.ELECTRON_RENDERER_URL) return { url: `${process.env.ELECTRON_RENDERER_URL}#${hash}`, hash }
  return { file: join(__dirname, '../renderer/index.html'), hash }
}

// Keep the available macOS materials explicit at each window call site.
type WindowMaterial = 'sidebar' | 'window' | 'under-window'

/** Whether this window gets a native material: Liquid Glass or vibrancy on macOS, Acrylic or blur on Windows. */
function usesNativeMaterial(): boolean {
  return isMac ? !reducedWindowEffects() : windowsBackdrop() !== 'none'
}

function baseWindowOptions(route: WindowRoute, material: WindowMaterial): BrowserWindowConstructorOptions {
  const reduced = reducedWindowEffects()
  const useLiquidGlass = !reduced && supportsLiquidGlass() && (route.kind === 'main' || route.kind === 'settings' || route.kind === 'about')
  const backdrop = windowsBackdrop()
  return {
    show: false,
    backgroundColor: process.platform === 'linux' ? '#f3f3f3' : isMac && reduced ? '#e9ecef' : '#00000000',
    titleBarStyle: isMac ? 'hiddenInset' : 'hidden',
    // The Accent policy blurs only what Chromium leaves transparent.
    ...(backdrop === 'legacy' ? { transparent: true } : {}),
    ...(isMac ? {
      // An opaque window spares the GPU from blending every frame with the material behind it.
      ...(!reduced ? { transparent: true } : {}),
      // The material follows the window's key state, like native apps, so inactive windows stop sampling the desktop.
      ...(!reduced && !useLiquidGlass ? { vibrancy: material } : {}),
      trafficLightPosition: { x: 18, y: 18 }
    } : {}),
    ...(!isMac ? { titleBarOverlay: { color: '#00000000', symbolColor: '#1d1d1f', height: 52 } } : {}),
    webPreferences: {
      preload: join(__dirname, '../preload/index.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      spellcheck: true,
      additionalArguments: [
        `--freddie-route=${JSON.stringify(route)}`,
        `--freddie-backdrop=${usesNativeMaterial() ? 'material' : 'none'}`,
        `--freddie-effects=${reducedWindowEffects() ? 'reduced' : 'full'}`
      ]
    }
  }
}

function loadRoute(window: Window, route: WindowRoute): void {
  const target = rendererURL(route)
  if (target.url) void window.loadURL(target.url)
  else void window.loadFile(target.file!, { hash: target.hash })
}

function hardenWindow(window: Window): void {
  applyWindowsBackdrop(window)
  window.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) void shell.openExternal(url)
    return { action: 'deny' }
  })
  window.webContents.on('will-navigate', (event, url) => {
    if (url !== window.webContents.getURL()) event.preventDefault()
  })
  window.webContents.on('will-attach-webview', (event) => event.preventDefault())
  // An interactive artifact's frame may only show the artifact Freddie loaded into it: its
  // links and scripts cannot take the frame elsewhere (readpaper:// links go through the bridge).
  window.webContents.on('will-frame-navigate', (details) => {
    if (details.isMainFrame) return
    const current = details.frame?.url ?? ''
    if (!current.startsWith(`${artifactScheme}:`) && !details.url.startsWith(`${artifactScheme}:`)) return
    if (!parseArtifactDocumentURL(details.url)) details.preventDefault()
  })
  window.webContents.on('destroyed', () => practiceSubscribers.delete(window.webContents.id))
  window.once('ready-to-show', () => window.show())
}

function createMainWindow(): void {
  mainWindowSnapshotReady = false
  const route: WindowRoute = { kind: 'main' }
  const window = new BrowserWindow({ width: 1220, height: 780, minWidth: 1040, minHeight: 640, title: 'Freddie', ...baseWindowOptions(route, 'sidebar') })
  windows.main = window
  if (!reducedWindowEffects() && supportsLiquidGlass() && !applyLiquidGlass(window)) window.setVibrancy('sidebar')
  applyUnifiedToolbar(window)
  hardenWindow(window)
  window.on('closed', () => {
    windows.main = undefined
    mainWindowSnapshotReady = false
  })
  loadRoute(window, route)
}

function openSettingsWindow(tab?: string, modelId?: string): void {
  if (windows.settings && !windows.settings.isDestroyed()) {
    if (tab) windows.settings.webContents.send('settings:select-tab', tab)
    if (modelId) windows.settings.webContents.send('settings:reveal-model', modelId)
    windows.settings.show()
    windows.settings.focus()
    return
  }
  const route: WindowRoute = { kind: 'settings', settingsTab: tab, settingsModelId: modelId }
  const window = new BrowserWindow({ width: 920, height: 720, minWidth: 840, minHeight: 520, title: translator('Settings'), fullscreenable: false, ...baseWindowOptions(route, 'under-window') })
  windows.settings = window
  if (!reducedWindowEffects() && supportsLiquidGlass() && !applyLiquidGlass(window)) window.setVibrancy('under-window')
  hardenWindow(window)
  window.on('closed', () => {
    windows.settings = undefined
  })
  loadRoute(window, route)
}

function openWritingWindow(): void {
  if (windows.writing && !windows.writing.isDestroyed()) {
    windows.writing.show()
    windows.writing.focus()
    return
  }
  const route: WindowRoute = { kind: 'writing' }
  const window = new BrowserWindow({ width: 760, height: 820, minWidth: 420, minHeight: 360, title: translator('Writing'), ...baseWindowOptions(route, 'window') })
  windows.writing = window
  hardenWindow(window)
  window.on('closed', () => {
    windows.writing = undefined
    broadcast('writing:window-state', false)
  })
  window.once('ready-to-show', () => broadcast('writing:window-state', true))
  loadRoute(window, route)
}

function openAgentWindow(): void {
  if (windows.agent && !windows.agent.isDestroyed()) {
    showWindow(windows.agent)
    agent.focusComposer()
    return
  }
  const route: WindowRoute = { kind: 'agent' }
  const window = new BrowserWindow({ width: 920, height: 760, minWidth: 460, minHeight: 420, title: translator('Research Agent'), ...baseWindowOptions(route, 'window') })
  windows.agent = window
  hardenWindow(window)
  window.on('closed', () => {
    windows.agent = undefined
    agent.setWindowOpen(false)
  })
  window.once('ready-to-show', () => agent.setWindowOpen(true))
  loadRoute(window, route)
}

function openArtifactsWindow(): void {
  if (windows.artifacts && !windows.artifacts.isDestroyed()) {
    showWindow(windows.artifacts)
    return
  }
  const route: WindowRoute = { kind: 'artifacts' }
  const window = new BrowserWindow({ width: 960, height: 780, minWidth: 460, minHeight: 420, title: translator('Artifacts'), ...baseWindowOptions(route, 'window') })
  windows.artifacts = window
  hardenWindow(window)
  window.on('closed', () => {
    windows.artifacts = undefined
    practice.setWindowOpen(false)
  })
  window.once('ready-to-show', () => practice.setWindowOpen(true))
  loadRoute(window, route)
}

function openAboutWindow(): void {
  if (windows.about && !windows.about.isDestroyed()) {
    windows.about.focus()
    return
  }
  const route: WindowRoute = { kind: 'about' }
  const window = new BrowserWindow({ width: 520, height: 300, resizable: false, minimizable: false, maximizable: false, fullscreenable: false, title: translator('About Freddie'), ...baseWindowOptions(route, 'under-window') })
  windows.about = window
  if (!reducedWindowEffects() && supportsLiquidGlass() && !applyLiquidGlass(window)) window.setVibrancy('under-window')
  hardenWindow(window)
  window.on('closed', () => {
    windows.about = undefined
  })
  loadRoute(window, route)
}

function ownedWindows(): Window[] {
  return Object.values(windows).filter((window): window is Window => Boolean(window && !window.isDestroyed()))
}

function recordLearning(work: Promise<void>): void {
  void work.catch((error: unknown) => console.error('Unable to update learning records', error))
}

function broadcast(channel: string, payload?: unknown): void {
  for (const window of ownedWindows()) window.webContents.send(channel, payload)
}

function windowFor(sender: WebContents): Window | undefined {
  return ownedWindows().find((window) => window.webContents === sender)
}

// MARK: Protocol

function registerProtocol(): void {
  protocol.handle('freddie', async (request) => {
    try {
      const url = new URL(request.url)
      const parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent)
      let path: string | undefined
      if (url.hostname === 'paper' && parts.length >= 3) {
        const [paperId, kind, ...rest] = parts
        store.paper(paperId)
        if (kind === 'raster' && rest.length === 2) {
          const parameters = parseRasterParameters(url, rest[1])
          const image = await pdfRaster.render(paperId, rest[0], parameters, request.signal)
          // Worker replies are transferred, so the image owns a plain ArrayBuffer; Response copies it once.
          return new Response(image as Uint8Array<ArrayBuffer>, { headers: {
            'content-type': 'application/octet-stream', 'cache-control': 'no-store', 'access-control-allow-origin': '*'
          } })
        }
        if (kind === 'a') path = store.attachmentPath(paperId, rest[0])
        // Localized page resources live below Resources/ next to paper.html, as in native Freddie.
        else if (kind === 'Resources' && rest.length) path = store.resolvePaperPath(paperId, [kind, ...rest].join('/'))
      } else if (url.hostname === 'writing' && parts.length >= 2) {
        const [writingId, ...rest] = parts
        if (rest[0] === 'assets') path = writings.resolve(writingId, rest.join('/'))
      } else if (url.hostname === 'pdfjs' && parts.length === 2) {
        const [kind, file] = parts
        if (['cmaps', 'standard_fonts'].includes(kind) && /^[A-Za-z0-9_.-]+$/.test(file)) {
          path = join(app.getAppPath(), 'node_modules', 'pdfjs-dist', kind, file)
        }
      }
      if (!path) return new Response('Not found', { status: 404 })
      const response = await net.fetch(pathToFileURL(path).toString())
      const headers = new Headers(response.headers)
      headers.set('cache-control', 'no-cache')
      headers.set('access-control-allow-origin', '*')
      return new Response(response.body, { status: response.status, headers })
    } catch {
      return new Response('Not found', { status: 404 })
    }
  })
}

// KaTeX for interactive artifacts, read once from the app's own files.
let katexScript: Promise<string> | undefined
function artifactLibrary(): Promise<ArtifactLibrary> {
  katexScript ??= readFile(join(app.getAppPath(), 'node_modules', 'katex', 'dist', 'katex.min.js'), 'utf8').catch(() => '')
  return katexScript.then((script) => ({ katexScript: script }))
}

/** `freddie-artifact://`: the pages of interactive artifacts, each under the fixed sandbox policy,
 * and the library they may load. Nothing else is served. */
function registerArtifactProtocol(): void {
  protocol.handle(artifactScheme, async (request) => {
    const notFound = (): Response => new Response('Not found', { status: 404, headers: { 'content-type': 'text/plain' } })
    try {
      if (request.method !== 'GET') return notFound()
      const url = new URL(request.url)
      if (url.hostname === 'lib') {
        const file = artifactLibraryFile(url.pathname.replace(/^\//, ''), await artifactLibrary())
        return file ? new Response(file.body, { headers: { 'content-type': file.type, 'cache-control': 'no-cache' } }) : notFound()
      }
      const parsed = parseArtifactDocumentURL(request.url)
      if (!parsed) return notFound()
      const html = await practice.runtimeDocument(parsed.artifactId, parsed.version, parsed.theme)
      if (html === undefined) return notFound()
      return new Response(html, { headers: {
        'content-type': 'text/html; charset=utf-8',
        'content-security-policy': artifactContentSecurityPolicy,
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff'
      } })
    } catch {
      return notFound()
    }
  })
}

// MARK: IPC

function owned<T extends unknown[], R>(handler: (event: IpcMainInvokeEvent, ...args: T) => R): (event: IpcMainInvokeEvent, ...args: T) => R {
  return (event, ...args) => {
    if (!windowFor(event.sender)) throw new Error('Untrusted IPC sender')
    return handler(event, ...args)
  }
}

function handle<T extends unknown[], R>(channel: string, handler: (event: IpcMainInvokeEvent, ...args: T) => R): void {
  ipcMain.handle(channel, owned(handler))
}

const isUUID = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f-]{36}$/i.test(value)

function requireUUID(value: unknown): string {
  if (!isUUID(value)) throw new Error('Invalid identifier')
  return value
}

async function snapshot(): Promise<LibrarySnapshot> {
  const database = store.database
  const configured = await secrets.configuredProviderIds()
  const builtIn = new Set(builtInProviders.map((provider) => provider.id))
  let writingList = [] as LibrarySnapshot['writings']
  let writingError: string | undefined
  try {
    writingList = await writings.loadAll()
  } catch (error) {
    writingError = translator('Unable to load writings: %@', (error as Error).message)
  }
  // IPC copies the result anyway, so build it from fresh arrays without another deep clone.
  return {
    papers: [...database.papers].sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt)),
    attachments: database.attachments,
    notes: [...database.notes].sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt)),
    folders: database.folders,
    memberships: database.memberships,
    itemTypeAssignments: database.itemTypeAssignments,
    readingStates: database.readingStates,
    providers: database.providers.map((provider) => ({ ...provider, apiKeyConfigured: configured.has(provider.id), isBuiltIn: builtIn.has(provider.id) })),
    models: database.models,
    settings: database.settings,
    writings: writingList,
    writingError,
    htmlTranslatedPaperIds,
    platform: process.platform,
    systemDarkMode: systemDarkMode()
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

async function testCompletion(baseURL: string, apiStyle: ProviderProfile['apiStyle'], apiKey: string, model: Omit<ModelProfile, 'id' | 'providerId' | 'name' | 'isEnabled' | 'createdAt' | 'modifiedAt'>, webSearch = false): Promise<ProviderTestResult> {
  const started = Date.now()
  try {
    const route = routeFor({ id: '', name: '', baseURL, apiStyle }, { id: '', ...model }, apiKey)
    const response = await complete({
      baseURL,
      apiStyle,
      apiKey,
      model: route.modelName,
      messages: [{ role: 'user', content: webSearch ? 'Search the web and name one current headline in a few words.' : 'Reply with exactly: OK' }],
      temperature: route.temperature,
      topP: route.topP,
      maxTokens: route.maxTokens ?? (apiStyle === 'anthropic-messages' ? 64 : undefined),
      thinkingMode: route.thinkingMode,
      reasoningEffort: route.reasoningEffort,
      webSearch,
      timeoutMs: 60_000
    })
    if (!response.text) throw new LLMError(translator('The model returned an empty response.'))
    return { ok: true, message: '', elapsedMs: Date.now() - started }
  } catch (error) {
    return { ok: false, message: errorMessage(error) }
  }
}

function registerIpc(): void {
  // Library
  handle('library:snapshot', async (event) => {
    const result = await snapshot()
    if (windows.main && event.sender === windows.main.webContents && !mainWindowSnapshotReady) {
      mainWindowSnapshotReady = true
      if (pendingCitationURL) {
        const queued = pendingCitationURL
        pendingCitationURL = undefined
        setTimeout(() => openCitationLink(queued), 40)
      }
    }
    return result
  })
  handle('library:import', async (event, request: ImportRequest) => {
    try {
      if (request.type === 'arxiv') {
        const paper = await importer.importArxiv(String(request.value), Boolean(request.includeHTML), String(request.operationId))
        void authorExtraction.extractAuthorsIfNeeded(paper)
        return paper
      }
      if (request.type === 'web') {
        const paper = await importer.importWebPage(String(request.url), String(request.operationId))
        void authorExtraction.extractAuthorsIfNeeded(paper)
        return paper
      }
      let paths = request.paths
      if (!paths?.length) {
        const owner = windowFor(event.sender)!
        const result = await dialog.showOpenDialog(owner, {
          title: translator('Choose PDF...'),
          properties: ['openFile'],
          filters: [{ name: 'PDF', extensions: ['pdf'] }]
        })
        paths = result.filePaths
      }
      let last: Paper | null = null
      const failures: string[] = []
      for (const path of paths ?? []) {
        try {
          last = await importer.importLocalPDF(path)
          void authorExtraction.extractAuthorsIfNeeded(last)
        } catch (error) {
          failures.push(`${path.split(/[\\/]/).pop()}: ${errorMessage(error)}`)
        }
      }
      if (failures.length) throw new ImportError(failures.join('\n'))
      return last
    } catch (error) {
      if ((error as Error)?.name === 'AbortError') return null
      throw new Error(errorMessage(error))
    }
  })
  handle('library:cancel-import', (_event, operationId: string) => importer.cancel(String(operationId)))
  handle('library:update-paper', (_event, id: string, patch: Partial<Paper>) => {
    const allowed: Partial<Paper> = {}
    if (typeof patch.title === 'string') allowed.title = patch.title
    if (typeof patch.abstract === 'string') allowed.abstract = patch.abstract
    if (Array.isArray(patch.authors)) allowed.authors = patch.authors.map(String).map((author) => author.trim()).filter(Boolean)
    if (Array.isArray(patch.tags)) allowed.tags = patch.tags.map(String)
    const favoriteOnly = Object.keys(allowed).length === 0 && typeof patch.isFavorite === 'boolean'
    if (typeof patch.isFavorite === 'boolean') allowed.isFavorite = patch.isFavorite
    // Favoriting leaves modifiedAt alone so it does not reorder the library.
    return store.updatePaper(requireUUID(id), allowed, !favoriteOnly)
  })
  handle('library:delete-paper', async (_event, id: string) => {
    translations.cancel(requireUUID(id))
    outlines.cancelPaper(id)
    await summaries.cancelPaper(id)
    await learning.refresh([id], []).catch((error: unknown) => console.error('Unable to update learning records', error))
    await store.deletePaper(id)
    await passages.remove(id).catch(() => undefined)
  })
  handle('library:set-item-type', (_event, paperId: string, itemType: string | null) => {
    const database = store.database
    const detected = resolveItemTypes(database.papers, database.attachments, []).detectedType(requireUUID(paperId))
    return store.setItemType(paperId, itemType, detected)
  })
  handle('library:select', (_event, id?: string) => {
    if (id === undefined || id === null) return
    return store.selectPaper(requireUUID(id))
  })
  handle('library:save-reading-state', (_event, state: Omit<ReadingState, 'modifiedAt'>) => store.saveReadingState({
    paperId: requireUUID(state.paperId),
    attachmentId: isUUID(state.attachmentId) ? state.attachmentId : undefined,
    readerMode: (['html', 'pdf', 'bilingualPDF', 'translatedPDF'] as const).includes(state.readerMode) ? state.readerMode : 'pdf',
    pageIndex: Math.max(0, Math.floor(Number(state.pageIndex) || 0)),
    scrollRatio: Number(state.scrollRatio) || 0,
    zoomScale: Number(state.zoomScale) || 1
  }))
  handle('library:reveal', (_event, id: string) => {
    const attachment = store.attachments(requireUUID(id))[0]
    if (attachment) shell.showItemInFolder(store.attachmentPath(id, attachment.id))
    else void shell.openPath(store.paperDirectory(id))
  })
  handle('library:read-html', async (_event, paperId: string, attachmentId: string) => {
    const attachment = store.attachment(requireUUID(paperId), requireUUID(attachmentId))
    if (attachment.kind !== 'html') throw new Error('Not an HTML attachment')
    return readFile(store.attachmentPath(paperId, attachmentId), 'utf8')
  })
  handle('library:save-hidden-regions', async (_event, paperId: string, attachmentId: string, paths: string[]) => {
    const attachment = store.attachment(requireUUID(paperId), requireUUID(attachmentId))
    if (attachment.kind !== 'html') throw new Error('Not an HTML attachment')
    if (translations.isRunning(paperId)) throw new Error(translator("Regions can't be edited while a translation is running."))
    // Sync must not replace the file between reading and writing it, even after editing ends.
    const work = syncActivity.beginWork(attachment.paperId)
    try {
      const path = store.attachmentPath(paperId, attachmentId)
      const $ = cheerio.load(await readFile(path, 'utf8'))
      applyHiddenRegions($, (Array.isArray(paths) ? paths : []).map(String))
      await atomicWriteFile(path, $.html())
    } finally {
      syncActivity.endWork(work)
    }
  })
  // Replacements (including sync) change the file identity even when the attachment ID survives.
  const pageInfo = new Map<string, Promise<{ pageCount: number; hasText: boolean }>>()
  handle('library:page-count', async (_event, paperId: string, attachmentId: string) => {
    const path = store.attachmentPath(requireUUID(paperId), requireUUID(attachmentId))
    const file = await stat(path, { bigint: true })
    const key = JSON.stringify([path, String(file.ino), String(file.size), String(file.mtimeNs), String(file.ctimeNs)])
    const cached = pageInfo.get(key)
    if (cached) return cached
    const request = readFile(path).then((data) => readPDFMetadata(new Uint8Array(data.buffer, data.byteOffset, data.byteLength)))
      .then(({ pageCount, hasText }) => ({ pageCount, hasText }))
    pageInfo.set(key, request)
    if (pageInfo.size > 256) pageInfo.delete(pageInfo.keys().next().value!)
    const discard = (): void => { if (pageInfo.get(key) === request) pageInfo.delete(key) }
    void request.then(({ pageCount }) => { if (!pageCount) discard() }, discard)
    return request
  })

  // Document outlines: identifiers only; extraction and model credentials stay in main.
  handle('outline:load', (_event, paperId: string, attachmentId: string, operationId: string) =>
    outlines.run({ paperId: requireUUID(paperId), attachmentId: requireUUID(attachmentId) }, requireUUID(operationId)))
  handle('outline:select', (_event, paperId: string, attachmentId: string, source: DocumentOutlineSource, operationId: string) => {
    if (!outlineSources.includes(source) || source === 'html') throw new Error('Invalid outline source')
    return outlines.run({ paperId: requireUUID(paperId), attachmentId: requireUUID(attachmentId) }, requireUUID(operationId), source)
  })
  handle('outline:organize', (_event, paperId: string, attachmentId: string, operationId: string) =>
    outlines.run({ paperId: requireUUID(paperId), attachmentId: requireUUID(attachmentId) }, requireUUID(operationId), 'organize'))
  handle('outline:cancel', (_event, operationId: string) => outlines.cancel(requireUUID(operationId)))

  // Folders
  handle('folders:create', (_event, name: string, paperId?: string) => store.createFolder(String(name ?? ''), translator('New Folder'), isUUID(paperId) ? paperId : undefined).then(() => undefined))
  handle('folders:rename', (_event, id: string, name: string) => store.renameFolder(requireUUID(id), String(name)))
  handle('folders:remove', (_event, id: string) => store.removeFolder(requireUUID(id)))
  handle('folders:move', (_event, paperId: string, folderId: string | null) => store.movePaper(requireUUID(paperId), folderId ? requireUUID(folderId) : null))
  handle('folders:set-collapsed', (_event, ids: string[]) => store.saveSettings({ collapsedFolderIds: (Array.isArray(ids) ? ids : []).filter(isUUID) }))

  // Notes
  handle('notes:create', async (_event, paperId: string, selection?: NoteSelectionContext, body?: string) => {
    const note = await store.createNote(requireUUID(paperId), selection ? {
      attachmentId: isUUID(selection.attachmentId) ? selection.attachmentId : undefined,
      quote: String(selection.quote ?? ''),
      pageIndex: Number.isInteger(selection.pageIndex) ? selection.pageIndex : undefined,
      htmlSelector: typeof selection.htmlSelector === 'string' ? selection.htmlSelector : undefined
    } : undefined, typeof body === 'string' ? body : '')
    recordLearning(learning.record([noteEvent(note)].flatMap((event) => event ?? [])))
    return note
  })
  handle('notes:update', async (_event, id: string, body: string) => {
    const update = store.updateNote(requireUUID(id), String(body))
    const note = store.database.notes.find((item) => item.id === id)
    const event = note && noteEvent(note)
    await update
    if (event) recordLearning(learning.record([event]))
  })
  handle('notes:remove', (_event, id: string) => store.removeNote(requireUUID(id)))

  // Settings
  handle('settings:save', (_event, patch: Partial<AppSettings>) => store.saveSettings(sanitizeSettings(patch)))
  handle('settings:save-provider', async (_event, input: ProviderProfile, apiKey?: string) => {
    const name = String(input.name ?? '').trim()
    if (!name) throw new Error(translator('Provider name cannot be empty.'))
    try {
      new URL(String(input.baseURL))
    } catch {
      throw new Error(translator('The provider Base URL is invalid: %@', String(input.baseURL)))
    }
    const provider = await store.saveProvider({
      id: isUUID(input.id) ? input.id : undefined,
      name,
      baseURL: String(input.baseURL).trim(),
      apiStyle: (['chat-completions', 'responses', 'anthropic-messages'] as const).includes(input.apiStyle) ? input.apiStyle : 'chat-completions',
      testModel: String(input.testModel ?? '').trim(),
      isEnabled: Boolean(input.isEnabled)
    })
    if (apiKey?.trim()) await secrets.setKey(provider.id, apiKey.trim())
    broadcast('library:changed')
    return provider
  })
  handle('settings:delete-provider', async (_event, id: string) => {
    await store.deleteProvider(requireUUID(id))
    await secrets.removeKey(id)
  })
  handle('settings:test-provider', async (_event, input: ProviderProfile, apiKey?: string, webSearch?: boolean) => {
    const key = apiKey?.trim() || (isUUID(input.id) ? await secrets.key(input.id) : undefined)
    if (!key) return { ok: false, message: translator('Enter an API key first.') }
    return testCompletion(String(input.baseURL), input.apiStyle, key, { modelName: String(input.testModel || '') }, Boolean(webSearch))
  })
  handle('settings:save-model', async (_event, input: ModelProfile) => {
    if (!isUUID(input.providerId) || !store.database.providers.some((provider) => provider.id === input.providerId)) throw new Error(translator('Select a provider for the model.'))
    const name = String(input.name ?? '').trim()
    if (!name) throw new Error(translator('Model profile name cannot be empty.'))
    const model = await store.saveModel({
      id: isUUID(input.id) ? input.id : undefined,
      providerId: input.providerId,
      name,
      modelName: String(input.modelName ?? '').trim() || name,
      temperature: finiteOrUndefined(input.temperature),
      topP: finiteOrUndefined(input.topP),
      maxTokens: finiteOrUndefined(input.maxTokens),
      thinkingMode: input.thinkingMode === 'enabled' || input.thinkingMode === 'disabled' ? input.thinkingMode : undefined,
      reasoningEffort: (['low', 'high', 'max'] as const).includes(input.reasoningEffort!) ? input.reasoningEffort : undefined,
      acceptsImages: typeof input.acceptsImages === 'boolean' ? input.acceptsImages : undefined,
      isEnabled: Boolean(input.isEnabled)
    })
    return model
  })
  handle('settings:delete-model', (_event, id: string) => store.deleteModel(requireUUID(id)))
  handle('settings:test-model', async (_event, input: ModelProfile) => {
    if (!isUUID(input.providerId)) return { ok: false, message: translator('Select a provider for the model.') }
    const provider = store.storedProvider(input.providerId)
    const key = await secrets.key(provider.id)
    if (!key) return { ok: false, message: translator('No API key is saved for provider “%@”.', provider.name) }
    const result = await testCompletion(provider.baseURL, provider.apiStyle, key, input)
    if (result.ok && isUUID(input.id)) await store.markModelTested(input.id)
    return result
  })
  handle('settings:detect-image-input', async (_event, input: ModelProfile): Promise<ImageInputDetection> => {
    if (!isUUID(input.providerId) || !store.database.providers.some((provider) => provider.id === input.providerId)) {
      return { result: 'error', message: translator('Select a provider for the model.') }
    }
    const provider = store.storedProvider(input.providerId)
    const key = await secrets.key(provider.id)
    if (!key) return { result: 'error', message: translator('No API key is saved for provider “%@”.', provider.name) }
    const modelName = String(input.modelName ?? '').trim() || String(input.name ?? '').trim()
    if (!modelName) return { result: 'error', message: translator('Model name cannot be empty.') }
    let probe: ImageInputProbeResult
    try {
      probe = await detectImageInput(routeFor(provider, {
        id: isUUID(input.id) ? input.id : '',
        modelName,
        temperature: finiteOrUndefined(input.temperature),
        topP: finiteOrUndefined(input.topP),
        maxTokens: finiteOrUndefined(input.maxTokens),
        thinkingMode: input.thinkingMode === 'enabled' || input.thinkingMode === 'disabled' ? input.thinkingMode : undefined,
        reasoningEffort: (['low', 'high', 'max'] as const).includes(input.reasoningEffort!) ? input.reasoningEffort : undefined
      }, key), AbortSignal.timeout(180_000))
    } catch (error) {
      return { result: 'error', message: error instanceof Error ? error.message : String(error) }
    }
    // Like native Detect: a saved model keeps the result right away, a new one when saved.
    const saved = isUUID(input.id) && store.database.models.some((model) => model.id === input.id)
    if (saved) await store.setModelAcceptsImages(input.id, probe.result === 'accepts-images')
    return { ...probe, saved }
  })
  handle('settings:quick-setup', async (_event, providerId: string, apiKey: string) => {
    const descriptor = builtInProviders.find((provider) => provider.id === providerId)
    if (!descriptor) return { ok: false, message: translator('The selected translation provider could not be found.') }
    const key = String(apiKey ?? '').trim()
    if (!key) return { ok: false, message: translator('Enter an API key first.') }
    const result = await testCompletion(descriptor.baseURL, descriptor.apiStyle, key, { modelName: descriptor.model.modelName, thinkingMode: descriptor.model.thinkingMode })
    if (!result.ok) return result
    if (!store.database.providers.some((provider) => provider.id === descriptor.id)) {
      await store.saveProvider({ id: descriptor.id, name: descriptor.name, baseURL: descriptor.baseURL, apiStyle: descriptor.apiStyle, testModel: descriptor.testModel, isEnabled: true })
    }
    if (!store.database.models.some((model) => model.id === descriptor.model.id)) {
      await store.saveModel({ id: descriptor.model.id, providerId: descriptor.id, name: descriptor.model.name, modelName: descriptor.model.modelName, thinkingMode: descriptor.model.thinkingMode, isEnabled: true })
    }
    await secrets.setKey(descriptor.id, key)
    await store.saveSettings({ htmlModelId: descriptor.model.id, pdfModelId: descriptor.model.id })
    return result
  })
  handle('settings:choose-directory', async (event, purpose: 'digest' | 'latex') => {
    const result = await dialog.showOpenDialog(windowFor(event.sender)!, {
      properties: ['openDirectory', 'createDirectory'],
      buttonLabel: translator('Choose'),
      message: purpose === 'digest' ? translator('Choose a folder for Markdown digest exports.') : undefined
    })
    const path = result.filePaths[0]
    if (!path) return null
    await store.saveSettings(purpose === 'digest' ? { digestExportDirectory: path } : { latexToolchainDirectory: path })
    return path
  })
  handle('settings:latex-status', () => latexStatus())
  handle('settings:open', (_event, tab?: string, modelId?: string) => openSettingsWindow(typeof tab === 'string' ? tab : undefined, isUUID(modelId) ? modelId : undefined))
  handle('about:open', () => openAboutWindow())

  // Translation
  handle('translation:html', (_event, paperId: string) => {
    if (translations.isRunning(requireUUID(paperId))) throw new Error(translator('Translation in Progress'))
    void translations.translateHTML(paperId)
  })
  handle('translation:latex', async (_event, paperId: string) => {
    const id = requireUUID(paperId)
    if (translations.isRunning(id)) throw new Error(translator('Translation in Progress'))
    if (!store.database.settings.latexTranslationEnabled) throw new Error(translator('Turn on arXiv LaTeX translation in Settings > LaTeX first.'))
    const status = await latexStatus()
    if (!status.latexmkPath) throw new Error(translator('PDF compilation requires a TeX distribution that includes latexmk.'))
    void translations.translateLatex(id, status.latexmkPath)
  })
  handle('translation:scan', async (_event, paperId: string, lastPage?: number) => {
    const id = requireUUID(paperId)
    if (translations.isRunning(id)) throw new Error(translator('Translation in Progress'))
    const status = await latexStatus()
    if (!status.xelatexPath) {
      throw new Error(isMac
        ? translator('Scanned PDF translation needs XeLaTeX. Install MacTeX, or choose its folder in Settings > LaTeX.')
        : translator('Scanned PDF translation needs XeLaTeX. Install TeX Live or MiKTeX, or choose its folder in Settings > LaTeX.'))
    }
    const last = Number.isInteger(lastPage) && lastPage! > 0 ? lastPage : undefined
    void translations.translateScannedPDF(id, status.xelatexPath, last)
  })
  handle('translation:babeldoc', (_event, paperId: string, pageRange?: string) => {
    const id = requireUUID(paperId)
    if (translations.isRunning(id)) throw new Error(translator('Translation in Progress'))
    void translations.translateBabeldocPDF(id, typeof pageRange === 'string' ? pageRange : undefined)
  })
  handle('translation:cancel', (_event, paperId: string) => translations.cancel(requireUUID(paperId)))
  handle('translation:abstract', (_event, paperId: string) => translations.translateAbstract(requireUUID(paperId)))
  handle('translation:abstract-content', (_event, paperId: string, operationId: string) => summaries.content(requireUUID(paperId), requireUUID(operationId)))
  handle('translation:cancel-abstract-content', (_event, operationId: string) => summaries.cancel(requireUUID(operationId)))
  handle('translation:reveal-log', (_event, path: string) => {
    const resolved = resolve(String(path))
    if (!resolved.startsWith(resolve(store.libraryRoot) + sep)) throw new Error('Invalid log path')
    shell.showItemInFolder(resolved)
  })
  handle('translation:reveal-latex-source', (_event, paperId: string) => {
    const path = latestLatexSourcePath(store, requireUUID(paperId))
    if (path) shell.showItemInFolder(path)
  })

  // Learning events and matching stay in the main process.
  handle('learning:echoes', (_event, query: LearningQuery) => {
    if ('paperId' in query) {
      const paperId = requireUUID(query.paperId), attachmentId = requireUUID(query.attachmentId)
      store.attachment(paperId, attachmentId)
      const blocks = Array.isArray(query.blocks) ? query.blocks.slice(0, 80).flatMap((block) =>
        typeof block?.id === 'string' && typeof block.text === 'string' ? [{ id: block.id.slice(0, 1_000), text: block.text.slice(0, 4_000) }] : []) : []
      let remaining = 4_000
      const bounded = blocks.flatMap((block) => {
        const text = block.text.slice(0, remaining)
        remaining -= text.length
        return text ? [{ id: block.id, text }] : []
      })
      const pageIndices = Array.isArray(query.pageIndices) ? query.pageIndices.slice(0, 20).filter((page) => Number.isSafeInteger(page) && page >= 0) : []
      return learning.echoes({ paperId, attachmentId, pageIndices, blocks: bounded })
    }
    const fullText = typeof query.fullText === 'string' ? query.fullText.slice(0, 2_000_000) : ''
    return learning.echoes({ writingId: requireUUID(query.writingId), paragraph: String(query.paragraph).slice(0, 4_000), fullText })
  })
  handle('learning:recall', (_event, quote: string) => learning.recall(String(quote).slice(0, 241)))
  handle('learning:rename-concept', (_event, conceptId: string, name: string) => learning.renameConcept(String(conceptId).slice(0, 400), String(name).trim().slice(0, 200)))
  handle('learning:collect', (_event, paperId: string) => {
    const id = requireUUID(paperId)
    if (store.database.papers.some((paper) => paper.id === id)) recordLearning(learning.collect(id))
  })
  handle('learning:open-questions', (_event, paperId: string) => learning.openQuestions(requireUUID(paperId)))
  handle('learning:latest-open-question', (_event, paperIds: string[]) =>
    learning.latestOpenQuestion(Array.isArray(paperIds) ? paperIds.filter(isUUID).slice(0, 10) : []))
  handle('learning:dismiss', (_event, context: { paperId: string } | { writingId: string }, paperId: string, id: string) => {
    const key = 'paperId' in context ? `paper/${requireUUID(context.paperId).toUpperCase()}` : `writing/${requireUUID(context.writingId).toUpperCase()}`
    return learning.dismiss(key, requireUUID(paperId), String(id).slice(0, 500))
  })
  handle('learning:forget', (_event, paperId: string, id: string) => learning.forget(requireUUID(paperId), String(id).slice(0, 500)))
  handle('learning:set-resolved', (_event, paperId: string, itemId: string, resolved: boolean) =>
    learning.setResolved(requireUUID(paperId), String(itemId).slice(0, 200), resolved === true))

  // Research agent
  handle('agent:state', () => agent.state())
  handle('agent:launch', (_event, request: unknown) => agent.launch(sanitizeAgentLaunch(request)))
  handle('agent:send', (_event, prompt: string) => agent.send(typeof prompt === 'string' ? prompt.slice(0, 8000) : ''))
  handle('agent:cancel', () => agent.cancel())
  handle('agent:select', (_event, id: string) => agent.select(requireUUID(id)))
  handle('agent:new', () => agent.newThread())
  handle('agent:rename', (_event, id: string, title: string) => agent.rename(requireUUID(id), String(title ?? '').slice(0, 200)))
  handle('agent:remove', (_event, id: string) => agent.remove(requireUUID(id)))
  handle('agent:clear-seed', () => agent.clearPendingSeed())
  handle('agent:collect', (_event, selection: unknown) => {
    const sanitized = sanitizeAgentSelection(selection)
    if (sanitized) agent.collect(sanitized)
  })
  handle('agent:remove-collected', (_event, id: string) => agent.removeCollected(requireUUID(id)))
  handle('agent:follow-up', (_event, excerpt: string) => agent.followUp(typeof excerpt === 'string' ? excerpt.slice(0, 8000) : ''))
  handle('agent:clear-follow-up', () => agent.clearFollowUp())
  handle('agent:clear-launch-context', () => agent.clearLaunchContext())
  handle('agent:focus', () => agent.focusComposer())
  handle('agent:open-window', () => openAgentWindow())
  handle('agent:close-window', () => windows.agent?.close())

  // Artifacts
  handle('practice:state', () => practice.state())
  handle('practice:subscribe', (event, listening: boolean) => {
    if (listening === true) practiceSubscribers.add(event.sender.id)
    else practiceSubscribers.delete(event.sender.id)
  })
  handle('practice:follow', (_event, book: unknown) => practice.follow(sanitizeBook(book)))
  handle('practice:open', (_event, paperId: string, title: string) => practice.open(requirePracticeUUID(paperId), String(title ?? '').slice(0, 1000)))
  handle('practice:select', (_event, selection: unknown) => practice.select(sanitizeSelection(selection)))
  handle('practice:dismiss-error', () => practice.dismissError())
  handle('practice:add-cell', (_event, kind: unknown, source: unknown, afterId: unknown) => {
    practice.addCell(sanitizeCellKind(kind), sanitizeSource(source), afterId === undefined || afterId === null ? undefined : requireCellId(afterId))
  })
  handle('practice:update-source', (_event, cellId: unknown, source: unknown) => practice.updateSource(requireCellId(cellId), sanitizeSource(source)))
  handle('practice:delete-cell', (_event, cellId: unknown) => practice.deleteCell(requireCellId(cellId)))
  handle('practice:move-cell', (_event, cellId: unknown, offset: unknown) => practice.moveCell(requireCellId(cellId), offset === -1 ? -1 : 1))
  handle('practice:set-kind', (_event, cellId: unknown, kind: unknown) => practice.setKind(requireCellId(cellId), sanitizeCellKind(kind)))
  handle('practice:clear-outputs', () => practice.clearOutputs())
  handle('practice:remove-all-cells', async (event) => {
    const count = practice.notebook()?.cells.length ?? 0
    if (!count) return
    const choice = await dialog.showMessageBox(windowFor(event.sender)!, {
      type: 'warning',
      message: translator('Remove all cells from this Artifacts notebook?'),
      detail: translator('The notebook file is moved to the Trash. Variables in the running kernel are kept.'),
      buttons: [translator('Remove All'), translator('Cancel')],
      defaultId: 1,
      cancelId: 1
    })
    if (choice.response === 0) await practice.removeAllCells()
  })
  handle('practice:run', (_event, cellId: unknown) => practice.run(requireCellId(cellId)))
  handle('practice:run-all', () => practice.runAll())
  handle('practice:run-through', (_event, cellId: unknown) => practice.runThrough(requireCellId(cellId)))
  handle('practice:interrupt', () => practice.interrupt())
  handle('practice:restart-kernel', () => practice.restartKernel())
  handle('practice:disconnect', () => practice.disconnect())
  handle('practice:release-colab', () => practice.releaseColabRuntime())
  handle('practice:propose-fix', (_event, cellId: unknown) => practice.proposeFix(requireCellId(cellId)))
  handle('practice:accept-proposal', (_event, cellId: unknown, run: unknown) => practice.acceptProposal(requireCellId(cellId), run === true))
  handle('practice:discard-proposal', (_event, cellId: unknown) => practice.discardProposal(requireCellId(cellId)))
  handle('practice:use-solution', (_event, cellId: unknown) => practice.useSolution(requireCellId(cellId)))
  handle('practice:cancel-generation', (_event, cellId: unknown) => practice.cancelGeneration(requireCellId(cellId)))
  handle('practice:generate', async (_event, seed: unknown) => {
    const sanitized = sanitizeSeed(seed)
    if (!sanitized || !store.database.papers.some((paper) => paper.id === sanitized.paperId)) return
    await practice.generateFromSeed(sanitized)
  })
  handle('practice:generate-instruction', (_event, text: unknown, includesScreen: unknown) => practice.generateInstruction(typeof text === 'string' ? text.slice(0, 8000) : '', includesScreen === true))
  handle('practice:revise', (_event, artifactId: unknown, text: unknown, includesScreen: unknown) => practice.revise(requirePracticeUUID(artifactId), typeof text === 'string' ? text.slice(0, 8000) : '', includesScreen === true))
  handle('practice:report-screen', (event, screen: unknown) => {
    // Only the main window's reader has a screen.
    if (event.sender === windows.main?.webContents) practice.reportScreen(sanitizeScreenReport(screen))
  })
  handle('practice:fix', (_event, artifactId: unknown) => practice.fix(requirePracticeUUID(artifactId)))
  handle('practice:cancel-pending', (_event, token: unknown) => practice.cancelPending(requirePracticeUUID(token)))
  handle('practice:cancel-build', (_event, artifactId: unknown) => practice.cancelBuild(requirePracticeUUID(artifactId)))
  handle('practice:select-version', (_event, artifactId: unknown, version: unknown) => {
    if (!Number.isInteger(version) || (version as number) < 1) throw new Error('Invalid version')
    return practice.selectVersion(requirePracticeUUID(artifactId), version as number)
  })
  handle('practice:reload', (_event, artifactId: unknown) => practice.reload(requirePracticeUUID(artifactId)))
  handle('practice:reset-state', (_event, artifactId: unknown) => practice.resetState(requirePracticeUUID(artifactId)))
  handle('practice:rename', (_event, artifactId: unknown, title: unknown) => practice.rename(requirePracticeUUID(artifactId), typeof title === 'string' ? title.slice(0, 200) : ''))
  // Like native: the folder goes to the Trash, where it can be recovered, without asking.
  handle('practice:trash', (_event, artifactId: unknown) => practice.trash(requirePracticeUUID(artifactId)))
  handle('practice:export', async (event, artifactId: unknown, theme: unknown) => {
    const id = requirePracticeUUID(artifactId)
    const html = await practice.standaloneDocument(id, sanitizeTheme(theme))
    if (html === undefined) return null
    const title = practice.interactiveArtifact(id)?.title || 'artifact'
    const result = await dialog.showSaveDialog(windowFor(event.sender)!, {
      defaultPath: `${safeFileName(title.split(/[/:\n\r]/).filter(Boolean).join('-').slice(0, 120) || 'artifact')}.html`,
      filters: [{ name: 'HTML', extensions: ['html'] }],
      buttonLabel: translator('Export')
    })
    if (!result.filePath) return null
    await writeFile(result.filePath, html, 'utf8')
    return result.filePath.split(/[\\/]/).pop()!
  })
  handle('practice:reveal', (_event, artifactId: unknown) => {
    const path = practice.documentPath(requirePracticeUUID(artifactId))
    if (path) shell.showItemInFolder(path)
  })
  handle('practice:reveal-notebook', async () => {
    const paperId = practice.currentPaperId
    if (!paperId) return
    await practice.saveNow(paperId)
    if (await exists(practice.notebookPath(paperId))) shell.showItemInFolder(practice.notebookPath(paperId))
  })
  handle('practice:source-text', (_event, artifactId: unknown) => practice.sourceText(requirePracticeUUID(artifactId)))
  handle('practice:set-draft', (_event, artifactId: unknown, text: unknown) => practice.setDraft(requirePracticeUUID(artifactId), typeof text === 'string' ? text.slice(0, 4_000_000) : ''))
  handle('practice:discard-draft', (_event, artifactId: unknown) => practice.discardDraft(requirePracticeUUID(artifactId)))
  handle('practice:save-draft', (_event, artifactId: unknown) => practice.saveDraft(requirePracticeUUID(artifactId)))
  handle('practice:page-event', (_event, artifactId: unknown, pageEvent: unknown) => {
    const sanitized = sanitizePageEvent(pageEvent)
    if (sanitized && isPracticeUUID(artifactId)) practice.pageEvent(artifactId, sanitized)
  })
  handle('practice:save-preferences', (_event, patch: unknown) => practice.savePreferences(sanitizePreferences(patch)))
  handle('practice:save-remote-token', (_event, token: unknown) => practice.saveRemoteToken(typeof token === 'string' ? token.trim().slice(0, 2000) : ''))
  handle('practice:has-remote-token', () => practice.hasRemoteToken())
  handle('practice:test-remote', () => practice.testRemote())
  handle('practice:prepare-environment', () => practice.prepareEnvironment())
  handle('practice:remove-environment', () => practice.removeEnvironment())
  handle('practice:refresh-environment', () => practice.refreshEnvironmentStatus())
  handle('practice:save-google-client', (_event, clientId: unknown, clientSecret: unknown) =>
    practice.account.saveClient(typeof clientId === 'string' ? clientId.trim().slice(0, 500) : '', typeof clientSecret === 'string' ? clientSecret.trim().slice(0, 500) : undefined))
  handle('practice:sign-in', () => practice.account.signIn())
  handle('practice:cancel-sign-in', () => practice.account.cancelSignIn())
  handle('practice:sign-out', () => practice.account.signOut())
  handle('practice:colab-info', () => practice.colabInfo())
  handle('practice:open-window', () => openArtifactsWindow())
  handle('practice:close-window', () => windows.artifacts?.close())

  // Assistant
  handle('assistant:run', (_event, request: AssistantRequest) => {
    void assistant.run({ ...request, paperId: requireUUID(request.paperId), requestId: requireUUID(request.requestId), selectionMode: request.action === 'translate' && request.selectionMode === 'bubble' ? 'bubble' : request.action === 'explain' && request.selectionMode === 'gloss' ? 'gloss' : undefined })
  })
  handle('assistant:stop', (_event, requestId: string) => assistant.stop(String(requestId)))
  handle('assistant:conversation', (_event, paperId: string, identity: string) => assistant.conversation(requireUUID(paperId), String(identity)))
  handle('assistant:save-conversation', async (_event, paperId: string, conversation: AssistantConversation) => {
    const saved = await assistant.saveConversation(requireUUID(paperId), conversation)
    if (saved) recordLearning(learning.record(conversationEvents(paperId, saved)))
  })
  handle('assistant:delete-conversation', (_event, paperId: string, identity: string) => assistant.deleteConversation(requireUUID(paperId), String(identity)))
  handle('assistant:history', (_event, paperId: string) => assistant.historyAnchors(requireUUID(paperId)))

  // Annotations
  handle('annotations:list', (_event, paperId: string, attachmentId: string) => annotations.list(requireUUID(paperId), requireUUID(attachmentId)))
  handle('annotations:save', async (_event, paperId: string, attachmentId: string, list: PdfAnnotationRecord[]) => {
    const saved = await annotations.save(requireUUID(paperId), requireUUID(attachmentId), Array.isArray(list) ? list : [])
    recordLearning(learning.record(annotationEvents(paperId, attachmentId, saved)))
  })
  handle('html-annotations:list', (_event, paperId: string, attachmentId: string) => htmlAnnotations.list(requireUUID(paperId), requireUUID(attachmentId)))
  handle('html-annotations:save', async (_event, paperId: string, attachmentId: string, list: HtmlAnnotationRecord[]) => {
    const saved = await htmlAnnotations.save(requireUUID(paperId), requireUUID(attachmentId), Array.isArray(list) ? list : [])
    recordLearning(learning.record(htmlAnnotationEvents(paperId, attachmentId, saved)))
  })
  handle('annotations:export', async (event, paperId: string, attachmentId: string) => {
    const attachment = store.attachment(requireUUID(paperId), requireUUID(attachmentId))
    const base = attachment.filename.split('/').pop()!.replace(/\.pdf$/i, '')
    const result = await dialog.showSaveDialog(windowFor(event.sender)!, {
      defaultPath: `${safeFileName(base)}-annotated.pdf`,
      filters: [{ name: 'PDF', extensions: ['pdf'] }],
      buttonLabel: translator('Export')
    })
    if (!result.filePath) return null
    return annotations.exportAnnotated(paperId, attachmentId, result.filePath)
  })

  // Writings
  handle('writings:create', async (_event, markdown?: string, open?: boolean) => {
    const metadata = await writings.create(typeof markdown === 'string' ? markdown : '')
    recordLearning(learning.record(writingEvents(metadata)))
    await store.saveSettings({ currentWritingId: metadata.id })
    if (open) {
      openWritingWindow()
      windows.writing?.webContents.send('writing:command', { type: 'focus' } satisfies WritingCommand)
    }
    return metadata
  })
  handle('writings:select', (_event, id: string) => store.saveSettings({ currentWritingId: requireUUID(id) }))
  handle('writings:load', (_event, id: string) => writings.loadMarkdown(requireUUID(id)))
  handle('writings:save', async (_event, id: string, markdown: string) => {
    const existing = (await writings.loadAll()).find((writing) => writing.id === requireUUID(id))
    if (!existing) return
    const metadata = await writings.save(id, String(markdown), existing.createdAt)
    recordLearning(learning.record(writingEvents(metadata)))
    broadcast('library:changed')
  })
  handle('writings:remove', async (_event, id: string) => {
    await writings.delete(requireUUID(id), (path) => shell.trashItem(path))
    const remaining = await writings.loadAll()
    await store.saveSettings({ currentWritingId: remaining[0]?.id })
  })
  handle('writings:reveal', (_event, id: string) => shell.showItemInFolder(writings.markdownPath(requireUUID(id))))
  handle('writings:insert-images', async (event, id: string) => {
    const result = await dialog.showOpenDialog(windowFor(event.sender)!, {
      properties: ['openFile', 'multiSelections'],
      filters: [{ name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg'] }],
      buttonLabel: translator('Insert')
    })
    const paths: string[] = []
    for (const path of result.filePaths) paths.push(await writings.importImage(requireUUID(id), path))
    return paths
  })
  handle('writings:open-window', () => openWritingWindow())
  handle('writings:close-window', () => windows.writing?.close())
  handle('writings:is-window-open', () => Boolean(windows.writing && !windows.writing.isDestroyed()))
  handle('writings:send-command', (_event, command: WritingCommand) => {
    const target = windows.writing && !windows.writing.isDestroyed() ? windows.writing : windows.main
    target?.webContents.send('writing:command', command)
    if (target === windows.writing) windows.writing?.show()
  })

  handle('writings:send-citation', (_event, request: { paperId?: string; attachmentId?: string; pageIndex?: number; htmlSelector?: string; quote?: string }) => {
    if (!windows.main) createMainWindow()
    windows.main?.webContents.send('shell:open-citation', {
      id: `${Date.now()}`,
      paperId: isUUID(request.paperId) ? request.paperId : undefined,
      attachmentId: isUUID(request.attachmentId) ? request.attachmentId : undefined,
      pageIndex: Number.isInteger(request.pageIndex) ? request.pageIndex : undefined,
      htmlSelector: typeof request.htmlSelector === 'string' ? request.htmlSelector : undefined,
      quote: typeof request.quote === 'string' ? request.quote : undefined
    })
    windows.main?.show()
  })

  // Digest and export
  handle('digest:copy', (_event, paperId: string) => {
    clipboard.writeText(digestMarkdown(requireUUID(paperId)))
  })
  handle('digest:export', async (_event, paperId: string) => {
    const directory = store.database.settings.digestExportDirectory
    if (!directory) throw new Error(translator('Choose a digest export folder in Settings first.'))
    const paper = store.paper(requireUUID(paperId))
    let target = join(directory, digestFileName(paper.title))
    for (let index = 2; await exists(target); index += 1) target = join(directory, digestFileName(paper.title).replace(/\.md$/, `-${index}.md`))
    await writeFile(target, digestMarkdown(paperId), 'utf8')
    return target.split(/[\\/]/).pop()!
  })
  handle('digest:export-html-pdf', async (event, paperId: string, displayMode: TranslationDisplayMode, fontSize: number) => exportHTMLAsPDF(event.sender, requireUUID(paperId), displayMode, Number(fontSize) || 17))

  // Shell
  handle('shell:open-external', (_event, url: string) => {
    const parsed = new URL(String(url))
    if (!['http:', 'https:', 'mailto:'].includes(parsed.protocol)) throw new Error('Unsupported URL')
    return shell.openExternal(parsed.toString())
  })
  handle('shell:copy-text', (_event, text: string) => clipboard.writeText(String(text)))
  handle('shell:popup-menu', (event, items: MenuItemSpec[], position?: { x: number; y: number }) => new Promise<string | null>((resolve) => {
    let chosen: string | null = null
    const menu = Menu.buildFromTemplate(menuTemplate(items, (id) => { chosen = id }))
    menu.popup({
      window: windowFor(event.sender),
      x: position ? Math.round(position.x) : undefined,
      y: position ? Math.round(position.y) : undefined,
      callback: () => setTimeout(() => resolve(chosen), 0)
    })
  }))
  handle('shell:message-box', async (event, spec: MessageBoxSpec) => {
    const result = await dialog.showMessageBox(windowFor(event.sender)!, {
      type: spec.type ?? 'none',
      message: String(spec.message),
      detail: spec.detail ? String(spec.detail) : undefined,
      buttons: (spec.buttons ?? []).map(String),
      defaultId: spec.defaultId,
      cancelId: spec.cancelId,
      noLink: true
    })
    return result.response
  })
  ipcMain.on('shell:set-title', (event, title: string) => {
    const window = windowFor(event.sender)
    if (window) window.setTitle(String(title).slice(0, 200))
  })

  // Sync
  handle('sync:status', () => sync.status)
  handle('sync:import-credential', (event) => importSyncCredential(windowFor(event.sender)!))
  handle('sync:remove-credential', (event) => removeSyncCredential(windowFor(event.sender)!))
  handle('sync:now', () => sync.syncNow())
  handle('sync:set-automatic', (_event, value: boolean) => sync.setAutomatic(Boolean(value)))
  handle('sync:resolve', (_event, conflictId: string, choice: SyncConflictChoice) => {
    if (!['thisDevice', 'server', 'keepBoth'].includes(choice)) throw new Error('Invalid choice')
    return sync.resolve(String(conflictId), choice)
  })
  handle('sync:review-history', () => sync.reviewChangedHistory())
  handle('sync:reveal-unavailable', (_event, attachmentId: string) => {
    const path = sync.unavailablePath(requireUUID(attachmentId))
    if (path) shell.showItemInFolder(path)
  })
  ipcMain.on('sync:writing-dirty', (event, writingId: string, dirty: boolean) => {
    if (!windowFor(event.sender) || !isUUID(writingId)) return
    const id = event.sender.id
    if (!dirtyWritings.has(id)) {
      dirtyWritings.set(id, new Set())
      event.sender.once('destroyed', () => dirtyWritings.delete(id))
    }
    if (dirty) dirtyWritings.get(id)!.add(writingId.toLowerCase())
    else dirtyWritings.get(id)!.delete(writingId.toLowerCase())
  })
  ipcMain.on('sync:reader-activity', (event, editorId: string, paperId: string | null, busy: boolean) => {
    if (!windowFor(event.sender) || !isUUID(editorId) || (paperId !== null && !isUUID(paperId))) return
    syncActivity.setReader(syncActivityOwner(event.sender, editorId), paperId ? { paperId: paperId.toLowerCase(), busy: busy === true } : undefined)
  })
  ipcMain.on('sync:note-editing', (event, editorId: string, noteId: string | null, paperId: string | null) => {
    if (!windowFor(event.sender) || !isUUID(editorId) || (noteId !== null && !(isUUID(noteId) && isUUID(paperId)))) return
    syncActivity.setNoteEditor(syncActivityOwner(event.sender, editorId), noteId ? { noteId: noteId.toLowerCase(), paperId: paperId!.toLowerCase() } : undefined)
  })
}

/** The activity key of an editor in a window; a closed window's editors are forgotten. */
function syncActivityOwner(sender: WebContents, editorId: string): string {
  const id = sender.id
  if (!syncActivitySenders.has(id)) {
    syncActivitySenders.add(id)
    sender.once('destroyed', () => {
      syncActivitySenders.delete(id)
      syncActivity.removeOwners(`${id}:`)
    })
  }
  return `${id}:${editorId.toLowerCase()}`
}

/**
 * The credential file stays in the main process. Freddie ships without a server, so the
 * address it names is confirmed before any part of the library is uploaded to it.
 */
async function importSyncCredential(owner: Window): Promise<void> {
  const result = await dialog.showOpenDialog(owner, { properties: ['openFile'], filters: [{ name: 'JSON', extensions: ['json'] }] })
  const path = result.filePaths[0]
  if (!path) return
  let json: string
  let server: { server: string; isNew: boolean }
  try {
    const { size } = await stat(path)
    if (size > 64 * 1024) throw new Error(translator('The device credential is not valid.'))
    json = await readFile(path, 'utf8')
    server = sync.credentialServer(json)
  } catch (error) {
    await dialog.showMessageBox(owner, { type: 'warning', message: translator('Unable to connect sync: %@', error instanceof Error ? translator(error.message) : String(error)), noLink: true })
    return
  }
  if (server.isNew) {
    const { response } = await dialog.showMessageBox(owner, {
      type: 'warning',
      message: sync.status.configuration ? translator('Connect to a Different Server?') : translator('Connect to This Server?'),
      detail: translator('This server will receive a copy of your paper library: %@', server.server),
      buttons: [translator('Connect and Sync'), translator('Cancel')],
      defaultId: 1,
      cancelId: 1,
      noLink: true
    })
    if (response !== 0) return
  }
  if (await sync.connect(json)) await sync.syncNow()
}

/** Confirmed here, like importing, so the renderer cannot disconnect sync on its own. */
async function removeSyncCredential(owner: Window): Promise<void> {
  if (!sync.status.configuration) return
  const { response } = await dialog.showMessageBox(owner, {
    type: 'warning',
    message: translator('Remove Device Credential?'),
    detail: translator('This device stops syncing and its credential is deleted. Papers on this device and on the server are kept. To sync again, import a device credential.'),
    buttons: [translator('Remove Credential'), translator('Cancel')],
    defaultId: 1,
    cancelId: 1,
    noLink: true
  })
  if (response === 0) await sync.removeCredential()
}

function finiteOrUndefined(value: unknown): number | undefined {
  const number = typeof value === 'number' ? value : value === '' || value === null || value === undefined ? NaN : Number(value)
  return Number.isFinite(number) ? number : undefined
}

function sanitizeSettings(patch: Partial<AppSettings>): Partial<AppSettings> {
  const result: Partial<AppSettings> = {}
  const assign = <K extends keyof AppSettings>(key: K, valid: (value: unknown) => boolean): void => {
    if (key in patch && valid(patch[key])) result[key] = patch[key] as AppSettings[K]
  }
  const isBoolean = (value: unknown): boolean => typeof value === 'boolean'
  const isString = (value: unknown): boolean => typeof value === 'string'
  const optionalUUID = (value: unknown): boolean => value === undefined || value === null || isUUID(value)
  const integerIn = (min: number, max: number) => (value: unknown): boolean => Number.isInteger(value) && (value as number) >= min && (value as number) <= max
  assign('appLanguage', (value) => ['system', 'en', 'zh-Hans'].includes(value as string))
  assign('openAtLaunch', (value) => value === 'home' || value === 'lastOpenedPaper')
  assign('targetLanguage', (value) => ['EN', 'zh-CN'].includes(value as string))
  assign('htmlTranslationConcurrency', integerIn(1, 16))
  assign('pdfTranslationBatchSize', integerIn(1, 50))
  assign('babelDocPageRange', isString)
  assign('babelDocRenderingMode', (value) => value === 'source-preserving' || value === 'rebuild')
  assign('babelDocQPS', (value) => typeof value === 'number' && Number.isFinite(value) && value >= 0.1 && value <= 20)
  assign('babelDocThinkingMode', (value) => value === 'enabled' || value === 'disabled')
  assign('babelDocSemanticHintsEnabled', isBoolean)
  assign('babelDocTranslatesFigureText', isBoolean)
  assign('translationGlossary', isString)
  assign('htmlFontSize', integerIn(13, 28))
  assign('readerAppearance', (value) => value === 'default' || value === 'paper')
  assign('showPDFZoomControls', isBoolean)
  assign('pdfHandToolEnabled', isBoolean)
  assign('latexTranslationEnabled', isBoolean)
  // scannedPageModelId is read only for old settings (it marks that model as accepting images).
  for (const key of ['htmlModelId', 'pdfModelId', 'assistantModelId', 'learningModelId', 'agentModelId', 'lastOpenedPaperId', 'currentWritingId'] as const) assign(key, optionalUUID)
  assign('agentWebSearch', isBoolean)
  assign('learningAutoOrganize', isBoolean)
  assign('assistantWebSearch', isBoolean)
  assign('selectionAutoAction', (value) => value === 'off' || value === 'translate' || value === 'gloss')
  assign('inspectorCollapsed', isBoolean)
  assign('inspectorMode', (value) => value === 'paper' || value === 'learning' || value === 'writing' || value === 'agent' || value === 'practice')
  assign('digestTemplate', isString)
  assign('digestExportDirectory', (value) => value === undefined || value === null)
  assign('latexToolchainDirectory', (value) => value === undefined || value === null)
  assign('quickSetupHidden', isBoolean)
  assign('translationSetupNoticeHandled', isBoolean)
  assign('scannedTranscriptionPaperIds', (value) => Array.isArray(value) && value.every(isUUID))
  assign('scannedPDFTranslationConfirmed', isBoolean)
  for (const key of Object.keys(result) as Array<keyof AppSettings>) if (result[key] === null) result[key] = undefined as never
  return result
}

function menuTemplate(items: MenuItemSpec[], choose: (id: string) => void): MenuItemConstructorOptions[] {
  return items.map((item): MenuItemConstructorOptions => {
    if (item.type === 'separator') return { type: 'separator' }
    if (item.type === 'header') return { label: item.label, enabled: false }
    return {
      label: item.label,
      type: item.type === 'checkbox' || item.type === 'radio' ? item.type : 'normal',
      checked: item.checked,
      enabled: item.enabled !== false,
      accelerator: item.accelerator,
      registerAccelerator: false,
      submenu: item.submenu ? menuTemplate(item.submenu, choose) : undefined,
      click: item.id && !item.submenu ? () => choose(item.id!) : undefined
    }
  })
}

function digestMarkdown(paperId: string): string {
  const paper = store.paper(paperId)
  const content = makeDigestContent(paper, store.notes(paperId), translator)
  if (!content) throw new Error(translator('This paper does not have enough metadata to create a digest.'))
  const locale = currentLanguage === 'zh-Hans' ? 'zh-CN' : 'en-US'
  return makeDigestMarkdown(content, translator, locale, store.database.settings.digestTemplate)
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}

async function exportHTMLAsPDF(sender: WebContents, paperId: string, displayMode: TranslationDisplayMode, fontSize: number): Promise<string | null> {
  const paper = store.paper(paperId)
  const html = firstAttachment(store.attachments(paperId), 'html')
  if (!html) throw new Error(translator('No HTML attachment is available for this paper.'))
  const title = paper.title.split(/[/:\n\r]/).filter(Boolean).join('-').slice(0, 120) || 'paper'
  const result = await dialog.showSaveDialog(windowFor(sender)!, {
    defaultPath: `${safeFileName(title)}.pdf`,
    filters: [{ name: 'PDF', extensions: ['pdf'] }],
    buttonLabel: translator('Export'),
    message: translator('Export the HTML using the current original, bilingual, or translated display mode.')
  })
  if (!result.filePath) return null
  const source = await readFile(store.attachmentPath(paperId, html.id), 'utf8')
  const mode = ['original', 'bilingual', 'translated'].includes(displayMode) ? displayMode : 'bilingual'
  const extraCSS = `<style>${translationDisplayCSS}${readableProseLayoutCSS}${readableProseColorCSS}:root{--rp-reader-font-size:${fontSize}px}body.rp-readability-body .rp-readability-content{font-size:${fontSize}px!important}body{-webkit-print-color-adjust:exact}</style>`
  // Resources/… links resolve against the paper folder, not the temporary file's folder.
  const prepared = source.replace(/<html([^>]*)>/i, `<html$1 data-rp-display-mode="${mode}">`).replace(/<head([^>]*)>/i, `<head$1><base href="freddie://paper/${paperId}/">`).replace(/<\/head>/i, `${extraCSS}</head>`)
  const temporary = store.resolvePaperPath(paperId, `Resources/.export-${Date.now()}.html`)
  await atomicWriteFile(temporary, prepared)
  const window = new BrowserWindow({ show: false, webPreferences: { sandbox: true, javascript: false, contextIsolation: true } })
  try {
    await window.loadURL(`freddie://paper/${paperId}/Resources/${temporary.split(/[\\/]/).pop()}`)
    const pdf = await window.webContents.printToPDF({ printBackground: true, pageSize: 'A4', margins: { top: 0.6, bottom: 0.6, left: 0.6, right: 0.6 } })
    await atomicWriteFile(result.filePath, pdf)
    return result.filePath.split(/[\\/]/).pop()!
  } finally {
    window.destroy()
    await rm(temporary, { force: true })
  }
}

async function latexStatus() {
  const manual = store.database.settings.latexToolchainDirectory
  const texLiveYears = [2026, 2025, 2024]
  const common = isMac
    ? ['/Library/TeX/texbin', '/opt/homebrew/bin', '/usr/local/bin', '/usr/texbin']
    : isWindows
      ? [
          ...texLiveYears.map((year) => `C:\\texlive\\${year}\\bin\\windows`),
          'C:\\Program Files\\MiKTeX\\miktex\\bin\\x64',
          ...(process.env.LOCALAPPDATA ? [join(process.env.LOCALAPPDATA, 'Programs', 'MiKTeX', 'miktex', 'bin', 'x64')] : [])
        ]
      : ['/usr/bin', '/usr/local/bin', ...texLiveYears.map((year) => `/usr/local/texlive/${year}/bin/x86_64-linux`)]
  const pathDirectories = (process.env.PATH ?? process.env.Path ?? '').split(delimiter).filter(Boolean)
  const status = await detectLatexToolchainStatus({
    manualDirectory: manual,
    searchDirectories: [...pathDirectories, ...common]
  })
  return {
    ...status,
    detail: status.latexmkPath ? undefined : manual ? translator('The selected folder does not contain latexmk.') : undefined
  }
}

// MARK: Native library import

const nativeImportStepLabels: Record<NativeImportStage, string> = {
  reading: 'Reading library data…',
  folders: 'Importing folders…',
  papers: 'Copying papers…',
  notes: 'Importing notes…',
  organizing: 'Organizing library…',
  translations: 'Importing translations…',
  writings: 'Copying writings…',
  finalizing: 'Finalizing import'
}

function nativeImportProgress(update: NativeImportUpdate): ImportProgress {
  return {
    operationId: 'native-library',
    stepLabel: translator(nativeImportStepLabels[update.stage]),
    fraction: update.fraction,
    title: update.item ?? translator('Freddie for macOS library'),
    detail: update.current !== undefined && update.total !== undefined && update.total > 0
      ? translator('%lld of %lld', update.current, update.total)
      : undefined
  }
}

function emitNativeImportEvent(event: NativeLibraryImportEvent): void {
  broadcast('native-import:event', event)
}

async function runNativeImport(confirm: boolean): Promise<void> {
  if (nativeImportRunning) return
  const owner = windows.main
  if (confirm && owner) {
    const { response } = await dialog.showMessageBox(owner, {
      type: 'question',
      message: translator('Import Library from Freddie for macOS?'),
      detail: translator('Papers, notes, folders, translations, reading positions and writings are copied from the native app. Papers already in this library are skipped, and the native library is not changed. API keys are not copied.'),
      buttons: [translator('Import'), translator('Cancel')],
      defaultId: 0,
      cancelId: 1
    })
    if (response !== 0) return
  }
  nativeImportRunning = true
  const initialProgress = nativeImportProgress({ stage: 'reading', fraction: 0, current: 0, total: 8 })
  emitNativeImportEvent({ type: 'started', progress: initialProgress })
  if (owner && !owner.isDestroyed()) owner.setProgressBar(0)
  try {
    const result = await store.batch(() => importNativeLibrary(store, store.writingsRoot, (update) => {
      const progress = nativeImportProgress(update)
      emitNativeImportEvent({ type: 'progress', progress })
      if (owner && !owner.isDestroyed()) owner.setProgressBar(progress.fraction)
    }))
    recordLearning(learning.syncSources())
    await refreshTranslatedIds()
    const progress = nativeImportProgress({ stage: 'finalizing', fraction: 1 })
    emitNativeImportEvent({ type: 'finished', progress, result })
  } catch (error) {
    const message = errorMessage(error)
    emitNativeImportEvent({ type: 'failed', message })
    if (!confirm || !owner || owner.isDestroyed()) dialog.showErrorBox(translator('Unable to Import Library'), message)
  } finally {
    nativeImportRunning = false
    if (owner && !owner.isDestroyed()) owner.setProgressBar(-1)
  }
}

// MARK: Menu

function sendMenu(action: MenuAction): void {
  const focused = BrowserWindow.getFocusedWindow()
  if (action === 'settings') return openSettingsWindow()
  if (action === 'about') return openAboutWindow()
  // The main window chooses between the Inspector tab and the agent window; without one, the window opens.
  if (action === 'open-agent' && (focused === windows.agent || !windows.main || windows.main.isDestroyed())) return openAgentWindow()
  const target = focused && focused === windows.writing && action === 'new-writing' ? windows.writing : windows.main
  if (!target || target.isDestroyed()) {
    createMainWindow()
    return
  }
  target.webContents.send('menu:action', action)
}

function createMenu(): void {
  const t = translator
  const template: MenuItemConstructorOptions[] = [
    ...(isMac ? [{
      label: 'Freddie',
      submenu: [
        { label: t('About Freddie'), click: () => sendMenu('about') },
        { type: 'separator' as const },
        { label: `${t('Settings')}…`, accelerator: 'Command+,', click: () => sendMenu('settings') },
        { type: 'separator' as const },
        { role: 'services' as const },
        { type: 'separator' as const },
        { role: 'hide' as const },
        { role: 'hideOthers' as const },
        { role: 'unhide' as const },
        { type: 'separator' as const },
        { role: 'quit' as const }
      ]
    }] : []),
    {
      label: t('File'),
      submenu: [
        { label: t('Add Paper'), accelerator: 'CmdOrCtrl+O', click: () => sendMenu('add-paper') },
        { label: t('New Folder…'), accelerator: 'CmdOrCtrl+Shift+N', click: () => sendMenu('new-folder') },
        { label: t('New Writing'), accelerator: 'CmdOrCtrl+Alt+N', click: () => sendMenu('new-writing') },
        ...(hasNativeLibrary ? [{ type: 'separator' as const }, { label: t('Import Library from Freddie for macOS…'), click: () => void runNativeImport(true) }] : []),
        { type: 'separator' },
        ...(!isMac ? [{ label: `${t('Settings')}…`, accelerator: 'Ctrl+,', click: () => sendMenu('settings') }, { type: 'separator' as const }] : []),
        isMac ? { role: 'close' } : { role: 'quit' }
      ]
    },
    {
      label: t('Edit'),
      submenu: [
        { role: 'undo' },
        { role: 'redo' },
        { type: 'separator' },
        { role: 'cut' },
        { role: 'copy' },
        { role: 'paste' },
        { role: 'selectAll' },
        { type: 'separator' },
        { label: t('Quote in Writing'), accelerator: 'CmdOrCtrl+Shift+E', click: () => sendMenu('quote-in-writing') },
        { label: t('Find'), accelerator: 'CmdOrCtrl+F', click: () => sendMenu('find') }
      ]
    },
    {
      label: t('View'),
      submenu: [
        { label: t('Go to Home'), accelerator: 'CmdOrCtrl+Shift+H', click: () => sendMenu('go-home') },
        { type: 'separator' },
        { label: t('Focus Reading'), accelerator: 'CmdOrCtrl+Shift+F', click: () => sendMenu('toggle-focus') },
        { label: t('Show Inspector'), accelerator: 'CmdOrCtrl+Alt+I', click: () => sendMenu('toggle-inspector') },
        { label: t('Show Sidebar'), accelerator: 'CmdOrCtrl+Alt+S', click: () => sendMenu('toggle-sidebar') },
        { label: t('Open Research Agent'), accelerator: 'CmdOrCtrl+Shift+A', click: () => sendMenu('open-agent') },
        { label: t('Artifacts Window'), accelerator: 'CmdOrCtrl+Alt+P', click: () => openArtifactsWindow() },
        { type: 'separator' },
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'togglefullscreen' },
        ...(!app.isPackaged ? [{ type: 'separator' as const }, { role: 'toggleDevTools' as const }, { role: 'reload' as const }] : [])
      ]
    },
    { label: t('Window'), role: 'windowMenu' },
    {
      label: t('Help'),
      role: 'help',
      submenu: [
        ...(!isMac ? [{ label: t('About Freddie'), click: () => sendMenu('about') }] : []),
        { label: 'github.com/SYYANI/Freddie', click: () => void shell.openExternal('https://github.com/SYYANI/Freddie') }
      ]
    }
  ]
  Menu.setApplicationMenu(Menu.buildFromTemplate(template))
}

function showFatalError(error: unknown): void {
  const message = error instanceof Error ? error.stack ?? error.message : String(error)
  dialog.showErrorBox('Freddie could not start', message.slice(0, 4000))
  app.quit()
}

// Citation links (readpaper://) clicked in other apps open the cited paper, as does the
// browser extension's "Open in Freddie". On macOS the bundle declares both schemes; claiming
// readpaper:// at every launch would take it from native Freddie, so this app only claims its
// own scheme, which the clipper hands the extension.
if (isMac) app.setAsDefaultProtocolClient(macLinkScheme)
else app.setAsDefaultProtocolClient('readpaper')
app.on('open-url', (event, url) => {
  event.preventDefault()
  openCitationLink(readpaperLink(url))
})

app.on('second-instance', (_event, argv) => {
  const link = argv.find((argument) => /^(readpaper|freddie-general):\/\//i.test(argument))
  if (link) openCitationLink(readpaperLink(link))
  else if (windows.main && !windows.main.isDestroyed()) showWindow(windows.main)
})

function openCitationLink(url: string): void {
  const normalized = readpaperLink(url)
  const citation = parseCitation(normalized)
  if (!citation) return
  if (windows.main && !windows.main.isDestroyed() && mainWindowSnapshotReady) {
    windows.main.webContents.send('shell:open-citation', { id: `${Date.now()}`, ...citation, quote: citation.quotePrefix })
    showWindow(windows.main)
    return
  }
  pendingCitationURL = normalized
  if (app.isReady() && (!windows.main || windows.main.isDestroyed()) && store) createMainWindow()
}

function showWindow(window: Window): void {
  if (window.isMinimized()) window.restore()
  window.show()
  window.focus()
}

