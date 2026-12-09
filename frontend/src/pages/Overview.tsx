import { useQuery } from '@tanstack/react-query'
import { Link } from 'react-router-dom'
import { api } from '../api'
import { EventList } from '../components/EventList'
import { PageHeader } from '../components/Layout'
import { ServerCard } from '../components/ServerCard'
import { Card, Kpi, StatusBadge } from '../components/ui'
import { RunList } from '../components/RunList'
import { useRuns } from './Runs'

export function Overview() {
  const servers = useQuery({ queryKey: ['servers'], queryFn: api.servers, refetchInterval: 5000 })
  const events = useQuery({ queryKey: ['events'], queryFn: () => api.events(30), refetchInterval: 10000 })
  const meta = useQuery({ queryKey: ['meta'], queryFn: api.meta, staleTime: Infinity })
  const runs = useRuns()
  const allRuns = (runs.data?.runs ?? []).filter((r) => !r.companion_of)
  const liveRuns = allRuns.filter((r) => r.status === 'running' || r.status === 'stalled')
  const recentDone = allRuns
    .filter((r) => r.status !== 'running' && r.status !== 'stalled')
    .sort((a, b) => (b.ended_at ?? b.mtime) - (a.ended_at ?? a.mtime))
    .slice(0, 5)
  const warn = meta.data?.disk_warn_pct ?? 90

  const list = servers.data ?? []
  const enabled = list.filter((s) => s.enabled)
  const disabled = list.filter((s) => !s.enabled)
  const online = enabled.filter((s) => s.status === 'online')
  const snaps = enabled.map((s) => s.data).filter((d) => d != null)
  const gpuTotal = snaps.reduce((a, d) => a + d.summary.gpu_count, 0)
  const gpuFree = online.reduce((a, s) => a + (s.data?.summary.gpu_free ?? 0), 0)
  const mineProcs = snaps.reduce((a, d) => a + d.summary.procs_mine, 0)
  const mineGpus = snaps.reduce((a, d) => a + d.summary.gpu_mine, 0)
  const diskAlerts = enabled.flatMap((s) => {
    const w = s.disk_warn_pct === undefined ? warn : s.disk_warn_pct
    return w == null ? [] : (s.data?.disks ?? []).filter((k) => (k.pct ?? 0) >= w)
  }).length
  const offline = enabled.filter((s) => s.status === 'offline').length
  const alerts = diskAlerts + offline

  return (
    <div className="pb-10">
      <PageHeader
        title="总览"
        sub={servers.isError ? <span className="text-critical-text">无法连接本地后端：{String(servers.error)}</span> : '所有服务器的实时状态，每 5 秒刷新'}
      />

      <div className="grid grid-cols-2 gap-3 px-6 lg:grid-cols-4">
        <Kpi label="在线服务器" value={`${online.length} / ${enabled.length}`} sub={offline ? `${offline} 台离线` : '全部可达'} tone={offline ? 'crit' : undefined} />
        <Kpi label="空闲 GPU" value={`${gpuFree} / ${gpuTotal}`} sub="利用率 <5% 且显存 <2 GB" />
        <Kpi label="我的 GPU 进程" value={mineProcs} sub={`占用 ${mineGpus} 张卡`} />
        <Kpi
          label="告警"
          value={alerts}
          sub={alerts ? [diskAlerts && `${diskAlerts} 个磁盘 ≥${warn}%`, offline && `${offline} 台离线`].filter(Boolean).join(' · ') : '无'}
          tone={alerts ? 'warn' : undefined}
        />
      </div>

      <div className="mt-5 grid gap-5 px-6 xl:grid-cols-[1fr_400px]">
        <div className="grid content-start gap-4 lg:grid-cols-2">
          {enabled.map((s) => (
            <ServerCard key={s.name} s={s} warnPct={warn} />
          ))}
          {servers.isLoading && <div className="text-sm text-fg-3">加载中…</div>}
          {disabled.length > 0 && (
            <div className="lg:col-span-2">
              {disabled.map((s) => (
                <Link
                  key={s.name}
                  to={`/servers/${s.name}`}
                  className="flex items-center justify-between rounded-xl border border-dashed border-line px-4 py-2.5 text-sm text-fg-3 hover:text-fg-2"
                >
                  <span>
                    <span className="font-medium text-fg-2">{s.label}</span> · {s.role}
                  </span>
                  <StatusBadge status="disabled" />
                </Link>
              ))}
            </div>
          )}
        </div>

        <div className="space-y-5">
          <Card
            title={`运行中的任务（${liveRuns.length}）`}
            actions={<Link to="/runs" className="text-xs text-mine hover:underline">全部任务</Link>}
            bodyClass="p-0"
          >
            <RunList runs={liveRuns} empty="当前没有运行中的任务" />
            {recentDone.length > 0 && (
              <>
                <div className="border-t border-line px-4 pb-1 pt-2.5 text-[11px] font-medium text-fg-3">最近结束</div>
                <RunList runs={recentDone} empty="" />
              </>
            )}
          </Card>
          <Card title="最近事件" bodyClass="px-4 py-1 max-h-[520px] overflow-y-auto">
            <EventList events={events.data ?? []} />
          </Card>
        </div>
      </div>
    </div>
  )
}
