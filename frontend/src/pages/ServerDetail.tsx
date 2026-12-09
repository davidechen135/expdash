import { useState } from 'react'
import { Link, useParams } from 'react-router-dom'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { AlertTriangle, RefreshCw } from 'lucide-react'
import clsx from 'clsx'
import { api, type GpuProc, type ServerState, type TopProc } from '../api'
import { GpuHeatmap, MetricsChart } from '../components/Charts'
import { EventList } from '../components/EventList'
import { RunList } from '../components/RunList'
import { useRuns } from './Runs'
import { gpuOwner } from '../components/GpuGrid'
import { PageHeader } from '../components/Layout'
import { Card, Empty, Kpi, Meter, Owner, Segmented, StatusBadge } from '../components/ui'
import { fmtAgo, fmtBytes, fmtDuration, fmtMiB, fmtPct, pct } from '../lib/format'

type Range = '1h' | '6h' | '24h' | '7d'

export function ServerDetail() {
  const { name = '' } = useParams()
  const qc = useQueryClient()
  const [range, setRange] = useState<Range>('24h')
  const meta = useQuery({ queryKey: ['meta'], queryFn: api.meta, staleTime: Infinity })
  const srv = useQuery({ queryKey: ['server', name], queryFn: () => api.server(name), refetchInterval: 5000 })
  const hist = useQuery({
    queryKey: ['history', name, range],
    queryFn: () => api.history(name, range),
    refetchInterval: 60000,
    enabled: srv.data?.enabled ?? false,
  })
  const events = useQuery({ queryKey: ['events', name], queryFn: () => api.events(20, name), refetchInterval: 10000 })
  const runs = useRuns()
  const serverRuns = (runs.data?.runs ?? []).filter((r) => r.server === name && !r.companion_of)
  const shownRuns = [
    ...serverRuns.filter((r) => r.status === 'running' || r.status === 'stalled'),
    ...serverRuns.filter((r) => r.status !== 'running' && r.status !== 'stalled').slice(0, 6),
  ]
  const refresh = useMutation({
    mutationFn: () => api.refresh(name),
    onSuccess: () => setTimeout(() => qc.invalidateQueries({ queryKey: ['server', name] }), 1500),
  })

  if (srv.isError) return <PageHeader title={name} sub={<span className="text-critical-text">{String(srv.error)}</span>} />
  const s = srv.data
  if (!s) return <PageHeader title={name} sub="加载中…" />
  if (!s.enabled) return <Disabled s={s} />

  const d = s.data
  const warn = s.disk_warn_pct === undefined ? meta.data?.disk_warn_pct ?? 90 : s.disk_warn_pct ?? Infinity  // Infinity = off
  const memPct = d ? pct(d.host.mem_used, d.host.mem_total) : null
  const unified = d?.gpus.length ? d.gpus.every((g) => g.mem_total == null) : false

  return (
    <div className="pb-10">
      <PageHeader
        title={
          <span className="flex items-center gap-2.5">
            {s.label} <StatusBadge status={s.status} stale={s.stale} />
          </span>
        }
        sub={
          <span className="flex flex-wrap gap-x-3 gap-y-1">
            <span>{s.role}</span>
            {d?.host.hostname && <span className="font-mono text-fg-3">{d.host.hostname} · {d.host.arch}</span>}
            {d?.host.uptime_sec != null && <span className="text-fg-3">已运行 {fmtDuration(d.host.uptime_sec)}</span>}
            {d?.host.power_mode && <span className="text-fg-3">功耗模式 {d.host.power_mode}</span>}
            <span className="text-fg-3">
              经 {s.via ?? s.ssh_hosts.join(' / ')}{s.latency_ms != null && ` · ${s.latency_ms} ms`} · 更新于 {fmtAgo(s.last_ok)}
            </span>
          </span>
        }
        actions={
          <button
            onClick={() => refresh.mutate()}
            disabled={refresh.isPending}
            className="inline-flex items-center gap-1.5 rounded-lg border border-line bg-surface px-3 py-1.5 text-[13px] text-fg-2 hover:text-fg disabled:opacity-50"
          >
            <RefreshCw size={14} className={refresh.isPending ? 'animate-spin' : undefined} /> 立即采集
          </button>
        }
      />

      {s.status === 'offline' && (
        <div className="mx-6 mb-4 flex items-start gap-2 rounded-lg border border-critical/30 bg-critical/8 px-3 py-2 text-[13px] text-critical-text">
          <AlertTriangle size={15} className="mt-0.5 shrink-0" />
          <div>
            无法连接：<span className="break-all">{s.error}</span>
            {s.stale && <div className="text-xs opacity-80">下面是 {fmtAgo(s.last_ok)} 的最后一次数据。</div>}
          </div>
        </div>
      )}

      {!d ? (
        <div className="px-6"><Empty>还没有采集到数据</Empty></div>
      ) : (
        <div className={clsx('space-y-5 px-6', s.stale && 'opacity-70')}>
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <Kpi label="GPU 平均利用率" value={fmtPct(d.summary.gpu_util_avg)} sub={`${d.summary.gpu_count} 张 · 空闲 ${d.summary.gpu_free}`} />
            <Kpi
              label={unified ? '内存（CPU/GPU 统一）' : '显存'}
              value={unified ? fmtPct(memPct) : fmtPct(pct(d.summary.gpu_mem_used, d.summary.gpu_mem_total))}
              sub={unified ? `${fmtBytes(d.host.mem_used)} / ${fmtBytes(d.host.mem_total)}` : `${fmtMiB(d.summary.gpu_mem_used)} / ${fmtMiB(d.summary.gpu_mem_total)}`}
            />
            <Kpi label="CPU" value={fmtPct(d.host.cpu_pct)} sub={`${d.host.nproc} 核 · 负载 ${d.host.load?.map((x) => x.toFixed(1)).join(' / ') ?? '—'}`} />
            <Kpi label="内存" value={fmtPct(memPct)} sub={`${fmtBytes(d.host.mem_used)} / ${fmtBytes(d.host.mem_total)}`} />
          </div>

          <Card title={`GPU（${d.gpus.length}）`} bodyClass="p-0">
            <GpuTable s={s} />
          </Card>

          <Card
            title="历史"
            actions={
              <Segmented<Range>
                value={range}
                onChange={setRange}
                options={[
                  { value: '1h', label: '1 小时' },
                  { value: '6h', label: '6 小时' },
                  { value: '24h', label: '24 小时' },
                  { value: '7d', label: '7 天' },
                ]}
              />
            }
          >
            {hist.data ? (
              <>
                <MetricsChart history={hist.data} />
                {hist.data.gpu_ids.length > 1 && (
                  <div className="mt-4 border-t border-line pt-3">
                    <div className="mb-1 text-xs font-medium text-fg-2">各卡利用率</div>
                    <GpuHeatmap history={hist.data} />
                  </div>
                )}
              </>
            ) : (
              <Empty>加载中…</Empty>
            )}
          </Card>

          {serverRuns.length > 0 && (
            <Card
              title={`任务（${serverRuns.length}）`}
              actions={<Link to={`/runs?server=${name}`} className="text-xs text-mine hover:underline">查看全部</Link>}
              bodyClass="p-0"
            >
              <RunList runs={shownRuns} empty="" showServer={false} />
            </Card>
          )}

          <Card title={`GPU 进程（${d.gpu_procs.length}）`} bodyClass="p-0">
            <ProcTable procs={d.gpu_procs} />
          </Card>

          <div className="grid gap-5 xl:grid-cols-[1fr_380px]">
            <Card title="高 CPU 进程" bodyClass="p-0">
              <TopTable procs={d.top_procs} />
              <p className="border-t border-line px-4 py-2 text-[11px] text-fg-3">
                CPU% 为 ps 给出的进程生命周期平均值，不是瞬时值；多线程进程可超过 100%。
              </p>
            </Card>
            <div className="space-y-5">
              <Card title="磁盘">
                <ul className="space-y-3">
                  {d.disks.map((k) => (
                    <li key={k.path}>
                      <div className="flex items-baseline justify-between text-[13px]">
                        <span className="font-mono">{k.path}{k.mount && k.mount !== k.path && <span className="text-fg-3"> → {k.mount}</span>}</span>
                        {k.error ? (
                          <span className="text-fg-3">未找到</span>
                        ) : (
                          <span className={clsx('tabular flex items-center gap-1 font-medium', (k.pct ?? 0) >= warn && 'text-warning-text')}>
                            {(k.pct ?? 0) >= warn && <AlertTriangle size={13} aria-label="超过阈值" />}
                            {fmtPct(k.pct, 1)}
                          </span>
                        )}
                      </div>
                      {!k.error && (
                        <>
                          <Meter value={k.pct} warn={warn === Infinity ? undefined : warn} crit={warn === Infinity ? undefined : 97} className="mt-1.5" height="h-2" />
                          <div className="tabular mt-1 text-[11px] text-fg-3">
                            已用 {fmtBytes(k.used)} · 剩余 {fmtBytes(k.avail)} · 共 {fmtBytes(k.total)}
                          </div>
                        </>
                      )}
                    </li>
                  ))}
                </ul>
              </Card>
              <Card title="事件" bodyClass="px-4 py-1">
                <EventList events={events.data ?? []} showServer={false} />
              </Card>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

function GpuTable({ s }: { s: ServerState }) {
  const d = s.data!
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-[13px]">
        <thead className="text-left text-xs text-fg-3">
          <tr className="border-b border-line">
            <th className="px-4 py-2 font-medium">#</th>
            <th className="px-3 py-2 font-medium">型号</th>
            <th className="w-[18%] px-3 py-2 font-medium">利用率</th>
            <th className="w-[22%] px-3 py-2 font-medium">显存</th>
            <th className="px-3 py-2 text-right font-medium">温度</th>
            <th className="px-3 py-2 text-right font-medium">功耗</th>
            <th className="px-4 py-2 font-medium">占用</th>
          </tr>
        </thead>
        <tbody>
          {d.gpus.map((g) => {
            const owner = gpuOwner(g, d.gpu_procs)
            const users = [...new Set(d.gpu_procs.filter((p) => p.gpu_index === g.index).map((p) => p.user ?? '?'))]
            const mp = pct(g.mem_used, g.mem_total)
            return (
              <tr key={g.index} className="border-b border-line last:border-0">
                <td className="tabular px-4 py-2 font-medium">{g.index}</td>
                <td className="px-3 py-2 text-fg-2">{g.name}</td>
                <td className="px-3 py-2">
                  <div className="flex items-center gap-2">
                    <Meter value={g.util} className="flex-1" />
                    <span className="tabular w-10 text-right">{fmtPct(g.util)}</span>
                  </div>
                </td>
                <td className="px-3 py-2">
                  {g.mem_total == null ? (
                    <span className="text-xs text-fg-3">统一内存</span>
                  ) : (
                    <div className="flex items-center gap-2">
                      <Meter value={mp} className="flex-1" color="bg-fg-2" />
                      <span className="tabular w-32 text-right text-xs text-fg-2">{fmtMiB(g.mem_used)} / {fmtMiB(g.mem_total)}</span>
                    </div>
                  )}
                </td>
                <td className="tabular px-3 py-2 text-right">{g.temp != null ? `${g.temp}°C` : '—'}</td>
                <td className="tabular px-3 py-2 text-right text-fg-2">
                  {g.power != null ? `${g.power.toFixed(0)} W` : '—'}
                  {g.power_limit != null && <span className="text-fg-3"> / {g.power_limit.toFixed(0)}</span>}
                </td>
                <td className="px-4 py-2">
                  <span className="flex items-center gap-1.5">
                    <Owner kind={owner} />
                    {users.length > 0 && <span className="truncate text-xs text-fg-3">{users.join(', ')}</span>}
                  </span>
                </td>
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}

function ProcTable({ procs }: { procs: GpuProc[] }) {
  const [onlyMine, setOnlyMine] = useState(false)
  const rows = (onlyMine ? procs.filter((p) => p.mine) : procs).slice().sort((a, b) => (a.gpu_index ?? 99) - (b.gpu_index ?? 99))
  return (
    <>
      <div className="flex items-center justify-between border-b border-line px-4 py-2 text-xs text-fg-3">
        <span>只读展示：平台不会终止或修改任何进程</span>
        <label className="flex cursor-pointer items-center gap-1.5 text-fg-2">
          <input type="checkbox" checked={onlyMine} onChange={(e) => setOnlyMine(e.target.checked)} className="accent-[var(--series-1)]" />
          只看我的
        </label>
      </div>
      {rows.length === 0 ? (
        <Empty>{onlyMine ? '没有我的 GPU 进程' : '没有 GPU 进程'}</Empty>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-[13px]">
            <thead className="text-left text-xs text-fg-3">
              <tr className="border-b border-line">
                <th className="w-px whitespace-nowrap px-4 py-2 font-medium">GPU</th>
                <th className="w-px whitespace-nowrap px-3 py-2 font-medium">PID</th>
                <th className="w-px whitespace-nowrap px-3 py-2 font-medium">用户</th>
                <th className="w-px whitespace-nowrap px-3 py-2 text-right font-medium">显存</th>
                <th className="w-px whitespace-nowrap px-3 py-2 text-right font-medium">运行时长</th>
                <th className="px-4 py-2 font-medium">命令</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((p) => (
                <tr key={`${p.pid}-${p.gpu_index}`} className={clsx('border-b border-line last:border-0', p.mine && 'bg-mine/5')}>
                  <td className="w-px whitespace-nowrap tabular px-4 py-2">{p.gpu_index ?? '—'}</td>
                  <td className="w-px whitespace-nowrap tabular px-3 py-2 font-mono text-xs text-fg-2">{p.pid}</td>
                  <td className="w-px whitespace-nowrap px-3 py-2">
                    <span className="flex items-center gap-1.5">
                      {p.user ?? <span className="text-fg-3">未知</span>}
                      <Owner kind={p.mine ? 'mine' : 'others'} />
                    </span>
                  </td>
                  <td className="w-px whitespace-nowrap tabular px-3 py-2 text-right">{fmtMiB(p.mem_mb)}</td>
                  <td className="w-px whitespace-nowrap tabular px-3 py-2 text-right text-fg-2">{fmtDuration(p.etime)}</td>
                  <td className="max-w-0 px-4 py-2">
                    <div className="truncate font-mono text-xs" title={p.cmd}>{p.cmd || '—'}</div>
                    {p.cwd && <div className="truncate font-mono text-[11px] text-fg-3" title={p.cwd}>{p.cwd}</div>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  )
}

function TopTable({ procs }: { procs: TopProc[] }) {
  if (!procs.length) return <Empty>无数据</Empty>
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-[13px]">
        <thead className="text-left text-xs text-fg-3">
          <tr className="border-b border-line">
            <th className="w-px whitespace-nowrap px-4 py-2 font-medium">用户</th>
            <th className="w-px whitespace-nowrap px-3 py-2 text-right font-medium">CPU%</th>
            <th className="w-px whitespace-nowrap px-3 py-2 text-right font-medium">内存</th>
            <th className="w-px whitespace-nowrap px-3 py-2 text-right font-medium">时长</th>
            <th className="px-4 py-2 font-medium">命令</th>
          </tr>
        </thead>
        <tbody>
          {procs.map((p) => (
            <tr key={p.pid} className={clsx('border-b border-line last:border-0', p.mine && 'bg-mine/5')}>
              <td className="w-px whitespace-nowrap px-4 py-1.5">{p.user}</td>
              <td className="w-px whitespace-nowrap tabular px-3 py-1.5 text-right">{p.cpu?.toFixed(1) ?? '—'}</td>
              <td className="w-px whitespace-nowrap tabular px-3 py-1.5 text-right text-fg-2">{fmtBytes(p.rss)}</td>
              <td className="w-px whitespace-nowrap tabular px-3 py-1.5 text-right text-fg-2">{fmtDuration(p.etime)}</td>
              <td className="max-w-0 px-4 py-1.5">
                <div className="truncate font-mono text-xs" title={p.cmd}>{p.cmd}</div>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

function Disabled({ s }: { s: ServerState }) {
  return (
    <div>
      <PageHeader title={<span className="flex items-center gap-2.5">{s.label} <StatusBadge status="disabled" /></span>} sub={s.role} />
      <div className="px-6">
        <Card>
          <p className="text-[13px] text-fg-2">
            这台服务器在 <code className="font-mono">config.yaml</code> 中设为 <code className="font-mono">enabled: false</code>，平台不会 SSH 上去。
            如果以后需要接入，改成 <code className="font-mono">true</code> 后重启即可。
          </p>
        </Card>
      </div>
    </div>
  )
}
