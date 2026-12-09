import { useMemo, useState } from 'react'
import { marked } from 'marked'
import DOMPurify from 'dompurify'
import type { EChartsCoreOption } from 'echarts/core'
import { cssVar, useTheme } from '../lib/theme'
import { base, EChart } from './Charts'
import { fmtNum } from './MetricCharts'
import { Button } from './ui'

export const shortTask = (t: string) => t.replace(/^gr1_unified[/.]/, '').replace(/_GR1ArmsAndWaistFourierHands_Env$/, '')

/** Per-task success rates as a sorted horizontal bar chart + table. */
export function SuccessBars({ tasks, average, title }: {
  tasks: Record<string, number>
  average?: Record<string, number> | null
  title?: string
}) {
  const [theme] = useTheme()
  const [table, setTable] = useState(false)
  const rows = Object.entries(tasks).map(([k, v]) => ({ task: shortTask(k), full: k, v })).sort((a, b) => b.v - a.v)
  const mean = rows.length ? rows.reduce((a, r) => a + r.v, 0) / rows.length : 0
  const option = useMemo<EChartsCoreOption>(() => {
    const b = base()
    return {
      animation: false,
      grid: { left: 8, right: 24, top: 8, bottom: 24, containLabel: true },
      tooltip: { ...b.tooltip, trigger: 'item', formatter: (p: { name: string; value: number }) => `${p.name}<br/><b>${(p.value * 100).toFixed(0)}%</b> 成功率` },
      xAxis: { type: 'value', min: 0, max: 1, axisLabel: { color: b.text3, fontSize: 11, formatter: (v: number) => `${v * 100}%` }, splitLine: { lineStyle: { color: b.grid } } },
      yAxis: { type: 'category', inverse: true, data: rows.map((r) => r.task), axisTick: { show: false }, axisLine: { show: false },
        axisLabel: { color: b.text2, fontSize: 11, width: 260, overflow: 'truncate' } },
      series: [{
        type: 'bar', data: rows.map((r) => r.v), barMaxWidth: 14, itemStyle: { color: cssVar('--series-1'), borderRadius: [0, 4, 4, 0] },
        markLine: { symbol: 'none', silent: true, lineStyle: { color: b.text2, type: 'dashed', width: 1 },
          label: { show: false }, data: [{ xAxis: mean }] },
      }],
    }
  }, [rows, mean, theme])
  return (
    <div>
      <div className="flex flex-wrap items-center gap-x-5 gap-y-1 px-4 py-2 text-[13px]">
        {title && <span className="font-medium">{title}</span>}
        <span className="text-fg-2">任务数 <b className="tabular text-fg">{rows.length}</b></span>
        <span className="text-fg-2">平均成功率（虚线） <b className="tabular text-fg">{(mean * 100).toFixed(1)}%</b></span>
        {average && Object.entries(average).filter(([, v]) => typeof v === 'number' && v >= 0).map(([k, v]) => (
          <span key={k} className="text-fg-2">{k} <b className="tabular text-fg">{(v * 100).toFixed(1)}%</b></span>
        ))}
        <Button className="ml-auto" active={table} onClick={() => setTable(!table)}>表格</Button>
      </div>
      {table ? (
        <table className="w-full text-[13px]">
          <tbody>
            {rows.map((r) => (
              <tr key={r.full} className="border-t border-line">
                <td className="px-4 py-1 font-mono text-xs" title={r.full}>{r.task}</td>
                <td className="tabular w-24 px-4 py-1 text-right">{(r.v * 100).toFixed(0)}%</td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : (
        <div className="px-2"><EChart option={option} height={Math.max(120, rows.length * 22 + 40)} /></div>
      )}
    </div>
  )
}

type Json = null | boolean | number | string | Json[] | { [k: string]: Json }
const isObj = (v: Json): v is { [k: string]: Json } => !!v && typeof v === 'object' && !Array.isArray(v)

/** Flatten nested scalars to dotted keys: {a: {b: 1}} -> {"a.b": 1}. */
function flatten(o: { [k: string]: Json }, prefix = '', out: Record<string, Json> = {}, depth = 0): Record<string, Json> {
  for (const [k, v] of Object.entries(o)) {
    const key = prefix ? `${prefix}.${k}` : k
    if (isObj(v) && depth < 2) flatten(v, key, out, depth + 1)
    else if (!isObj(v) && !Array.isArray(v)) out[key] = v
  }
  return out
}

function Cell({ v }: { v: Json }) {
  if (typeof v === 'number') return <span className="tabular">{fmtNum(v)}</span>
  if (typeof v === 'boolean') return <span className={v ? 'text-good-text' : 'text-critical-text'}>{v ? '是' : '否'}</span>
  if (v == null) return <span className="text-fg-3">—</span>
  return <span>{String(v)}</span>
}

function RowsTable({ rows, idLabel }: { rows: { id: string; data: Record<string, Json> }[]; idLabel: string }) {
  const cols = useMemo(() => {
    const seen: string[] = []
    for (const r of rows) for (const k of Object.keys(r.data)) if (!seen.includes(k)) seen.push(k)
    // text columns (desc, group) first, then numbers
    return seen.sort((a, b) => Number(rows.some((r) => typeof r.data[a] === 'number')) - Number(rows.some((r) => typeof r.data[b] === 'number')))
  }, [rows])
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-[12px]">
        <thead className="text-left text-fg-3">
          <tr className="border-b border-line">
            <th className="sticky left-0 bg-surface px-3 py-1.5 font-medium">{idLabel}</th>
            {cols.map((c) => <th key={c} className="whitespace-nowrap px-3 py-1.5 font-medium">{c}</th>)}
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.id} className="border-b border-line last:border-0 hover:bg-surface-2/50">
              <td className="sticky left-0 whitespace-nowrap bg-surface px-3 py-1 font-mono font-medium">{r.id}</td>
              {cols.map((c) => (
                <td key={c} className={typeof r.data[c] === 'number' ? 'whitespace-nowrap px-3 py-1 text-right' : 'min-w-40 px-3 py-1'}><Cell v={r.data[c] ?? null} /></td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

function KeyValues({ obj }: { obj: { [k: string]: Json } }) {
  const flat = flatten(obj)
  return (
    <dl className="grid grid-cols-[max-content_1fr] gap-x-4 gap-y-1 px-4 py-3 text-[12px]">
      {Object.entries(flat).map(([k, v]) => (
        <div key={k} className="contents">
          <dt className="font-mono text-fg-3">{k}</dt>
          <dd className="break-all"><Cell v={v} /></dd>
        </div>
      ))}
    </dl>
  )
}

function JsonView({ data }: { data: Json }) {
  // 1. DIAL evaluation results.json
  if (isObj(data) && isObj(data.tasks ?? null) && Object.values(data.tasks as object).every((v) => typeof v === 'number')) {
    return <SuccessBars tasks={data.tasks as Record<string, number>} average={isObj(data.average_success_rate ?? null) ? data.average_success_rate as Record<string, number> : null} />
  }
  // 2. {meta, results: {id: {...}}} or any object whose values are objects
  if (isObj(data)) {
    const tableKey = Object.keys(data).find((k) => {
      const v = data[k]
      return isObj(v) && Object.values(v).length > 1 && Object.values(v).every(isObj)
    })
    if (tableKey) {
      const t = data[tableKey] as { [k: string]: { [k: string]: Json } }
      const rest = Object.fromEntries(Object.entries(data).filter(([k]) => k !== tableKey))
      return (
        <div>
          <div className="px-4 pt-3 text-xs font-medium text-fg-2">{tableKey}（{Object.keys(t).length} 行）</div>
          <RowsTable rows={Object.entries(t).map(([id, v]) => ({ id, data: flatten(v) }))} idLabel="ID" />
          {Object.keys(rest).length > 0 && (
            <details className="border-t border-line">
              <summary className="cursor-pointer px-4 py-2 text-xs text-fg-2">其他字段（{Object.keys(rest).join(', ')}）</summary>
              <KeyValues obj={rest} />
            </details>
          )}
        </div>
      )
    }
    return <KeyValues obj={data} />
  }
  // 3. list of objects
  if (Array.isArray(data) && data.length && data.every(isObj)) {
    return <RowsTable rows={data.map((v, i) => ({ id: String(i + 1), data: flatten(v as { [k: string]: Json }) }))} idLabel="#" />
  }
  return <pre className="whitespace-pre-wrap break-all px-4 py-3 font-mono text-[12px]">{JSON.stringify(data, null, 2)}</pre>
}

function parseCsv(text: string): string[][] {
  const sep = text.split('\n')[0].includes('\t') ? '\t' : ','
  return text.trim().split('\n').slice(0, 2000).map((l) => l.split(sep))
}

/** Render a result file by type: JSON → tables/bars, Markdown → HTML, CSV → table, else text. */
export function ResultView({ path, text }: { path: string; text: string }) {
  const [raw, setRaw] = useState(false)
  const ext = path.split('.').pop()?.toLowerCase()
  let body: React.ReactNode = null
  if (!raw && ext === 'json') {
    try {
      body = <JsonView data={JSON.parse(text)} />
    } catch {
      body = null
    }
  } else if (!raw && ext === 'md') {
    const html = DOMPurify.sanitize(marked.parse(text, { async: false }) as string)
    body = <div className="markdown px-5 py-3 text-[13px]" dangerouslySetInnerHTML={{ __html: html }} />
  } else if (!raw && (ext === 'csv' || ext === 'tsv')) {
    const rows = parseCsv(text)
    body = (
      <div className="overflow-x-auto">
        <table className="w-full text-[12px]">
          <thead><tr className="border-b border-line text-left text-fg-3">{rows[0]?.map((h, i) => <th key={i} className="px-3 py-1.5 font-medium">{h}</th>)}</tr></thead>
          <tbody>{rows.slice(1).map((r, i) => <tr key={i} className="border-b border-line">{r.map((c, j) => <td key={j} className="tabular px-3 py-1">{c}</td>)}</tr>)}</tbody>
        </table>
      </div>
    )
  }
  return (
    <div>
      {(ext === 'json' || ext === 'md' || ext === 'csv' || ext === 'tsv') && (
        <div className="flex justify-end px-3 pt-2">
          <Button active={raw} onClick={() => setRaw(!raw)}>原始内容</Button>
        </div>
      )}
      {body ?? <pre className="max-h-[70vh] overflow-auto whitespace-pre-wrap break-all px-4 py-3 font-mono text-[12px] leading-[1.55]">{text}</pre>}
    </div>
  )
}
