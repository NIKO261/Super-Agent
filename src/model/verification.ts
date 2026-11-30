/**
 * In-memory execution evidence.
 *
 * One slot remembers the last finished command. Another remembers the last command that
 * actually ran and was recognizably a test runner. The exit code is the evidence. Output is
 * clipped for the tooltip and is never parsed into a pass or a fail. A finished non-zero
 * exit may keep a mid-log failure line in that clip. A later content edit marks the last
 * command stale the same way as the last test, and records those paths. Nothing here is persisted.
 *
 * A command that throws instead of exiting is not a finished run. `timedOut` is the desktop
 * safety cap (`timeout` or `timeout` plus captured output). `incomplete` is any other throw,
 * such as a spawn failure. Neither has an exit code, so neither is a pass or a fail. A
 * recognized test command still replaces the previous test slot. A rejected or aborted
 * command does not.
 *
 * Commands run through Windows PowerShell (`powershell.exe -Command`), not bash. A compound
 * statement, a pipeline, or a wrapper can exit 0 while the tests failed, so those strings are
 * not test commands.
 *
 * pytest-xdist's loop is not a finished run. `--looponfail` still counts when it arrives
 * through config `addopts`, `PYTEST_ADDOPTS`, or `--override-ini`, not only as its own flag.
 * pytest `--cache-show`, `--fixtures`, `--funcargs`, `--fixtures-per-test`, `--markers`,
 * and `--setup-plan` only display information. `--collect-only` and `--co` do not run tests.
 * Exit 0 is not one finished run, including when the flag arrives through config `addopts`,
 * `PYTEST_ADDOPTS`, or `--override-ini`, using the same argv as `--looponfail`.
 * `--cache-clear` and `--setup-show` still run tests. `--setup-only` is left alone.
 * A package script with a colon segment `watch` (`test:watch`) is the same kind of loop.
 * Stopping it with exit 0 is not one finished test run. `test:watchdog` still is.
 */

import { clipFailedWithin } from '../ax/text'
import { formatPathList } from '../agent/unsaved'
import { normalizePath } from '../lib/paths'
import { pytestArgsLoop, pytestEffectiveArgs, type PytestLoopSources } from './pytest-loop'

export type { PytestLoopSources }

export type CommandDisposition = 'ran' | 'rejected' | 'aborted' | 'timedOut' | 'incomplete'

export type CommandEvidence = {
  command: string
  code: number
  /** Short, clipped output. Never a full transcript. */
  outputExcerpt: string
  at: number
  disposition: CommandDisposition
  /**
   * False once the editor or the workspace changed out from under this run.
   * Omitted means current, so an older record without the field still counts.
   */
  fresh?: boolean
  /**
   * Workspace-relative paths of content changes after this run. Empty when the
   * run is fresh, or when it was already stale at record time. Paths only, never file contents.
   */
  stalePaths?: readonly string[]
  /**
   * `addopts` / `PYTEST_ADDOPTS` that pytest would apply, when the command text
   * does not show them. Absent means classify from the command alone.
   */
  pytestSources?: PytestLoopSources
}

/** A command that actually ran and was recognizably a test runner. `fresh` is always set. */
export type TestEvidence = CommandEvidence & {
  fresh: boolean
}

export type VerificationState = {
  lastCommand: CommandEvidence | null
  lastTest: TestEvidence | null
  /**
   * Bumps on editor and agent edits. The trailing disk sync of a command does not bump it,
   * so files that command itself wrote do not look like a later edit.
   */
  editEpoch: number
}

export type ExecEvidenceInput = {
  command: string
  code: number
  output?: string
  now?: number
  /**
   * Defaults to a command that actually ran. Rejected and aborted runs must say so.
   * `timedOut` and `incomplete` threw and have no process exit code.
   */
  disposition?: CommandDisposition
  /**
   * Whether this run still describes the editor. The store passes false when a buffer is
   * unsaved or an edit landed after the process started. Defaults to true.
   */
  fresh?: boolean
  /** Config and environment addopts for this pytest command. Other runners ignore it. */
  pytestSources?: PytestLoopSources
}

export type WorkspaceChange =
  | string
  | {
      path: string
      /** Directory-only creates are not content changes. Defaults to content. */
      kind?: 'file' | 'content' | 'write' | 'remove' | 'rename' | 'dir' | 'mkdir'
    }

export type VerificationVerdict = {
  /** True only when the command ran and was recognizably a test runner. */
  isTest: boolean
  /** True only when the process actually ran and exited 0. */
  executionOk: boolean
  /** A recognized test runner that actually ran and exited 0. */
  testsPassed: boolean
  /** A recognized test runner that actually ran and did not exit 0. */
  testsFailed: boolean
}

export function emptyVerification(): VerificationState {
  return { lastCommand: null, lastTest: null, editEpoch: 0 }
}

/** Drop both slots when the workspace itself is switched or cleared. */
export function clearVerification(): VerificationState {
  return emptyVerification()
}

const EXCERPT_LIMIT = 180

/**
 * Strip terminal control noise, then clip.
 * The default is a short tail. `keepFailures` is a finished non-zero exit:
 * over the cap, keep mid-log failure lines the same way as `clipFailedPs`.
 * No such line in that omitted middle falls back to the tail.
 * `# +N` is extra and does not count toward `limit`.
 */
export function clipOutput(output: string, limit = EXCERPT_LIMIT, options?: { keepFailures?: boolean }): string {
  const plain = stripControl(output).replace(/\r\n?/g, '\n').trim()
  if (plain.length <= limit) return plain
  if (options?.keepFailures) {
    const kept = clipFailedWithin(plain, limit)
    if (kept !== null) return kept
  }
  return `…${plain.slice(-(limit - 1))}`
}

/** Drop ANSI escapes and other control bytes without a control-character regex. */
function stripControl(text: string): string {
  let out = ''
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index)
    if (code === 27 && text[index + 1] === '[') {
      index += 2
      while (index < text.length && !(text.charCodeAt(index) >= 0x40 && text.charCodeAt(index) <= 0x7e)) index += 1
      continue
    }
    if (code === 13) {
      out += '\n'
      if (text.charCodeAt(index + 1) === 10) index += 1
      continue
    }
    if ((code < 32 && code !== 9 && code !== 10) || code === 127) continue
    out += text[index]
  }
  return out
}

/** PowerShell `#` comments hide the rest of the line. They are not arguments. */
function withoutComments(command: string): string {
  let out = ''
  let quote: '"' | "'" | null = null
  for (let index = 0; index < command.length; index += 1) {
    const char = command[index]!
    if (quote) {
      out += char
      if (char === quote) quote = null
      continue
    }
    if (char === '"' || char === "'") {
      quote = char
      out += char
      continue
    }
    if (char === '#') {
      while (index + 1 < command.length && command[index + 1] !== '\n') index += 1
      continue
    }
    out += char
  }
  return out
}

function tokenize(command: string): string[] {
  const words: string[] = []
  let current = ''
  let quote: '"' | "'" | null = null
  const flush = () => {
    if (!current) return
    words.push(current)
    current = ''
  }
  for (const char of command) {
    if (quote) {
      if (char === quote) quote = null
      else current += char
      continue
    }
    if (char === '"' || char === "'") {
      if (current === '&') flush()
      quote = char
      continue
    }
    if (char === ' ' || char === '\t' || char === '\r') {
      flush()
      continue
    }
    current += char
  }
  flush()
  return words
}

/**
 * Anything that can make PowerShell's process exit code belong to a different statement.
 * A single leading call operator (`& npm`, `& "C:\Program Files\nodejs\npm.cmd"`) is one command.
 * `2>&1` is a redirection. `$()`, backticks, and script blocks can hide another statement.
 */
function hasCommandChain(command: string): boolean {
  let quote: '"' | "'" | null = null
  let started = false
  for (let index = 0; index < command.length; index += 1) {
    const char = command[index]!
    if (quote) {
      if (char === quote) quote = null
      continue
    }
    if (char === '"' || char === "'") {
      quote = char
      started = true
      continue
    }
    if (char === ' ' || char === '\t' || char === '\r') continue
    if (char === '\n' || char === ';') return true
    if (char === '|') return true
    if (char === '&') {
      if (command[index - 1] === '>') continue
      if (!started) {
        started = true
        continue
      }
      return true
    }
    if (char === '$' || char === '`' || char === '@' || char === '(' || char === ')' || char === '{' || char === '}' || char === '<') {
      return true
    }
    started = true
  }
  return false
}

function executable(token: string): string {
  const name = token.replaceAll('\\', '/').split('/').pop() ?? token
  return name
    .toLowerCase()
    .replace(/\.(cmd|exe|bat|ps1)$/, '')
    .replace(/^python[\d.]*$/, 'python')
}

const FLAGS_WITH_VALUE = new Set(['--prefix', '-C', '--dir', '--cwd', '--workspace', '-w', '--filter', '--package', '-p'])

/** Skip leading option words so `npm --silent test` and `npx --yes vitest` still classify. */
function afterFlags(words: readonly string[]): string[] {
  let index = 0
  while (index < words.length) {
    const word = words[index]!
    if (!word.startsWith('-')) break
    index += FLAGS_WITH_VALUE.has(word) && index + 1 < words.length ? 2 : 1
  }
  return words.slice(index)
}

/** Flags that compile or list tests without running them. Exit 0 there is not "tests passed". */
const NO_RUN_FLAGS = new Set([
  '--no-run',
  '--listtests',
  '--list-tests',
  '--collect-only',
  '--co',
  '--list',
  '--help',
  '--version',
  '-h',
  '-?',
])

function onlyListsOrBuilds(args: readonly string[]): boolean {
  return args.some((word) => NO_RUN_FLAGS.has(word.toLowerCase()))
}

/**
 * Watch mode never finishes one test run, so exit 0 is not "tests passed".
 * Kept out of NO_RUN_FLAGS on purpose: `--watch` is not a global no-run flag,
 * and `-w` means something else for uv, poetry, cargo, and an npm workspace.
 * `--watch` and `--watchAll` count, including `=true`, unless the value is `false`.
 * `--watch-path` is Node's path watch. A longer name such as `--watchman` is not.
 * `short` is only vitest, jest, `bun test`, and `node --test`, where `-w` is watch.
 */
function isWatchMode(args: readonly string[], options?: { short?: boolean }): boolean {
  const short = options?.short === true
  for (const word of args) {
    if (short && word === '-w') return true
    const eq = word.indexOf('=')
    const flag = (eq === -1 ? word : word.slice(0, eq)).toLowerCase()
    if (flag === '--watch-path') return true
    if (flag !== '--watch' && flag !== '--watchall') continue
    const value = eq === -1 ? undefined : word.slice(eq + 1).toLowerCase()
    if (value !== 'false') return true
  }
  return false
}

/**
 * `test` and `test:*` name a package script that runs tests once.
 * A colon-separated segment that is exactly `watch` is the `test:watch`
 * convention (`test:unit:watch`, `test:watch:ui`). That process stays up, so
 * exit 0 is not one finished run. `test:watchdog` and `test:watchman` are a
 * longer segment, same as `--watch` versus `--watchman`.
 * CLI `--watch` is still `isWatchMode`, not this name check.
 */
function isTestScript(name: string | undefined): boolean {
  if (!name) return false
  const script = name.toLowerCase()
  if (script !== 'test' && !script.startsWith('test:')) return false
  return !script.split(':').includes('watch')
}

function positional(args: readonly string[]): string | undefined {
  return afterFlags(args)[0]?.toLowerCase()
}

function isDirectRunner(word: string | undefined, args: readonly string[]): boolean {
  const name = word ? executable(word) : ''
  if (name !== 'vitest' && name !== 'jest') return false
  const sub = positional(args)
  if (sub === 'list' || sub === 'init' || sub === 'help') return false
  // Vitest's `watch` and `dev` stay running. Jest has no such subcommand.
  if (name === 'vitest' && (sub === 'watch' || sub === 'dev')) return false
  return !isWatchMode(args, { short: true })
}

function isPackageManagerTest(manager: string, args: readonly string[]): boolean {
  const rest = afterFlags(args)
  const sub = rest[0]?.toLowerCase()
  if (sub === undefined) return false
  // Only `bun test -w` is watch. `-w` after npm, pnpm, or yarn `test` is not.
  if (sub === 'test') return !isWatchMode(rest.slice(1), { short: manager === 'bun' })
  if (sub === 'run' || sub === 'run-script') return isTestScript(rest[1]) && !isWatchMode(rest.slice(2))
  // `npm test:unit` is not a real npm command. Other managers accept the script name.
  if (manager !== 'npm' && isTestScript(sub)) return !isWatchMode(rest.slice(1))
  if (manager !== 'npm' && (sub === 'exec' || sub === 'dlx')) {
    const after = afterFlags(rest.slice(1))
    return isDirectRunner(after[0], after.slice(1))
  }
  return false
}

/**
 * pytest-xdist `-f` / `--looponfail` stays in a loop and reruns after changes.
 * Exit 0 is not one finished test run.
 * Kept out of NO_RUN_FLAGS on purpose: `-f` is a file for Maven and a feature
 * flag for Cargo, and `--lf` / `--ff` are one-shot pytest filters.
 * Only a pytest command uses this, so `python -m unittest -f` (failfast) still finishes.
 * `--looponfail` counts, including `=true`, unless the value is `false`.
 * `-f` is only the exact short flag. A longer name is not this flag.
 * The same flag inside `addopts`, `PYTEST_ADDOPTS`, or `--override-ini addopts=`
 * counts too. An override replaces the config value and leaves the environment flags.
 */
function pytestLoopsOnFail(args: readonly string[], sources?: PytestLoopSources): boolean {
  return pytestArgsLoop(args, sources)
}

/**
 * pytest options that print information and do not run tests.
 * Exit 0 is not one finished test run.
 * Kept out of NO_RUN_FLAGS on purpose: `--fixtures` and `--markers` must not
 * change another runner that happens to use the same word.
 * `--cache-show` takes an optional glob (`--cache-show`, `--cache-show tests`,
 * `--cache-show=*`). `--cache-clear` still runs the tests, so it is not here.
 * `--setup-show` still runs tests. `--setup-only` is left alone.
 * `--setup-plan` only prints the setup plan.
 * `--collect-only` and `--co` stay in the global no-run set for command words.
 * The same flags from config `addopts`, `PYTEST_ADDOPTS`, or `-o addopts=`
 * are read from the effective argv `--looponfail` already assembles.
 * These are presence flags. A following path is not a value of the flag.
 */
const PYTEST_INSPECT_FLAGS = new Set([
  '--cache-show',
  '--fixtures',
  '--funcargs',
  '--fixtures-per-test',
  '--markers',
  '--setup-plan',
])

/** Collect-only on the effective argv. Command-line words stay in NO_RUN_FLAGS. */
const PYTEST_COLLECT_FLAGS = new Set(['--collect-only', '--co'])

function pytestInspectsOnly(args: readonly string[], sources?: PytestLoopSources): boolean {
  for (const word of pytestEffectiveArgs(args, sources)) {
    const eq = word.indexOf('=')
    const flag = (eq === -1 ? word : word.slice(0, eq)).toLowerCase()
    if (PYTEST_INSPECT_FLAGS.has(flag) || PYTEST_COLLECT_FLAGS.has(flag)) return true
  }
  return false
}

/** One finished pytest run: not an inspect or collect display, and not a loop that stays up. */
function pytestIsOneRun(args: readonly string[], sources?: PytestLoopSources): boolean {
  return !pytestInspectsOnly(args, sources) && !pytestLoopsOnFail(args, sources)
}

/** `py -3.12 -m pytest` is the Windows launcher. `py script.py` is not a test run. */
function pythonModuleInvocation(args: readonly string[]): { module: string; rest: readonly string[] } | null {
  let index = 0
  while (index < args.length && /^-\d/.test(args[index]!)) index += 1
  if (args[index] !== '-m') return null
  const module = args[index + 1]?.toLowerCase().replace(/\.(exe|cmd|bat|ps1)$/, '')
  if (!module) return null
  return { module, rest: args.slice(index + 2) }
}

function isPythonModuleTest(args: readonly string[], sources?: PytestLoopSources): boolean {
  const found = pythonModuleInvocation(args)
  if (!found) return false
  if (found.module !== 'pytest' && found.module !== 'unittest') return false
  // unittest `-f` is failfast and still finishes. Only pytest inspects or loops.
  if (found.module === 'pytest' && !pytestIsOneRun(found.rest, sources)) return false
  return true
}

function pythonPytestArgs(args: readonly string[]): readonly string[] | null {
  const found = pythonModuleInvocation(args)
  if (!found || found.module !== 'pytest') return null
  return found.rest
}

/**
 * `-DskipTests` and `-Dmaven.test.skip` skip the tests. A bare property means true.
 * `=false` still runs them, so that command stays a test run.
 * `--define=skipTests` is the same property.
 */
function mavenSkipsTests(word: string): boolean {
  const defined = /^--define=(.*)$/.exec(word)
  const property = defined ? `-D${defined[1]}` : word
  const match = /^-D(skipTests|maven\.test\.skip)(?:=(.*))?$/.exec(property)
  if (!match) return false
  const value = match[2]
  return value === undefined || value.toLowerCase() === 'true'
}

/** Gradle `-t` is `--continuous`, not a test filter. `-m` is `--dry-run`. Neither finishes one run. */
function gradleDoesNotFinish(word: string): boolean {
  return word === '-t' || word === '--continuous' || word === '-m' || word === '--dry-run'
}

/**
 * Next word is an argument, not a Maven goal.
 * Local on purpose: `-f` is not added to FLAGS_WITH_VALUE, and `-C` in that set
 * means a directory for other runners. Here `-C` is `--strict-checksums`.
 */
const MAVEN_FLAGS_WITH_VALUE = new Set([
  '-b',
  '--builder',
  '-emp',
  '--encrypt-master-password',
  '-ep',
  '--encrypt-password',
  '-f',
  '--file',
  '-gs',
  '--global-settings',
  '-gt',
  '--global-toolchains',
  '-l',
  '--log-file',
  '-P',
  '--activate-profiles',
  '-pl',
  '--projects',
  '-rf',
  '--resume-from',
  '-s',
  '--settings',
  '-t',
  '--toolchains',
  '-T',
  '--threads',
])

/**
 * Next word is an argument, not a Gradle task.
 * `--tests` and `-x` stay here so a filter or an excluded task named `test` is not a run.
 */
const GRADLE_FLAGS_WITH_VALUE = new Set([
  '-b',
  '--build-file',
  '-c',
  '--settings-file',
  '--configuration',
  '--configuration-cache-problems',
  '--console',
  '-D',
  '--system-prop',
  '--dependency',
  '-F',
  '--dependency-verification',
  '-g',
  '--gradle-user-home',
  '-I',
  '--init-script',
  '--include-build',
  '-M',
  '--write-verification-metadata',
  '--max-workers',
  '-P',
  '--project-prop',
  '-p',
  '--project-dir',
  '--priority',
  '--project-cache-dir',
  '--task',
  '--tests',
  '--update-locks',
  '--warning-mode',
  '-x',
  '--exclude-task',
])

/** `test` and `verify` are goals. `clean` before them is not. A file or profile named `test` is not. */
function isMavenTest(args: readonly string[]): boolean {
  if (args.some(mavenSkipsTests)) return false
  for (let index = 0; index < args.length; index += 1) {
    const word = args[index]!
    if (word === '-D' || word === '--define') {
      const property = args[index + 1]
      index += 1
      if (property !== undefined && mavenSkipsTests(property.startsWith('-D') ? property : `-D${property}`)) return false
      continue
    }
    if (MAVEN_FLAGS_WITH_VALUE.has(word)) {
      index += 1
      continue
    }
    if (word.startsWith('-')) continue
    const goal = word.toLowerCase()
    if (goal === 'test' || goal === 'verify') return true
  }
  return false
}

/** The task itself, so `:app:test` counts and `connectedAndroidTest` does not. */
function isGradleTestTask(task: string): boolean {
  const name = task.toLowerCase()
  const colon = name.lastIndexOf(':')
  const leaf = colon === -1 ? name : name.slice(colon + 1)
  return leaf === 'test'
}

/** `test` and `:app:test` are one test run. The value of `--tests` or `-x` is not a task. */
function isGradleTest(args: readonly string[]): boolean {
  if (args.some(gradleDoesNotFinish)) return false
  for (let index = 0; index < args.length; index += 1) {
    const word = args[index]!
    if (GRADLE_FLAGS_WITH_VALUE.has(word)) {
      index += 1
      continue
    }
    if (word.startsWith('-')) continue
    if (isGradleTestTask(word)) return true
  }
  return false
}

/**
 * The next word chooses a project or an environment. It is not the program that runs.
 * Kept out of FLAGS_WITH_VALUE: `--project` there would make `dotnet --project app test`
 * a test run, and this slice does not change other runners.
 * `-C`, `-p`, and `-w` are already in that set, so they still consume one word.
 * Poetry's `-C` is `--directory` and its `--project` is `-P`. uv's `-p` is `--python`
 * and its `-w` is `--with`. For uv, `-C` is `--config-setting`, not a directory.
 */
const ENV_RUN_FLAGS_WITH_VALUE = new Set([
  '--directory',
  '--env-file',
  '--project',
  '--python',
  '--with',
  '--with-editable',
  '--with-requirements',
  '-P',
])

function envFlagTakesValue(word: string): boolean {
  if (word.includes('=')) return false
  // `-P` is poetry's `--project`. Lowercasing it would look like the shared `-p`.
  if (FLAGS_WITH_VALUE.has(word) || ENV_RUN_FLAGS_WITH_VALUE.has(word)) return true
  return ENV_RUN_FLAGS_WITH_VALUE.has(word.toLowerCase())
}

/**
 * `uv run -m pytest` and `uv run --module=unittest`.
 * Undefined means this word is not that flag. Null means the flag is present and has no module.
 */
function uvModuleArgument(word: string, next: string | undefined): string | null | undefined {
  const eq = word.indexOf('=')
  const flag = (eq === -1 ? word : word.slice(0, eq)).toLowerCase()
  if (flag !== '-m' && flag !== '--module') return undefined
  if (eq !== -1) return word.slice(eq + 1)
  return next ?? null
}

function isPytestModuleName(name: string | null): boolean {
  if (!name) return false
  const module = name.toLowerCase().replace(/\.(exe|cmd|bat|ps1)$/, '')
  return module === 'pytest' || module === 'unittest'
}

function advanceEnvFlag(args: readonly string[], index: number): number {
  return index + (envFlagTakesValue(args[index]!) && index + 1 < args.length ? 2 : 1)
}

/**
 * Index of the program after leading environment flags. `--` ends the flags.
 * A `-m` / `--module` here is not `run` and not a uvx tool, so it returns null.
 */
function indexAfterEnvFlags(args: readonly string[]): number | null {
  let index = 0
  while (index < args.length) {
    const word = args[index]!
    if (word === '--') return index + 1
    if (uvModuleArgument(word, args[index + 1]) !== undefined) return null
    if (!word.startsWith('-')) return index
    index = advanceEnvFlag(args, index)
  }
  return index
}

/** pytest, or `python` / `py -m pytest|unittest`. Other programs, including `test` and `ruff`, are not. */
function isPytestOrPythonModule(command: string | undefined, rest: readonly string[], sources?: PytestLoopSources): boolean {
  if (!command) return false
  const name = executable(command)
  if (name === 'pytest') return pytestIsOneRun(rest, sources)
  if (name === 'python' || name === 'py') return isPythonModuleTest(rest, sources)
  return false
}

/** Args pytest itself sees when this program is pytest. Unittest and other programs are null. */
function pytestArgsFromProgram(command: string | undefined, rest: readonly string[]): readonly string[] | null {
  if (!command) return null
  const name = executable(command)
  if (name === 'pytest') return rest
  if (name === 'python' || name === 'py') return pythonPytestArgs(rest)
  return null
}

/** Args after `uv run -m pytest` / `--module=pytest`. Unittest is null. */
function modulePytestArgs(args: readonly string[], index: number, word: string, moduleName: string): readonly string[] | null {
  const module = moduleName.toLowerCase().replace(/\.(exe|cmd|bat|ps1)$/, '')
  if (module !== 'pytest') return null
  return args.slice(index + (word.includes('=') ? 1 : 2))
}

/**
 * Words after `run`. For uv, `-m` / `--module` is the program.
 * Poetry and pipenv do not have that form, so a module flag there is not a test.
 */
function isEnvProgram(args: readonly string[], uvModule: boolean, sources?: PytestLoopSources): boolean {
  let index = 0
  while (index < args.length) {
    const word = args[index]!
    if (word === '--') {
      index += 1
      break
    }
    const moduleName = uvModuleArgument(word, args[index + 1])
    if (moduleName !== undefined) {
      // Null means `-m` / `--module` had no module. unittest's `-f` is failfast.
      if (moduleName === null || !uvModule || !isPytestModuleName(moduleName)) return false
      const module = moduleName.toLowerCase().replace(/\.(exe|cmd|bat|ps1)$/, '')
      if (module !== 'pytest') return true
      return pytestIsOneRun(modulePytestArgs(args, index, word, moduleName) ?? [], sources)
    }
    if (!word.startsWith('-')) break
    index = advanceEnvFlag(args, index)
  }
  return isPytestOrPythonModule(args[index], args.slice(index + 1), sources)
}

function pytestArgsFromEnvProgram(args: readonly string[], uvModule: boolean): readonly string[] | null {
  let index = 0
  while (index < args.length) {
    const word = args[index]!
    if (word === '--') {
      index += 1
      break
    }
    const moduleName = uvModuleArgument(word, args[index + 1])
    if (moduleName !== undefined) {
      if (moduleName === null || !uvModule || !isPytestModuleName(moduleName)) return null
      return modulePytestArgs(args, index, word, moduleName)
    }
    if (!word.startsWith('-')) break
    index = advanceEnvFlag(args, index)
  }
  return pytestArgsFromProgram(args[index], args.slice(index + 1))
}

/**
 * `uv run`, `poetry run`, and `pipenv run`.
 * Flags may sit before `run` or between `run` and the program.
 */
function isEnvRunTest(args: readonly string[], uvModule: boolean, sources?: PytestLoopSources): boolean {
  const runAt = indexAfterEnvFlags(args)
  if (runAt === null || args[runAt]?.toLowerCase() !== 'run') return false
  return isEnvProgram(args.slice(runAt + 1), uvModule, sources)
}

function pytestArgsFromEnvRun(args: readonly string[], uvModule: boolean): readonly string[] | null {
  const runAt = indexAfterEnvFlags(args)
  if (runAt === null || args[runAt]?.toLowerCase() !== 'run') return null
  return pytestArgsFromEnvProgram(args.slice(runAt + 1), uvModule)
}

/** `uvx pytest`. Flags that only select the environment may lead. `uvx ruff` does not count. */
function isUvxPytest(args: readonly string[], sources?: PytestLoopSources): boolean {
  const index = indexAfterEnvFlags(args)
  if (index === null) return false
  const command = args[index]
  if (command === undefined || executable(command) !== 'pytest') return false
  return pytestIsOneRun(args.slice(index + 1), sources)
}

function pytestArgsFromUvx(args: readonly string[]): readonly string[] | null {
  const index = indexAfterEnvFlags(args)
  if (index === null) return null
  const command = args[index]
  if (command === undefined || executable(command) !== 'pytest') return null
  return args.slice(index + 1)
}

/** One command's words, after comments and a leading call operator. Null when the line is a chain. */
function commandWords(command: string): string[] | null {
  const cleaned = withoutComments(command)
  if (hasCommandChain(cleaned)) return null
  const words = tokenize(cleaned)
  if (words[0] === '&') words.shift()
  else if (words[0]?.startsWith('&')) words[0] = words[0].slice(1)
  if (words.length === 0) return null
  return words
}

/**
 * Arguments pytest itself sees, for a command that invokes pytest.
 * Null for unittest, other programs, and compound commands.
 * Kept next to the classifier so `-c` and path args match the run we would record.
 * The directory those args are relative to is `pytestWorkingDirectory`.
 */
export function pytestInvocationArgs(command: string): readonly string[] | null {
  const words = commandWords(command)
  if (!words) return null
  const name = executable(words[0]!)
  const rest = words.slice(1)
  switch (name) {
    case 'pytest':
      return rest
    case 'python':
    case 'py':
      return pythonPytestArgs(rest)
    case 'uv':
      return pytestArgsFromEnvRun(rest, true)
    case 'uvx':
      return pytestArgsFromUvx(rest)
    case 'poetry':
    case 'pipenv':
      return pytestArgsFromEnvRun(rest, false)
    default:
      return null
  }
}

/**
 * Workspace-relative directory a wrapper applies before pytest runs.
 * Empty means the workspace root: there is no such wrapper, or the directory is
 * outside the workspace and is ignored.
 * uv and uvx: `--directory` only. uv's `-C` is `--config-setting`, and `--project`
 * does not change the child cwd.
 * Poetry: `-C`, the attached form `-Capp`, and `--directory` are the working directory.
 * `--project` and `-P` choose Poetry's project root and leave the child cwd where it was.
 * pipenv has no directory flag. Flags after the program name belong to pytest.
 */
export function pytestWorkingDirectory(command: string): string {
  const words = commandWords(command)
  if (!words) return ''
  const name = executable(words[0]!)
  const rest = words.slice(1)
  switch (name) {
    case 'uv':
      return directoryAfterRun(rest, 'uv')
    case 'uvx':
      return scanEnvDirectory(rest, 'uv').cwd
    case 'poetry':
      return directoryAfterRun(rest, 'poetry')
    case 'pipenv':
      return directoryAfterRun(rest, 'pipenv')
    default:
      return ''
  }
}

/** A directory token inside the workspace. Null when it is absolute, a flag, or escapes. */
function wrapperDir(token: string): string | null {
  if (!token || token.startsWith('-')) return null
  const slash = token.replaceAll('\\', '/')
  if (slash.startsWith('/') || /^[A-Za-z]:/.test(slash)) return null
  try {
    return normalizePath(slash)
  } catch {
    return null
  }
}

/**
 * Poetry's short `-C` accepts the directory attached: `-Capp` is `-C` plus `app`.
 * Exact `-C` and `-C=app` stay with the other directory flags. A longer option
 * name is not this flag, and uv's `-C` is `--config-setting`, including `-Capp`.
 */
function poetryAttachedDirectory(tool: 'uv' | 'poetry' | 'pipenv', word: string): string | undefined {
  if (tool !== 'poetry' || !word.startsWith('-C') || word.length < 3 || word[2] === '=') return undefined
  return word.slice(2)
}

/**
 * The next word is a wrapper directory, or undefined when this flag is not one.
 * uv: `--directory`. Poetry: `-C`, `-Capp`, and `--directory`. Not Poetry's `--project` / `-P`.
 */
function wrapperDirectoryValue(
  tool: 'uv' | 'poetry' | 'pipenv',
  word: string,
  next: string | undefined,
): { value: string; consume: boolean } | undefined {
  const attached = poetryAttachedDirectory(tool, word)
  if (attached !== undefined) return { value: attached, consume: false }
  const eq = word.indexOf('=')
  const flag = eq === -1 ? word : word.slice(0, eq)
  const long = flag.toLowerCase()
  const isDir = (tool !== 'pipenv' && long === '--directory') || (tool === 'poetry' && flag === '-C')
  if (!isDir) return undefined
  if (eq !== -1) return { value: word.slice(eq + 1), consume: false }
  if (next === undefined) return { value: '', consume: false }
  return { value: next, consume: true }
}

/**
 * Last wrapper directory before the program. The last flag wins.
 * A value outside the workspace clears the directory back to the workspace root.
 */
function scanEnvDirectory(
  args: readonly string[],
  tool: 'uv' | 'poetry' | 'pipenv',
  inherited = '',
): { cwd: string; index: number } {
  let cwd = inherited
  let index = 0
  while (index < args.length) {
    const word = args[index]!
    if (word === '--') return { cwd, index: index + 1 }
    const dir = wrapperDirectoryValue(tool, word, args[index + 1])
    if (dir) {
      cwd = wrapperDir(dir.value) ?? ''
      index += dir.consume ? 2 : 1
      continue
    }
    if (uvModuleArgument(word, args[index + 1]) !== undefined) return { cwd, index }
    if (!word.startsWith('-')) return { cwd, index }
    index = advanceEnvFlag(args, index)
  }
  return { cwd, index }
}

function directoryAfterRun(args: readonly string[], tool: 'uv' | 'poetry' | 'pipenv'): string {
  const before = scanEnvDirectory(args, tool)
  if (args[before.index]?.toLowerCase() !== 'run') return ''
  return scanEnvDirectory(args.slice(before.index + 1), tool, before.cwd).cwd
}

/**
 * The next word is a Cargo option value, not the subcommand.
 * Compared after lowercasing, so `-C` and `-Z` are stored as `-c` and `-z`.
 * Local on purpose: `--color` is not added to FLAGS_WITH_VALUE, so npm still
 * does not treat the next word as a value. `--workspace` is valueless for Cargo;
 * that shared set would swallow the following `test`.
 * `--timings` takes a value only as `--timings=<fmt>`. `--manifest-path=Cargo.toml`
 * is already one word.
 */
const CARGO_FLAGS_WITH_VALUE = new Set([
  '-c',
  '-f',
  '-j',
  '-p',
  '-z',
  '--color',
  '--config',
  '--exclude',
  '--explain',
  '--features',
  '--jobs',
  '--lockfile-path',
  '--manifest-path',
  '--message-format',
  '--package',
  '--profile',
  '--target',
  '--target-dir',
])

function cargoFlagTakesValue(word: string): boolean {
  if (word.includes('=')) return false
  return CARGO_FLAGS_WITH_VALUE.has(word.toLowerCase())
}

/** Index of the first word that is not a leading Cargo option. `--` ends the options. */
function indexAfterCargoFlags(args: readonly string[], start: number): number {
  let index = start
  while (index < args.length) {
    const word = args[index]!
    if (word === '--') return index + 1
    if (!word.startsWith('-')) return index
    index += cargoFlagTakesValue(word) && index + 1 < args.length ? 2 : 1
  }
  return index
}

/**
 * `cargo test` and `cargo nextest run`.
 * A `+toolchain` may be the first argument, then Cargo's own options.
 * `build`, `check`, `nextest` without `run`, and `llvm-cov` or `hack`
 * in front of `nextest` are not this run.
 */
function isCargoTest(args: readonly string[]): boolean {
  const start = args[0]?.startsWith('+') ? 1 : 0
  const subAt = indexAfterCargoFlags(args, start)
  const sub = args[subAt]?.toLowerCase()
  if (sub === 'test') return true
  if (sub !== 'nextest') return false
  const runAt = indexAfterCargoFlags(args, subAt + 1)
  return args[runAt]?.toLowerCase() === 'run'
}

/**
 * Conservative classifier for one PowerShell command.
 * Only a single recognizable test runner counts. Wrappers (`powershell -Command`, `cmd /c`),
 * bash environment prefixes, pipelines, and statement separators do not.
 */
export function isTestCommand(command: string, sources?: PytestLoopSources): boolean {
  const cleaned = withoutComments(command)
  if (hasCommandChain(cleaned)) return false
  const words = tokenize(cleaned)
  if (words[0] === '&') words.shift()
  else if (words[0]?.startsWith('&')) words[0] = words[0].slice(1)
  if (words.length === 0) return false
  if (onlyListsOrBuilds(words)) return false
  const name = executable(words[0]!)
  const rest = words.slice(1)

  switch (name) {
    case 'npm':
    case 'pnpm':
    case 'yarn':
    case 'bun':
      return isPackageManagerTest(name, rest)
    case 'npx':
    case 'bunx':
      return isDirectRunner(afterFlags(rest)[0], afterFlags(rest).slice(1))
    case 'vitest':
    case 'jest':
      return isDirectRunner(name, rest)
    case 'pytest':
      // One finished run. Inspect, collect-only, and `--setup-plan` do not run
      // tests, including via addopts. `-f` / `--looponfail` stays in a loop.
      return pytestIsOneRun(rest, sources)
    case 'node':
      // `--test` runs once. `--watch`, `--watch-path`, and `-w` do not finish.
      return rest.includes('--test') && !isWatchMode(rest, { short: true })
    case 'cargo':
      // `test` and `nextest run`. Option values stay in this branch.
      return isCargoTest(rest)
    case 'go': {
      // `go test` runs tests. `-c` compiles the binary, `-n` prints the commands,
      // and `-list` / `--list` only lists matches. None of those run tests.
      if (afterFlags(rest)[0]?.toLowerCase() !== 'test') return false
      return !rest.some((word) => {
        if (word === '-c' || word === '-n') return true
        const flag = word.toLowerCase()
        return flag === '-list' || flag === '--list' || flag.startsWith('-list=') || flag.startsWith('--list=')
      })
    }
    case 'dotnet': {
      // `dotnet test` runs tests. Other subcommands do not. `-t` is `--list-tests`.
      if (afterFlags(rest)[0]?.toLowerCase() !== 'test') return false
      return !rest.some((word) => word === '-t')
    }
    case 'mvn':
    case 'mvnw':
      // `test` and `verify` run the test lifecycle, including after `clean` or `-f` / `-pl`.
      // package, install, and compile do not.
      return isMavenTest(rest)
    case 'gradle':
    case 'gradlew':
      // `test` and `:app:test` are one test run. build, check, and assemble are broader.
      // `-t` here is watch mode, unlike dotnet's `--list-tests`.
      return isGradleTest(rest)
    case 'python':
    case 'py':
      return isPythonModuleTest(rest, sources)
    case 'uv':
      // `uv run pytest`, `uv run python -m pytest`, and `uv run -m pytest`. Not `uv sync` or `uv run ruff`.
      return isEnvRunTest(rest, true, sources)
    case 'uvx':
      return isUvxPytest(rest, sources)
    case 'poetry':
    case 'pipenv':
      // Same runners as `uv run`, without uv's own `-m` / `--module`.
      return isEnvRunTest(rest, false, sources)
    default:
      return false
  }
}

export function verificationVerdict(
  command: string,
  code: number,
  disposition: CommandDisposition = 'ran',
  sources?: PytestLoopSources,
): VerificationVerdict {
  const executed = disposition === 'ran'
  const isTest = executed && isTestCommand(command, sources)
  const executionOk = executed && code === 0
  return {
    isTest,
    executionOk,
    testsPassed: isTest && executionOk,
    testsFailed: isTest && !executionOk,
  }
}

/** A test run covers the open editors only when nothing dirty or newer sits on top of it. */
export function evidenceCoversWorkspace(editEpochAtStart: number, editEpochNow: number, dirty: boolean): boolean {
  return !dirty && editEpochNow === editEpochAtStart
}

export function buffersAreDirty(buffers: Record<string, { content: string; saved: string }>): boolean {
  return Object.values(buffers).some((buffer) => buffer.content !== buffer.saved)
}

export function recordExec(state: VerificationState, input: ExecEvidenceInput): VerificationState
export function recordExec(state: VerificationState, command: string, code: number, output?: string, now?: number): VerificationState
export function recordExec(
  state: VerificationState,
  input: ExecEvidenceInput | string,
  code?: number,
  output = '',
  now = Date.now(),
): VerificationState {
  const evidence: ExecEvidenceInput = typeof input === 'string' ? { command: input, code: code ?? 1, output, now } : input
  const at = evidence.now ?? Date.now()
  const disposition = evidence.disposition ?? 'ran'
  const fresh = evidence.fresh !== false
  const pytestSources = evidence.pytestSources
  const record: CommandEvidence = {
    command: evidence.command,
    code: evidence.code,
    outputExcerpt: clipOutput(evidence.output ?? '', EXCERPT_LIMIT, {
      keepFailures: isUnfinished(disposition) || (disposition === 'ran' && evidence.code !== 0),
    }),
    at,
    disposition,
    fresh,
    stalePaths: [],
    ...(pytestSources ? { pytestSources } : {}),
  }
  const replacesTest = disposition !== 'rejected' && disposition !== 'aborted' && isTestCommand(evidence.command, pytestSources)
  return {
    lastCommand: record,
    lastTest: replacesTest ? { ...record, fresh, stalePaths: [] } : state.lastTest,
    editEpoch: state.editEpoch,
  }
}

function isDirectoryOnly(change: WorkspaceChange): boolean {
  return typeof change === 'object' && (change.kind === 'dir' || change.kind === 'mkdir')
}

/** A content change's workspace-relative path. Directory-only creates and blank paths are not content. */
function contentPath(change: WorkspaceChange): string | null {
  if (isDirectoryOnly(change)) return null
  const path = typeof change === 'string' ? change : change.path
  return path ? path : null
}

/** De-duplicated, then `.sort()`, same order as the unsaved-buffer notice. Paths are not rewritten. */
function uniqueSortedPaths(paths: readonly string[]): string[] {
  return [...new Set(paths)].sort()
}

function samePaths(left: readonly string[] | undefined, right: readonly string[]): boolean {
  const current = left ?? []
  if (current.length !== right.length) return false
  for (let index = 0; index < current.length; index += 1) {
    if (current[index] !== right[index]) return false
  }
  return true
}

/**
 * A content edit invalidates the last test run and the last finished command.
 * There is no test graph, so every file counts.
 * Directory-only `dir` / `mkdir` does not. The paths that do count are kept, de-duplicated,
 * and sorted, so a later notice can name them. `count: false` is the command's own disk sync:
 * it still invalidates a previous run and still records those paths, but it does not move
 * `editEpoch`, so the run being recorded afterwards is not stale merely because it wrote files.
 */
export function noteWorkspaceEdit(
  state: VerificationState,
  changes: WorkspaceChange | readonly WorkspaceChange[],
  options?: { count?: boolean },
): VerificationState {
  const list: readonly WorkspaceChange[] = typeof changes === 'string' || !Array.isArray(changes) ? [changes as WorkspaceChange] : changes
  if (list.length === 0 || list.every(isDirectoryOnly)) return state
  const count = options?.count !== false
  const editEpoch = count ? state.editEpoch + 1 : state.editEpoch
  const added: string[] = []
  for (const change of list) {
    const path = contentPath(change)
    if (path) added.push(path)
  }
  const lastTest = state.lastTest ? withStalePaths(state.lastTest, added) : state.lastTest
  const lastCommand = state.lastCommand ? withStalePaths(state.lastCommand, added) : state.lastCommand
  if (editEpoch === state.editEpoch && lastTest === state.lastTest && lastCommand === state.lastCommand) return state
  return { ...state, editEpoch, lastTest, lastCommand }
}

/** Missing `fresh` counts as current. An unchanged path list keeps the same record. */
function withStalePaths<T extends CommandEvidence>(record: T, added: readonly string[]): T {
  const stalePaths = uniqueSortedPaths([...(record.stalePaths ?? []), ...added])
  if (record.fresh !== false || !samePaths(record.stalePaths, stalePaths)) {
    return { ...record, fresh: false, stalePaths }
  }
  return record
}

/** A throw. There is no process exit code to show. */
function isUnfinished(disposition: CommandDisposition): boolean {
  return disposition === 'timedOut' || disposition === 'incomplete'
}

/** Chinese status-bar label. Null means there is nothing to show yet. */
export function formatVerificationLabel(state: VerificationState): string | null {
  if (state.lastTest) {
    const unfinished = unfinishedLabel(state.lastTest.disposition)
    if (unfinished) return unfinished
    if (!state.lastTest.fresh) return `测试已过期 · 此前 exit ${state.lastTest.code}`
    return state.lastTest.code === 0 ? '测试通过 · exit 0' : `测试失败 · exit ${state.lastTest.code}`
  }
  if (!state.lastCommand) return null
  const unfinished = unfinishedLabel(state.lastCommand.disposition)
  if (unfinished) return unfinished
  if (state.lastCommand.disposition === 'rejected') return '未执行 · 已拒绝'
  if (state.lastCommand.disposition === 'aborted') return '未执行 · 已中止'
  if (state.lastCommand.fresh === false) return `命令已过期 · 此前 exit ${state.lastCommand.code}`
  return state.lastCommand.code === 0 ? '命令成功 · exit 0' : `命令失败 · exit ${state.lastCommand.code}`
}

function unfinishedLabel(disposition: CommandDisposition): string | null {
  if (disposition === 'timedOut') return '未完成 · 已超时'
  if (disposition === 'incomplete') return '未完成 · 未返回'
  return null
}

export type VerificationTone = 'fail' | 'stale' | 'neutral'

export function verificationTone(state: VerificationState): VerificationTone {
  if (state.lastTest && isUnfinished(state.lastTest.disposition)) return 'neutral'
  if (state.lastTest && !state.lastTest.fresh) return 'stale'
  if (state.lastTest?.fresh && state.lastTest.code !== 0) return 'fail'
  if (!state.lastTest && state.lastCommand && isUnfinished(state.lastCommand.disposition)) return 'neutral'
  if (!state.lastTest && state.lastCommand?.disposition === 'ran' && state.lastCommand.fresh === false) return 'stale'
  return 'neutral'
}

/** What the status bar shows for the current evidence. Null hides the indicator. */
export function statusEvidence(state: VerificationState): { label: string; title: string; className?: 'live' | 'stale' } | null {
  const label = formatVerificationLabel(state)
  if (!label) return null
  const tone = verificationTone(state)
  return {
    label,
    title: formatVerificationTitle(state) ?? '',
    className: tone === 'fail' ? 'live' : tone === 'stale' ? 'stale' : undefined,
  }
}

/** Tooltip: command, exit code, and why this is or is not test evidence. A throw has no exit code. */
export function formatVerificationTitle(state: VerificationState): string | null {
  const record = state.lastTest ?? state.lastCommand
  if (!record) return null
  const command = record.command.replace(/\s+/g, ' ').trim() || '(空命令)'
  if (isUnfinished(record.disposition)) {
    const lines = [command, unfinishedTitle(record.disposition)]
    const excerpt = redactSecrets(record.outputExcerpt).trim()
    if (excerpt) lines.push(excerpt)
    return lines.join('\n')
  }
  const lines = [`${command} · exit ${record.code}`]
  if (record.disposition === 'rejected') lines.push('命令被拒绝，没有运行，不能说明测试结果')
  else if (record.disposition === 'aborted') lines.push('命令已中止，没有完整运行，不能说明测试结果')
  else if (state.lastTest && record === state.lastTest) {
    if (state.lastTest.fresh) lines.push('测试证据为最新')
    else {
      lines.push('测试证据已过期：未保存的修改或之后的改动没有被这次测试覆盖')
      pushStalePaths(lines, state.lastTest.stalePaths)
    }
  } else if (state.lastCommand?.disposition === 'ran' && state.lastCommand.fresh === false) {
    lines.push('命令证据已过期：未保存的修改或之后的改动没有被这次命令覆盖')
    pushStalePaths(lines, state.lastCommand.stalePaths)
  } else lines.push('未识别为测试命令，不能说明测试通过')
  if (record.outputExcerpt) lines.push(record.outputExcerpt)
  return lines.join('\n')
}

function unfinishedTitle(disposition: CommandDisposition): string {
  if (disposition === 'timedOut') return '命令已超时，没有完成，不能说明测试通过'
  return '命令没有返回退出码，没有完成，不能说明测试通过'
}

/** Same `data:` redaction as command text in the verification notice. */
export function redactEmbeddedData(text: string): string {
  return text.replace(/data:[^\s]+/gi, '[data]')
}

/** Short evidence text. The same replacements the request notice uses. */
export function redactSecrets(text: string): string {
  return redactEmbeddedData(text)
    .replace(/\b(?:sk|rk)-[A-Za-z0-9_-]{8,}\b/g, '[secret]')
    .replace(/\bsk_[A-Za-z0-9_-]{8,}\b/g, '[secret]')
    .replace(/\bghp_[A-Za-z0-9]{8,}\b/g, '[secret]')
    .replace(/\bgithub_pat_[A-Za-z0-9_]{8,}\b/g, '[secret]')
    .replace(/\bxox[baprs]-[A-Za-z0-9-]{8,}\b/g, '[secret]')
    .replace(/\bAKIA[0-9A-Z]{16}\b/g, '[secret]')
    .replace(/\bBearer\s+[A-Za-z0-9._-]{8,}/gi, '[secret]')
    .replace(/\b(?:api[_-]?key|secret|token|password)\b\s*[:=]\s*\S+/gi, '[secret]')
}

function pushStalePaths(lines: string[], paths: readonly string[] | undefined) {
  const listed = formatPathList(uniqueSortedPaths(paths ?? []))
  if (listed) lines.push(listed)
}
