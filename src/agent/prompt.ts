import { AX_HELP } from '../ax/help'

export const AX_TOOL = {
  type: 'function',
  function: {
    name: 'ax',
    description: 'Run one Ax script in the workspace. Batch every step you already know into this call.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        script: { type: 'string', description: 'Ax program.' },
      },
      required: ['script'],
    },
  },
} as const

export function systemPrompt(): string {
  return `You are Super Agent, inside a Windows code editor. Inspect and edit the workspace only with the ax tool. Batch commands into one script. Never say a file changed unless ax printed ok. Each script starts at the workspace root. Prefer rg and cat slices over full reads. rp old text must match exactly once. ps is PowerShell, only when ax cannot do the job. Answers use the user's language, stay short, and name paths.
${AX_HELP}`
}

export function userContent(text: string, notes: readonly string[]): string {
  const head = notes.filter(Boolean).join('\n')
  return head ? `${head}\n\n${text}` : text
}
