import cssWorker from 'monaco-editor/language/css/css.worker.js?worker'
import htmlWorker from 'monaco-editor/language/html/html.worker.js?worker'
import jsonWorker from 'monaco-editor/language/json/json.worker.js?worker'
import tsWorker from 'monaco-editor/language/typescript/ts.worker.js?worker'
import editorWorker from 'monaco-editor/editor/editor.worker.js?worker'
import * as monaco from 'monaco-editor'
import '../../node_modules/monaco-editor/min/vs/editor/editor.main.css'

let ready = false

export function ensureMonaco() {
  if (ready) return
  ready = true
  self.MonacoEnvironment = {
    getWorker(_workerId, label) {
      if (label === 'json') return new jsonWorker()
      if (label === 'css' || label === 'scss' || label === 'less') return new cssWorker()
      if (label === 'html' || label === 'handlebars' || label === 'razor') return new htmlWorker()
      if (label === 'typescript' || label === 'javascript') return new tsWorker()
      return new editorWorker()
    },
  }
  monaco.editor.defineTheme('super-agent', {
    base: 'vs-dark',
    inherit: true,
    rules: [
      { token: 'comment', foreground: '6e6e6e', fontStyle: 'italic' },
      { token: 'string', foreground: 'c8c8c8' },
      { token: 'regexp', foreground: 'c8c8c8' },
      { token: 'keyword', foreground: 'ffffff' },
      { token: 'number', foreground: 'bdbdbd' },
      { token: 'type', foreground: 'e8e8e8' },
      { token: 'identifier', foreground: 'd4d4d4' },
      { token: 'delimiter', foreground: 'dcdcdc' },
      { token: 'operator', foreground: 'dcdcdc' },
    ],
    colors: {
      'editor.background': '#0c0c0c',
      'editor.foreground': '#f3f3f3',
      'editorLineNumber.foreground': '#5a5a5a',
      'editorLineNumber.activeForeground': '#f3f3f3',
      'editor.selectionBackground': '#ffffff24',
      'editor.inactiveSelectionBackground': '#ffffff14',
      'editor.lineHighlightBackground': '#ffffff0a',
      'editorCursor.foreground': '#ffffff',
      'editorWidget.background': '#141414',
      'editorSuggestWidget.background': '#141414',
      'editorSuggestWidget.foreground': '#f3f3f3',
      'editorSuggestWidget.selectedBackground': '#ffffff14',
      'minimap.background': '#0c0c0c',
      'editorGutter.background': '#0c0c0c',
      'editorIndentGuide.background1': '#2a2a2a',
      'editorIndentGuide.activeBackground1': '#3a3a3a',
      'editorBracketHighlight.foreground1': '#f3f3f3',
      'editorBracketHighlight.foreground2': '#c8c8c8',
      'editorBracketHighlight.foreground3': '#9a9a9a',
      'editorBracketHighlight.foreground4': '#d4d4d4',
      'editorBracketHighlight.foreground5': '#b0b0b0',
      'editorBracketHighlight.foreground6': '#e0e0e0',
      'editorBracketHighlight.unexpectedBracket.foreground': '#f3f3f3',
      focusBorder: '#ffffff55',
    },
  })
}

export { monaco }
