import type { Parsed, ResultTable, View } from '../api'
import { fmtNum } from '../components/MetricCharts'

/** A thing that can be compared: an indexed result file or a reference value set. */
export interface Source {
  id: string
  slot: number
  label: string
  parsed: Parsed | null
  isRef: boolean
  href?: string
}

/** How to line sources up — a view, possibly adjusted on the page. */
export interface AlignCfg {
  table: string | null
  column: string | null
  row_key_strip: string[]
  groups: View['groups']
  group_column: string | null
  total_scalar: string | null
  unit: string
  better: 'higher' | 'lower' | null
  threshold: { value: number; mode: 'abs' | 'rel' } | null
  scalars: string[]
}

export const EMPTY_CFG: AlignCfg = {
  table: null, column: null, row_key_strip: [], groups: [], group_column: null, total_scalar: null,
  unit: '', better: null, threshold: null, scalars: [],
}

export const cfgFromView = (v: View | null | undefined): AlignCfg =>
  v ? { table: v.table, column: v.column, row_key_strip: v.row_key_strip, groups: v.groups, group_column: v.group_column,
         total_scalar: v.total_scalar, unit: v.unit, better: v.better, threshold: v.threshold, scalars: v.scalars } : EMPTY_CFG

const safeRe = (p: string) => { try { return new RegExp(p) } catch { return null } }

export function stripKey(key: string, strip: string[]): string {
  let k = key
  for (const p of strip) { const re = safeRe(p); if (re) k = k.replace(re, '') }
  return k
}
export const normKey = (k: string) => k.replace(/\s+/g, '').toLowerCase()

/** Tables present in the sources, most common first. */
export function tableNames(sources: Source[]): { name: string; count: number }[] {
  const m = new Map<string, number>()
  for (const s of sources) for (const t of s.parsed?.tables ?? []) m.set(t.name, (m.get(t.name) ?? 0) + 1)
  return [...m.entries()].map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count)
}

export const PREFERRED_COLUMNS = ['value', 'median_ms', 'ms', 'success_rate', 'success', 'accuracy', 'acc', 'score', 'mean']

export function numericColumns(sources: Source[], table: string | null): string[] {
  const m = new Map<string, number>()
  for (const s of sources) {
    const t = s.parsed?.tables.find((x) => x.name === table)
    t?.numeric.forEach((c) => m.set(c, (m.get(c) ?? 0) + 1))
  }
  const rank = (c: string) => { const i = PREFERRED_COLUMNS.indexOf(c.toLowerCase()); return i < 0 ? 100 : i }
  return [...m.entries()].sort((a, b) => b[1] - a[1] || rank(a[0]) - rank(b[0])).map(([c]) => c)
}

export interface Row {
  norm: string
  label: string
  group: string | null
  values: (number | null)[]
  text: Record<string, string> // descriptive (non-numeric) cells of the first source that has the row
}

export interface Aligned {
  rows: Row[]
  groups: { name: string; values: (number | null)[]; n: number[]; fromScalar: boolean[] }[]
  scalars: { key: string; unit: string; values: (number | null)[] }[]
  missing: boolean[] // source has no such table
}

const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null)

export function align(sources: Source[], cfg: AlignCfg): Aligned {
  const rowMap = new Map<string, Row>()
  const missing = sources.map(() => true)
  const groupRe = cfg.groups.map((g) => ({ ...g, re: safeRe(g.match) }))
  sources.forEach((s, i) => {
    const t: ResultTable | undefined = s.parsed?.tables.find((x) => x.name === cfg.table)
    if (!t) return
    missing[i] = false
    for (const r of t.rows) {
      const label = stripKey(r.key, cfg.row_key_strip)
      const norm = normKey(label)
      let row = rowMap.get(norm)
      if (!row) {
        const g = cfg.group_column
          ? (typeof r.cells[cfg.group_column] === 'string' ? (r.cells[cfg.group_column] as string) : null)
          : groupRe.find((x) => x.re?.test(label))?.name ?? null
        const text = Object.fromEntries(Object.entries(r.cells).filter(([, v]) => typeof v === 'string')) as Record<string, string>
        row = { norm, label, group: g, values: sources.map(() => null), text }
        rowMap.set(norm, row)
      }
      const v = cfg.column ? r.cells[cfg.column] : undefined
      if (typeof v === 'number') row.values[i] = v
    }
  })
  const rows = [...rowMap.values()]

  // group averages; a source with no rows in a group falls back to the group's scalar (e.g. a paper's category average)
  const names = cfg.groups.length ? cfg.groups.map((g) => g.name) : [...new Set(rows.map((r) => r.group).filter((g): g is string => !!g))]
  const groups = names.length ? [...names.map((name) => ({ name, scalar: cfg.groups.find((g) => g.name === name)?.scalar ?? null, members: rows.filter((r) => r.group === name) })),
    { name: '全部', scalar: cfg.total_scalar, members: rows }] : []
  const outGroups = groups.map((g) => {
    const values: (number | null)[] = []
    const n: number[] = []
    const fromScalar: boolean[] = []
    sources.forEach((s, i) => {
      const vs = g.members.map((r) => r.values[i]).filter((v): v is number => v != null)
      const sc = g.scalar ? s.parsed?.scalars[g.scalar] : undefined
      if (vs.length) { values.push(mean(vs)); n.push(vs.length); fromScalar.push(false) }
      else if (sc != null) { values.push(sc); n.push(0); fromScalar.push(true) }
      else { values.push(null); n.push(0); fromScalar.push(false) }
    })
    return { name: g.name, values, n, fromScalar }
  }).filter((g) => g.values.some((v) => v != null))

  // scalars: the view's list, or those that more than one source has (all of them for a single source)
  let keys = cfg.scalars
  if (!keys.length) {
    const cnt = new Map<string, number>()
    for (const s of sources) for (const k of Object.keys(s.parsed?.scalars ?? {})) cnt.set(k, (cnt.get(k) ?? 0) + 1)
    const need = sources.length > 1 ? 2 : 1
    keys = [...cnt.entries()].filter(([, c]) => c >= need).map(([k]) => k)
    // numbers that are also table cells are already shown above
    if (cfg.table) keys = keys.filter((k) => !k.startsWith(cfg.table + '.'))
    keys = keys.slice(0, 200)
  }
  const scalars = keys.map((key) => ({
    key,
    unit: sources.map((s) => s.parsed?.units[key]).find(Boolean) ?? '',
    values: sources.map((s) => s.parsed?.scalars[key] ?? null),
  })).filter((r) => r.values.some((v) => v != null))
  return { rows, groups: outGroups, scalars, missing }
}

// ------------------------------------------------------------------ formatting and differences
export function fmtVal(v: number | null | undefined, unit: string): string {
  if (v == null) return '—'
  if (unit === 'ratio') return `${(v * 100).toFixed(1)}%`
  if (unit === 'ms' || unit === 's') return `${Math.abs(v) < 10 ? v.toFixed(2) : v.toFixed(1)} ${unit}`
  if (unit === '%') return `${v.toFixed(1)}%`
  return fmtNum(v)
}

export interface Diff { abs: number; rel: number | null; text: string; over: boolean; tone: 'good' | 'bad' | 'neutral' }

export function diff(v: number | null, base: number | null, cfg: Pick<AlignCfg, 'unit' | 'better' | 'threshold'>): Diff | null {
  if (v == null || base == null) return null
  const abs = v - base
  const rel = base !== 0 ? (v / base - 1) * 100 : null
  const sign = (x: number) => (x > 0 ? '+' : x < 0 ? '−' : '±')
  let text: string
  if (cfg.unit === 'ratio') text = `${sign(abs)}${Math.abs(abs * 100).toFixed(1)}pp`
  else if (rel != null) text = `${sign(abs)}${Math.abs(rel).toFixed(Math.abs(rel) < 10 ? 1 : 0)}%`
  else text = `${sign(abs)}${fmtNum(Math.abs(abs))}`
  const th = cfg.threshold
  const over = !!th && (th.mode === 'abs' ? Math.abs(abs) >= th.value : rel != null && Math.abs(rel) >= th.value)
  const tone = !cfg.better || abs === 0 ? 'neutral' : (abs > 0) === (cfg.better === 'higher') ? 'good' : 'bad'
  return { abs, rel, text, over, tone }
}

/** "×1.42" speed-up style ratio, meaningful for latencies (better = lower). */
export function speedup(v: number | null, base: number | null): string | null {
  if (v == null || base == null || v <= 0) return null
  return `×${(base / v).toFixed(2)}`
}

export function toMarkdown(sources: Source[], a: Aligned, cfg: AlignCfg, baseIdx: number): string {
  const head = ['', ...sources.map((s) => s.label.replace(/\|/g, '/'))]
  const line = (cells: string[]) => `| ${cells.join(' | ')} |`
  const fmtRow = (label: string, values: (number | null)[]) =>
    line([label, ...values.map((v, i) => {
      const d = i === baseIdx ? null : diff(v, values[baseIdx], cfg)
      return fmtVal(v, cfg.unit) + (d ? ` (${d.text})` : '')
    })])
  const out = [line(head), line(head.map(() => '---'))]
  for (const g of a.groups) out.push(fmtRow(`**${g.name}**`, g.values))
  for (const r of a.rows) out.push(fmtRow(r.label, r.values))
  for (const s of a.scalars) out.push(line([s.key, ...s.values.map((v) => fmtVal(v, s.unit))]))
  return out.join('\n')
}
