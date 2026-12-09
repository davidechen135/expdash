import { useEffect, useMemo, useRef } from 'react'
import * as echarts from 'echarts/core'
import { BarChart, HeatmapChart, LineChart, ScatterChart } from 'echarts/charts'
import { GridComponent, LegendComponent, MarkLineComponent, TooltipComponent, VisualMapComponent } from 'echarts/components'
import { SVGRenderer } from 'echarts/renderers'
import type { EChartsCoreOption } from 'echarts/core'
import type { History } from '../api'
import { cssVar, useTheme } from '../lib/theme'
import { fmtTime } from '../lib/format'
import { Empty } from './ui'

echarts.use([LineChart, HeatmapChart, BarChart, ScatterChart, GridComponent, TooltipComponent, LegendComponent, VisualMapComponent, MarkLineComponent, SVGRenderer])

export function EChart({ option, height, group }: { option: EChartsCoreOption; height: number; group?: string }) {
  const el = useRef<HTMLDivElement>(null)
  const chart = useRef<echarts.ECharts | null>(null)
  useEffect(() => {
    if (!el.current) return
    chart.current = echarts.init(el.current, undefined, { renderer: 'svg' })
    if (group) {
      chart.current.group = group
      echarts.connect(group)
    }
    const ro = new ResizeObserver(() => chart.current?.resize())
    ro.observe(el.current)
    return () => {
      ro.disconnect()
      chart.current?.dispose()
      chart.current = null
    }
  }, [group])
  useEffect(() => {
    chart.current?.setOption(option, { notMerge: true })
  }, [option])
  return <div ref={el} style={{ height }} />
}

export function base() {
  const text2 = cssVar('--text-2')
  return {
    text: cssVar('--text'),
    text2,
    text3: cssVar('--text-3'),
    grid: cssVar('--grid'),
    surface: cssVar('--surface'),
    border: cssVar('--border'),
    tooltip: {
      backgroundColor: cssVar('--surface'),
      borderColor: cssVar('--border'),
      borderWidth: 1,
      padding: [8, 10],
      textStyle: { color: cssVar('--text'), fontSize: 12 },
      extraCssText: 'box-shadow:0 4px 16px rgba(0,0,0,.12);border-radius:8px;',
    },
  }
}

const SERIES = [
  { key: 'gpu_util', name: 'GPU 利用率', color: '--series-1' },
  { key: 'gpu_mem', name: '显存占用', color: '--series-2' },
  { key: 'cpu', name: 'CPU', color: '--series-3' },
  { key: 'mem', name: '内存', color: '--series-4' },
] as const

/** All four metrics share one 0–100% axis, so they go on one chart. */
export function MetricsChart({ history, height = 240 }: { history: History; height?: number }) {
  const [theme] = useTheme()
  const option = useMemo(() => {
    const b = base()
    const pts = history.points
    const present = SERIES.filter((s) => pts.some((p) => p[s.key] != null))
    return {
      animation: false,
      grid: { left: 40, right: 12, top: 36, bottom: 28 },
      legend: {
        top: 0,
        left: 0,
        icon: 'roundRect',
        itemWidth: 12,
        itemHeight: 3,
        textStyle: { color: b.text2, fontSize: 12 },
      },
      tooltip: {
        ...b.tooltip,
        trigger: 'axis',
        axisPointer: { type: 'line', lineStyle: { color: b.text3, width: 1 } },
        valueFormatter: (v: number | null) => (v == null ? '—' : `${v.toFixed(1)}%`),
      },
      xAxis: {
        type: 'time',
        min: history.since * 1000,
        max: Date.now(),
        axisLine: { lineStyle: { color: b.border } },
        axisTick: { show: false },
        axisLabel: {
          color: b.text3,
          fontSize: 11,
          hideOverlap: true,
          formatter: { year: '{yyyy}', month: '{M}月', day: '{M}/{d}', hour: '{HH}:{mm}', minute: '{HH}:{mm}', second: '{HH}:{mm}:{ss}' },
        },
        splitLine: { show: false },
      },
      yAxis: {
        type: 'value',
        min: 0,
        max: 100,
        interval: 25,
        axisLabel: { color: b.text3, fontSize: 11, formatter: '{value}%' },
        splitLine: { lineStyle: { color: b.grid } },
      },
      series: present.map((s) => ({
        name: s.name,
        type: 'line',
        showSymbol: false,
        symbolSize: 8,
        connectNulls: false,
        lineStyle: { width: 2 },
        itemStyle: { color: cssVar(s.color), borderColor: b.surface, borderWidth: 2 },
        emphasis: { focus: 'series' },
        data: pts.map((p) => [p.ts * 1000, p[s.key]]),
      })),
    }
  }, [history, theme])
  if (!history.points.length) return <Empty>该时间段还没有采集数据</Empty>
  return <EChart option={option} height={height} />
}

const SEQ = {
  light: ['#eef5fe', '#9dc8f7', '#338ced', '#1757ac', '#0e3d7e'],
  dark: ['#1a2230', '#1757ac', '#257de0', '#6aabf1', '#b6d5f8'],
}

/** GPU × time utilisation heatmap (sequential blue: darker/brighter = busier). */
export function GpuHeatmap({ history }: { history: History }) {
  const [theme] = useTheme()
  const option = useMemo(() => {
    const b = base()
    const times = history.points.map((p) => p.ts)
    const data: [number, number, number][] = []
    history.points.forEach((p, x) =>
      p.per_gpu.forEach((v, y) => {
        if (v != null) data.push([x, y, v])
      }),
    )
    return {
      animation: false,
      grid: { left: 52, right: 12, top: 8, bottom: 52 },
      tooltip: {
        ...b.tooltip,
        formatter: (p: { value: [number, number, number] }) =>
          `GPU ${history.gpu_ids[p.value[1]]} · ${fmtTime(times[p.value[0]])}<br/><b>${p.value[2].toFixed(0)}%</b> 平均利用率`,
      },
      xAxis: {
        type: 'category',
        data: times.map((t) => fmtTime(t)),
        axisLine: { show: false },
        axisTick: { show: false },
        axisLabel: { color: b.text3, fontSize: 11, hideOverlap: true, interval: 'auto' },
      },
      yAxis: {
        type: 'category',
        data: history.gpu_ids.map((i) => `GPU ${i}`),
        inverse: true,
        axisLine: { show: false },
        axisTick: { show: false },
        axisLabel: { color: b.text2, fontSize: 11 },
      },
      visualMap: {
        min: 0,
        max: 100,
        orient: 'horizontal',
        left: 'center',
        bottom: 0,
        itemWidth: 10,
        itemHeight: 160,
        calculable: false,
        text: ['100%', '0%'],
        textStyle: { color: b.text3, fontSize: 11 },
        inRange: { color: SEQ[theme] },
      },
      series: [
        {
          type: 'heatmap',
          data,
          itemStyle: { borderColor: b.surface, borderWidth: 1 },
          emphasis: { itemStyle: { borderColor: b.text, borderWidth: 1 } },
        },
      ],
    }
  }, [history, theme])
  if (!history.points.length || history.gpu_ids.length < 2) return null
  return <EChart option={option} height={60 + history.gpu_ids.length * 22 + 30} />
}
