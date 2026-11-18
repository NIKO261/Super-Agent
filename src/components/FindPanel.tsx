import { useEffect, useMemo, useState } from 'react'
import { useIde } from '../model/store'
import type { SearchQuery } from '../search/match'
import { searchProject } from '../search/project'
import { previewParts, searchStatus, type SearchHit, type SearchReport } from '../search/report'
import { createSearchSession } from '../search/session'
import { currentWorkspace } from '../workspace/active'

const remembered = { query: '', caseSensitive: false, wholeWord: false, regex: false }
const session = createSearchSession()
const noHits: SearchHit[] = []

export function FindPanel() {
  const [query, setQuery] = useState(remembered.query)
  const [caseSensitive, setCaseSensitive] = useState(remembered.caseSensitive)
  const [wholeWord, setWholeWord] = useState(remembered.wholeWord)
  const [regex, setRegex] = useState(remembered.regex)
  const [report, setReport] = useState<SearchReport | null>(null)
  const [settledKey, setSettledKey] = useState('')
  const [index, setIndex] = useState(0)
  const requestKey = `${caseSensitive ? 1 : 0}${wholeWord ? 1 : 0}${regex ? 1 : 0}:${query}`
  const running = Boolean(query) && settledKey !== requestKey
  const shown = query && !running ? report : null
  const hits = shown?.hits ?? noHits

  useEffect(() => () => session.cancel(), [])

  useEffect(() => {
    remembered.query = query
    remembered.caseSensitive = caseSensitive
    remembered.wholeWord = wholeWord
    remembered.regex = regex
    if (!query) {
      session.cancel()
      return
    }
    const key = requestKey
    const handle = setTimeout(() => {
      const search: SearchQuery = { text: query, caseSensitive, wholeWord, regex }
      void session.start((signal) => searchProject(currentWorkspace(), useIde.getState().buffers, search, signal)).then((result) => {
        if (result.stale) return
        setSettledKey(key)
        setReport(result)
        setIndex(0)
      })
    }, 80)
    return () => {
      clearTimeout(handle)
      session.cancel()
    }
  }, [query, caseSensitive, wholeWord, regex, requestKey])

  const groups = useMemo(() => {
    const built: { path: string; rows: { hit: SearchHit; hitIndex: number }[] }[] = []
    hits.forEach((hit, hitIndex) => {
      const row = { hit, hitIndex }
      const last = built[built.length - 1]
      if (last && last.path === hit.path) last.rows.push(row)
      else built.push({ path: hit.path, rows: [row] })
    })
    return built
  }, [hits])
  const phase = query ? (running ? 'running' : 'done') : 'idle'

  function openHit(hit: SearchHit | undefined) {
    if (!hit) return
    void useIde.getState().openPath(hit.path, {
      keepPalette: true,
      reveal: { line: hit.line, column: hit.column, length: hit.length },
    })
  }

  function move(delta: number) {
    if (hits.length === 0) return
    setIndex((value) => Math.min(hits.length - 1, Math.max(0, value + delta)))
  }

  return (
    <>
      <div className="palette-backdrop" onClick={() => useIde.getState().setPalette(null)} />
      <div className="palette find-panel" role="dialog" aria-label="在文件中查找">
        <div className="find-query">
          <input
            autoFocus
            placeholder="查找"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'ArrowDown') {
                event.preventDefault()
                move(1)
              } else if (event.key === 'ArrowUp') {
                event.preventDefault()
                move(-1)
              } else if (event.key === 'Enter') {
                event.preventDefault()
                openHit(hits[index])
              } else if (event.key === 'Escape') {
                useIde.getState().setPalette(null)
              }
            }}
          />
          <div className="find-options">
            <button type="button" className={caseSensitive ? 'on' : ''} aria-pressed={caseSensitive} title="区分大小写" onClick={() => setCaseSensitive((value) => !value)}>大小写</button>
            <button type="button" className={wholeWord ? 'on' : ''} aria-pressed={wholeWord} title="全字匹配。单词只算字母、数字和下划线" onClick={() => setWholeWord((value) => !value)}>全字</button>
            <button type="button" className={regex ? 'on' : ''} aria-pressed={regex} title="使用正则表达式" onClick={() => setRegex((value) => !value)}>正则</button>
          </div>
        </div>
        <div className="find-results">
          {groups.map((group) => (
            <section key={group.path}>
              <button type="button" className="find-file" onClick={() => openHit(group.rows[0]?.hit)}>
                <span>{group.path}</span>
                <em>{group.rows.length}</em>
              </button>
              {group.rows.map(({ hit, hitIndex }) => {
                const parts = previewParts(hit)
                return (
                  <button
                    key={`${hit.path}:${hit.line}:${hit.column}:${hitIndex}`}
                    type="button"
                    className={hitIndex === index ? 'find-hit on' : 'find-hit'}
                    onMouseEnter={() => setIndex(hitIndex)}
                    onClick={() => openHit(hit)}
                  >
                    <span className="find-loc">{hit.line}</span>
                    <span className="find-line">{parts.before}<mark>{parts.mark}</mark>{parts.after}</span>
                  </button>
                )
              })}
            </section>
          ))}
          {query && !running && hits.length === 0 && <div className="command-row note">{searchStatus(shown, 'done')}</div>}
        </div>
        <footer>{searchStatus(shown, phase)} · Esc 关闭</footer>
      </div>
    </>
  )
}
