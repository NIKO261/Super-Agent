/**
 * Named models on providers that are already configured.
 * Command Code stays one OpenAI-compatible preset; these ids are choices on that base URL.
 */
export const COMMAND_CODE_BASE = 'https://api.commandcode.ai/provider/v1'

export type ProviderPreset = {
  name: string
  baseUrl: string
  model: string
  contextWindow: number
}

export const PROVIDER_PRESETS: ProviderPreset[] = [
  { name: 'Ollama', baseUrl: 'http://127.0.0.1:11434/v1', model: 'qwen2.5-coder:7b', contextWindow: 32768 },
  { name: 'LM Studio', baseUrl: 'http://127.0.0.1:1234/v1', model: 'local-model', contextWindow: 32768 },
  { name: 'OpenAI', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4.1', contextWindow: 1_047_576 },
  { name: 'Command Code', baseUrl: COMMAND_CODE_BASE, model: 'deepseek/deepseek-v4-flash', contextWindow: 1_000_000 },
  { name: 'OpenRouter', baseUrl: 'https://openrouter.ai/api/v1', model: 'qwen/qwen-2.5-coder-32b-instruct', contextWindow: 32768 },
]

export type CatalogModel = {
  id: string
  /** Label in the model picker. Product names stay in English. */
  name: string
  contextWindow: number
  vision: boolean
}

export const COMMAND_CODE_MODELS: CatalogModel[] = [
  {
    id: 'deepseek/deepseek-v4-flash',
    name: 'DeepSeek V4 Flash',
    contextWindow: 1_000_000,
    vision: false,
  },
  {
    id: 'deepseek/deepseek-v4.1-flash',
    name: 'DeepSeek V4.1 Flash',
    contextWindow: 1_000_000,
    vision: true,
  },
]

export function providerModels(baseUrl: string): CatalogModel[] {
  return normalizeBase(baseUrl) === COMMAND_CODE_BASE ? COMMAND_CODE_MODELS : []
}

export function catalogModel(modelId: string): CatalogModel | undefined {
  return COMMAND_CODE_MODELS.find((model) => model.id === modelId)
}

export function supportsVision(modelId: string): boolean {
  return catalogModel(modelId)?.vision === true
}

export function modelLabel(modelId: string): string {
  return catalogModel(modelId)?.name ?? modelId
}

function normalizeBase(baseUrl: string): string {
  return baseUrl.trim().replace(/\/+$/, '')
}
