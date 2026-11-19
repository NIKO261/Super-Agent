import { describe, expect, it } from 'vitest'
import {
  COMMAND_CODE_BASE,
  COMMAND_CODE_MODELS,
  modelLabel,
  PROVIDER_PRESETS,
  providerModels,
  supportsVision,
} from './catalog'
import { suggestContext } from './usage'

describe('DeepSeek V4.1 Flash', () => {
  const model = COMMAND_CODE_MODELS.find((item) => item.name === 'DeepSeek V4.1 Flash')
  const command = PROVIDER_PRESETS.find((item) => item.name === 'Command Code')

  it('is a named choice on the existing Command Code preset', () => {
    expect(model).toMatchObject({
      id: 'deepseek/deepseek-v4.1-flash',
      name: 'DeepSeek V4.1 Flash',
      contextWindow: 1_000_000,
      vision: true,
    })
    expect(command).toMatchObject({ baseUrl: COMMAND_CODE_BASE, contextWindow: 1_000_000 })
    expect(PROVIDER_PRESETS.filter((item) => item.baseUrl === COMMAND_CODE_BASE)).toHaveLength(1)
    expect(providerModels(COMMAND_CODE_BASE).map((item) => item.name)).toEqual([
      'DeepSeek V4 Flash',
      'DeepSeek V4.1 Flash',
    ])
    expect(providerModels(`${COMMAND_CODE_BASE}/`)).toEqual(COMMAND_CODE_MODELS)
    expect(providerModels('https://api.openai.com/v1')).toEqual([])
    expect(providerModels('https://openrouter.ai/api/v1')).toEqual([])
  })

  it('uses a 1M context and advertises vision only for this model', () => {
    expect(suggestContext('deepseek/deepseek-v4.1-flash')).toBe(1_000_000)
    expect(modelLabel('deepseek/deepseek-v4.1-flash')).toBe('DeepSeek V4.1 Flash')
    expect(modelLabel('qwen2.5-coder:7b')).toBe('qwen2.5-coder:7b')
    expect(supportsVision('deepseek/deepseek-v4.1-flash')).toBe(true)
    expect(supportsVision('deepseek/deepseek-v4-flash')).toBe(false)
    expect(supportsVision('gpt-4.1')).toBe(false)
  })
})
