import { Link } from 'react-router-dom'
import { runUrl, type Run } from '../api'
import { fmtAgo, fmtDuration } from '../lib/format'
import { runDuration } from '../pages/Runs'
import { Empty, RunStatusBadge } from './ui'

/** Compact run list for the overview and server pages. */
export function RunList({ runs, empty, showServer = true }: { runs: Run[]; empty: string; showServer?: boolean }) {
  if (!runs.length) return <Empty>{empty}</Empty>
  return (
    <ul className="divide-y divide-line">
      {runs.map((r) => (
        <li key={r.id}>
          <Link to={runUrl(r)} className="flex items-center gap-3 px-4 py-2 text-[13px] hover:bg-surface-2/60">
            <RunStatusBadge status={r.status} />
            <div className="min-w-0 flex-1">
              <div className="truncate font-medium">
                {r.stage && <span className="font-normal text-fg-3">{r.stage}/</span>}
                {r.name}
              </div>
              <div className="truncate font-mono text-[11px] text-fg-3" title={r.reason || r.last_line}>
                {r.status === 'failed' || r.status === 'stalled' ? r.reason : r.last_line}
              </div>
            </div>
            <div className="tabular shrink-0 text-right text-[11px] text-fg-3">
              {showServer && <div className="text-fg-2">{r.server}{r.gpus.length > 0 && ` · GPU ${r.gpus.join(',')}`}</div>}
              <div>{r.status === 'running' || r.status === 'stalled' ? `已运行 ${fmtDuration(runDuration(r))}` : fmtAgo(r.ended_at ?? r.mtime)}</div>
            </div>
          </Link>
        </li>
      ))}
    </ul>
  )
}
