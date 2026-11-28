import { describe, expect, it } from 'vitest'
import { MemoryWorkspace } from '../workspace/memory'
import {
  discoverPytestConfigAddopts,
  matchPytestConfigFile,
  pytestArgsLoop,
  type PytestConfigLookup,
} from './pytest-loop'
import { pytestInvocationArgs } from './verification'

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
  })
})
