import { useEffect, useRef } from 'react'
import { Compartment, EditorState, type Extension } from '@codemirror/state'
import { EditorView, drawSelection, keymap, placeholder as placeholderExtension } from '@codemirror/view'
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands'
import { HighlightStyle, StreamLanguage, indentUnit, syntaxHighlighting, type StreamParser } from '@codemirror/language'
import { tags } from '@lezer/highlight'

// Native `PracticeCodeEditor`: a plain code field for a cell (Python), a page's source (HTML)
// or a text cell (prose), with light highlighting. ⌘↩ runs, ⇧↩ runs and moves on.

export type CodeLanguage = 'python' | 'html' | 'prose'

const pythonKeywords = new Set([
  'False', 'None', 'True', 'and', 'as', 'assert', 'async', 'await', 'break', 'class', 'continue', 'def', 'del', 'elif', 'else',
  'except', 'finally', 'for', 'from', 'global', 'if', 'import', 'in', 'is', 'lambda', 'nonlocal', 'not', 'or', 'pass', 'raise',
  'return', 'try', 'while', 'with', 'yield', 'match', 'case'
])
const pythonBuiltins = new Set(['print', 'len', 'range', 'list', 'dict', 'set', 'tuple', 'int', 'float', 'str', 'bool', 'sum', 'min', 'max', 'abs', 'enumerate', 'zip', 'map', 'filter', 'sorted', 'isinstance', 'type', 'super', 'self'])

interface PythonState { string?: string }

const pythonParser: StreamParser<PythonState> = {
  name: 'python',
  startState: () => ({}),
  token(stream, state) {
    if (state.string) {
      const quote = state.string
      while (!stream.eol()) {
        if (stream.match(quote)) {
          state.string = undefined
          return 'string'
        }
        if (stream.next() === '\\') stream.next()
      }
      return 'string'
    }
    if (stream.eatSpace()) return null
    if (stream.match('#')) {
      stream.skipToEnd()
      return 'comment'
    }
    const triple = stream.match(/^[rbfu]{0,2}("""|''')/i) as RegExpMatchArray | null
    if (triple) {
      state.string = triple[1]
      return this.token!(stream, state)
    }
    if (stream.match(/^[rbfu]{0,2}"(?:[^"\\]|\\.)*"?/i) || stream.match(/^[rbfu]{0,2}'(?:[^'\\]|\\.)*'?/i)) return 'string'
    if (stream.match(/^(?:0[xob][\da-f_]+|\d[\d_]*\.?[\d_]*(?:e[+-]?\d+)?j?)/i)) return 'number'
    if (stream.match(/^@[\w.]+/)) return 'meta'
    const word = stream.match(/^[A-Za-z_]\w*/) as RegExpMatchArray | null
    if (word) {
      if (pythonKeywords.has(word[0])) return 'keyword'
      if (pythonBuiltins.has(word[0])) return 'builtin'
      return 'variableName'
    }
    stream.next()
    return null
  }
}

interface HTMLState { inTag: boolean; comment: boolean; string?: string }

const htmlParser: StreamParser<HTMLState> = {
  name: 'html',
  startState: () => ({ inTag: false, comment: false }),
  token(stream, state) {
    if (state.comment) {
      if (stream.skipTo('-->')) {
        stream.match('-->')
        state.comment = false
      } else {
        stream.skipToEnd()
      }
      return 'comment'
    }
    if (state.string) {
      const quote = state.string
      if (stream.skipTo(quote)) {
        stream.next()
        state.string = undefined
      } else {
        stream.skipToEnd()
      }
      return 'string'
    }
    if (state.inTag) {
      if (stream.eatSpace()) return null
      if (stream.match('/>') || stream.eat('>')) {
        state.inTag = false
        return 'angleBracket'
      }
      const quote = stream.next()
      if (quote === '"' || quote === "'") {
        state.string = quote
        return this.token!(stream, state)
      }
      stream.backUp(1)
      if (stream.match(/^[^\s=>/"']+/)) return 'attributeName'
      stream.next()
      return null
    }
    if (stream.match('<!--')) {
      state.comment = true
      return 'comment'
    }
    if (stream.match(/^<\/?[A-Za-z][\w:-]*/) || stream.match(/^<!doctype/i)) {
      state.inTag = true
      return 'tagName'
    }
    stream.next()
    while (!stream.eol() && stream.peek() !== '<') stream.next()
    return null
  }
}

const highlighting = HighlightStyle.define([
  { tag: tags.keyword, color: 'var(--code-keyword)' },
  { tag: [tags.string, tags.special(tags.string)], color: 'var(--code-string)' },
  { tag: tags.comment, color: 'var(--code-comment)', fontStyle: 'italic' },
  { tag: tags.number, color: 'var(--code-number)' },
  { tag: [tags.standard(tags.variableName), tags.meta], color: 'var(--code-builtin)' },
  { tag: tags.tagName, color: 'var(--code-keyword)' },
  { tag: tags.attributeName, color: 'var(--code-builtin)' },
  { tag: tags.angleBracket, color: 'var(--code-comment)' }
])

function languageExtension(language: CodeLanguage): Extension {
  if (language === 'prose') return []
  const stream = StreamLanguage.define(language === 'python' ? pythonParser : htmlParser)
  return [stream, syntaxHighlighting(highlighting), indentUnit.of(language === 'python' ? '    ' : '  ')]
}

export interface CodeEditorProps {
  value: string
  /** Changes when Freddie (not the reader) rewrote the text: the editor takes `value` again. */
  revision?: number
  language?: CodeLanguage
  editable?: boolean
  placeholder?: string
  label?: string
  onChange?: (text: string) => void
  onRun?: () => void
  onRunAndAdvance?: () => void
  onFocusChange?: (focused: boolean) => void
  /** Increments to focus the editor. */
  focusToken?: number
}

export function CodeEditor({ value, revision = 0, language = 'python', editable = true, placeholder, label, onChange, onRun, onRunAndAdvance, onFocusChange, focusToken = 0 }: CodeEditorProps): JSX.Element {
  const host = useRef<HTMLDivElement>(null)
  const view = useRef<EditorView>()
  const handlers = useRef({ onChange, onRun, onRunAndAdvance, onFocusChange })
  handlers.current = { onChange, onRun, onRunAndAdvance, onFocusChange }
  const editableCompartment = useRef(new Compartment())
  const applied = useRef({ value, revision })

  useEffect(() => {
    if (!host.current) return
    const editor = new EditorView({
      parent: host.current,
      state: EditorState.create({
        doc: value,
        extensions: [
          history(),
          drawSelection(),
          keymap.of([
            { key: 'Mod-Enter', run: () => { handlers.current.onRun?.(); return Boolean(handlers.current.onRun) } },
            { key: 'Shift-Enter', run: () => { handlers.current.onRunAndAdvance?.(); return Boolean(handlers.current.onRunAndAdvance) } },
            indentWithTab,
            ...defaultKeymap,
            ...historyKeymap
          ]),
          languageExtension(language),
          EditorView.lineWrapping,
          placeholder ? placeholderExtension(placeholder) : [],
          editableCompartment.current.of([EditorView.editable.of(editable), EditorState.readOnly.of(!editable)]),
          EditorView.contentAttributes.of({ 'aria-label': label ?? '', spellcheck: language === 'prose' ? 'true' : 'false', autocapitalize: 'off', autocorrect: 'off' }),
          EditorView.updateListener.of((update) => {
            if (update.docChanged) {
              const text = update.state.doc.toString()
              applied.current = { ...applied.current, value: text }
              handlers.current.onChange?.(text)
            }
            if (update.focusChanged) handlers.current.onFocusChange?.(update.view.hasFocus)
          })
        ]
      })
    })
    view.current = editor
    return () => {
      editor.destroy()
      view.current = undefined
    }
    // The language is fixed for an editor's life.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [language])

  // Freddie's own rewrites (streamed code, an accepted fix) replace the text; the reader's
  // typing echoed back through the main process does not.
  useEffect(() => {
    const editor = view.current
    if (!editor) return
    if (revision === applied.current.revision && value === applied.current.value) return
    const forced = revision !== applied.current.revision
    applied.current = { value, revision }
    if (!forced && editor.hasFocus) return
    const current = editor.state.doc.toString()
    if (current !== value) editor.dispatch({ changes: { from: 0, to: current.length, insert: value } })
  }, [value, revision])

  useEffect(() => {
    view.current?.dispatch({ effects: editableCompartment.current.reconfigure([EditorView.editable.of(editable), EditorState.readOnly.of(!editable)]) })
  }, [editable])

  useEffect(() => {
    if (focusToken) view.current?.focus()
  }, [focusToken])

  return <div ref={host} className={`practice-code-editor language-${language} ${editable ? '' : 'read-only'}`} />
}
