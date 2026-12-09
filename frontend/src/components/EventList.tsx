import { AlertTriangle, Info, XCircle } from 'lucide-react'
import { Link } from 'react-router-dom'
import type { EventItem } from '../api'
import { fmtTime } from '../lib/format'
import { Empty } from './ui'

const LEVEL = {
  info: { icon: Info, cls: 'text-fg-3', label: '信息' },
  warn: { icon: AlertTriangle, cls: 'text-warning', label: '注意' },
  error: { icon: XCircle, cls: 'text-critical', label: '错误' },
}

export function EventList({ events, showServer = true }: { events: EventItem[]; showServer?: boolean }) {
  if (!events.length) return <Empty>暂无事件</Empty>
  return (
    <ul className="divide-y divide-line">
      {events.map((e) => {
        const L = LEVEL[e.level] ?? LEVEL.info
        const Icon = L.icon
        return (
          <li key={e.id} className="flex items-start gap-2.5 py-2 text-[13px]">
            <Icon size={15} className={`mt-0.5 shrink-0 ${L.cls}`} aria-label={L.label} />
            <div className="min-w-0 flex-1">
              <div className="break-words">{e.message}</div>
              <div className="mt-0.5 text-[11px] text-fg-3">
                {showServer && (
                  <Link to={`/servers/${e.server}`} className="font-medium text-fg-2 hover:underline">
                    {e.server}
                  </Link>
                )}
                {showServer && ' · '}
                {fmtTime(e.ts)}
              </div>
            </div>
          </li>
        )
      })}
    </ul>
  )
}
