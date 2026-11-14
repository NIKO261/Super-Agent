const BY_EXT: Record<string, string> = {
  js: 'javascript',
  jsx: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  ts: 'typescript',
  tsx: 'typescript',
  json: 'json',
  md: 'markdown',
  css: 'css',
  html: 'html',
  rs: 'rust',
  py: 'python',
  toml: 'ini',
  yml: 'yaml',
  yaml: 'yaml',
  ps1: 'powershell',
  sh: 'shell',
  xml: 'xml',
  svg: 'xml',
  txt: 'plaintext',
}

export function languageOf(path: string): string {
  const name = path.split('/').pop() ?? path
  if (name === 'package.json') return 'json'
  const ext = name.includes('.') ? name.split('.').pop()!.toLowerCase() : ''
  return BY_EXT[ext] ?? 'plaintext'
}
