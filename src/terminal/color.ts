export function toTerm(text: string): string {
  return text.replaceAll('\r\n', '\n').replaceAll('\n', '\r\n')
}

export function colorize(text: string): string {
  return text
    .split('\n')
    .map((line) => {
      if (line.startsWith('!')) return `\x1b[31m${line}\x1b[0m`
      if (line.startsWith('ok ')) return `\x1b[92m${line}\x1b[0m`
      if (line.startsWith('d ')) return `\x1b[33m${line}\x1b[0m`
      if (line.startsWith('@ ') || line.startsWith('# ')) return `\x1b[90m${line}\x1b[0m`
      return line
    })
    .join('\n')
}
