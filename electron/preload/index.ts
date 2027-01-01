import electron from 'electron'
import type { FreddieAPI, WindowRoute } from '../../shared/types'

const { contextBridge, ipcRenderer, webUtils } = electron

// The only bridge into the renderer: named operations, never a generic invoke,
// filesystem, or process API.

function subscribe<T>(channel: string, listener: (value: T) => void): () => void {
  const wrapped = (_event: Electron.IpcRendererEvent, value: T): void => listener(value)
  ipcRenderer.on(channel, wrapped)
  return () => ipcRenderer.removeListener(channel, wrapped)
}

function readRoute(): WindowRoute {
  const argument = process.argv.find((value) => value.startsWith('--freddie-route='))
  try {
    const route = JSON.parse(argument?.slice('--freddie-route='.length) ?? '{}') as WindowRoute
    if (['main', 'settings', 'writing', 'about', 'agent', 'artifacts'].includes(route.kind)) return route
  } catch {
    // Fall through to the main window.
  }
  return { kind: 'main' }
}

const invoke = <T>(channel: string, ...args: unknown[]): Promise<T> => ipcRenderer.invoke(channel, ...args) as Promise<T>

const api: FreddieAPI = {
  platform: process.platform,
  backdrop: process.argv.includes('--freddie-backdrop=material') ? 'material' : 'none',
  reducedEffects: process.argv.includes('--freddie-effects=reduced'),
  route: readRoute(),
  library: {
    snapshot: () => invoke('library:snapshot'),
    onChanged: (listener) => subscribe('library:changed', listener),
    importPaper: (request) => invoke('library:import', request),
    cancelImport: (operationId) => invoke('library:cancel-import', operationId),
    onImportProgress: (listener) => subscribe('import:progress', listener),
    onNativeImportEvent: (listener) => subscribe('native-import:event', listener),
    updatePaper: (id, patch) => invoke('library:update-paper', id, patch),
    deletePaper: (id) => invoke('library:delete-paper', id),
    setItemType: (paperId, itemType) => invoke('library:set-item-type', paperId, itemType),
    selectPaper: (id) => invoke('library:select', id),
    saveReadingState: (state) => invoke('library:save-reading-state', state),
    revealPaper: (id) => invoke('library:reveal', id),
    readHTML: (paperId, attachmentId) => invoke('library:read-html', paperId, attachmentId),
    saveHiddenRegions: (paperId, attachmentId, paths) => invoke('library:save-hidden-regions', paperId, attachmentId, paths),
    pageCount: (paperId, attachmentId) => invoke('library:page-count', paperId, attachmentId)
  },
  folders: {
    create: (name, paperId) => invoke('folders:create', name, paperId),
    rename: (id, name) => invoke('folders:rename', id, name),
    remove: (id) => invoke('folders:remove', id),
    move: (paperId, folderId) => invoke('folders:move', paperId, folderId),
    setCollapsed: (folderIds) => invoke('folders:set-collapsed', folderIds)
  },
  notes: {
    create: (paperId, selection, body) => invoke('notes:create', paperId, selection, body),
    update: (id, body) => invoke('notes:update', id, body),
    remove: (id) => invoke('notes:remove', id)
  },
  settings: {
    save: (patch) => invoke('settings:save', patch),
    saveProvider: (provider, apiKey) => invoke('settings:save-provider', provider, apiKey),
    deleteProvider: (id) => invoke('settings:delete-provider', id),
    testProvider: (provider, apiKey, webSearch) => invoke('settings:test-provider', provider, apiKey, webSearch),
    saveModel: (model) => invoke('settings:save-model', model),
    deleteModel: (id) => invoke('settings:delete-model', id),
    testModel: (model) => invoke('settings:test-model', model),
    detectImageInput: (model) => invoke('settings:detect-image-input', model),
    quickSetup: (providerId, apiKey) => invoke('settings:quick-setup', providerId, apiKey),
    chooseDirectory: (purpose) => invoke('settings:choose-directory', purpose),
    latexStatus: () => invoke('settings:latex-status'),
    openSettings: (tab, modelId) => invoke('settings:open', tab, modelId),
    openAbout: () => invoke('about:open')
  },
  outline: {
    load: (paperId, attachmentId, operationId) => invoke('outline:load', paperId, attachmentId, operationId),
    select: (paperId, attachmentId, source, operationId) => invoke('outline:select', paperId, attachmentId, source, operationId),
    organize: (paperId, attachmentId, operationId) => invoke('outline:organize', paperId, attachmentId, operationId),
    cancel: (operationId) => invoke('outline:cancel', operationId)
  },
  translation: {
    translateHTML: (paperId) => invoke('translation:html', paperId),
    translateLatex: (paperId) => invoke('translation:latex', paperId),
    translateScannedPDF: (paperId, lastPage) => invoke('translation:scan', paperId, lastPage),
    translateBabeldocPDF: (paperId, pageRange) => invoke('translation:babeldoc', paperId, pageRange),
    cancel: (paperId) => invoke('translation:cancel', paperId),
    translateAbstract: (paperId) => invoke('translation:abstract', paperId),
    abstractContent: (paperId, operationId) => invoke('translation:abstract-content', paperId, operationId),
    cancelAbstractContent: (operationId) => invoke('translation:cancel-abstract-content', operationId),
    onEvent: (listener) => subscribe('translation:event', listener),
    revealLog: (path) => invoke('translation:reveal-log', path),
    revealLatexSource: (paperId) => invoke('translation:reveal-latex-source', paperId)
  },
  learning: {
    echoes: (query) => invoke('learning:echoes', query),
    recall: (quote) => invoke('learning:recall', quote),
    renameConcept: (conceptId, name) => invoke('learning:rename-concept', conceptId, name),
    collect: (paperId) => invoke('learning:collect', paperId),
    openQuestions: (paperId) => invoke('learning:open-questions', paperId),
    latestOpenQuestion: (paperIds) => invoke('learning:latest-open-question', paperIds),
    dismiss: (context, paperId, id) => invoke('learning:dismiss', context, paperId, id),
    forget: (paperId, id) => invoke('learning:forget', paperId, id),
    setResolved: (paperId, itemId, resolved) => invoke('learning:set-resolved', paperId, itemId, resolved),
    onChange: (listener) => subscribe('learning:changed', listener)
  },
  agent: {
    state: () => invoke('agent:state'),
    onState: (listener) => subscribe('agent:state', listener),
    onPartial: (listener) => subscribe('agent:partial', listener),
    launch: (request) => invoke('agent:launch', request),
    send: (prompt) => invoke('agent:send', prompt),
    cancel: () => invoke('agent:cancel'),
    select: (threadId) => invoke('agent:select', threadId),
    newThread: () => invoke('agent:new'),
    rename: (threadId, title) => invoke('agent:rename', threadId, title),
    remove: (threadId) => invoke('agent:remove', threadId),
    clearPendingSeed: () => invoke('agent:clear-seed'),
    collect: (selection) => invoke('agent:collect', selection),
    removeCollected: (id) => invoke('agent:remove-collected', id),
    followUp: (excerpt) => invoke('agent:follow-up', excerpt),
    clearFollowUp: () => invoke('agent:clear-follow-up'),
    clearLaunchContext: () => invoke('agent:clear-launch-context'),
    focusComposer: () => invoke('agent:focus'),
    openWindow: () => invoke('agent:open-window'),
    closeWindow: () => invoke('agent:close-window')
  },
  practice: {
    state: () => invoke('practice:state'),
    onState: (listener) => {
      const unsubscribe = subscribe('practice:state', listener)
      void ipcRenderer.invoke('practice:subscribe', true)
      return () => {
        unsubscribe()
        if (ipcRenderer.listenerCount('practice:state') === 0) void ipcRenderer.invoke('practice:subscribe', false)
      }
    },
    follow: (book) => invoke('practice:follow', book),
    open: (paperId, title) => invoke('practice:open', paperId, title),
    select: (selection) => invoke('practice:select', selection),
    dismissError: () => invoke('practice:dismiss-error'),
    addCell: (kind, source, afterId) => invoke('practice:add-cell', kind, source, afterId),
    updateSource: (cellId, source) => invoke('practice:update-source', cellId, source),
    deleteCell: (cellId) => invoke('practice:delete-cell', cellId),
    moveCell: (cellId, offset) => invoke('practice:move-cell', cellId, offset),
    setKind: (cellId, kind) => invoke('practice:set-kind', cellId, kind),
    clearOutputs: () => invoke('practice:clear-outputs'),
    removeAllCells: () => invoke('practice:remove-all-cells'),
    run: (cellId) => invoke('practice:run', cellId),
    runAll: () => invoke('practice:run-all'),
    runThrough: (cellId) => invoke('practice:run-through', cellId),
    interrupt: () => invoke('practice:interrupt'),
    restartKernel: () => invoke('practice:restart-kernel'),
    disconnect: () => invoke('practice:disconnect'),
    releaseColabRuntime: () => invoke('practice:release-colab'),
    proposeFix: (cellId) => invoke('practice:propose-fix', cellId),
    acceptProposal: (cellId, run) => invoke('practice:accept-proposal', cellId, run),
    discardProposal: (cellId) => invoke('practice:discard-proposal', cellId),
    useSolution: (cellId) => invoke('practice:use-solution', cellId),
    cancelGeneration: (cellId) => invoke('practice:cancel-generation', cellId),
    generate: (seed) => invoke('practice:generate', seed),
    generateInstruction: (text, includesScreen) => invoke('practice:generate-instruction', text, includesScreen),
    revise: (artifactId, instruction, includesScreen) => invoke('practice:revise', artifactId, instruction, includesScreen),
    reportScreen: (screen) => invoke('practice:report-screen', screen),
    fix: (artifactId) => invoke('practice:fix', artifactId),
    cancelPending: (token) => invoke('practice:cancel-pending', token),
    cancelBuild: (artifactId) => invoke('practice:cancel-build', artifactId),
    selectVersion: (artifactId, version) => invoke('practice:select-version', artifactId, version),
    reload: (artifactId) => invoke('practice:reload', artifactId),
    resetState: (artifactId) => invoke('practice:reset-state', artifactId),
    rename: (artifactId, title) => invoke('practice:rename', artifactId, title),
    trash: (artifactId) => invoke('practice:trash', artifactId),
    exportHTML: (artifactId, theme) => invoke('practice:export', artifactId, theme),
    reveal: (artifactId) => invoke('practice:reveal', artifactId),
    revealNotebook: () => invoke('practice:reveal-notebook'),
    sourceText: (artifactId) => invoke('practice:source-text', artifactId),
    setDraft: (artifactId, text) => invoke('practice:set-draft', artifactId, text),
    discardDraft: (artifactId) => invoke('practice:discard-draft', artifactId),
    saveDraft: (artifactId) => invoke('practice:save-draft', artifactId),
    pageEvent: (artifactId, event) => invoke('practice:page-event', artifactId, event),
    savePreferences: (patch) => invoke('practice:save-preferences', patch),
    saveRemoteToken: (token) => invoke('practice:save-remote-token', token),
    hasRemoteToken: () => invoke('practice:has-remote-token'),
    testRemote: () => invoke('practice:test-remote'),
    prepareEnvironment: () => invoke('practice:prepare-environment'),
    removeEnvironment: () => invoke('practice:remove-environment'),
    refreshEnvironment: () => invoke('practice:refresh-environment'),
    saveGoogleClient: (clientId, clientSecret) => invoke('practice:save-google-client', clientId, clientSecret),
    signIn: () => invoke('practice:sign-in'),
    cancelSignIn: () => invoke('practice:cancel-sign-in'),
    signOut: () => invoke('practice:sign-out'),
    colabInfo: () => invoke('practice:colab-info'),
    openWindow: () => invoke('practice:open-window'),
    closeWindow: () => invoke('practice:close-window')
  },
  assistant: {
    run: (request) => invoke('assistant:run', request),
    stop: (requestId) => invoke('assistant:stop', requestId),
    onEvent: (listener) => subscribe('assistant:event', listener),
    conversation: (paperId, identity) => invoke('assistant:conversation', paperId, identity),
    saveConversation: (paperId, conversation) => invoke('assistant:save-conversation', paperId, conversation),
    deleteConversation: (paperId, identity) => invoke('assistant:delete-conversation', paperId, identity),
    historyAnchors: (paperId) => invoke('assistant:history', paperId)
  },
  htmlAnnotations: {
    list: (paperId, attachmentId) => invoke('html-annotations:list', paperId, attachmentId),
    save: (paperId, attachmentId, records) => invoke('html-annotations:save', paperId, attachmentId, records)
  },
  annotations: {
    list: (paperId, attachmentId) => invoke('annotations:list', paperId, attachmentId),
    save: (paperId, attachmentId, annotations) => invoke('annotations:save', paperId, attachmentId, annotations),
    exportAnnotated: (paperId, attachmentId) => invoke('annotations:export', paperId, attachmentId)
  },
  writings: {
    create: (markdown, openWindow) => invoke('writings:create', markdown, openWindow),
    select: (id) => invoke('writings:select', id),
    load: (id) => invoke('writings:load', id),
    save: (id, markdown) => invoke('writings:save', id, markdown),
    remove: (id) => invoke('writings:remove', id),
    reveal: (id) => invoke('writings:reveal', id),
    insertImages: (id) => invoke('writings:insert-images', id),
    imageURL: (id, relativePath) => `freddie://writing/${encodeURIComponent(id)}/${relativePath.split('/').map(encodeURIComponent).join('/')}`,
    openWindow: () => invoke('writings:open-window'),
    closeWindow: () => invoke('writings:close-window'),
    isWindowOpen: () => invoke('writings:is-window-open'),
    onWindowState: (listener) => subscribe('writing:window-state', listener),
    onCommand: (listener) => subscribe('writing:command', listener),
    sendCommand: (command) => invoke('writings:send-command', command),
    sendCitation: (request) => invoke('writings:send-citation', request)
  },
  sync: {
    status: () => invoke('sync:status'),
    onStatus: (listener) => subscribe('sync:status', listener),
    importCredential: () => invoke('sync:import-credential'),
    removeCredential: () => invoke('sync:remove-credential'),
    syncNow: () => invoke('sync:now'),
    setAutomatic: (value) => invoke('sync:set-automatic', value),
    resolve: (conflictId, choice) => invoke('sync:resolve', conflictId, choice),
    reviewHistory: () => invoke('sync:review-history'),
    revealUnavailable: (attachmentId) => invoke('sync:reveal-unavailable', attachmentId),
    setWritingDirty: (writingId, dirty) => ipcRenderer.send('sync:writing-dirty', writingId, dirty),
    setReaderActivity: (editorId, activity) => ipcRenderer.send('sync:reader-activity', editorId, activity?.paperId ?? null, activity?.busy ?? false),
    setNoteEditing: (editorId, note) => ipcRenderer.send('sync:note-editing', editorId, note?.noteId ?? null, note?.paperId ?? null),
    onApplied: (listener) => subscribe('sync:applied', listener)
  },
  digest: {
    copyMarkdown: (paperId) => invoke('digest:copy', paperId),
    export: (paperId) => invoke('digest:export', paperId),
    exportHTMLAsPDF: (paperId, displayMode, fontSize) => invoke('digest:export-html-pdf', paperId, displayMode, fontSize)
  },
  shell: {
    openExternal: (url) => invoke('shell:open-external', url),
    copyText: (text) => invoke('shell:copy-text', text),
    popupMenu: (items, position) => invoke('shell:popup-menu', items, position),
    messageBox: (spec) => invoke('shell:message-box', spec),
    assetURL: (paperId, attachmentId) => `freddie://paper/${encodeURIComponent(paperId)}/a/${encodeURIComponent(attachmentId)}`,
    pdfPageURL: (paperId, attachmentId, pageIndex, scale, ratio, paperTone, revision) =>
      `freddie://paper/${encodeURIComponent(paperId)}/raster/${encodeURIComponent(attachmentId)}/${pageIndex}?scale=${scale}&ratio=${ratio}&tone=${paperTone ? 'paper' : 'default'}&v=${encodeURIComponent(revision)}`,
    paperBaseURL: (paperId) => `freddie://paper/${encodeURIComponent(paperId)}/`,
    onMenuAction: (listener) => subscribe('menu:action', listener),
    onOpenCitation: (listener) => subscribe('shell:open-citation', listener),
    setWindowTitle: (title) => ipcRenderer.send('shell:set-title', title),
    pathForFile: (file) => webUtils.getPathForFile(file)
  }
}

contextBridge.exposeInMainWorld('freddie', api)
contextBridge.exposeInMainWorld('freddieSettingsTab', {
  onSelect: (listener: (tab: string) => void) => subscribe('settings:select-tab', listener),
  onRevealModel: (listener: (modelId: string) => void) => subscribe('settings:reveal-model', listener)
})
