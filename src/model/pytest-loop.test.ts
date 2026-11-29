import { describe, expect, it } from 'vitest'
import { MemoryWorkspace } from '../workspace/memory'
import {
  discoverPytestConfigAddopts,
  matchPytestConfigFile,
  pytestArgsLoop,
  type PytestConfigLookup,
} from './pytest-loop'
import { loadPytestLoopSources } from './pytest-sources'
import {
  emptyVerification,
  formatVerificationLabel,
  isTestCommand,
  pytestInvocationArgs,
  pytestWorkingDirectory,
  recordExec,
} from './verification'

function lookup(files: Record<string, string>): PytestConfigLookup {
  const workspace = new MemoryWorkspace(files)
  return {
    exists: (path) => workspace.exists(path),
    async read(path) {
      try {
        return await workspace.read(path)
      } catch {
        return undefined
      }
    },
  }
}

describe('pytest addopts loop', () => {
  it('treats override addopts as the loop and lets a later override replace it', () => {
    expect(pytestArgsLoop(['-o', 'addopts=--looponfail'])).toBe(true)
    expect(pytestArgsLoop(['--override-ini=addopts=--lf'])).toBe(false)
    expect(pytestArgsLoop(['-o', 'addopts=--looponfail', '-o', 'addopts=-q'])).toBe(false)
    expect(pytestArgsLoop(['-o', 'addopts='], { configAddopts: '--looponfail' })).toBe(false)
    expect(pytestArgsLoop(['-q'], { configAddopts: '--looponfail -q' })).toBe(true)
    expect(pytestArgsLoop(['-o', 'addopts=-q'], { envAddopts: '--looponfail', configAddopts: '-q' })).toBe(true)
    expect(pytestArgsLoop([], { envAddopts: '-o addopts=--looponfail', configAddopts: '-q' })).toBe(true)
    expect(pytestArgsLoop(['-o', 'addopts=-q'], { envAddopts: '-o addopts=--looponfail' })).toBe(false)
    expect(pytestArgsLoop([], { configAddopts: '--looponfail=false' })).toBe(false)
    expect(pytestArgsLoop([], { envAddopts: '-f' })).toBe(true)
    expect(pytestArgsLoop([], { configAddopts: "'-q --lf'" })).toBe(false)
  })

  it('reads addopts from the config files pytest would load', () => {
    expect(matchPytestConfigFile('pytest.ini', '[pytest]\naddopts = --looponfail\n')).toEqual({
      matches: true,
      addopts: '--looponfail',
    })
    expect(matchPytestConfigFile('pytest.ini', 'addopts = --looponfail\n')).toEqual({ matches: true })
    expect(matchPytestConfigFile('pytest.ini', '[pytest]\naddopts = -q\n    --looponfail\n')).toEqual({
      matches: true,
      addopts: '-q\n--looponfail',
    })
    expect(matchPytestConfigFile('.pytest.ini', '[pytest]\nminversion = 8\n')).toEqual({ matches: true })
    expect(matchPytestConfigFile('tox.ini', '[tox]\nenvlist = py\n')).toEqual({ matches: false })
    expect(matchPytestConfigFile('tox.ini', '[pytest]\naddopts = -f\n')).toEqual({ matches: true, addopts: '-f' })
    expect(matchPytestConfigFile('setup.cfg', '[tool:pytest]\naddopts = --lf\n')).toEqual({ matches: true, addopts: '--lf' })
    expect(matchPytestConfigFile('setup.cfg', '[metadata]\nname = demo\n')).toEqual({ matches: false })
    expect(matchPytestConfigFile('pyproject.toml', '[project]\nname = "demo"\n')).toEqual({ matches: false })
    expect(
      matchPytestConfigFile('pyproject.toml', '[tool.pytest.ini_options]\naddopts = "--looponfail -q"\n'),
    ).toEqual({ matches: true, addopts: '--looponfail -q' })
    expect(
      matchPytestConfigFile('pyproject.toml', '[tool.pytest]\naddopts = ["--looponfail", "-q"]\n'),
    ).toEqual({ matches: true, addopts: '--looponfail -q' })
    expect(matchPytestConfigFile('pytest.toml', '[pytest]\naddopts = ["-f"]\n')).toEqual({ matches: true, addopts: '-f' })
    expect(matchPytestConfigFile('pytest.toml', '')).toEqual({ matches: true })
    expect(
      matchPytestConfigFile(
        'pyproject.toml',
        '[tool.pytest]\naddopts = ["--looponfail"]\n\n[tool.pytest.ini_options]\naddopts = "-q"\n',
      ),
    ).toEqual({ matches: true })
  })

  it('picks the same config file pytest would, and stays inside the workspace', async () => {
    const root = await discoverPytestConfigAddopts([], lookup({ 'pytest.ini': '[pytest]\naddopts = --looponfail\n' }))
    expect(root).toBe('--looponfail')

    const nested = await discoverPytestConfigAddopts(
      ['tests/test_app.py'],
      lookup({
        'pytest.ini': '[pytest]\naddopts = -q\n',
        'tests/pytest.ini': '[pytest]\naddopts = --looponfail\n',
        'tests/test_app.py': 'def test_ok(): pass\n',
      }),
    )
    expect(nested).toBe('--looponfail')

    const emptyNestedStops = await discoverPytestConfigAddopts(
      ['tests/test_app.py'],
      lookup({
        'pytest.ini': '[pytest]\naddopts = --looponfail\n',
        'tests/pytest.ini': '[pytest]\nminversion = 8\n',
        'tests/test_app.py': 'def test_ok(): pass\n',
      }),
    )
    expect(emptyNestedStops).toBeUndefined()

    const explicit = await discoverPytestConfigAddopts(
      ['-c', 'custom.ini'],
      lookup({
        'pytest.ini': '[pytest]\naddopts = --looponfail\n',
        'custom.ini': '[pytest]\naddopts = -q\n',
      }),
    )
    expect(explicit).toBe('-q')

    const pyproject = await discoverPytestConfigAddopts(
      [],
      lookup({ 'pyproject.toml': '[tool.pytest.ini_options]\naddopts = "--looponfail"\n' }),
    )
    expect(pyproject).toBe('--looponfail')

    const setupPyBlocksNested = await discoverPytestConfigAddopts(
      [],
      lookup({
        'setup.py': 'from setuptools import setup\nsetup()\n',
        'pkg/pytest.ini': '[pytest]\naddopts = --looponfail\n',
        'pkg/test_app.py': 'def test_ok(): pass\n',
      }),
    )
    expect(setupPyBlocksNested).toBeUndefined()

    const separatePackages = await discoverPytestConfigAddopts(
      ['pkg/test_a.py', 'other/test_b.py'],
      lookup({
        'pkg/pytest.ini': '[pytest]\naddopts = --looponfail\n',
        'pkg/test_a.py': 'def test_a(): pass\n',
        'other/test_b.py': 'def test_b(): pass\n',
      }),
    )
    expect(separatePackages).toBe('--looponfail')

    expect(pytestInvocationArgs('uv run --directory app pytest -c tests/pytest.ini -q')).toEqual([
      '-c',
      'tests/pytest.ini',
      '-q',
    ])
    expect(pytestInvocationArgs('python -m unittest -f')).toBeNull()
    expect(pytestInvocationArgs('mvn -f pom.xml test')).toBeNull()
    expect(pytestWorkingDirectory('uv run --directory app pytest -c tests/pytest.ini -q')).toBe('app')
  })
})

const rootLoops = {
  'pytest.ini': '[pytest]\naddopts = --looponfail\n',
  'tests/pytest.ini': '[pytest]\naddopts = -q\n',
  'tests/test_foo.py': 'def test_foo():\n    assert True\n',
}

const nestedLoops = {
  'pytest.ini': '[pytest]\naddopts = -q\n',
  'tests/pytest.ini': '[pytest]\naddopts = --looponfail\n',
  'tests/test_foo.py': 'def test_foo():\n    assert True\n',
  'other/pytest.ini': '[pytest]\naddopts = -q\n',
  'other/test_foo.py': 'def test_foo():\n    assert True\n',
}

const appLoops = {
  'pytest.ini': '[pytest]\naddopts = -q\n',
  'app/pytest.ini': '[pytest]\naddopts = --looponfail\n',
  'app/test_app.py': 'def test_ok():\n    assert True\n',
  'tests/pytest.ini': '[pytest]\naddopts = -q\n',
  'tests/test_foo.py': 'def test_foo():\n    assert True\n',
}

const appQuiet = {
  'pytest.ini': '[pytest]\naddopts = --looponfail\n',
  'app/pytest.ini': '[pytest]\naddopts = -q\n',
  'app/test_app.py': 'def test_ok():\n    assert True\n',
}

type Finished = {
  test: boolean
  label: string | null
  lastTest: { command: string } | null
}

async function finished(command: string, files: Record<string, string>, env?: string): Promise<Finished> {
  const previous = process.env.PYTEST_ADDOPTS
  if (env === undefined) delete process.env.PYTEST_ADDOPTS
  else process.env.PYTEST_ADDOPTS = env
  try {
    const sources = await loadPytestLoopSources(command, new MemoryWorkspace(files))
    const state = recordExec(emptyVerification(), {
      command,
      code: 0,
      output: '3 passed',
      ...(sources ? { pytestSources: sources } : {}),
    })
    return { test: isTestCommand(command, sources), label: formatVerificationLabel(state), lastTest: state.lastTest }
  } finally {
    if (previous === undefined) delete process.env.PYTEST_ADDOPTS
    else process.env.PYTEST_ADDOPTS = previous
  }
}

function expectLoop(result: Finished, command: string) {
  expect(result.test, command).toBe(false)
  expect(result.lastTest, command).toBeNull()
  expect(result.label, command).toBe('命令成功 · exit 0')
  expect(result.label, command).not.toContain('测试通过')
}

function expectPassed(result: Finished, command: string) {
  expect(result.test, command).toBe(true)
  expect(result.lastTest, command).toMatchObject({ command, code: 0 })
  expect(result.label, command).toBe('测试通过 · exit 0')
}

describe('pytest config discovery', () => {
  it('does not treat a pytest option value as the collection path', async () => {
    for (const command of [
      'pytest --rootdir tests',
      'pytest --rootdir=tests',
      'pytest --confcutdir tests',
      'pytest --confcutdir=tests',
      'pytest --basetemp tests',
      'pytest --ignore tests',
      'pytest --rootdir tests --confcutdir other',
      'python -m pytest --rootdir tests',
    ]) {
      expectLoop(await finished(command, rootLoops), command)
    }

    for (const command of [
      'pytest tests',
      'pytest tests/test_foo.py',
      'pytest --lf tests',
      'pytest --rootdir . tests',
      'pytest --confcutdir . tests/test_foo.py',
      'pytest -o addopts=--lf',
    ]) {
      expectPassed(await finished(command, rootLoops), command)
    }

    for (const command of ['pytest tests', 'pytest tests/test_foo.py', 'pytest --lf tests', 'pytest -k other tests']) {
      expectLoop(await finished(command, nestedLoops), command)
    }
    for (const command of ['pytest --rootdir tests', 'pytest --rootdir=tests', 'pytest --confcutdir tests', 'pytest other']) {
      expectPassed(await finished(command, nestedLoops), command)
    }

    expectPassed(await finished('pytest --lf', { 'pytest.ini': '[pytest]\naddopts = -q\n' }), 'pytest --lf')
    expectLoop(await finished('pytest -o addopts=--looponfail', appLoops), 'pytest -o addopts=--looponfail')
    expectLoop(await finished('pytest -q', appQuiet), 'pytest -q')
    expectPassed(await finished('pytest -o addopts=-q', rootLoops), 'pytest -o addopts=-q')
    expectLoop(await finished('pytest', appLoops, '--looponfail'), 'pytest')
    expectPassed(await finished('python -m unittest -f', { ...rootLoops, 'pom.xml': '<project/>' }), 'python -m unittest -f')
    expectPassed(await finished('mvn -f pom.xml test', { ...rootLoops, 'pom.xml': '<project/>' }), 'mvn -f pom.xml test')
  })

  it('does not treat an optional pytest value as the collection path', async () => {
    const files = lookup(rootLoops)
    expect(await discoverPytestConfigAddopts(['--cache-show', 'tests'], files)).toBe('--looponfail')
    expect(await discoverPytestConfigAddopts(['--cache-show'], files)).toBe('--looponfail')
    expect(await discoverPytestConfigAddopts(['--cache-show=*'], files)).toBe('--looponfail')
    expect(await discoverPytestConfigAddopts(['--cache-show', '-q'], files)).toBe('--looponfail')
    expect(await discoverPytestConfigAddopts(['--cache-show', '-q', 'tests'], files)).toBe('-q')
    expect(await discoverPytestConfigAddopts(['--cache-show=*', 'tests'], files)).toBe('-q')
    expect(await discoverPytestConfigAddopts(['--cache-clear', 'tests'], files)).toBe('-q')
    expect(await discoverPytestConfigAddopts(['--fixtures', 'tests'], files)).toBe('-q')
    expect(await discoverPytestConfigAddopts(['--markers', 'tests'], files)).toBe('-q')
    expect(await discoverPytestConfigAddopts(['--setup-plan', 'tests'], files)).toBe('-q')
    expect(await discoverPytestConfigAddopts(['--collect-only', 'tests'], files)).toBe('-q')
    expect(await discoverPytestConfigAddopts(['--co', 'tests'], files)).toBe('-q')
    expect(await discoverPytestConfigAddopts(['--setup-show', 'tests'], files)).toBe('-q')
    expect(await discoverPytestConfigAddopts(['--setup-only', 'tests'], files)).toBe('-q')

    const shown = await loadPytestLoopSources('pytest --cache-show tests', new MemoryWorkspace(rootLoops))
    expect(shown?.configAddopts).toBe('--looponfail')
    expect(isTestCommand('pytest --cache-show tests', shown)).toBe(false)
    expectLoop(await finished('pytest --cache-show tests', rootLoops), 'pytest --cache-show tests')
    expectLoop(await finished('pytest --cache-show', { 'pytest.ini': '[pytest]\naddopts = -q\n' }), 'pytest --cache-show')
    expectPassed(await finished('pytest --cache-clear tests', rootLoops), 'pytest --cache-clear tests')
    expectLoop(await finished('pytest --cache-clear tests', nestedLoops), 'pytest --cache-clear tests')
  })

  it('discovers config from the wrapper directory, inside the workspace', async () => {
    expect(pytestWorkingDirectory('uv run --directory app pytest')).toBe('app')
    expect(pytestWorkingDirectory('uv run --directory=app pytest')).toBe('app')
    expect(pytestWorkingDirectory('uv --directory app run pytest')).toBe('app')
    expect(pytestWorkingDirectory('uv run --directory app --directory tests pytest')).toBe('tests')
    expect(pytestWorkingDirectory('poetry run --directory app pytest')).toBe('app')
    expect(pytestWorkingDirectory('poetry run -C app pytest')).toBe('app')
    expect(pytestWorkingDirectory('poetry -C app run pytest')).toBe('app')
    expect(pytestWorkingDirectory('poetry -C=app run pytest')).toBe('app')
    expect(pytestWorkingDirectory('poetry -Capp run pytest')).toBe('app')
    expect(pytestWorkingDirectory('poetry.exe -Capp run pytest')).toBe('app')
    expect(pytestWorkingDirectory('poetry run -Capp pytest')).toBe('app')
    expect(pytestWorkingDirectory('poetry -Capp --directory other run pytest')).toBe('other')
    expect(pytestWorkingDirectory('poetry --directory other -Capp run pytest')).toBe('app')
    expect(pytestWorkingDirectory('poetry -Capp --directory tests run pytest')).toBe('tests')
    expect(pytestWorkingDirectory('poetry --directory app run pytest')).toBe('app')
    expect(pytestWorkingDirectory('poetry --Capp run pytest')).toBe('')
    expect(pytestWorkingDirectory('poetry --directoryapp run pytest')).toBe('')
    expect(pytestWorkingDirectory('poetry -Papp run pytest')).toBe('')
    expect(pytestWorkingDirectory('uv run -Capp pytest')).toBe('')
    expect(pytestWorkingDirectory('uv -Capp run pytest')).toBe('')
    expect(pytestWorkingDirectory('poetry -C../outside run pytest')).toBe('')
    expect(pytestWorkingDirectory('poetry -Capp -C../outside run pytest')).toBe('')
    expect(pytestWorkingDirectory('poetry -C../outside -Capp run pytest')).toBe('app')
    expect(pytestWorkingDirectory('poetry -P app run pytest')).toBe('')
    expect(pytestWorkingDirectory('poetry run --project=app pytest')).toBe('')
    expect(pytestWorkingDirectory('pipenv run --directory app pytest')).toBe('')
    expect(pytestWorkingDirectory('uvx --directory app pytest')).toBe('app')
    expect(pytestWorkingDirectory('uv run -C app pytest')).toBe('')
    expect(pytestWorkingDirectory('uv run --project app pytest')).toBe('')
    expect(pytestWorkingDirectory('uv run --directory ../outside pytest')).toBe('')
    expect(pytestWorkingDirectory('uv run --directory /tmp/app pytest')).toBe('')
    expect(pytestWorkingDirectory('uv run --directory app --directory ../outside pytest')).toBe('')
    expect(pytestWorkingDirectory('uv run pytest --directory app')).toBe('')
    expect(pytestWorkingDirectory('pytest --rootdir tests')).toBe('')

    for (const command of [
      'uv run --directory app pytest',
      'uv run --directory=app pytest',
      'uv --directory app run pytest',
      'uv run --directory app python -m pytest',
      'uvx --directory app pytest',
      'poetry run --directory app pytest',
      'poetry run -C app pytest',
      'poetry -C app run pytest',
      'poetry -C=app run pytest',
      'poetry -Capp run pytest',
      'poetry.exe -Capp run pytest',
      'poetry run -Capp pytest',
      'poetry --directory other -Capp run pytest',
      'poetry --directory=app run pytest',
      'uv run --directory app pytest tests',
    ]) {
      expectLoop(await finished(command, appLoops), command)
    }

    for (const command of [
      'uv run -C app pytest',
      'uv run -Capp pytest',
      'uv -Capp run pytest',
      'poetry -Capp --directory tests run pytest',
      'uv run --project app pytest',
      'uv run --directory ../outside pytest',
      'uv run --directory /tmp/app pytest',
      'uv run pytest --directory app tests',
      'poetry -P app run pytest',
      'poetry run --project app pytest',
      'poetry run --project=app pytest',
      'pipenv run --directory app pytest',
    ]) {
      expectPassed(await finished(command, appLoops), command)
    }

    expectPassed(await finished('uv run --directory app pytest', appQuiet), 'uv run --directory app pytest')
    expectPassed(await finished('poetry run -C app pytest', appQuiet), 'poetry run -C app pytest')
    expectPassed(await finished('poetry -Capp run pytest', appQuiet), 'poetry -Capp run pytest')
    expectPassed(await finished('poetry -C=app run pytest', appQuiet), 'poetry -C=app run pytest')
    expectLoop(await finished('poetry run --project app pytest', appQuiet), 'poetry run --project app pytest')
    expectLoop(await finished('poetry -P app run pytest', appQuiet), 'poetry -P app run pytest')
    expectLoop(await finished('uv run --directory app pytest', {
      'pytest.ini': '[pytest]\naddopts = --looponfail\n',
      'app/test_app.py': 'def test_ok():\n    assert True\n',
    }), 'uv run --directory app pytest')
    expectPassed(await finished('uv run --directory app pytest tests/test_foo.py', {
      'pytest.ini': '[pytest]\naddopts = --looponfail\n',
      'app/pytest.ini': '[pytest]\naddopts = --looponfail\n',
      'app/tests/pytest.ini': '[pytest]\naddopts = -q\n',
      'app/tests/test_foo.py': 'def test_foo():\n    assert True\n',
    }), 'uv run --directory app pytest tests/test_foo.py')
    expectLoop(await finished('uv run --directory app pytest -c pytest.ini', appLoops), 'uv run --directory app pytest -c pytest.ini')
  })
})
