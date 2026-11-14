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
      { token: 'comment', foreground: '7f866f', fontStyle: 'italic' },
      { token: 'string', foreground: 'e2b657' },
      { token: 'keyword', foreground: 'd6ff4a' },
      { token: 'number', foreground: 'f0a07a' },
      { token: 'type', foreground: 'c9b6ff' },
      { token: 'identifier', foreground: 'ebe8df' },
    ],
    colors: {
      'editor.background': '#10110e',
      'editor.foreground': '#ebe8df',
      'editorLineNumber.foreground': '#5c5f56',
      'editorLineNumber.activeForeground': '#d6ff4a',
      'editor.selectionBackground': '#d6ff4a33',
      'editor.inactiveSelectionBackground': '#d6ff4a1f',
      'editor.lineHighlightBackground': '#ffffff0c',
      'editorCursor.foreground': '#d6ff4a',
      'editorWidget.background': '#171910',
      'editorSuggestWidget.background': '#171910',
      'editorSuggestWidget.foreground': '#ebe8df',
      'editorSuggestWidget.selectedBackground': '#d6ff4a22',
      'minimap.background': '#10110e',
      'editorGutter.background': '#10110e',
      'editorIndentGuide.background1': '#2a2c2620',
      'editorIndentGuide.activeBackground1': '#3d4036',
      focusBorder: '#d6ff4a88',
    },
  })
}

export { monaco }
