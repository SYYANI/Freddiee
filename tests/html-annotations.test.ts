// @vitest-environment jsdom
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, expect, it } from 'vitest'
import type { HtmlAnnotationRecord } from '../shared/types'
import { HtmlAnnotationStore } from '../electron/main/htmlAnnotations'
import { htmlAnnotationEvents } from '../electron/main/learning'
import { FreddieStore } from '../electron/main/store'
import { annotationAffixLength, annotationRanges, paintHtmlAnnotations, selectionAnnotationAnchor } from '../src/readers/htmlAnnotations'
import { textMarkupChoice, textMarkupMenuItems } from '../src/readers/textMarkupMenu'

const ids = {
  paper: '11111111-1111-4111-8111-111111111111',
  html: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  record: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
}
const date = '2026-10-01T00:00:00Z'
const roots: string[] = []
afterEach(async () => {
  document.body.innerHTML = ''
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

const page = `
  <h1>Title</h1>
  <p id="first">Early on the model is unstable. Later the model converges quickly.</p>
  <p class="rp-translation-block" data-rp-translation="true">早期模型不稳定。</p>
  <p id="second">A second <em>paragraph</em> follows.</p>`

function select(start: [Node, number], end: [Node, number]): void {
  const range = document.createRange()
  range.setStart(...start)
  range.setEnd(...end)
  document.getSelection()!.removeAllRanges()
  document.getSelection()!.addRange(range)
}

it('anchors a repeated phrase by its surroundings and skips translations between paragraphs', () => {
  document.body.innerHTML = page
  const first = document.getElementById('first')!.firstChild as Text
  const start = first.data.lastIndexOf('the model')
  select([first, start], [first, start + 'the model'.length])
  const anchor = selectionAnnotationAnchor(document)!
  expect(anchor.htmlSelector).toBe('rp-path:1')
  expect(anchor.quote).toBe('the model')
  expect(anchor.prefix).toBe('Early on the model is unstable. Later '.slice(-annotationAffixLength))
  const ranges = annotationRanges(document, anchor)!
  expect(ranges.map((range) => range.toString())).toEqual(['the model'])
  expect(ranges[0].startOffset).toBe(start)

  select([first, 'Early on the model is unstable. Later the model '.length], [document.querySelector('#second em')!.firstChild!, 4])
  const cross = selectionAnnotationAnchor(document)!
  expect(cross.quote).toBe('converges quickly. A second para')
  const crossText = annotationRanges(document, cross)!.map((range) => range.toString()).join('')
  expect(crossText.replace(/\s+/g, '')).toBe('convergesquickly.Asecondpara')

  // Native anchors count children the same way.
  expect(annotationRanges(document, { ...anchor, htmlSelector: 'rp-anchor:1' })?.[0].startOffset).toBe(start)

  const translation = document.querySelector('.rp-translation-block')!
  const range = document.createRange()
  range.selectNodeContents(translation)
  document.getSelection()!.removeAllRanges()
  document.getSelection()!.addRange(range)
  expect(selectionAnnotationAnchor(document)).toBeNull()
})

it('paints into one registered highlight per kind and color, emptied in place', () => {
  document.body.innerHTML = page
  class TestHighlight extends Set<Range> { priority = 0 }
  const highlights = new Map<string, TestHighlight>()
  Object.defineProperty(window, 'CSS', { configurable: true, value: { highlights } })
  Object.defineProperty(window, 'Highlight', { configurable: true, value: TestHighlight })
  const record: HtmlAnnotationRecord = {
    id: ids.record, kind: 'underline', color: 'red', htmlSelector: 'rp-path:2/0', quote: 'paragraph', prefix: '', suffix: '', createdAt: date, modifiedAt: date
  }
  expect(paintHtmlAnnotations(document, [record, { ...record, id: 'missing', htmlSelector: 'rp-path:9' }]).map((item) => item.id)).toEqual([ids.record])
  const registered = highlights.get('rp-annotation-underline-red')!
  expect(Array.from(registered).map((range) => range.toString())).toEqual(['paragraph'])
  expect(registered.priority).toBe(-1)
  expect(document.getElementById('rp-annotation-style')?.hasAttribute('data-rp-reader')).toBe(true)
  paintHtmlAnnotations(document, [])
  expect(highlights.get('rp-annotation-underline-red')).toBe(registered)
  expect(registered.size).toBe(0)
})

it('offers markup in the current color, removal and Copy, and reads the choice', () => {
  const t = (key: string): string => key
  const items = textMarkupMenuItems(t, '#34c759', { canMarkUp: true, canRemove: true, canCopy: true })
  expect(items.map((item) => item.label ?? item.type)).toEqual(['Highlight', 'Underline', 'Strikethrough', 'Highlight With Color', 'Remove Annotation', 'separator', 'Copy'])
  expect(items[3].submenu?.find((item) => item.checked)?.label).toBe('Green')
  expect(textMarkupMenuItems(t, '#34c759', { canMarkUp: false, canRemove: false, canCopy: true }).map((item) => item.label)).toEqual(['Copy'])
  expect(textMarkupChoice('markup:underline', '#34c759')).toEqual({ action: 'markup', kind: 'underline', color: '#34c759' })
  expect(textMarkupChoice('color:#af52de', '#34c759')).toEqual({ action: 'markup', kind: 'highlight', color: '#af52de' })
  expect(textMarkupChoice('remove', '#34c759')).toEqual({ action: 'remove' })
  expect(textMarkupChoice(null, '#34c759')).toBeNull()
})

it('stores web page annotations in native shape, refuses newer files and records learning events', async () => {
  const root = await mkdtemp(join(tmpdir(), 'freddie-html-annotations-'))
  roots.push(root)
  const store = new FreddieStore(root)
  await store.initialize()
  await store.addPaper({ id: ids.paper, title: 'Page', authors: [], categories: [], tags: [], abstract: '', isFavorite: false, createdAt: date, modifiedAt: date },
    [{ id: ids.html, paperId: ids.paper, kind: 'html', source: 'webPage', filename: 'paper.html', createdAt: date }])
  const annotations = new HtmlAnnotationStore(store)
  expect(await annotations.list(ids.paper, ids.html)).toEqual({ records: [], writable: true })

  const record: HtmlAnnotationRecord = {
    id: ids.record, kind: 'highlight', color: 'yellow', htmlSelector: 'rp-path:1', quote: 'attention  is all', prefix: 'p', suffix: 's',
    createdAt: '2026-10-01T00:00:00.123Z', modifiedAt: '2026-10-01T00:00:00.123Z'
  }
  const saved = await annotations.save(ids.paper, ids.html, [record, record, { ...record, id: 'not-a-uuid' }])
  expect(saved).toHaveLength(1)
  const path = annotations.sidecarPath(ids.paper, ids.html)
  expect(path.endsWith(join('notes', `html-annotations-${ids.html.toUpperCase()}.json`))).toBe(true)
  const file = JSON.parse(await readFile(path, 'utf8'))
  expect(Object.keys(file)).toEqual(['annotations', 'attachmentID', 'modifiedAt', 'paperID', 'version'])
  expect(file.version).toBe(1)
  expect(file.annotations[0].id).toBe(ids.record.toUpperCase())
  expect(file.annotations[0].createdAt).toBe('2026-10-01T00:00:00Z')

  const [event] = htmlAnnotationEvents(ids.paper, ids.html, (await annotations.list(ids.paper, ids.html)).records)
  expect(event).toMatchObject({ kind: 'highlight', quote: 'attention is all', htmlSelector: 'rp-path:1', subject: `html-annotation/${ids.record.toUpperCase()}` })

  await writeFile(path, JSON.stringify({ ...file, version: 2 }))
  const newer = await annotations.list(ids.paper, ids.html)
  expect(newer.writable).toBe(false)
  expect(newer.records).toHaveLength(1)
  await expect(annotations.save(ids.paper, ids.html, [])).rejects.toThrow()
  expect(JSON.parse(await readFile(path, 'utf8')).version).toBe(2)
})
