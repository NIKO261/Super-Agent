/**
 * pytest-xdist loop flags that never appear as their own argv word.
 *
 * pytest prepends `PYTEST_ADDOPTS`, then the `addopts` ini value. `--override-ini`
 * / `-o addopts=...` replaces that ini value and does not remove flags that were
 * already in the environment. A stopped loop can still exit 0, so any of those
 * sources that enable `-f` / `--looponfail` is not one finished test run.
 *
 * `-f` stays out of the global no-run set: Maven uses it as a file, `--lf` is a
 * one-shot pytest filter, and `python -m unittest -f` is failfast.
 */

import { joinPath, parentPath } from '../lib/paths'

export type PytestLoopSources = {
  /** `PYTEST_ADDOPTS`, exactly as pytest will shell-split it. Empty means unset. */
  envAddopts?: string
  /**
   * `addopts` from the config file pytest would load.
   * Omitted when that file has no addopts. An override on the command replaces this.
   */
  configAddopts?: string
}

/** POSIX `shlex.split`: quotes and backslashes, `#` is not a comment. */
function splitShell(text: string): string[] {
  const words: string[] = []
  let current = ''
  let quote: '"' | "'" | null = null
  let active = false
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]!
    if (quote === "'") {
      if (char === "'") quote = null
      else current += char
      active = true
      continue
    }
    if (quote === '"') {
      if (char === '\\' && index + 1 < text.length) {
        current += text[index + 1]
        index += 1
        active = true
        continue
      }
      if (char === '"') quote = null
      else current += char
      active = true
      continue
    }
    if (char === '\\' && index + 1 < text.length) {
      current += text[index + 1]
      index += 1
      active = true
      continue
    }
    if (char === '"' || char === "'") {
      quote = char
      active = true
      continue
    }
    if (char === ' ' || char === '\t' || char === '\n' || char === '\r') {
      if (active) {
        words.push(current)
        current = ''
        active = false
      }
      continue
    }
    current += char
    active = true
  }
  if (active) words.push(current)
  return words
}

/**
 * True when one of these words enables pytest-xdist's loop.
 * `--looponfail=false` does not. `--lf`, `--ff`, and a longer `-f…` name do not.
 */
function argsEnableLoop(args: readonly string[]): boolean {
  for (const word of args) {
    if (word === '-f') return true
    const eq = word.indexOf('=')
    const flag = (eq === -1 ? word : word.slice(0, eq)).toLowerCase()
    if (flag !== '--looponfail') continue
    const value = eq === -1 ? undefined : word.slice(eq + 1).toLowerCase()
    if (value !== 'false') return true
  }
  return false
}

type OverrideSpec = { key: string; value: string; consumeNext: boolean }

/** `-o` / `--override-ini` value, or undefined when this word is not that flag. */
function overrideSpec(word: string, next: string | undefined): OverrideSpec | undefined {
  let raw: string | undefined
  let consumeNext = false
  if (word === '-o' || word === '--override-ini') {
    if (next === undefined) return undefined
    raw = next
    consumeNext = true
  } else if (word.startsWith('--override-ini=')) {
    raw = word.slice('--override-ini='.length)
  } else if (word.startsWith('-o=')) {
    raw = word.slice('-o='.length)
  } else if (word.startsWith('-o') && !word.startsWith('--') && word.includes('=')) {
    raw = word.slice(2)
  } else {
    return undefined
  }
  const eq = raw.indexOf('=')
  if (eq === -1) return { key: '', value: '', consumeNext }
  return { key: raw.slice(0, eq), value: raw.slice(eq + 1), consumeNext }
}

/**
 * Last `addopts` override in these words.
 * Undefined means the config-file value still applies. An empty string clears it.
 * A later `-o` wins, which is why environment words must come before the command.
 */
function lastAddoptsOverride(args: readonly string[]): string | undefined {
  let seen = false
  let value = ''
  for (let index = 0; index < args.length; index += 1) {
    const spec = overrideSpec(args[index]!, args[index + 1])
    if (!spec) continue
    if (spec.consumeNext) index += 1
    if (spec.key !== 'addopts') continue
    seen = true
    value = spec.value
  }
  return seen ? value : undefined
}

/**
 * Argv pytest would see: config `addopts`, then `PYTEST_ADDOPTS`, then the command,
 * after a command or environment `-o addopts=` replaces the config value.
 * Environment flags stay. An empty override clears the config value.
 */
export function pytestEffectiveArgs(args: readonly string[], sources?: PytestLoopSources): readonly string[] {
  const envArgs = sources?.envAddopts ? splitShell(sources.envAddopts) : []
  const override = lastAddoptsOverride([...envArgs, ...args])
  const configText = override !== undefined ? override : sources?.configAddopts
  const configArgs = configText ? splitShell(configText) : []
  return [...configArgs, ...envArgs, ...args]
}

/** True when the pytest process would stay in `--looponfail`. */
export function pytestArgsLoop(args: readonly string[], sources?: PytestLoopSources): boolean {
  return argsEnableLoop(pytestEffectiveArgs(args, sources))
}

const CONFIG_NAMES = [
  'pytest.toml',
  '.pytest.toml',
  'pytest.ini',
  '.pytest.ini',
  'pyproject.toml',
  'tox.ini',
  'setup.cfg',
] as const

export type PytestConfigMatch = { matches: boolean; addopts?: string }

export type PytestConfigLookup = {
  exists(path: string): Promise<boolean>
  /** File text. Undefined when the path is missing or is a directory. */
  read(path: string): Promise<string | undefined>
}

function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
}

function iniSectionBody(text: string, header: string): string | null {
  const lines = stripBom(text).split(/\r?\n/)
  let body: string[] | null = null
  for (const line of lines) {
    const trimmed = line.trim()
    if (trimmed.startsWith('[') && trimmed.endsWith(']') && !trimmed.slice(1, -1).includes('[')) {
      if (body) break
      if (trimmed.slice(1, -1).trim() === header) body = []
      continue
    }
    if (body) body.push(line)
  }
  return body ? body.join('\n') : null
}

function iniKey(body: string, key: string): string | undefined {
  const lines = body.split('\n')
  let value: string | undefined
  let capturing = false
  for (const line of lines) {
    if (!capturing) {
      const trimmed = line.trim()
      if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith(';')) continue
      const eq = line.indexOf('=')
      if (eq === -1) continue
      if (line.slice(0, eq).trim() !== key) continue
      value = line.slice(eq + 1).trim()
      capturing = true
      continue
    }
    if (line.startsWith(' ') || line.startsWith('\t')) {
      const extra = line.trim()
      if (extra && !extra.startsWith('#') && !extra.startsWith(';')) value = value ? `${value}\n${extra}` : extra
      continue
    }
    break
  }
  return value
}

function iniMatch(text: string, always: boolean, header: string): PytestConfigMatch {
  const body = iniSectionBody(text, header)
  if (!always && body === null) return { matches: false }
  if (body === null) return { matches: true }
  const addopts = iniKey(body, 'addopts')
  return addopts === undefined ? { matches: true } : { matches: true, addopts }
}

function shellQuote(token: string): string {
  if (/^[\w@%+=:,./-]*$/.test(token)) return token
  return `'${token.replaceAll("'", "'\\''")}'`
}

function addoptsText(value: string | readonly string[]): string {
  return typeof value === 'string' ? value : value.map(shellQuote).join(' ')
}

/** Table body after `[header]`, until the next table header. Null when the header is absent. */
function tomlTableBody(text: string, header: string): string | null {
  const lines = stripBom(text).split(/\r?\n/)
  let collecting = false
  const body: string[] = []
  for (const line of lines) {
    const headerMatch = /^\s*\[([^[\]]+)]\s*(?:#.*)?$/.exec(line)
    if (headerMatch) {
      if (collecting) break
      if (headerMatch[1]!.trim() === header) collecting = true
      continue
    }
    if (collecting) body.push(line)
  }
  return collecting ? body.join('\n') : null
}

function skipTomlSpace(text: string, index: number): number {
  let cursor = index
  while (cursor < text.length) {
    const char = text[cursor]!
    if (char === ' ' || char === '\t' || char === '\n' || char === '\r') {
      cursor += 1
      continue
    }
    if (char === '#') {
      while (cursor < text.length && text[cursor] !== '\n') cursor += 1
      continue
    }
    break
  }
  return cursor
}

function readTomlString(text: string, index: number): { value: string; next: number } | null {
  const opener = text.startsWith('"""', index) ? '"""' : text.startsWith("'''", index) ? "'''" : text[index]
  if (opener !== '"' && opener !== "'" && opener !== '"""' && opener !== "'''") return null
  const quote = opener === '"""' || opener === '"' ? '"' : "'"
  const triple = opener.length === 3
  let cursor = index + opener.length
  let value = ''
  while (cursor < text.length) {
    if (triple && text.startsWith(opener, cursor)) return { value, next: cursor + opener.length }
    if (!triple && text[cursor] === quote) return { value, next: cursor + 1 }
    if (quote === '"' && text[cursor] === '\\' && cursor + 1 < text.length) {
      const escaped = text[cursor + 1]!
      const mapped = escaped === 'n' ? '\n' : escaped === 't' ? '\t' : escaped === 'r' ? '\r' : escaped
      value += mapped
      cursor += 2
      continue
    }
    value += text[cursor]
    cursor += 1
  }
  return null
}

function readTomlArray(text: string, index: number): { value: string[]; next: number } | null {
  if (text[index] !== '[') return null
  const items: string[] = []
  let cursor = index + 1
  while (cursor < text.length) {
    cursor = skipTomlSpace(text, cursor)
    if (text[cursor] === ']') return { value: items, next: cursor + 1 }
    const item = readTomlString(text, cursor)
    if (!item) return null
    items.push(item.value)
    cursor = skipTomlSpace(text, item.next)
    if (text[cursor] === ',') {
      cursor += 1
      continue
    }
    if (text[cursor] === ']') return { value: items, next: cursor + 1 }
    return null
  }
  return null
}

function tomlAddopts(body: string): string | undefined {
  const lines = body.split('\n')
  let pending = ''
  let capturing = false
  for (const line of lines) {
    if (!capturing) {
      const match = /^\s*addopts\s*=\s*(.*)$/.exec(line)
      if (!match) continue
      pending = match[1] ?? ''
      capturing = true
    } else {
      pending += `\n${line}`
    }
    const start = skipTomlSpace(pending, 0)
    const array = pending[start] === '[' ? readTomlArray(pending, start) : null
    const scalar = array ? null : readTomlString(pending, start)
    const parsed = array ?? scalar
    if (!parsed) continue
    const rest = skipTomlSpace(pending, parsed.next)
    if (rest === pending.length) return addoptsText(parsed.value)
  }
  return undefined
}

function toolPytestMatch(text: string): PytestConfigMatch {
  const nativeBody = tomlTableBody(text, 'tool.pytest')
  const iniBody = tomlTableBody(text, 'tool.pytest.ini_options')
  const nativeAddopts = nativeBody === null ? undefined : tomlAddopts(nativeBody)
  const nativeHasKeys = nativeBody !== null && nativeBody.split('\n').some((line) => {
    const trimmed = line.trim()
    return trimmed.length > 0 && !trimmed.startsWith('#') && /^\s*[A-Za-z0-9_-]+\s*=/.test(line)
  })
  if (nativeHasKeys && iniBody !== null) return { matches: true }
  if (nativeHasKeys) {
    return nativeAddopts === undefined ? { matches: true } : { matches: true, addopts: nativeAddopts }
  }
  if (iniBody !== null) {
    const addopts = tomlAddopts(iniBody)
    return addopts === undefined ? { matches: true } : { matches: true, addopts }
  }
  return { matches: false }
}

function pytestTomlMatch(text: string): PytestConfigMatch {
  const body = tomlTableBody(text, 'pytest')
  if (body === null) return { matches: true }
  const addopts = tomlAddopts(body)
  return addopts === undefined ? { matches: true } : { matches: true, addopts }
}

/** How pytest reads a discovered config file. The name is the file's base name. */
export function matchPytestConfigFile(name: string, text: string): PytestConfigMatch {
  switch (name) {
    case 'pytest.toml':
    case '.pytest.toml':
      return pytestTomlMatch(text)
    case 'pytest.ini':
    case '.pytest.ini':
      return iniMatch(text, true, 'pytest')
    case 'pyproject.toml':
      return toolPytestMatch(text)
    case 'tox.ini':
      return iniMatch(text, false, 'pytest')
    case 'setup.cfg':
      if (iniSectionBody(text, 'pytest') !== null && iniSectionBody(text, 'tool:pytest') === null) return { matches: true }
      return iniMatch(text, false, 'tool:pytest')
    default:
      return { matches: false }
  }
}

/** `-c` file whose name is not one of the seven pytest looks up on its own. */
function matchExplicitConfig(path: string, text: string): PytestConfigMatch {
  const name = path.split('/').pop() ?? path
  if (CONFIG_NAMES.includes(name as (typeof CONFIG_NAMES)[number])) return matchPytestConfigFile(name, text)
  if (name.endsWith('.toml')) return matchExplicitToml(text)
  if (name.endsWith('.ini')) return iniMatch(text, false, 'pytest')
  if (name.endsWith('.cfg')) return matchPytestConfigFile('setup.cfg', text)
  return { matches: false }
}

/**
 * A custom TOML file uses `[pytest]`, or the pyproject tables, but not both.
 * Neither table still counts: pytest then runs with an empty config.
 */
function matchExplicitToml(text: string): PytestConfigMatch {
  const tool = toolPytestMatch(text)
  const hasPytestTable = tomlTableBody(text, 'pytest') !== null
  if (tool.matches && hasPytestTable) return { matches: true }
  if (tool.matches) return tool
  if (hasPytestTable) return pytestTomlMatch(text)
  return { matches: true }
}

function workspacePath(token: string, cwd = ''): string | null {
  const file = token.split('::')[0] ?? ''
  if (!file || file.startsWith('-')) return null
  try {
    return joinPath(cwd, file)
  } catch {
    return null
  }
}

/**
 * Pytest options that take the next argv word.
 * `get_dirs_from_args` only sees positionals, after argparse has consumed these.
 * `--flag=value` keeps the value on the flag. `-W` stays uppercase; long names do not.
 * `--lf` and `-f` are absent on purpose: the following word is still a collection path.
 * `--cache-show` takes an optional glob and lives in the optional set below.
 */
const PYTEST_FLAGS_WITH_VALUE = new Set([
  '-c',
  '-k',
  '-m',
  '-n',
  '-o',
  '-p',
  '-r',
  '-W',
  '--assert',
  '--basetemp',
  '--capture',
  '--code-highlight',
  '--color',
  '--config-file',
  '--confcutdir',
  '--deselect',
  '--dist',
  '--doctest-glob',
  '--doctest-report',
  '--durations',
  '--durations-min',
  '--ignore',
  '--ignore-glob',
  '--import-mode',
  '--junit-prefix',
  '--junit-xml',
  '--junitprefix',
  '--junitxml',
  '--last-failed-no-failures',
  '--lfnf',
  '--log-auto-indent',
  '--log-cli-date-format',
  '--log-cli-format',
  '--log-cli-level',
  '--log-date-format',
  '--log-disable',
  '--log-file',
  '--log-file-date-format',
  '--log-file-format',
  '--log-file-level',
  '--log-file-mode',
  '--log-format',
  '--log-level',
  '--max-warnings',
  '--max-worker-restart',
  '--maxfail',
  '--numprocesses',
  '--override-ini',
  '--pastebin',
  '--pdbcls',
  '--pythonwarnings',
  '--report-chars',
  '--rootdir',
  '--rsyncdir',
  '--rsyncignore',
  '--show-capture',
  '--tb',
  '--tx',
  '--verbosity',
])

/**
 * Pytest options with an optional value (`nargs='?'`).
 * `--cache-show` is the core one: the following word is a glob, not a path,
 * unless that word is another option or the glob is attached with `=`.
 */
const PYTEST_FLAGS_WITH_OPTIONAL_VALUE = new Set(['--cache-show'])

/** The next word is a new pytest option, so an optional value does not consume it. A lone `-` is not an option. */
function nextIsPytestOption(next: string | undefined): boolean {
  return next !== undefined && next.startsWith('-') && next !== '-'
}

/**
 * A value-taking pytest option. Undefined when this word is not one of those flags.
 * A required value consumes the next word unless it is already attached with `=`.
 * An optional value consumes the next word only when the flag has no `=` and
 * that word is present and is not another option.
 */
function pytestOptionValue(word: string, next?: string): { consumeNext: boolean } | undefined {
  if (!word.startsWith('-') || word === '-' || word === '--') return undefined
  const eq = word.indexOf('=')
  const raw = eq === -1 ? word : word.slice(0, eq)
  const flag = raw.startsWith('--') ? raw.toLowerCase() : raw
  if (PYTEST_FLAGS_WITH_OPTIONAL_VALUE.has(flag)) {
    return { consumeNext: eq === -1 && next !== undefined && !nextIsPytestOption(next) }
  }
  if (!PYTEST_FLAGS_WITH_VALUE.has(flag)) return undefined
  return { consumeNext: eq === -1 }
}

/** Last `-c` / `--config-file` on the pytest argv. Undefined when the command does not set one. */
function configFileArg(args: readonly string[]): string | undefined {
  let found: string | undefined
  for (let index = 0; index < args.length; index += 1) {
    const word = args[index]!
    if (word === '-c' || word === '--config-file') {
      const next = args[index + 1]
      if (next !== undefined) {
        found = next
        index += 1
      }
      continue
    }
    if (word.startsWith('--config-file=')) {
      found = word.slice('--config-file='.length)
      continue
    }
    if (word.startsWith('-c=')) found = word.slice('-c='.length)
  }
  return found
}

async function pathKind(lookup: PytestConfigLookup, path: string): Promise<'file' | 'dir' | 'missing'> {
  if ((await lookup.read(path)) !== undefined) return 'file'
  if (await lookup.exists(path)) return 'dir'
  return 'missing'
}

async function pushArgDir(dirs: string[], lookup: PytestConfigLookup, token: string, cwd: string): Promise<void> {
  const path = workspacePath(token, cwd)
  if (path === null) return
  const kind = await pathKind(lookup, path)
  if (kind === 'missing') return
  dirs.push(kind === 'file' ? parentPath(path) : path)
}

/**
 * Directories of the collection paths pytest would use to find a config file.
 * Values of options such as `--rootdir tests` are not paths. `--` ends options.
 * Paths are resolved from `cwd` and anything that escapes the workspace is dropped.
 */
async function argDirs(args: readonly string[], lookup: PytestConfigLookup, cwd: string): Promise<string[]> {
  const dirs: string[] = []
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!
    if (arg === '--') {
      for (const rest of args.slice(index + 1)) await pushArgDir(dirs, lookup, rest, cwd)
      break
    }
    const option = pytestOptionValue(arg, args[index + 1])
    if (option) {
      if (option.consumeNext) index += 1
      continue
    }
    if (arg.startsWith('-')) continue
    await pushArgDir(dirs, lookup, arg, cwd)
  }
  return dirs
}

function isInside(parent: string, child: string): boolean {
  return parent === child || parent === '' || child.startsWith(`${parent}/`)
}

function sharedDir(left: string, right: string): string {
  if (!left || !right) return ''
  const a = left.split('/')
  const b = right.split('/')
  const shared: string[] = []
  for (let index = 0; index < a.length && index < b.length; index += 1) {
    if (a[index] !== b[index]) break
    shared.push(a[index]!)
  }
  return shared.join('/')
}

function commonAncestor(dirs: readonly string[]): string {
  if (dirs.length === 0) return ''
  let ancestor = dirs[0]!
  for (const dir of dirs.slice(1)) {
    if (isInside(ancestor, dir)) continue
    if (isInside(dir, ancestor)) {
      ancestor = dir
      continue
    }
    ancestor = sharedDir(ancestor, dir)
  }
  return ancestor
}

type Located = { addopts?: string }

async function locate(starts: readonly string[], lookup: PytestConfigLookup): Promise<Located | null> {
  let fallback: Located | null = null
  for (const start of starts) {
    let dir = start
    for (;;) {
      for (const name of CONFIG_NAMES) {
        const path = dir ? `${dir}/${name}` : name
        const text = await lookup.read(path)
        if (text === undefined) continue
        if (name === 'pyproject.toml' && fallback === null) fallback = {}
        const matched = matchPytestConfigFile(name, text)
        if (matched.matches) return { addopts: matched.addopts }
      }
      if (dir === '') break
      dir = parentPath(dir)
    }
  }
  return fallback
}

async function hasSetupPy(start: string, lookup: PytestConfigLookup): Promise<boolean> {
  let dir = start
  for (;;) {
    const path = dir ? `${dir}/setup.py` : 'setup.py'
    if ((await lookup.read(path)) !== undefined) return true
    if (dir === '') return false
    dir = parentPath(dir)
  }
}

/**
 * `addopts` from the config file pytest would load for this argv.
 * Collection paths and `-c` are resolved from `cwd` (a wrapper directory, or the
 * workspace root). With no collection path, search starts at that directory and
 * walks up. The search stays inside the workspace. Undefined means no addopts
 * applies (no file, a file with no addopts, or `-c` pointing at something else).
 */
export async function discoverPytestConfigAddopts(
  args: readonly string[],
  lookup: PytestConfigLookup,
  cwd = '',
): Promise<string | undefined> {
  const start = cwd && (await pathKind(lookup, cwd)) === 'dir' ? cwd : ''
  const explicit = configFileArg(args)
  if (explicit !== undefined) {
    const path = workspacePath(explicit, start)
    if (path === null) return undefined
    const text = await lookup.read(path)
    if (text === undefined) return undefined
    const matched = matchExplicitConfig(path, text)
    return matched.matches ? matched.addopts : undefined
  }
  const dirs = await argDirs(args, lookup, start)
  const ancestor = dirs.length === 0 ? start : commonAncestor(dirs)
  const found = await locate([ancestor], lookup)
  if (found) return found.addopts
  if (await hasSetupPy(ancestor, lookup)) return undefined
  if (dirs.length === 0 || (dirs.length === 1 && dirs[0] === ancestor)) return undefined
  const nested = await locate(dirs, lookup)
  return nested?.addopts
}
