import { useEffect, useMemo, useState } from 'react'
import { useMutation, useQueries, useQuery, useQueryClient } from '@tanstack/react-query'
import clsx from 'clsx'
import { AlertTriangle, Bookmark, Save, X } from 'lucide-react'
import type { EChartsCoreOption } from 'echarts/core'
import { resultsApi, resultUrl, type ResultEntry, type View, type ViewIn } from '../api'
import { base, EChart } from '../components/Charts'
import { Button, Card, Empty } from '../components/ui'
import { useTheme } from '../lib/theme'
import { fmtAgo } from '../lib/format'
import {
  align, cfgFromView, diff, fmtVal, numericColumns, speedup, tableNames, toMarkdown, type AlignCfg, type Source,
} from '../lib/align'
import { CopyButton, MAX, Picker, SHAPES, slotColor, Swatch, useSelection, useUrlParams } from '../lib/selection'

const UNITS = [{ v: '', l: '数值' }, { v: 'ratio', l: '比例（显示为 %）' }, { v: 'ms', l: 'ms' }, { v: 's', l: 's' }, { v: '%', l: '%' }]
export const resId = (e: { server: string; path: string }) => `r:${e.server}:${e.path}`
export const refId = (id: string) => `ref:${id}`

function useParam(name: string): [string | null, (v: string | null) => void] {
  const [params, setParams] = useUrlParams()
  return [params.get(name), (v) => {
    const p = new URLSearchParams(params)
    if (v == null || v === '') p.delete(name)
    else p.set(name, v)
    setParams(p, { replace: true })
  }]
}

/** The view that fits most of the selected results. */
function autoView(views: View[], entries: ResultEntry[]): View | null {
  const cnt = new Map<string, number>()
  for (const e of entries) for (const v of e.views) cnt.set(v, (cnt.get(v) ?? 0) + 1)
  const best = [...cnt.entries()].sort((a, b) => b[1] - a[1])[0]
  return best ? views.find((v) => v.id === best[0]) ?? null : null
}

export function ResultCompare({ embedded }: { embedded?: boolean } = {}) {
  const [sel, toggle] = useSelection('s')
  const [viewParam, setViewParam] = useParam('v')
  const [baseParam, setBase] = useParam('base')
  const list = useQuery({ queryKey: ['results'], queryFn: resultsApi.list, refetchInterval: 30_000 })
  const refs = useQuery({ queryKey: ['references'], queryFn: resultsApi.references })
  const views = useQuery({ queryKey: ['views'], queryFn: resultsApi.views })
  const entries = list.data?.results ?? []

  const chosen = sel.map((s) => {
    if (s.id.startsWith('ref:')) {
      const ref = refs.data?.references.find((r) => r.id === s.id.slice(4))
      return { ...s, isRef: true, entry: null, ref, server: '', path: '' }
    }
    const rest = s.id.slice(2)
    const i = rest.indexOf(':')
    const server = rest.slice(0, i), path = rest.slice(i + 1)
    return { ...s, isRef: false, entry: entries.find((e) => e.server === server && e.path === path) ?? null, ref: null, server, path }
  })
  const details = useQueries({
    queries: chosen.map((c) => ({
      queryKey: ['result', c.server, c.path],
      queryFn: () => resultsApi.detail(c.server, c.path),
      enabled: !c.isRef,
      staleTime: 30_000,
    })),
  })
  const labelOf = (c: (typeof chosen)[number]) =>
    c.isRef ? c.ref?.name ?? '（参照值已删除）' : c.entry ? labelForEntry(c.entry, entries) : c.path.split('/').pop() ?? c.path
  const sources: Source[] = chosen.map((c, i) => ({
    id: c.id, slot: c.slot, isRef: c.isRef, label: labelOf(c),
    parsed: c.isRef ? c.ref?.parsed ?? null : details[i]?.data?.parsed ?? null,
    href: c.isRef ? undefined : resultUrl(c.server, c.path),
  }))
  const dataKey = sources.map((s) => `${s.id}:${s.parsed ? 1 : 0}`).join('|')

  const allViews = views.data?.views ?? []
  const view = viewParam === 'none' ? null : viewParam ? allViews.find((v) => v.id === viewParam) ?? null
    : autoView(allViews, chosen.map((c) => c.entry).filter((e): e is ResultEntry => !!e))

  const items = useMemo(() => [
    ...(refs.data?.references ?? []).map((r) => ({ id: refId(r.id), label: r.name, sub: `参照值 · ${r.source || (r.editable ? '页面保存' : 'references.yaml')}`, isRef: true })),
    ...entries.filter((e) => e.summary?.n_scalars || e.summary?.tables.length).map((e) => ({
      id: resId(e), label: labelForEntry(e, entries), isRef: false,
      sub: `${e.server} · ${e.project} · ${e.rel}${e.summary?.tables.length ? ` · ${e.summary.tables.map((t) => t.name).join('、')}` : ''} · ${fmtAgo(e.mtime)}`,
    })),
  ], [refs.data, entries])

  if (embedded) {
    return !sources.length ? <Empty>没有选择结果</Empty> : (
      <Aligner key={`${view?.id ?? 'none'}|${dataKey}`} sources={sources} view={view} views={allViews}
        viewParam={viewParam} setViewParam={setViewParam} baseId={baseParam} setBase={setBase}
        remove={toggle} loading={details.some((d) => d.isLoading)} />
    )
  }
  return (
    <div className="grid grid-cols-1 gap-4 xl:grid-cols-[320px_minmax(0,1fr)]">
      <Card title="结果与参照值" bodyClass="p-0">
        <Picker items={items} sel={sel} toggle={toggle} empty="还没有结果文件" filterText={(it) => `${it.label} ${it.sub}`}
          render={(it) => (
            <>
              <div className="flex items-center gap-1.5 truncate font-medium">
                {it.isRef && <Bookmark size={12} className="shrink-0 text-fg-3" aria-label="参照值" />}
                <span className="truncate" title={it.label}>{it.label}</span>
              </div>
              <div className="truncate text-[11px] text-fg-3" title={it.sub}>{it.sub}</div>
            </>
          )} />
      </Card>
      {!sources.length ? (
        <Card><Empty>在左边选结果文件和参照值（最多 {MAX} 个）。同名的表、同名的行会自动对齐，并算出和参照的差值</Empty></Card>
      ) : (
        <Aligner key={`${view?.id ?? 'none'}|${dataKey}`} sources={sources} view={view} views={allViews}
          viewParam={viewParam} setViewParam={setViewParam} baseId={baseParam} setBase={setBase}
          remove={toggle} loading={details.some((d) => d.isLoading)} />
      )}
    </div>
  )
}

/** File name, plus the parent folder when several results share that name. */
export function labelForEntry(e: ResultEntry, all: ResultEntry[]): string {
  const name = e.path.split('/').pop() ?? e.path
  if (e.origin === 'eval_log') return `${e.model_name ? e.model_name + ' / ' : ''}${e.run_name ?? name}（日志）`
  // within the model folder, keep as many trailing folders as it takes to tell same-named files apart
  const within = (x: ResultEntry) => (x.model && x.path.startsWith(x.model + '/') ? x.path.slice(x.model.length + 1) : x.rel).split('/')
  const mine = within(e)
  const others = all.filter((x) => x.id !== e.id && x.path.split('/').pop() === name).map(within)
  let k = 1
  while (k < mine.length && others.some((o) => o.slice(-k).join('/') === mine.slice(-k).join('/'))) k++
  // the common last folders (e.g. evaluation_sim_id_50eps) are dropped when an earlier folder already tells them apart
  const tail = mine.slice(-k)
  const lbl = k > 2 && others.every((o) => o.slice(-k + 1).join('/') === tail.slice(1).join('/')) ? `${tail[0]}/…/${name}` : tail.join('/')
  return e.model_name ? `${e.model_name} / ${lbl}` : lbl
}

function Aligner({ sources, view, views, viewParam, setViewParam, baseId, setBase, remove, loading }: {
  sources: Source[]
  view: View | null
  views: View[]
  viewParam: string | null
  setViewParam: (v: string | null) => void
  baseId: string | null
  setBase: (v: string | null) => void
  remove: (id: string) => void
  loading: boolean
}) {
  const [theme] = useTheme()
  const tables = tableNames(sources)
  const [cfg, setCfg] = useState<AlignCfg>(() => {
    const c = cfgFromView(view)
    const table = c.table && tables.some((t) => t.name === c.table) ? c.table : tables[0]?.name ?? null
    return { ...c, table, column: c.table === table && c.column ? c.column : numericColumns(sources, table)[0] ?? null }
  })
  const set = (patch: Partial<AlignCfg>) => setCfg((c) => ({ ...c, ...patch }))
  const columns = numericColumns(sources, cfg.table)
  useEffect(() => {
    if (cfg.table && !columns.includes(cfg.column ?? '')) set({ column: columns[0] ?? null })
  }, [cfg.table])
  const a = useMemo(() => align(sources, cfg), [sources, cfg])
  const baseIdx = Math.max(0, sources.findIndex((s) => s.id === baseId) >= 0 ? sources.findIndex((s) => s.id === baseId) : sources.findIndex((s) => s.isRef))
  const [onlyOver, setOnlyOver] = useState(false)
  const [sortBy, setSortBy] = useState<'name' | 'diff'>('name')
  const rows = useMemo(() => {
    let r = a.rows
    if (onlyOver) r = r.filter((row) => row.values.some((v, i) => i !== baseIdx && diff(v, row.values[baseIdx], cfg)?.over))
    if (sortBy === 'diff') {
      const worst = (row: (typeof r)[number]) => Math.max(0, ...row.values.map((v, i) => (i === baseIdx ? 0 : Math.abs(diff(v, row.values[baseIdx], cfg)?.rel ?? diff(v, row.values[baseIdx], cfg)?.abs ?? 0))))
      r = [...r].sort((x, y) => worst(y) - worst(x))
    }
    return r
  }, [a, onlyOver, sortBy, baseIdx, cfg])
  const overCount = a.rows.filter((row) => row.values.some((v, i) => i !== baseIdx && diff(v, row.values[baseIdx], cfg)?.over)).length
  const textCols = [...new Set(a.rows.flatMap((r) => Object.keys(r.text)))].filter((c) => c !== cfg.group_column).slice(0, 1)

  const sel = 'rounded-md border border-line bg-surface px-1.5 py-0.5 text-xs'
  return (
    <div className="min-w-0 space-y-4">
      <Card bodyClass="p-0">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 border-b border-line px-4 py-2 text-xs">
          {sources.map((s, i) => (
            <span key={s.id} className="inline-flex min-w-0 items-center gap-1.5">
              <Swatch slot={s.slot} shape />
              {s.href ? <a href={s.href} className="max-w-72 truncate hover:underline" title={s.label}>{s.label}</a> : <span className="max-w-72 truncate" title={s.label}>{s.label}</span>}
              {s.isRef && <span className="rounded bg-surface-2 px-1 text-[10px] text-fg-2">参照值</span>}
              {i === baseIdx && sources.length > 1 && <span className="rounded bg-mine/10 px-1 text-[10px] text-mine">基准</span>}
              {cfg.table && a.missing[i] && s.parsed && <span className="text-fg-3">（没有这张表）</span>}
              <button onClick={() => remove(s.id)} className="text-fg-3 hover:text-fg" aria-label={`移除 ${s.label}`}><X size={12} /></button>
            </span>
          ))}
          {loading && <span className="text-fg-3">读取中…</span>}
        </div>
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2 px-4 py-2 text-xs text-fg-2">
          <label className="flex items-center gap-1.5">视图
            <select className={sel} value={viewParam ?? ''} onChange={(e) => setViewParam(e.target.value || null)}>
              <option value="">自动{!viewParam && view ? `（${view.name}）` : ''}</option>
              <option value="none">不用视图</option>
              {views.map((v) => <option key={v.id} value={v.id}>{v.name}</option>)}
            </select>
          </label>
          <label className="flex items-center gap-1.5">表
            <select className={sel} value={cfg.table ?? ''} onChange={(e) => set({ table: e.target.value || null })}>
              {!tables.length && <option value="">（没有表）</option>}
              {tables.map((t) => <option key={t.name} value={t.name}>{t.name}（{t.count}/{sources.length}）</option>)}
            </select>
          </label>
          {cfg.table && (
            <label className="flex items-center gap-1.5">列
              <select className={sel} value={cfg.column ?? ''} onChange={(e) => set({ column: e.target.value })}>
                {columns.map((c) => <option key={c}>{c}</option>)}
              </select>
            </label>
          )}
          {sources.length > 1 && (
            <label className="flex items-center gap-1.5">基准
              <select className={sel} value={sources[baseIdx].id} onChange={(e) => setBase(e.target.value)}>
                {sources.map((s) => <option key={s.id} value={s.id}>{s.label}</option>)}
              </select>
            </label>
          )}
          <label className="flex items-center gap-1.5">单位
            <select className={sel} value={cfg.unit} onChange={(e) => set({ unit: e.target.value })}>
              {UNITS.map((u) => <option key={u.v} value={u.v}>{u.l}</option>)}
            </select>
          </label>
          <label className="flex items-center gap-1.5">更好的方向
            <select className={sel} value={cfg.better ?? ''} onChange={(e) => set({ better: (e.target.value || null) as AlignCfg['better'] })}>
              <option value="">不判断</option><option value="higher">越大越好</option><option value="lower">越小越好</option>
            </select>
          </label>
          <span className="flex items-center gap-1.5">阈值
            <input type="number" step="any" min={0} value={cfg.threshold?.value ?? ''} placeholder="不设"
              onChange={(e) => set({ threshold: e.target.value === '' ? null : { value: Number(e.target.value), mode: cfg.threshold?.mode ?? 'rel' } })}
              className={clsx(sel, 'w-16')} aria-label="阈值" />
            <select className={sel} value={cfg.threshold?.mode ?? 'rel'} aria-label="阈值类型"
              onChange={(e) => set({ threshold: { value: cfg.threshold?.value ?? 5, mode: e.target.value as 'abs' | 'rel' } })}>
              <option value="rel">% 相对差</option><option value="abs">{cfg.unit === 'ratio' ? '绝对差（0.05 = 5pp）' : '绝对差'}</option>
            </select>
          </span>
        </div>
        <details className="border-t border-line px-4 py-2 text-xs text-fg-2">
          <summary className="cursor-pointer">行对齐与分组{(cfg.row_key_strip.length || cfg.groups.length || cfg.group_column) ? '（已设置）' : ''}</summary>
          <div className="mt-2 grid gap-2 md:grid-cols-2">
            <label className="flex flex-col gap-1">对齐前从行名去掉（正则，每行一个）
              <textarea rows={2} className={clsx(sel, 'font-mono')} value={cfg.row_key_strip.join('\n')}
                onChange={(e) => set({ row_key_strip: e.target.value.split('\n').filter(Boolean) })} />
            </label>
            <label className="flex flex-col gap-1">按行名分组（每行 “组名 = 正则”，按顺序匹配）
              <textarea rows={2} className={clsx(sel, 'font-mono')} value={cfg.groups.map((g) => `${g.name} = ${g.match}`).join('\n')}
                onChange={(e) => set({
                  group_column: null,
                  groups: e.target.value.split('\n').map((l) => l.split(' = ')).filter((p) => p.length === 2 && p[0].trim())
                    .map(([name, match]) => ({ name: name.trim(), match: match.trim(), scalar: cfg.groups.find((g) => g.name === name.trim())?.scalar ?? null })),
                })} />
            </label>
            {!!textCols.length && !cfg.groups.length && (
              <label className="flex items-center gap-1.5">或者按列分组
                <select className={sel} value={cfg.group_column ?? ''} onChange={(e) => set({ group_column: e.target.value || null })}>
                  <option value="">不分组</option>
                  {[...new Set(a.rows.flatMap((r) => Object.keys(r.text)))].map((c) => <option key={c}>{c}</option>)}
                </select>
              </label>
            )}
          </div>
        </details>
        <div className="flex flex-wrap items-center gap-2 border-t border-line px-4 py-2">
          <CopyButton text={() => toMarkdown(sources, a, cfg, baseIdx)} />
          <SaveView cfg={cfg} view={view} sources={sources} onSaved={setViewParam} />
          {view && <span className="text-[11px] text-fg-3">{view.description}</span>}
        </div>
      </Card>

      {!!a.groups.length && (
        <Card title="分组平均" bodyClass="p-0">
          <MatrixTable sources={sources} baseIdx={baseIdx} cfg={cfg}
            rows={a.groups.map((g) => ({ label: g.name, values: g.values, notes: g.values.map((_, i) => (g.fromScalar[i] ? '来源给出的平均值' : g.n[i] ? `${g.n[i]} 行平均` : '')), bold: g.name === '全部' }))} />
        </Card>
      )}

      {cfg.table && cfg.column && !!a.rows.length && (
        <Card bodyClass="p-0" title={<span>{cfg.table} · {cfg.column}<span className="ml-2 text-xs font-normal text-fg-3">{a.rows.length} 行</span></span>}
          actions={
            <div className="flex items-center gap-2 text-xs">
              {cfg.threshold && sources.length > 1 && (
                <Button active={onlyOver} onClick={() => setOnlyOver(!onlyOver)}><AlertTriangle size={12} /> 只看超过阈值的（{overCount}）</Button>
              )}
              <select className={sel} value={sortBy} onChange={(e) => setSortBy(e.target.value as 'name' | 'diff')} aria-label="排序">
                <option value="name">按原顺序</option><option value="diff">按差距大小</option>
              </select>
            </div>
          }>
          <DotPlot sources={sources} rows={rows.slice(0, 60)} cfg={cfg} theme={theme} />
          {rows.length > 60 && <div className="px-4 pb-2 text-[11px] text-fg-3">图里只画前 60 行，表里是全部</div>}
          <MatrixTable sources={sources} baseIdx={baseIdx} cfg={cfg} textCol={textCols[0]}
            rows={rows.map((r) => ({ label: r.label, values: r.values, text: textCols[0] ? r.text[textCols[0]] : undefined, group: r.group }))} />
        </Card>
      )}

      {!!a.scalars.length && (
        <Card title={cfg.scalars.length ? '关注的数值' : sources.length > 1 ? '共有的数值' : '数值'} bodyClass="p-0">
          <MatrixTable sources={sources} baseIdx={baseIdx} cfg={{ ...cfg, unit: '' }} perRowUnit
            rows={a.scalars.map((s) => ({ label: s.key, values: s.values, unit: s.unit }))} />
        </Card>
      )}
      {!a.rows.length && !a.scalars.length && !a.groups.length && !loading && (
        <Card><Empty>这几个来源没有能对齐的内容：换一张表，或者选同一类的结果</Empty></Card>
      )}
    </div>
  )
}

type MRow = { label: string; values: (number | null)[]; notes?: string[]; bold?: boolean; text?: string; group?: string | null; unit?: string }

function MatrixTable({ sources, rows, baseIdx, cfg, textCol, perRowUnit }: {
  sources: Source[]; rows: MRow[]; baseIdx: number; cfg: AlignCfg; textCol?: string; perRowUnit?: boolean
}) {
  const showGroup = rows.some((r) => r.group)
  return (
    <div className="max-h-[36rem] overflow-auto">
      <table className="w-full text-xs">
        <thead className="sticky top-0 z-10 bg-surface text-fg-2 shadow-[0_1px_0_var(--color-line)]">
          <tr>
            <th className="px-3 py-1.5 text-left font-medium" />
            {showGroup && <th className="px-2 py-1.5 text-left font-medium">组</th>}
            {textCol && <th className="px-2 py-1.5 text-left font-medium">{textCol}</th>}
            {sources.map((s, i) => (
              <th key={s.id} className="whitespace-nowrap px-3 py-1.5 text-right font-medium" title={s.label}>
                <span className="inline-flex items-center justify-end gap-1"><Swatch slot={s.slot} shape /><span className="inline-block max-w-44 truncate align-bottom">{s.label}</span>{i === baseIdx && sources.length > 1 && <span className="text-mine">·基准</span>}</span>
              </th>
            ))}
          </tr>
        </thead>
        <tbody className="divide-y divide-line">
          {rows.map((r) => (
            <tr key={r.label} className={clsx('hover:bg-surface-2/50', r.bold && 'font-semibold')}>
              <td className="max-w-72 truncate px-3 py-1 font-mono" title={r.label}>{r.label}</td>
              {showGroup && <td className="px-2 py-1 text-fg-2">{r.group}</td>}
              {textCol && <td className="max-w-56 truncate px-2 py-1 text-fg-2" title={r.text}>{r.text}</td>}
              {r.values.map((v, i) => {
                const unit = perRowUnit ? r.unit ?? '' : cfg.unit
                const d = i === baseIdx || sources.length < 2 ? null : diff(v, r.values[baseIdx], { ...cfg, unit })
                const sp = cfg.better === 'lower' && i !== baseIdx ? speedup(v, r.values[baseIdx]) : null
                return (
                  <td key={i} className="tabular whitespace-nowrap px-3 py-1 text-right" title={[r.notes?.[i], sp && `相对基准 ${sp}`].filter(Boolean).join(' · ') || undefined}>
                    {perRowUnit ? fmtVal(v, '') + (v != null && unit ? ` ${unit}` : '') : fmtVal(v, unit)}
                    {r.notes?.[i] === '来源给出的平均值' && <span className="text-fg-3">*</span>}
                    {d && (
                      <span className={clsx('ml-1.5 inline-flex items-center gap-0.5 text-[11px]', d.over && 'font-semibold',
                        d.tone === 'good' ? 'text-good-text' : d.tone === 'bad' ? 'text-critical-text' : 'text-fg-3')}>
                        {d.over && <AlertTriangle size={10} aria-label="超过阈值" />}{d.text}
                      </span>
                    )}
                  </td>
                )
              })}
            </tr>
          ))}
        </tbody>
      </table>
      {rows.some((r) => r.notes?.includes('来源给出的平均值')) && <div className="px-3 py-1.5 text-[11px] text-fg-3">* 这个来源没有逐行数值，用的是它自己给出的分组平均</div>}
    </div>
  )
}

function DotPlot({ sources, rows, cfg, theme }: { sources: Source[]; rows: { label: string; values: (number | null)[] }[]; cfg: AlignCfg; theme: string }) {
  const option = useMemo<EChartsCoreOption>(() => {
    const b = base()
    return {
      animation: false,
      grid: { left: 8, right: 24, top: 8, bottom: 8, containLabel: true },
      tooltip: { ...b.tooltip, trigger: 'item', formatter: (p: { seriesName: string; value: [number, string]; marker: string }) => `${p.value[1]}<br/>${p.marker}${p.seriesName} <b>${fmtVal(p.value[0], cfg.unit)}</b>` },
      xAxis: { type: 'value', scale: cfg.unit !== 'ratio', min: cfg.unit === 'ratio' ? 0 : undefined, max: cfg.unit === 'ratio' ? 1 : undefined,
        axisLabel: { color: b.text3, fontSize: 11, formatter: (v: number) => fmtVal(v, cfg.unit === 'ms' || cfg.unit === 's' ? '' : cfg.unit) },
        splitLine: { lineStyle: { color: b.grid } } },
      yAxis: { type: 'category', inverse: true, data: rows.map((r) => r.label), axisTick: { show: false }, axisLine: { lineStyle: { color: b.border } },
        splitLine: { show: true, lineStyle: { color: b.grid } }, axisLabel: { color: b.text2, fontSize: 11, width: 240, overflow: 'truncate' } },
      series: sources.map((s, i) => ({
        name: s.label, type: 'scatter', symbol: SHAPES[s.slot % SHAPES.length], symbolSize: 10,
        data: rows.map((r) => (r.values[i] == null ? null : [r.values[i], r.label])).filter(Boolean),
        itemStyle: s.isRef ? { color: b.surface, borderColor: slotColor(s.slot), borderWidth: 2 } : { color: slotColor(s.slot), borderColor: b.surface, borderWidth: 2 },
        z: s.isRef ? 1 : 2,
      })),
    }
  }, [sources, rows, cfg.unit, theme])
  return <div className="px-3 pt-2"><EChart option={option} height={Math.max(100, rows.length * 24 + 40)} /></div>
}

function SaveView({ cfg, view, sources, onSaved }: { cfg: AlignCfg; view: View | null; sources: Source[]; onSaved: (id: string) => void }) {
  const qc = useQueryClient()
  const [open, setOpen] = useState(false)
  const [name, setName] = useState(view?.editable ? view.name : '')
  const [path, setPath] = useState(view?.match.path ?? '')
  const save = useMutation({
    mutationFn: () => {
      const body: ViewIn = {
        name, description: view?.description ?? '', match: { ...(cfg.table ? { table: cfg.table } : {}), ...(path ? { path } : {}) },
        table: cfg.table, column: cfg.column, row_key_strip: cfg.row_key_strip, groups: cfg.groups, group_column: cfg.group_column,
        total_scalar: cfg.total_scalar, unit: cfg.unit, better: cfg.better, threshold: cfg.threshold, scalars: cfg.scalars,
        references: sources.filter((s) => s.isRef).map((s) => s.label),
      }
      return view?.editable && view.name === name ? resultsApi.editView(view.id, body).then(() => ({ id: view.id })) : resultsApi.addView(body)
    },
    onSuccess: (r) => { qc.invalidateQueries({ queryKey: ['views'] }); qc.invalidateQueries({ queryKey: ['results'] }); setOpen(false); onSaved(r.id) },
  })
  if (!open) return <Button onClick={() => setOpen(true)}><Save size={13} /> {view?.editable ? '更新视图' : '保存为视图'}</Button>
  return (
    <div className="flex w-full flex-wrap items-center gap-2 rounded-lg border border-line bg-surface-2/40 px-3 py-2 text-xs">
      <input autoFocus value={name} onChange={(e) => setName(e.target.value)} placeholder="视图名称" className="w-48 rounded-md border border-line bg-surface px-2 py-1" />
      <input value={path} onChange={(e) => setPath(e.target.value)} placeholder="只用于路径匹配这个正则的结果（可空）" className="w-72 rounded-md border border-line bg-surface px-2 py-1 font-mono" />
      <span className="text-fg-3">带{cfg.table ? `「${cfg.table}」表` : '任何'}的结果会自动套用；当前选的参照值也会一起记住</span>
      <Button onClick={() => save.mutate()} disabled={!name.trim() || save.isPending}>保存</Button>
      <Button onClick={() => setOpen(false)}>取消</Button>
      {save.isError && <span className="text-critical-text">{(save.error as Error).message}</span>}
    </div>
  )
}
