export function scoreFuzzy(query: string, text: string): number {
  const q = query.trim().toLowerCase()
  const t = text.toLowerCase()
  if (!q) return 1
  if (t === q) return 1000
  const base = t.split('/').pop() ?? t
  if (base === q) return 950
  if (base.startsWith(q)) return 860
  if (t.startsWith(q)) return 800
  const at = t.indexOf(q)
  if (at >= 0) return 640 - at
  let qi = 0
  let streak = 0
  let score = 0
  for (let i = 0; i < t.length && qi < q.length; i++) {
    if (t[i] === q[qi]) {
      streak += 1
      score += 2 + streak
      if (i === 0 || t[i - 1] === '/' || t[i - 1] === '-' || t[i - 1] === '_') score += 4
      qi += 1
    } else {
      streak = 0
    }
  }
  return qi === q.length ? score : 0
}

export function rankFuzzy<T>(query: string, items: readonly T[], text: (item: T) => string): T[] {
  return items
    .map((item) => ({ item, score: scoreFuzzy(query, text(item)) }))
    .filter((row) => row.score > 0)
    .sort((a, b) => b.score - a.score || text(a.item).length - text(b.item).length)
    .map((row) => row.item)
}
