import { useMemo } from 'react'
import { Link, useNavigate, useSearchParams } from 'react-router-dom'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import clsx from 'clsx'
import { AlertTriangle, BarChart3, FileText, RefreshCw, Search } from 'lucide-react'
import { runsApi, runUrl, type Run, type RunStatus } from '../api'
import { PageHeader } from '../components/Layout'
import { Button, Card, Empty, RUN_STATUS, RunStatusBadge } from '../components/ui'
import { fmtAgo, fmtBytes, fmtDuration, fmtTime } from '../lib/format'

const STATUS_ORDER: RunStatus[] = ['running', 'stalled', 'failed', 'completed', 'ended']

export function runDuration(r: Run, now = Date.now() / 1000): number | null {
  if (r.started_at == null) return null
  const end = r.status === 'running' || r.status === 'stalled' ? now : r.ended_at ?? r.mtime
  return Math.max(0, end - r.started_at)
}

export function useRuns() {
  return useQuery({ queryKey: ['runs'], queryFn: runsApi.list, refetchInterval: 5000 })
}

export function Runs() {
  const runs = useRuns()
  const qc = useQueryClient()
  const navigate = useNavigate()
  const [params, setParams] = useSearchParams()
  const q = params.get('q') ?? ''
  const server = params.get('server') ?? ''
  const project = params.get('project') ?? ''
  const status = (params.get('status') ?? '') as RunStatus | ''
  const showAux = params.get('aux') === '1'

  const set = (k: string, v: string) => {
    const next = new URLSearchParams(params)
    if (v) next.set(k, v)
    else next.delete(k)
    setParams(next, { replace: true })
  }

  const refresh = useMutation({
    mutationFn: runsApi.refresh,
    onSuccess: () => setTimeout(() => qc.invalidateQueries({ queryKey: ['runs'] }), 2000),
  })

  const all = runs.data?.runs ?? []
  const base = all.filter((r) => (showAux || !r.companion_of) && (!server || r.server === server) && (!project || r.project === project))
  const needle = q.trim().toLowerCase()
  const searched = needle
    ? base.filter((r) => `${r.name} ${r.stage} ${r.rel} ${r.cmd ?? ''} ${r.last_line}`.toLowerCase().includes(needle))
    : base
  const counts = useMemo(() => {
    const c: Record<string, number> = {}
    for (const r of searched) c[r.status] = (c[r.status] ?? 0) + 1
    return c
  }, [searched])
  const rows = status ? searched.filter((r) => r.status === status) : searched
  // live runs first, then most recently updated
  const sorted = [...rows].sort((a, b) => {
    const la = a.status === 'running' || a.status === 'stalled' ? 1 : 0
    const lb = b.status === 'running' || b.status === 'stalled' ? 1 : 0
    return lb - la || b.mtime - a.mtime
  })

  const servers = Object.keys(runs.data?.scans ?? {})
  const projects = [...new Set(all.filter((r) => !server || r.server === server).map((r) => r.project))]
  const scanErrors = Object.entries(runs.data?.scans ?? {}).filter(([, s]) => s.error)
  const lastScan = Math.min(...Object.values(runs.data?.scans ?? {}).map((s) => s.last_scan ?? Infinity))

  return (
    <div className="pb-10">
      <PageHeader
        title="任务"
        sub={`从各服务器的日志目录自动发现 · ${Number.isFinite(lastScan) ? `扫描于 ${fmtAgo(lastScan)}` : '首次扫描中…'}`}
        actions={
          <Button onClick={() => refresh.mutate()} disabled={refresh.isPending}>
            <RefreshCw size={13} className={refresh.isPending ? 'animate-spin' : undefined} /> 立即扫描
          </Button>
        }
      />

      {scanErrors.map(([name, s]) => (
        <div key={name} className="mx-6 mb-3 flex items-start gap-2 rounded-lg border border-critical/30 bg-critical/8 px-3 py-2 text-[13px] text-critical-text">
          <AlertTriangle size={15} className="mt-0.5 shrink-0" />
          <span>{name} 扫描失败：<span className="break-all">{s.error}</span></span>
        </div>
      ))}

      <div className="px-6">
        <div className="mb-3 flex flex-wrap items-center gap-2">
          <label className="relative">
            <Search size={14} className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-fg-3" />
            <input
              value={q}
              onChange={(e) => set('q', e.target.value)}
              placeholder="搜索名称、阶段、命令、最后一行…"
              className="w-72 rounded-lg border border-line bg-surface py-1.5 pl-8 pr-3 text-[13px] outline-none placeholder:text-fg-3 focus:border-mine/60"
            />
          </label>
          <Select value={server} onChange={(v) => { set('server', v); set('project', '') }} options={[['', '全部服务器'], ...servers.map((s) => [s, s] as [string, string])]} />
          <Select value={project} onChange={(v) => set('project', v)} options={[['', '全部项目'], ...projects.map((p) => [p, p] as [string, string])]} />
          <label className="ml-auto flex cursor-pointer items-center gap-1.5 text-xs text-fg-2" title="例如 tegrastats_<任务名>.log 这类监控日志，默认挂在主任务下">
            <input type="checkbox" checked={showAux} onChange={(e) => set('aux', e.target.checked ? '1' : '')} className="accent-[var(--series-1)]" />
            显示附属日志
          </label>
        </div>

        <div className="mb-3 flex flex-wrap gap-1.5" role="tablist" aria-label="按状态筛选">
          <Chip active={!status} onClick={() => set('status', '')} label="全部" count={searched.length} />
          {STATUS_ORDER.map((s) => (
            <Chip key={s} active={status === s} onClick={() => set('status', status === s ? '' : s)} label={RUN_STATUS[s].label} count={counts[s] ?? 0} />
          ))}
        </div>

        <Card bodyClass="p-0">
          {runs.isLoading ? (
            <Empty>加载中…</Empty>
          ) : sorted.length === 0 ? (
            <Empty>{all.length ? '没有符合条件的任务' : '还没有发现任务。检查 config.yaml 里各服务器的 projects 配置。'}</Empty>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-[13px]">
                <thead className="text-left text-xs text-fg-3">
                  <tr className="border-b border-line">
                    <th className="w-px whitespace-nowrap px-4 py-2 font-medium">状态</th>
                    <th className="px-3 py-2 font-medium">任务</th>
                    <th className="w-px whitespace-nowrap px-3 py-2 font-medium">服务器</th>
                    <th className="w-px whitespace-nowrap px-3 py-2 font-medium">GPU</th>
                    <th className="w-px whitespace-nowrap px-3 py-2 text-right font-medium">时长</th>
                    <th className="w-px whitespace-nowrap px-3 py-2 text-right font-medium">最后更新</th>
                    <th className="w-[38%] px-4 py-2 font-medium">最后一行 / 原因</th>
                  </tr>
                </thead>
                <tbody>
                  {sorted.map((r) => (
                    <tr
                      key={r.id}
                      onClick={() => navigate(runUrl(r))}
                      className={clsx('cursor-pointer border-b border-line last:border-0 hover:bg-surface-2/60', r.status === 'failed' && 'bg-critical/[0.03]')}
                    >
                      <td className="w-px whitespace-nowrap px-4 py-2"><RunStatusBadge status={r.status} /></td>
                      <td className="max-w-0 px-3 py-2">
                        <Link to={runUrl(r)} onClick={(e) => e.stopPropagation()} className="flex items-center gap-1.5 font-medium hover:underline">
                          {r.kind === 'tensorboard' ? <BarChart3 size={13} className="shrink-0 text-fg-3" /> : <FileText size={13} className="shrink-0 text-fg-3" />}
                          {r.stage && <span className="shrink-0 rounded bg-surface-2 px-1.5 py-px text-[11px] font-normal text-fg-2">{r.stage}</span>}
                          <span className="truncate" title={r.name}>{r.name}</span>
                          {r.results.length > 0 && <span className="shrink-0 rounded bg-good/10 px-1.5 py-px text-[11px] font-normal text-good-text">结果</span>}
                          {r.companions.length > 0 && <span className="shrink-0 text-[11px] font-normal text-fg-3">+{r.companions.length} 附属</span>}
                        </Link>
                        <div className="truncate text-[11px] text-fg-3">{r.project}</div>
                      </td>
                      <td className="w-px whitespace-nowrap px-3 py-2 text-fg-2">{r.server}</td>
                      <td className="tabular w-px whitespace-nowrap px-3 py-2 text-fg-2">{r.gpus.length ? r.gpus.join(',') : '—'}</td>
                      <td className="tabular w-px whitespace-nowrap px-3 py-2 text-right text-fg-2" title={r.started_at ? `开始于 ${fmtTime(r.started_at)}` : '开始时间未知（平台启动前就已结束）'}>
                        {fmtDuration(runDuration(r))}
                      </td>
                      <td className="tabular w-px whitespace-nowrap px-3 py-2 text-right text-fg-2" title={`${fmtTime(r.mtime)} · ${fmtBytes(r.size)}`}>
                        {fmtAgo(r.mtime)}
                      </td>
                      <td className="max-w-0 px-4 py-2">
                        <div
                          className={clsx('truncate font-mono text-xs', r.status === 'failed' ? 'text-critical-text' : r.status === 'stalled' ? 'text-warning-text' : 'text-fg-2')}
                          title={r.reason || r.last_line}
                        >
                          {r.status === 'failed' || r.status === 'stalled' ? r.reason : r.kind === 'tensorboard' ? 'TensorBoard 日志（曲线在 M3 支持）' : r.last_line || '—'}
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Card>
        <p className="mt-2 text-[11px] text-fg-3">
          状态判断：有进程正在写这个日志 → 运行中（超过 {runs.data?.stall_minutes ?? 30} 分钟无新内容 → 疑似卡住）；否则看日志末尾有无报错 / 完成标志。
        </p>
      </div>
    </div>
  )
}

function Chip({ active, onClick, label, count }: { active: boolean; onClick: () => void; label: string; count: number }) {
  return (
    <button
      role="tab"
      aria-selected={active}
      onClick={onClick}
      className={clsx(
        'rounded-full border px-2.5 py-0.5 text-xs transition-colors',
        active ? 'border-mine/40 bg-mine/10 font-medium text-mine' : 'border-line bg-surface text-fg-2 hover:text-fg',
      )}
    >
      {label} <span className="tabular text-fg-3">{count}</span>
    </button>
  )
}

function Select({ value, onChange, options }: { value: string; onChange: (v: string) => void; options: [string, string][] }) {
  return (
    <select
      value={value}
      onChange={(e) => onChange(e.target.value)}
      className="rounded-lg border border-line bg-surface px-2.5 py-1.5 text-[13px] text-fg outline-none focus:border-mine/60"
    >
      {options.map(([v, l]) => (
        <option key={v} value={v}>{l}</option>
      ))}
    </select>
  )
}
