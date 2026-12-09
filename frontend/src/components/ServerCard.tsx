import { Link } from 'react-router-dom'
import { AlertTriangle, ChevronRight } from 'lucide-react'
import type { ServerState } from '../api'
import { fmtAgo, fmtBytes, fmtPct, pct } from '../lib/format'
import { GpuGrid } from './GpuGrid'
import { Meter, StatusBadge } from './ui'

export function ServerCard({ s, warnPct: globalWarn }: { s: ServerState; warnPct: number }) {
  const warnPct = s.disk_warn_pct === undefined ? globalWarn : s.disk_warn_pct ?? undefined
  const d = s.data
  const memPct = d ? pct(d.host.mem_used, d.host.mem_total) : null
  return (
    <Link
      to={`/servers/${s.name}`}
      className="group block rounded-xl border border-line bg-surface p-4 transition-colors hover:border-mine/50"
    >
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <h3 className="truncate text-[15px] font-semibold">{s.label}</h3>
            <StatusBadge status={s.status} stale={s.stale} />
          </div>
          <p className="mt-0.5 truncate text-xs text-fg-3">
            {s.role}
            {d?.host.hostname && <> · <span className="font-mono">{d.host.hostname}</span></>}
          </p>
        </div>
        <ChevronRight size={18} className="mt-0.5 shrink-0 text-fg-3 transition-transform group-hover:translate-x-0.5" />
      </div>

      {s.status === 'offline' && s.error && (
        <p className="mt-3 flex items-start gap-1.5 rounded-lg bg-critical/8 px-2.5 py-1.5 text-xs text-critical-text">
          <AlertTriangle size={13} className="mt-px shrink-0" aria-hidden />
          <span className="break-all">{s.error}</span>
        </p>
      )}

      {d ? (
        <div className={s.stale ? 'opacity-60' : undefined}>
          <div className="mt-3 flex items-center justify-between text-xs text-fg-2">
            <span>
              GPU · <span className="text-fg">{d.summary.gpu_count}</span> 张
              {' · '}空闲 <span className="tabular text-fg">{d.summary.gpu_free}</span>
            </span>
            <span className="flex items-center gap-2.5">
              <Legend cls="bg-mine" label="我的" />
              <Legend cls="bg-other" label="他人" />
            </span>
          </div>
          <div className="mt-2">
            <GpuGrid gpus={d.gpus} procs={d.gpu_procs} compact />
          </div>

          <dl className="mt-4 grid grid-cols-2 gap-x-4 gap-y-2.5 text-xs">
            <Stat label="CPU" value={fmtPct(d.host.cpu_pct)} meter={d.host.cpu_pct} sub={`${d.host.nproc ?? '—'} 核`} />
            <Stat label="内存" value={fmtPct(memPct)} meter={memPct} sub={`${fmtBytes(d.host.mem_used)} / ${fmtBytes(d.host.mem_total)}`} />
            {d.disks.map((k) =>
              k.error ? (
                <Stat key={k.path} label={`磁盘 ${k.path}`} value="未找到" meter={null} />
              ) : (
                <Stat
                  key={k.path}
                  label={`磁盘 ${k.path}`}
                  value={fmtPct(k.pct)}
                  meter={k.pct}
                  warn={warnPct}
                  sub={`剩余 ${fmtBytes(k.avail)}`}
                />
              ),
            )}
          </dl>
        </div>
      ) : (
        s.status !== 'offline' && <div className="mt-6 text-center text-xs text-fg-3">等待首次采集…</div>
      )}

      <div className="mt-4 flex items-center justify-between border-t border-line pt-2.5 text-[11px] text-fg-3">
        <span>经 {s.via ?? s.ssh_hosts.join(' / ') ?? '—'}{s.latency_ms != null && ` · ${s.latency_ms} ms`}</span>
        <span>更新于 {fmtAgo(s.last_ok)}</span>
      </div>
    </Link>
  )
}

function Legend({ cls, label }: { cls: string; label: string }) {
  return (
    <span className="flex items-center gap-1">
      <span className={`size-2 rounded-sm ${cls}`} aria-hidden />
      {label}
    </span>
  )
}

function Stat({ label, value, meter, sub, warn }: {
  label: string
  value: string
  meter: number | null | undefined
  sub?: string
  warn?: number
}) {
  const over = warn != null && meter != null && meter >= warn
  return (
    <div>
      <div className="flex items-baseline justify-between gap-2">
        <dt className="truncate text-fg-2">{label}</dt>
        <dd className={`tabular flex items-center gap-1 font-medium ${over ? 'text-warning-text' : ''}`}>
          {over && <AlertTriangle size={12} aria-label="超过阈值" />}
          {value}
        </dd>
      </div>
      <Meter value={meter} warn={warn} crit={warn != null ? 97 : undefined} className="mt-1" />
      {sub && <div className="tabular mt-0.5 text-[11px] text-fg-3">{sub}</div>}
    </div>
  )
}
