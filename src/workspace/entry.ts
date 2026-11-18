/** Shown when creating or renaming would replace a file or folder that is already there. */
export const NAME_TAKEN = '这个名字已经在了，没有覆盖'

/**
 * First unused default. Files go untitled.js, untitled-2.js, … and folders go folder, folder-2, ….
 * `taken` is the set of names already in that one directory.
 */
export function entryName(kind: 'file' | 'dir', taken: Iterable<string>): string {
  const used = new Set(taken)
  const stem = kind === 'file' ? 'untitled' : 'folder'
  const ext = kind === 'file' ? '.js' : ''
  const first = `${stem}${ext}`
  if (!used.has(first)) return first
  for (let index = 2; index < 10_000; index += 1) {
    const name = `${stem}-${index}${ext}`
    if (!used.has(name)) return name
  }
  return `${stem}-10000${ext}`
}

/** File names that sit directly in `dir`, taken from open tabs or buffers. */
export function childNames(dir: string, paths: Iterable<string>): string[] {
  const names: string[] = []
  const prefix = dir ? `${dir}/` : ''
  for (const path of paths) {
    if (!prefix) {
      if (path && !path.includes('/')) names.push(path)
      continue
    }
    if (!path.startsWith(prefix)) continue
    const rest = path.slice(prefix.length)
    if (rest && !rest.includes('/')) names.push(rest)
  }
  return names
}
