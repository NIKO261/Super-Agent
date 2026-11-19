import { roleLabel, type RequestPreview as Preview } from '../agent/preview'
import { formatTokens } from '../agent/usage'
import { previewSummary } from './request-preview'

export function RequestPreviewCard({ preview, extra }: { preview: Preview; extra?: string }) {
  return (
    <div className="request-preview" aria-label="即将发送">
      <p>{previewSummary(preview)}</p>
      <ul>
        {preview.kept.map((line, index) => (
          <li key={`${line.role}-${index}`}>
            <em>{roleLabel(line.role)}</em>
            <span>{line.label}</span>
            <b title="估计">{formatTokens(line.tokens)}</b>
          </li>
        ))}
      </ul>
      {extra ? <p>{extra}</p> : null}
      <p>数字是估计，不是服务商的精确计数。预览不会发送请求。</p>
    </div>
  )
}
