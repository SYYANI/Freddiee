import * as cheerio from 'cheerio'
import {
  artifactContentSecurityPolicy,
  artifactMessageSource,
  artifactRootCSS,
  artifactScheme,
  artifactThemePayload,
  standaloneContentSecurityPolicy,
  type ArtifactTheme
} from '../../shared/artifactTheme'
import { maxSavedStateBytes, type PracticeJSON } from '../../shared/practice'

// Turns a model's page into a document that runs in Freddie's sandbox, as native
// `InteractiveArtifactSandbox`: a strict Content Security Policy first, external resources
// removed, Freddie's theme, a math typesetter and the `window.freddie` bridge injected before
// any of the page's code. The page runs in a sandboxed iframe with an opaque origin; the
// bridge talks to the host renderer with `postMessage`, never to the preload API.

export interface ArtifactCitationInfo { label?: string; page?: number; link?: string }

export interface ArtifactDocumentContext {
  theme: ArtifactTheme
  artifactId?: string
  initialState?: PracticeJSON
  citation?: ArtifactCitationInfo
}

export interface ComposedArtifact {
  html: string
  /** External scripts and stylesheets taken out, for telling the model on a fix. */
  removedResources: string[]
}

/** The library files pages use: the theme and KaTeX (MathML output, so it needs no fonts). */
export interface ArtifactLibrary {
  katexScript: string
}

const libraryURL = (name: string): string => `${artifactScheme}://lib/${name}`
const isLibraryURL = (value: string): boolean => value.toLowerCase().startsWith(`${artifactScheme}://lib/`)

/** JSON that is safe inside an inline `<script>`: no `</script>`, `<!--` or line separators. */
export function scriptJSON(value: unknown): string {
  return (JSON.stringify(value ?? null) ?? 'null')
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029')
}

const escapeAttribute = (value: string): string => value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;')

/** The page as it runs in the canvas. */
export function composeArtifact(html: string, context: ArtifactDocumentContext): ComposedArtifact {
  return compose(html, headHTML(context), artifactContentSecurityPolicy)
}

/** The page as a file of its own: library inlined, theme following the browser's light or
 * dark mode, saved state kept in the browser's local storage. */
export function standaloneArtifact(html: string, context: ArtifactDocumentContext, library: ArtifactLibrary): ComposedArtifact {
  return compose(html, standaloneHeadHTML(context, library), standaloneContentSecurityPolicy)
}

function compose(html: string, head: string, policy: string): ComposedArtifact {
  const $ = cheerio.load(html)
  const removed = removeExternalContent($)
  // The policy must come before anything it governs.
  $('head').prepend(`<meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${escapeAttribute(policy)}">${head}`)
  let output = $.html()
  if (!/^\s*<!doctype/i.test(output)) output = `<!DOCTYPE html>\n${output}`
  return { html: output, removedResources: removed }
}

/** Takes out what would load or navigate elsewhere. The policy blocks it anyway; removing it
 * keeps the page from waiting on it and lets a fix name what was taken out. */
function removeExternalContent($: cheerio.CheerioAPI): string[] {
  const removed: string[] = []
  $('script[src]').each((_, element) => {
    const source = ($(element).attr('src') ?? '').trim()
    if (isLibraryURL(source)) return
    if (source) removed.push(source)
    $(element).remove()
  })
  $('link').each((_, element) => {
    const target = ($(element).attr('href') ?? '').trim()
    if (isLibraryURL(target)) return
    const relations = ($(element).attr('rel') ?? '').toLowerCase()
    if (target && /stylesheet|modulepreload|preload/.test(relations)) removed.push(target)
    $(element).remove()
  })
  $('base, meta[http-equiv], meta[charset], iframe, frame, frameset, object, embed, portal').remove()
  return removed
}

function headHTML(context: ArtifactDocumentContext): string {
  return `<meta name="color-scheme" content="${context.theme.tone === 'dark' ? 'dark' : 'light'}">`
    + `<link rel="stylesheet" href="${libraryURL('theme.css')}">`
    + `<style id="fd-theme">${artifactRootCSS(context.theme)}</style>`
    + `<script>${bridgeScript(context, false)}</script>`
    + `<script src="${libraryURL('katex.min.js')}"></script>`
    + `<script>${mathScript}</script>`
}

function standaloneHeadHTML(context: ArtifactDocumentContext, library: ArtifactLibrary): string {
  const light = artifactRootCSS({ ...context.theme, tone: 'light' })
  const dark = artifactRootCSS({ ...context.theme, tone: 'dark' })
  return '<meta name="color-scheme" content="light dark">'
    + `<style>${baseStylesheet}</style>`
    + `<style id="fd-theme">${light}\n@media (prefers-color-scheme: dark) {\n${dark}\n}</style>`
    + `<script>${bridgeScript(context, true)}</script>`
    + `<script>${library.katexScript.replace(/<\/script/gi, '<\\/script')}</script>`
    + `<script>${mathScript}</script>`
}

/** `window.freddie`, the error reports and the theme hook. Inline and first, so the page's own
 * scripts find it and their errors are caught. */
export function bridgeScript(context: ArtifactDocumentContext, standalone: boolean): string {
  const storageKey = scriptJSON(`freddie-artifact-${(context.artifactId ?? 'page').toLowerCase()}`)
  return `(() => {
  'use strict';
  const standalone = ${standalone ? 'true' : 'false'};
  const maxStateBytes = ${maxSavedStateBytes};
  const post = (message) => {
    if (standalone) { return; }
    try { window.parent.postMessage(Object.assign({ source: ${scriptJSON(artifactMessageSource)} }, message), '*'); } catch (_) {}
  };
  let initialState = ${scriptJSON(context.initialState ?? null)};
  if (standalone) {
    try {
      const stored = window.localStorage.getItem(${storageKey});
      if (stored) { initialState = JSON.parse(stored); }
    } catch (_) {}
  }
  const theme = ${scriptJSON(artifactThemePayload(context.theme))};
  const freddie = {
    version: 1,
    initialState,
    citation: ${scriptJSON(context.citation ?? null)},
    theme,
    prefersReducedMotion: theme.reducesMotion || window.matchMedia('(prefers-reduced-motion: reduce)').matches,
    saveState(state) {
      let json;
      try { json = JSON.stringify(state === undefined ? null : state); } catch (error) {
        console.error('freddie.saveState: the state cannot be stored as JSON', error);
        return false;
      }
      const bytes = new TextEncoder().encode(json).length;
      if (bytes > maxStateBytes) {
        console.warn('freddie.saveState: the state is larger than 64 KB and was not saved');
        post({ type: 'stateTooLarge', bytes });
        return false;
      }
      if (standalone) {
        try { window.localStorage.setItem(${storageKey}, json); } catch (_) { return false; }
        return true;
      }
      post({ type: 'saveState', json });
      return true;
    },
    openCitation() {
      if (standalone) {
        if (freddie.citation && freddie.citation.link) { window.location.href = freddie.citation.link; }
        return;
      }
      post({ type: 'openCitation' });
    },
    previewCitation(active) { post({ type: 'previewCitation', active: !!active }); },
    renderMath(element) {
      try { return window.__rpRenderTeX ? window.__rpRenderTeX(element || document.body) : 0; } catch (_) { return 0; }
    },
    cssVar(name) { return getComputedStyle(document.documentElement).getPropertyValue(name).trim(); }
  };
  window.freddie = freddie;

  const clip = (value, limit) => {
    const text = value === undefined || value === null ? '' : String(value);
    return text.length > limit ? text.slice(0, limit) + '…' : text;
  };
  // An error in an animation frame repeats sixty times a second: report each one a few times,
  // and only so many different ones.
  const seen = new Map();
  const report = (message) => {
    const key = message.type + '|' + (message.message || message.uri) + '|' + (message.line || 0);
    const count = seen.get(key) || 0;
    if (count >= 3 || (count === 0 && seen.size >= 30)) { return; }
    seen.set(key, count + 1);
    post(message);
  };
  window.addEventListener('error', (event) => {
    report({
      type: 'error',
      message: clip(event.message || (event.error && event.error.message) || 'Script error', 1000),
      line: event.lineno || 0,
      column: event.colno || 0,
      stack: clip(event.error && event.error.stack, 2000)
    });
  });
  window.addEventListener('unhandledrejection', (event) => {
    const reason = event.reason;
    report({
      type: 'error',
      message: clip('Unhandled promise rejection: ' + (reason && reason.message ? reason.message : String(reason)), 1000),
      line: 0,
      column: 0,
      stack: clip(reason && reason.stack, 2000)
    });
  });
  document.addEventListener('securitypolicyviolation', (event) => {
    report({ type: 'blocked', uri: clip(event.blockedURI, 500), directive: clip(event.effectiveDirective || event.violatedDirective, 100) });
  });
  if (!standalone) {
    // A citation link opens the passage in Freddie; other links go nowhere (in-page anchors excepted).
    document.addEventListener('click', (event) => {
      const link = event.target && event.target.closest ? event.target.closest('a[href]') : null;
      if (!link) { return; }
      const href = link.getAttribute('href') || '';
      if (href.startsWith('#')) { return; }
      event.preventDefault();
      if (/^readpaper:\\/\\//i.test(href)) { post({ type: 'openLink', href: clip(href, 2000) }); }
    }, true);
  }

  // Freddie calls this when its appearance changes; the page keeps its state.
  window.__fdApplyTheme = (next) => {
    const style = document.getElementById('fd-theme');
    if (style) { style.textContent = next.css; }
    const root = document.documentElement;
    root.style.colorScheme = next.colorScheme;
    root.dataset.fdTone = next.tone;
    root.classList.toggle('fd-reduce-motion', !!next.reducesMotion);
    const meta = document.querySelector('meta[name="color-scheme"]');
    if (meta) { meta.setAttribute('content', next.colorScheme); }
    freddie.theme = next;
    freddie.prefersReducedMotion = !!next.reducesMotion || window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    window.dispatchEvent(new CustomEvent('freddie:themechange', { detail: next }));
    return true;
  };
  window.addEventListener('message', (event) => {
    if (event.source !== window.parent) { return; }
    const data = event.data;
    if (data && data.source === 'freddie-host' && data.type === 'theme' && data.payload) { window.__fdApplyTheme(data.payload); }
  });
  const root = document.documentElement;
  root.dataset.fdTone = standalone ? 'auto' : theme.tone;
  root.classList.toggle('fd-reduce-motion', !!theme.reducesMotion);
})();`
}

/** KaTeX's MathML typesetter over `\\( \\)`, `\\[ \\]`, `$$` and AMS environments (a single `$`
 * is left alone), as native's Temml renderer, plus a watcher so TeX the script inserts later is
 * typeset too. Each formula is wrapped in `.rp-tex-math`. */
export const mathScript = `(() => {
  if (window.__rpTeXInstalled || typeof katex === 'undefined') { return; }
  window.__rpTeXInstalled = true;
  const wrapperClass = 'rp-tex-math';
  const css = '.rp-tex-math math { font-family: "STIX Two Math", "STIXTwoMath-Regular", "Cambria Math", "Latin Modern Math", math; }'
    + '.rp-tex-math-display { display: block; max-width: 100%; overflow-x: auto; overflow-y: hidden; margin: 0.6em 0; }'
    + '.rp-tex-math-display math { display: block math; }';
  const ignoredSelector = ['script', 'style', 'noscript', 'template', 'textarea', 'pre', 'code', 'kbd', 'samp', 'option', 'math', 'svg', '[contenteditable]', '.' + wrapperClass].join(',');
  const environments = ['equation', 'align', 'alignat', 'flalign', 'gather', 'multline', 'eqnarray', 'CD'].flatMap((name) => [name, name + '*']);
  const delimiters = [
    { left: '$$', right: '$$', display: true },
    { left: '\\\\[', right: '\\\\]', display: true },
    { left: '\\\\(', right: '\\\\)', display: false },
    ...environments.map((name) => ({ left: '\\\\begin{' + name + '}', right: '\\\\end{' + name + '}', display: true, keepDelimiters: true }))
  ];
  const escapeRegExp = (value) => value.replace(/[-/\\\\^$*+?.()|[\\]{}]/g, '\\\\$&');
  const leftPattern = new RegExp(delimiters.map((delimiter) => escapeRegExp(delimiter.left)).join('|'));
  const macros = Object.create(null);
  const findEnd = (right, text, start) => {
    let depth = 0;
    for (let index = start; index < text.length; index += 1) {
      if (depth <= 0 && text.startsWith(right, index)) { return index; }
      const character = text[index];
      if (character === '\\\\') { index += 1; } else if (character === '{') { depth += 1; } else if (character === '}') { depth -= 1; }
    }
    return -1;
  };
  const split = (text) => {
    const parts = [];
    let rest = text;
    while (rest) {
      const start = rest.search(leftPattern);
      if (start < 0) { break; }
      if (start > 0) { parts.push({ text: rest.slice(0, start) }); rest = rest.slice(start); }
      const delimiter = delimiters.find((candidate) => rest.startsWith(candidate.left));
      const end = findEnd(delimiter.right, rest, delimiter.left.length);
      if (end < 0) { break; }
      const raw = rest.slice(0, end + delimiter.right.length);
      parts.push({ tex: delimiter.keepDelimiters ? raw : rest.slice(delimiter.left.length, end), raw, display: delimiter.display });
      rest = rest.slice(raw.length);
    }
    if (rest) { parts.push({ text: rest }); }
    return parts;
  };
  const ensureStyle = () => {
    if (document.getElementById('rp-tex-math-style')) { return; }
    const style = document.createElement('style');
    style.id = 'rp-tex-math-style';
    style.textContent = css;
    (document.head || document.documentElement).appendChild(style);
  };
  const fragmentFor = (text) => {
    const parts = split(text);
    if (!parts.some((part) => part.tex !== undefined && part.tex.trim())) { return null; }
    const fragment = document.createDocumentFragment();
    let count = 0;
    for (const part of parts) {
      if (part.tex === undefined || !part.tex.trim()) { fragment.appendChild(document.createTextNode(part.text ?? part.raw)); continue; }
      const wrapper = document.createElement('span');
      wrapper.className = part.display ? wrapperClass + ' ' + wrapperClass + '-display' : wrapperClass;
      try {
        wrapper.innerHTML = katex.renderToString(part.tex, { displayMode: part.display, output: 'mathml', throwOnError: true, macros, trust: false });
        fragment.appendChild(wrapper);
        count += 1;
      } catch (_) {
        fragment.appendChild(document.createTextNode(part.raw));
      }
    }
    return count > 0 ? fragment : null;
  };
  const renderIn = (root) => {
    const element = root && root.nodeType === Node.ELEMENT_NODE ? root : root && root.parentElement;
    if (!element || element.closest(ignoredSelector) || !/\\\\[(\\[]|\\$\\$|\\\\begin\\{/.test(element.textContent || '')) { return 0; }
    let rendered = 0;
    const visit = (parent) => {
      let child = parent.firstChild;
      while (child) {
        if (child.nodeType === Node.ELEMENT_NODE) {
          if (!child.matches(ignoredSelector)) { visit(child); }
          child = child.nextSibling;
          continue;
        }
        if (child.nodeType !== Node.TEXT_NODE) { child = child.nextSibling; continue; }
        const run = [];
        while (child && child.nodeType === Node.TEXT_NODE) { run.push(child); child = child.nextSibling; }
        const fragment = fragmentFor(run.map((node) => node.data).join(''));
        if (!fragment) { continue; }
        rendered += fragment.querySelectorAll('.' + wrapperClass).length;
        parent.insertBefore(fragment, run[0]);
        run.forEach((node) => node.remove());
      }
    };
    visit(element);
    if (rendered > 0) { ensureStyle(); }
    return rendered;
  };
  window.__rpRenderTeX = (root) => { try { return renderIn(root || document.body); } catch (_) { return 0; } };
  const start = () => {
    if (!document.body) { return; }
    window.__rpRenderTeX(document.body);
    const queued = new Set();
    let scheduled = false;
    const flush = () => {
      scheduled = false;
      const roots = Array.from(queued);
      queued.clear();
      for (const root of roots) { if (root.isConnected) { window.__rpRenderTeX(root); } }
    };
    new MutationObserver((records) => {
      for (const record of records) {
        const target = record.type === 'characterData' ? record.target.parentElement : record.target;
        if (!target || target.nodeType !== Node.ELEMENT_NODE || target.closest('.' + wrapperClass)) { continue; }
        queued.add(target);
      }
      if (queued.size > 0 && !scheduled) { scheduled = true; queueMicrotask(flush); }
    }).observe(document.body, { childList: true, characterData: true, subtree: true });
  };
  if (document.readyState === 'loading') { document.addEventListener('DOMContentLoaded', start, { once: true }); } else { start(); }
})();`

/** A quiet base style for plain elements. Every selector sits in `:where()`, so any rule of
 * the page itself wins. */
export const baseStylesheet = `html {
  background: var(--fd-bg);
  color: var(--fd-text);
  font-family: var(--fd-font-sans);
  font-size: 14px;
  line-height: 1.55;
  -webkit-font-smoothing: antialiased;
  -webkit-text-size-adjust: 100%;
}
:where(body) { margin: 0; padding: 20px; }
:where(*, *::before, *::after) { box-sizing: border-box; }
:where(h1, h2, h3, h4) { font-weight: 500; line-height: 1.25; margin: 1.1em 0 0.5em; }
:where(h1) { font-size: 20px; }
:where(h2) { font-size: 17px; }
:where(h3, h4) { font-size: 15px; }
:where(p) { margin: 0.6em 0; }
:where(small, figcaption, .muted) { color: var(--fd-text-muted); }
:where(a) { color: var(--fd-accent); text-decoration: none; }
:where(a:hover) { text-decoration: underline; }
:where(button) {
  font: inherit;
  font-size: 13px;
  font-weight: 500;
  line-height: 1.2;
  color: var(--fd-text);
  background: var(--fd-surface-2);
  border: 0;
  border-radius: 999px;
  padding: 6px 15px;
  cursor: pointer;
  transition: filter 0.12s ease-out, opacity 0.12s ease-out;
}
:where(button:hover) { filter: brightness(0.96); }
:where(button:active) { filter: brightness(0.9); }
:where(button.primary, button[data-primary]) { background: var(--fd-action-bg); color: var(--fd-action-fg); }
:where(button:disabled) { opacity: 0.42; cursor: default; filter: none; }
:where(input, select, textarea) { font: inherit; font-size: 13px; color: var(--fd-text); }
:where(input[type="text"], input[type="number"], input[type="search"], select, textarea) {
  background: var(--fd-surface);
  border: 0.5px solid var(--fd-border);
  border-radius: var(--fd-radius-control);
  padding: 5px 9px;
}
:where(input[type="range"], input[type="checkbox"], input[type="radio"], progress, meter) { accent-color: var(--fd-accent); }
:where(input[type="range"]) { width: 100%; }
:where(:focus-visible) { outline: 2px solid var(--fd-accent); outline-offset: 2px; }
:where(label) { color: var(--fd-text); }
:where(table) { border-collapse: collapse; font-size: 13px; font-variant-numeric: tabular-nums; }
:where(th, td) { padding: 6px 10px; border-bottom: 0.5px solid var(--fd-border); text-align: left; }
:where(th) { font-weight: 500; color: var(--fd-text-muted); }
:where(.card) {
  background: var(--fd-surface);
  border: 0.5px solid var(--fd-border);
  border-radius: var(--fd-radius-card);
  padding: 14px 16px;
}
:where(code, kbd, samp, pre) { font-family: var(--fd-font-mono); font-size: 0.92em; }
:where(pre) { background: var(--fd-surface-2); border-radius: var(--fd-radius-control); padding: 10px 12px; overflow-x: auto; }
:where(hr) { border: 0; border-top: 0.5px solid var(--fd-border); margin: 16px 0; }
:where(svg, canvas, img) { max-width: 100%; }
::selection { background: var(--fd-accent-soft); }
/* Inner scroll areas get thin bars; the page itself keeps the system's scroller. */
:where(body *)::-webkit-scrollbar { width: 8px; height: 8px; }
:where(body *)::-webkit-scrollbar-track { background: transparent; }
:where(body *)::-webkit-scrollbar-thumb {
  background-color: var(--fd-border);
  border-radius: 999px;
  border: 2px solid transparent;
  background-clip: content-box;
}
:where(body *)::-webkit-scrollbar-thumb:hover { background-color: var(--fd-text-muted); }
@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after {
    animation-duration: 0.01ms !important;
    animation-iteration-count: 1 !important;
    transition-duration: 0.01ms !important;
    scroll-behavior: auto !important;
  }
}
html.fd-reduce-motion *, html.fd-reduce-motion *::before, html.fd-reduce-motion *::after {
  animation-duration: 0.01ms !important;
  animation-iteration-count: 1 !important;
  transition-duration: 0.01ms !important;
  scroll-behavior: auto !important;
}`

/** `theme.css`: the tokens' light values and the base style. */
export const themeStylesheet = `${artifactRootCSS({ tone: 'light', accent: '#007aff', reducesMotion: false })}\n${baseStylesheet}`

/** A library file by the name it is served under. */
export function artifactLibraryFile(name: string, library: ArtifactLibrary): { body: string; type: string } | undefined {
  if (name === 'theme.css') return { body: themeStylesheet, type: 'text/css; charset=utf-8' }
  if (name === 'katex.min.js' && library.katexScript) return { body: library.katexScript, type: 'text/javascript; charset=utf-8' }
  return undefined
}
