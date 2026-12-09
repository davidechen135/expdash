import { useId, useMemo, useState } from 'react'
import clsx from 'clsx'
import type { MetricSeries } from '../api'
import { cssVar, useTheme } from '../lib/theme'
import { base, EChart } from './Charts'
import { Button, Empty } from './ui'

export function fmtNum(v: number | null | undefined): string {
  if (v == null || !Number.isFinite(v)) return '—'
  const a = Math.abs(v)
  if (a === 0) return '0'
  if (a < 1e-3 || a >= 1e6) return v.toExponential(2)
  if (Number.isInteger(v)) return String(v)
  return Number(v.toPrecision(4)).toString()
}

/** TensorBoard-style debiased exponential moving average. */
export function ema(points: [number, number][], w: number): [number, number][] {
  if (w <= 0) return points
  let last = 0
  let n = 0
  return points.map(([x, y]) => {
    last = last * w + (1 - w) * y
    n++
    return [x, last / (1 - Math.pow(w, n))]
  })
}

export const NO_SMOOTH = /learning_rate|^lr$|\/lr$|epoch|step/i
const DEFAULT_SHOWN = 6

/** Small multiples: one chart per metric (each has its own scale — never a dual axis). */
export function MetricCharts({ series, xLabel, note }: { series: MetricSeries[]; xLabel: string; note?: React.ReactNode }) {
  const [theme] = useTheme()
  const group = `m-${useId()}`
  const [smooth, setSmooth] = useState(() => (series.some((s) => s.count > 50) ? 0.6 : 0))
  const [logY, setLogY] = useState(false)
  const [shown, setShown] = useState<Set<string>>(() => new Set(series.slice(0, DEFAULT_SHOWN).map((s) => s.key)))

  const visible = series.filter((s) => shown.has(s.key))
  const toggle = (k: string) => {
    const next = new Set(shown)
    if (next.has(k)) next.delete(k)
    else next.add(k)
    setShown(next)
  }

  if (!series.length) return <Empty>没有找到数值指标</Empty>
  return (
    <div>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2 border-b border-line px-4 py-2 text-xs text-fg-2">
        <label className="flex items-center gap-2">
          平滑
          <input type="range" min={0} max={0.99} step={0.01} value={smooth} onChange={(e) => setSmooth(Number(e.target.value))}
            className="w-28 accent-[var(--series-1)]" aria-label="平滑系数" />
          <span className="tabular w-8">{smooth.toFixed(2)}</span>
        </label>
        <Button active={logY} onClick={() => setLogY(!logY)}>对数纵轴</Button>
        {note && <span className="text-fg-3">{note}</span>}
      </div>
      {series.length > 1 && (
        <div className="flex flex-wrap gap-1.5 border-b border-line px-4 py-2">
          {series.map((s) => (
            <button
              key={s.key}
              onClick={() => toggle(s.key)}
              aria-pressed={shown.has(s.key)}
              className={clsx('rounded-full border px-2 py-0.5 font-mono text-[11px]',
                shown.has(s.key) ? 'border-mine/40 bg-mine/10 text-mine' : 'border-line text-fg-3 hover:text-fg')}
            >
              {s.key}
            </button>
          ))}
        </div>
      )}
      <div className="grid gap-x-4 gap-y-2 p-4 lg:grid-cols-2">
        {visible.map((s) => (
          <MetricChart key={s.key} s={s} smooth={NO_SMOOTH.test(s.key) ? 0 : smooth} logY={logY && s.min > 0} xLabel={xLabel} group={group} theme={theme} />
        ))}
      </div>
    </div>
  )
}

function MetricChart({ s, smooth, logY, xLabel, group, theme }: {
  s: MetricSeries; smooth: number; logY: boolean; xLabel: string; group: string; theme: string
}) {
  const option = useMemo(() => {
    const b = base()
    const color = cssVar('--series-1')
    const sm = ema(s.points, smooth)
    const series: object[] = []
    if (smooth > 0) {
      series.push({ name: '原始', type: 'line', showSymbol: false, data: s.points, lineStyle: { width: 1, color, opacity: 0.25 }, itemStyle: { color }, emphasis: { disabled: true }, z: 1 })
    }
    series.push({ name: smooth > 0 ? '平滑' : s.key, type: 'line', showSymbol: s.points.length < 30, symbolSize: 6, data: sm,
      lineStyle: { width: 2, color }, itemStyle: { color, borderColor: b.surface, borderWidth: 2 }, z: 2 })
    return {
      animation: false,
      grid: { left: 56, right: 12, top: 10, bottom: 26 },
      tooltip: {
        ...b.tooltip,
        trigger: 'axis',
        axisPointer: { type: 'line', lineStyle: { color: b.text3 } },
        formatter: (ps: { seriesName: string; value: [number, number]; marker: string }[]) =>
          `${xLabel} <b>${fmtNum(ps[0]?.value[0])}</b><br/>` + ps.map((p) => `${p.marker}${p.seriesName} <b>${fmtNum(p.value[1])}</b>`).join('<br/>'),
      },
      xAxis: { type: 'value', scale: true, axisLine: { lineStyle: { color: b.border } }, axisTick: { show: false },
        axisLabel: { color: b.text3, fontSize: 11, hideOverlap: true, formatter: (v: number) => fmtNum(v) }, splitLine: { show: false } },
      yAxis: { type: logY ? 'log' : 'value', scale: true, axisLabel: { color: b.text3, fontSize: 11, formatter: (v: number) => fmtNum(v) },
        splitLine: { lineStyle: { color: b.grid } } },
      series,
    }
  }, [s, smooth, logY, xLabel, theme])
  return (
    <div className="min-w-0">
      <div className="flex items-baseline justify-between gap-2 px-1">
        <span className="truncate font-mono text-[12px] font-medium" title={s.key}>{s.key}</span>
        <span className="tabular shrink-0 text-[11px] text-fg-3">
          最新 <span className="text-fg">{fmtNum(s.last)}</span> · 最小 {fmtNum(s.min)} · 最大 {fmtNum(s.max)} · {s.count} 点
        </span>
      </div>
      <EChart option={option} height={200} group={group} />
    </div>
  )
}
