import { useMemo, useState } from 'react'
import { Link } from 'react-router-dom'
import { useQueries, useQuery } from '@tanstack/react-query'
import clsx from 'clsx'
import { X } from 'lucide-react'
import type { EChartsCoreOption } from 'echarts/core'
import { m3Api, modelUrl, runUrl, type CompareKind, type MetricSeries } from '../api'
import { base, EChart } from '../components/Charts'
import { ema, fmtNum, NO_SMOOTH } from '../components/MetricCharts'
import { Card, Empty } from '../components/ui'
import { useTheme } from '../lib/theme'
import { fmtAgo } from '../lib/format'
import { Picker, slotColor, Swatch, useSelection } from '../lib/selection'
import { useRuns } from './Runs'

// ======================================================================= training curves
type Item = { kind: CompareKind; server: string; path: string; label: string; sub: string; curves?: number | null }

export function CurveCompare({ embedded }: { embedded?: boolean } = {}) {
  const [theme] = useTheme()
  const runs = useRuns()
  const models = useQuery({ queryKey: ['models'], queryFn: m3Api.models })
  const [sel, toggle] = useSelection('c')
  const [smooth, setSmooth] = useState(0.6)
  const [shown, setShown] = useState<Set<string> | null>(null)
  const [showAll, setShowAll] = useState(false)
  const curveIndex = useQuery({ queryKey: ['curve-index'], queryFn: m3Api.curveIndex, staleTime: 60_000, enabled: !embedded })

  const items: (Item & { id: string })[] = useMemo(() => {
    const out: (Item & { id: string })[] = []
    for (const r of runs.data?.runs ?? []) {
      if (r.companion_of) continue
      const n = curveIndex.data?.[`${r.server}:${r.path}`]
      out.push({ id: `r:${r.server}:${r.path}`, kind: 'r', server: r.server, path: r.path, curves: curveIndex.data ? n : undefined,
        label: `${r.stage ? r.stage + '/' : ''}${r.name}`,
        sub: `${r.server} · 任务 · ${r.kind === 'tensorboard' ? 'TensorBoard' : '日志'}${n ? ` · ${n} 条曲线` : n === 0 ? ' · 没有曲线' : ''} · ${fmtAgo(r.mtime)}` })
    }
    for (const m of models.data ?? []) {
      if (m.trainer_state) out.push({ id: `m:${m.server}:${m.path}`, kind: 'm', server: m.server, path: m.path, label: m.name, sub: `${m.server} · 模型 trainer_state · ${fmtAgo(m.mtime)}` })
    }
    // runs that are likely to have curves first: training stages, TensorBoard, models
    const score = (it: Item) => (it.kind === 'm' ? 0 : it.curves ? 1 : /train|tensorboard/i.test(it.label + it.sub) ? 2 : 3)
    return out.sort((a, b) => score(a) - score(b))
  }, [runs.data, models.data, curveIndex.data])
  const noCurves = items.filter((it) => it.curves === 0)
  const pickable = showAll ? items : items.filter((it) => it.curves !== 0 || sel.some((s) => s.id === it.id))

  const chosen = sel.map((s) => {
    const [kind, server, ...rest] = s.id.split(':')
    const path = rest.join(':')
    const it = items.find((x) => x.id === s.id)
    return { ...s, kind: kind as CompareKind, server, path, label: it?.label ?? path.split('/').pop() ?? path }
  })
  const results = useQueries({
    queries: chosen.map((c) => ({
      queryKey: [c.kind === 'm' ? 'model-metrics' : 'run-metrics', c.server, c.path],
      queryFn: () => (c.kind === 'm' ? m3Api.modelMetrics(c.server, c.path) : m3Api.runMetrics(c.server, c.path)),
      staleTime: 30_000,
    })),
  })
  const loading = results.some((r) => r.isLoading)

  const byKey = useMemo(() => {
    const m = new Map<string, { slot: number; label: string; s: MetricSeries }[]>()
    chosen.forEach((c, i) => {
      for (const s of results[i]?.data?.series ?? []) {
        if (!m.has(s.key)) m.set(s.key, [])
        m.get(s.key)!.push({ slot: c.slot, label: c.label, s })
      }
    })
    // metrics shared by more of the selected runs first
    return [...m.entries()].sort((a, b) => b[1].length - a[1].length)
  }, [chosen.map((c) => c.id).join('|'), results.map((r) => r.dataUpdatedAt).join('|')])
  const visible = byKey.filter(([k], i) => (shown ? shown.has(k) : i < 6))
  const xLabels = [...new Set(chosen.map((_, i) => results[i]?.data?.x_label).filter(Boolean) as string[])]
  const xLabel = xLabels.length === 1 ? xLabels[0] : 'step'

  const body = !chosen.length ? <Empty>{embedded ? '没有选择任务' : '在左边选择 2 个以上的任务或模型，同名指标会画在同一张图里'}</Empty> : (
          <>
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1 border-b border-line px-4 py-2 text-xs">
              {chosen.map((c, i) => (
                <span key={c.id} className="inline-flex min-w-0 items-center gap-1.5">
                  <Swatch slot={c.slot} />
                  <Link to={c.kind === 'm' ? modelUrl({ server: c.server, path: c.path }) : runUrl({ server: c.server, path: c.path })} className="max-w-64 truncate hover:underline" title={c.path}>{c.label}</Link>
                  {results[i]?.data && !results[i].data!.series.length && <span className="text-fg-3">（无指标）</span>}
                  {results[i]?.isError && <span className="text-critical-text">（读取失败）</span>}
                  <button onClick={() => toggle(c.id)} className="text-fg-3 hover:text-fg" aria-label={`移除 ${c.label}`}><X size={12} /></button>
                </span>
              ))}
            </div>
            <div className="flex flex-wrap items-center gap-x-4 gap-y-2 border-b border-line px-4 py-2 text-xs text-fg-2">
              <label className="flex items-center gap-2">
                平滑
                <input type="range" min={0} max={0.99} step={0.01} value={smooth} onChange={(e) => setSmooth(Number(e.target.value))} className="w-28 accent-[var(--series-1)]" aria-label="平滑系数" />
                <span className="tabular w-8">{smooth.toFixed(2)}</span>
              </label>
              {xLabels.length > 1 ? <span className="text-fg-3">选中的任务横轴不一样（{xLabels.join('、')}），叠在一起不一定对齐</span>
                : xLabel !== 'step' && <span className="text-fg-3">横轴：{xLabel}</span>}
              {loading && <span className="text-fg-3">读取中…</span>}
            </div>
            {byKey.length > 1 && (
              <div className="flex flex-wrap gap-1.5 border-b border-line px-4 py-2">
                {byKey.map(([k, v], i) => {
                  const on = shown ? shown.has(k) : i < 6
                  return (
                    <button key={k} aria-pressed={on}
                      onClick={() => { const next = new Set(shown ?? byKey.slice(0, 6).map(([x]) => x)); if (on) next.delete(k); else next.add(k); setShown(next) }}
                      className={clsx('rounded-full border px-2 py-0.5 font-mono text-[11px]', on ? 'border-mine/40 bg-mine/10 text-mine' : 'border-line text-fg-3 hover:text-fg')}>
                      {k}{chosen.length > 1 && <span className="ml-1 opacity-60">{v.length}/{chosen.length}</span>}
                    </button>
                  )
                })}
              </div>
            )}
            <div className="grid gap-x-4 gap-y-2 p-4 lg:grid-cols-2">
              {visible.map(([k, list]) => <OverlayChart key={k} metric={k} list={list} smooth={NO_SMOOTH.test(k) ? 0 : smooth} theme={theme} xLabel={xLabel} />)}
            </div>
          </>
        )
  if (embedded) return body
  return (
    <div className="grid grid-cols-1 gap-4 xl:grid-cols-[320px_minmax(0,1fr)]">
      <Card title="任务与模型" bodyClass="p-0"
        actions={curveIndex.isLoading ? <span className="text-[11px] text-fg-3">正在检查哪些任务有曲线…</span>
          : noCurves.length > 0 && <button onClick={() => setShowAll(!showAll)} className="text-[11px] text-fg-3 hover:text-fg hover:underline">
            {showAll ? '只看有曲线的' : `另有 ${noCurves.length} 个任务没有曲线，显示`}</button>}>
        <Picker items={pickable} sel={sel} toggle={toggle} empty="没有任务" filterText={(it) => `${it.label} ${it.sub}`}
          render={(it) => <><div className="truncate font-medium" title={it.path}>{it.label}</div><div className="text-[11px] text-fg-3">{it.sub}</div></>} />
      </Card>
      <Card bodyClass="p-0" title={chosen.length ? `${byKey.length} 个指标` : '训练曲线'}>{body}</Card>
    </div>
  )
}

function OverlayChart({ metric, list, smooth, theme, xLabel }: { metric: string; list: { slot: number; label: string; s: MetricSeries }[]; smooth: number; theme: string; xLabel: string }) {
  const option = useMemo<EChartsCoreOption>(() => {
    const b = base()
    return {
      animation: false,
      grid: { left: 56, right: 12, top: 10, bottom: 26 },
      tooltip: { ...b.tooltip, trigger: 'axis', axisPointer: { type: 'line', lineStyle: { color: b.text3 } },
        formatter: (ps: { seriesName: string; value: [number, number]; marker: string }[]) =>
          `${xLabel} <b>${fmtNum(ps[0]?.value[0])}</b><br/>` + ps.map((p) => `${p.marker}${p.seriesName} <b>${fmtNum(p.value[1])}</b>`).join('<br/>') },
      xAxis: { type: 'value', scale: true, axisLine: { lineStyle: { color: b.border } }, axisTick: { show: false },
        axisLabel: { color: b.text3, fontSize: 11, hideOverlap: true, formatter: (v: number) => fmtNum(v) }, splitLine: { show: false } },
      yAxis: { type: 'value', scale: true, axisLabel: { color: b.text3, fontSize: 11, formatter: (v: number) => fmtNum(v) }, splitLine: { lineStyle: { color: b.grid } } },
      series: list.map((x) => ({
        name: x.label, type: 'line', showSymbol: x.s.points.length < 30, symbolSize: 6, data: ema(x.s.points, smooth),
        lineStyle: { width: 2, color: slotColor(x.slot) }, itemStyle: { color: slotColor(x.slot), borderColor: b.surface, borderWidth: 2 },
      })),
    }
  }, [list, smooth, theme, xLabel])
  return (
    <div className="min-w-0">
      <div className="flex items-baseline justify-between gap-2 px-1">
        <span className="truncate font-mono text-[12px] font-medium" title={metric}>{metric}</span>
        <span className="tabular shrink-0 text-[11px] text-fg-3">{list.map((x) => fmtNum(x.s.last)).join(' / ')}</span>
      </div>
      <EChart option={option} height={210} group="compare-curves" />
    </div>
  )
}

