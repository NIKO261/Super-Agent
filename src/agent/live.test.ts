/**
 * Real-model smoke test. It only runs when a Command Code key is in the environment, so `npm test`
 * stays offline and free. Run it with:  COMMAND_CODE_KEY=… npm run test:live
 * The key is read from the environment only; never put it in a file in this repo.
 */
import { execFile } from 'node:child_process'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { describe, expect, it } from 'vitest'
import { ioFor } from '../test/helpers'
import { MemoryWorkspace } from '../workspace/memory'
import { sampleFiles } from '../workspace/sample'
import { listModels, type Settings } from './openai'
import { runTurn } from './loop'

const key = process.env.COMMAND_CODE_KEY ?? process.env.COMMAND_CODE_API_KEY ?? process.env.CMD_API_KEY ?? ''
const settings: Settings = {
  baseUrl: process.env.LIVE_BASE_URL ?? 'https://api.commandcode.ai/provider/v1',
  model: process.env.LIVE_MODEL ?? 'deepseek/deepseek-v4-flash',
  apiKey: key,
  contextWindow: 200_000,
}
const exec = promisify(execFile)

describe.skipIf(!key)('live model (Command Code)', () => {
  it('lists chat models', async () => {
    const models = await listModels(settings, AbortSignal.timeout(20_000))
    expect(models.length).toBeGreaterThan(0)
    expect(models.some((model) => model.id === settings.model)).toBe(true)
  })

  it('fixes the lumen sample so its own tests pass', async () => {
    const workspace = new MemoryWorkspace(sampleFiles)
    const result = await runTurn({
      settings,
      transcript: [],
      user: '让 tests/duration.test.js 通过。只改 src/duration.js，不要改测试。',
      signal: AbortSignal.timeout(170_000),
      io: ioFor(workspace),
      onUpdate: () => undefined,
    })
    expect(result.error).toBeUndefined()
    expect(result.edits.some((edit) => edit.path === 'src/duration.js')).toBe(true)
    expect(result.edits.every((edit) => edit.path !== 'tests/duration.test.js')).toBe(true)
    const dir = await mkdtemp(join(tmpdir(), 'lumen-'))
    try {
      for (const [path, content] of Object.entries(workspace.snapshot())) {
        await mkdir(dirname(join(dir, path)), { recursive: true })
        await writeFile(join(dir, path), content)
      }
      const run = await exec('node', ['--test'], { cwd: dir }).then(
        (out) => ({ code: 0, out: out.stdout }),
        (error: { code?: number; stdout?: string }) => ({ code: error.code ?? 1, out: error.stdout ?? '' }),
      )
      expect(run.out).toMatch(/fail 0/)
      expect(run.code).toBe(0)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }, 180_000)
})
