import { useMemo, useState } from 'react'
import clsx from 'clsx'
import { AlertTriangle, ArrowDown, ArrowUp, BarChart3, Table2 } from 'lucide-react'
import type { EChartsCoreOption } from 'echarts/core'
import type { Cell, Parsed, ResultTable } from '../api'
import { cssVar, useTheme } from '../lib/theme'
import { base, EChart } from './Charts'
import { fmtNum } from './MetricCharts'
import { Card, Empty, Segmented } from './ui'
import { PREFERRED_COLUMNS } from '../lib/align'

const fmtCell = (v: Cell | undefined) => (v == null ? '' : typeof v === 'number' ? fmtNum(v) : v)

/** Any parsed result file: headline numbers, every table (as a table or a chart), all scalars, metadata. */
export function ParsedView({ parsed, headline }: { parsed: Parsed; headline?: { key: string; value: number; unit: string }[] }) {
  const scalarKeys = Object.keys(parsed.scalars)
  const arrays = Object.entries(parsed.arrays)
  if (!scalarKeys.length && !parsed.tables.length && !arrays.length && !Object.keys(parsed.strings).length) {
    return <Empty>{parsed.error ? `解析失败：${parsed.error}` : '这个文件里没有识别出数值'}</Empty>
  }
  return (
    <div className="space-y-4">
      {parsed.error && (
        <div className="flex items-center gap-2 rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-xs">
          <AlertTriangle size={13} className="text-warning" aria-hidden /> 部分内容没解析出来：{parsed.error}
        </div>
      )}
      {!!headline?.length && (
        <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
          {headline.map((h) => (
            <div key={h.key} className="min-w-0 rounded-xl border border-line bg-surface px-3 py-2">
              <div className="truncate font-mono text-[11px] text-fg-2" title={h.key}>{h.key}</div>
              <div className="tabular mt-0.5 text-lg font-semibold">{fmtNum(h.value)}{h.unit && <span className="ml-1 text-xs font-normal text-fg-3">{h.unit}</span>}</div>
            </div>
          ))}
        </div>
      )}
      {parsed.tables.map((t) => <TableCard key={t.name} t={t} />)}
      {arrays.map(([k, v]) => <ArrayCard key={k} name={k} values={v} />)}
      {!!scalarKeys.length && <ScalarCard parsed={parsed} />}
      {!!Object.keys(parsed.strings).length && (
        <details className="rounded-xl border border-line bg-surface">
          <summary className="cursor-pointer px-4 py-2.5 text-[13px] font-medium">文字信息（{Object.keys(parsed.strings).length}）</summary>
          <dl className="grid grid-cols-[minmax(8rem,max-content)_1fr] gap-x-4 gap-y-1 border-t border-line px-4 py-3 text-xs">
            {Object.entries(parsed.strings).map(([k, v]) => (
              <div key={k} className="contents"><dt className="font-mono text-fg-2">{k}</dt><dd className="break-all">{v}</dd></div>
            ))}
          </dl>
        </details>
      )}
    </div>
  )
}

function TableCard({ t }: { t: ResultTable }) {
  const [mode, setMode] = useState<'table' | 'chart'>(t.x ? 'chart' : 'table')
  const [sort, setSort] = useState<{ col: string; desc: boolean } | null>(null)
  const defaultCol = t.numeric.filter((c) => c !== t.x).sort((a, b) => {
    const r = (c: string) => { const i = PREFERRED_COLUMNS.indexOf(c.toLowerCase()); return i < 0 ? 100 : i }
    return r(a) - r(b)
  })[0] ?? t.numeric[0]
  const [col, setCol] = useState(defaultCol)
  const rows = useMemo(() => {
    if (!sort) return t.rows
    const get = (r: ResultTable['rows'][number]) => (sort.col === '' ? r.key : r.cells[sort.col])
    return [...t.rows].sort((a, b) => {
      const x = get(a), y = get(b)
      if (x == null) return 1
      if (y == null) return -1
      const c = typeof x === 'number' && typeof y === 'number' ? x - y : String(x).localeCompare(String(y), undefined, { numeric: true })
      return sort.desc ? -c : c
    })
  }, [t, sort])
  const head = (c: string, label: string) => (
    <th key={c} className="whitespace-nowrap px-3 py-1.5 text-left font-medium">
      <button className="inline-flex items-center gap-1 hover:text-fg" onClick={() => setSort(sort?.col === c ? { col: c, desc: !sort.desc } : { col: c, desc: t.numeric.includes(c) })}>
        {label}{sort?.col === c && (sort.desc ? <ArrowDown size={11} /> : <ArrowUp size={11} />)}
      </button>
    </th>
  )
  return (
    <Card bodyClass="p-0"
      title={<span className="font-mono text-[13px]">{t.name}<span className="ml-2 font-sans text-xs font-normal text-fg-3">{t.total_rows} 行{t.total_rows > t.rows.length && `（显示前 ${t.rows.length}）`}</span></span>}
      actions={
        <div className="flex items-center gap-2">
          {mode === 'chart' && t.numeric.length > 1 && (
            <select value={col} onChange={(e) => setCol(e.target.value)} className="rounded-md border border-line bg-surface px-1.5 py-0.5 text-xs" aria-label="画哪一列">
              {t.numeric.filter((c) => c !== t.x).map((c) => <option key={c}>{c}</option>)}
            </select>
          )}
          <Segmented value={mode} onChange={setMode} options={[{ value: 'table', label: <Table2 size={13} aria-label="表格" />, title: '表格' }, { value: 'chart', label: <BarChart3 size={13} aria-label="图" />, title: '图' }]} />
        </div>
      }>
      {mode === 'chart' ? <TableChart t={t} col={col} /> : (
        <div className="max-h-[28rem] overflow-auto">
          <table className="w-full text-xs">
            <thead className="sticky top-0 bg-surface text-fg-2 shadow-[0_1px_0_var(--color-line)]">
              <tr>{head('', '')}{t.columns.map((c) => head(c, c))}</tr>
            </thead>
            <tbody className="divide-y divide-line">
              {rows.map((r, i) => (
                <tr key={`${r.key}-${i}`} className="hover:bg-surface-2/50">
                  <td className="max-w-64 truncate px-3 py-1 font-mono font-medium" title={r.key}>{r.key}</td>
                  {t.columns.map((c) => {
                    const v = r.cells[c]
                    return <td key={c} className={clsx('px-3 py-1', typeof v === 'number' ? 'tabular text-right' : 'max-w-72 truncate text-fg-2')} title={typeof v === 'string' ? v : undefined}>{fmtCell(v)}</td>
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Card>
  )
}

function TableChart({ t, col }: { t: ResultTable; col: string }) {
  const [theme] = useTheme()
  const option = useMemo<EChartsCoreOption>(() => {
    const b = base()
    const color = cssVar('--series-1')
    if (t.x) {
      const pts = t.rows.map((r) => [r.cells[t.x!], r.cells[col]]).filter((p): p is [number, number] => typeof p[0] === 'number' && typeof p[1] === 'number')
      return {
        animation: false, grid: { left: 56, right: 16, top: 12, bottom: 28 },
        tooltip: { ...b.tooltip, trigger: 'axis', valueFormatter: (v: number) => fmtNum(v) },
        xAxis: { type: 'value', scale: true, name: t.x, nameLocation: 'end', nameTextStyle: { color: b.text3, fontSize: 11 }, axisLabel: { color: b.text3, fontSize: 11 }, splitLine: { show: false } },
        yAxis: { type: 'value', scale: true, axisLabel: { color: b.text3, fontSize: 11, formatter: (v: number) => fmtNum(v) }, splitLine: { lineStyle: { color: b.grid } } },
        series: [{ type: 'line', name: col, data: pts, showSymbol: pts.length < 30, symbolSize: 8, lineStyle: { width: 2, color }, itemStyle: { color, borderColor: b.surface, borderWidth: 2 } }],
      }
    }
    const rows = t.rows.filter((r) => typeof r.cells[col] === 'number').slice(0, 60)
    return {
      animation: false, grid: { left: 8, right: 56, top: 8, bottom: 8, containLabel: true },
      tooltip: { ...b.tooltip, trigger: 'item', formatter: (p: { name: string; value: number }) => `${p.name}<br/><b>${fmtNum(p.value)}</b>` },
      xAxis: { type: 'value', axisLabel: { color: b.text3, fontSize: 11, formatter: (v: number) => fmtNum(v) }, splitLine: { lineStyle: { color: b.grid } } },
      yAxis: { type: 'category', inverse: true, data: rows.map((r) => r.key), axisTick: { show: false }, axisLine: { lineStyle: { color: b.border } },
        axisLabel: { color: b.text2, fontSize: 11, width: 220, overflow: 'truncate' } },
      series: [{ type: 'bar', name: col, data: rows.map((r) => r.cells[col]), barMaxWidth: 14, itemStyle: { color, borderRadius: [0, 4, 4, 0] },
        label: { show: rows.length <= 25, position: 'right', color: b.text2, fontSize: 11, formatter: (p: { value: number }) => fmtNum(p.value) } }],
    }
  }, [t, col, theme])
  const n = t.x ? 0 : Math.min(60, t.rows.filter((r) => typeof r.cells[col] === 'number').length)
  return (
    <div className="px-3 py-2">
      <div className="px-1 text-xs text-fg-2">{col}{!t.x && t.rows.length > 60 && <span className="text-fg-3">（只画前 60 行）</span>}</div>
      <EChart option={option} height={t.x ? 260 : Math.max(120, n * 22 + 24)} />
    </div>
  )
}

function ArrayCard({ name, values }: { name: string; values: number[] }) {
  const t: ResultTable = { name, columns: ['index', 'value'], numeric: ['index', 'value'], x: 'index', total_rows: values.length,
    rows: values.map((v, i) => ({ key: String(i), cells: { index: i, value: v } })) }
  return (
    <Card title={<span className="font-mono text-[13px]">{name}<span className="ml-2 font-sans text-xs font-normal text-fg-3">{values.length} 个数</span></span>} bodyClass="p-0">
      <TableChart t={t} col="value" />
    </Card>
  )
}

function ScalarCard({ parsed }: { parsed: Parsed }) {
  const [q, setQ] = useState('')
  const keys = Object.keys(parsed.scalars).filter((k) => !q || k.toLowerCase().includes(q.toLowerCase()))
  return (
    <Card bodyClass="p-0" title={`全部数值（${Object.keys(parsed.scalars).length}）`}
      actions={<input value={q} onChange={(e) => setQ(e.target.value)} placeholder="筛选" className="w-40 rounded-md border border-line bg-surface px-2 py-0.5 text-xs outline-none focus:border-mine/60" />}>
      <div className="max-h-80 overflow-auto">
        <table className="w-full text-xs">
          <tbody className="divide-y divide-line">
            {keys.slice(0, 500).map((k) => (
              <tr key={k} className="hover:bg-surface-2/50">
                <td className="px-4 py-1 font-mono text-fg-2">{k}</td>
                <td className="tabular px-4 py-1 text-right">{fmtNum(parsed.scalars[k])}{parsed.units[k] && <span className="ml-1 text-fg-3">{parsed.units[k]}</span>}</td>
              </tr>
            ))}
          </tbody>
        </table>
        {keys.length > 500 && <div className="px-4 py-2 text-[11px] text-fg-3">只显示前 500 个，用筛选找其余的</div>}
      </div>
    </Card>
  )
}
