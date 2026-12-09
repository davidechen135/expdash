import { useMemo, useState } from 'react'
import { Link, useNavigate, useSearchParams } from 'react-router-dom'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import clsx from 'clsx'
import { Bookmark, Check, ExternalLink, FileText, GitCompareArrows, Trash2, X } from 'lucide-react'
import { fileUrl, modelUrl, resultsApi, runUrl, type Reference, type ResultEntry, type View } from '../api'
import { AddToExperiment } from '../components/AddToExperiment'
import { AddToBoard } from '../components/AddToBoard'
import { compareQuery } from '../lib/board'
import { PageHeader } from '../components/Layout'
import { fmtNum } from '../components/MetricCharts'
import { Notes } from '../components/Notes'
import { ParsedView } from '../components/ParsedView'
import { Button, Card, Empty, Segmented } from '../components/ui'
import { fmtAgo, fmtBytes } from '../lib/format'
import { MAX, slotColor, useSelection } from '../lib/selection'
import { CurveCompare } from './CurveCompare'
import { labelForEntry, refId, resId, ResultCompare } from './ResultCompare'

export const ORIGIN: Record<ResultEntry['origin'], string> = { result_dir: '结果目录', near_log: '日志旁', checkpoint: 'checkpoint 里', eval_log: '评测日志' }
const RANGES = { all: Infinity, '1d': 86400, '7d': 7 * 86400, '30d': 30 * 86400 } as const

/** Compare the latest results a view applies to, together with the view's reference values. */
export function viewCompareUrl(v: View, entries: ResultEntry[], refs: Reference[]): string {
  const refIds = refs.filter((r) => v.references.includes(r.name)).map((r) => refId(r.id))
  const res = entries.filter((e) => e.views.includes(v.id)).slice(0, MAX - refIds.length).map(resId)
  return `/results?tab=compare&v=${encodeURIComponent(v.id)}&` + [...refIds, ...res].map((id, i) => `s=${encodeURIComponent(`${i}:${id}`)}`).join('&')
}

export function Results() {
  const [params, setParams] = useSearchParams()
  const tab = params.get('tab') ?? (params.getAll('s').length ? 'compare' : 'browse')
  const setTab = (t: string) => {
    const p = new URLSearchParams(params)
    p.set('tab', t)
    setParams(p, { replace: true })
  }
  return (
    <div className="pb-10">
      <PageHeader title="结果" sub="各服务器上的结果文件（评测、基准、表格、日志里的数……）自动解析；任意几个放在一起对齐对比，也能和参照值比" />
      <div className="space-y-4 px-6">
        <div className="flex flex-wrap items-center gap-2">
          <Segmented value={tab} onChange={setTab} options={[
            { value: 'browse', label: '浏览' },
            { value: 'compare', label: `对比${params.getAll('s').length ? `（${params.getAll('s').length}）` : ''}` },
            { value: 'curves', label: '训练曲线' },
            { value: 'manage', label: '参照值与视图' },
          ]} />
          {(tab === 'compare' || tab === 'curves') && (
            <span className="ml-auto">
              <AddToBoard disabled={!params.getAll(tab === 'compare' ? 's' : 'c').length}
                panel={() => ({ type: tab === 'compare' ? 'compare' : 'curves', query: compareQuery(params.toString()) })} />
            </span>
          )}
        </div>
        {tab === 'browse' && <Browse />}
        {tab === 'compare' && <ResultCompare />}
        {tab === 'curves' && <CurveCompare />}
        {tab === 'manage' && <Manage />}
      </div>
    </div>
  )
}

// ======================================================================= browse
function Browse() {
  const [params, setParams] = useSearchParams()
  const [sel, toggle, setSel] = useSelection('s')
  const list = useQuery({ queryKey: ['results'], queryFn: resultsApi.list, refetchInterval: 30_000 })
  const views = useQuery({ queryKey: ['views'], queryFn: resultsApi.views })
  const refs = useQuery({ queryKey: ['references'], queryFn: resultsApi.references })
  const [q, setQ] = useState('')
  const [server, setServer] = useState('')
  const [project, setProject] = useState('')
  const [range, setRange] = useState<keyof typeof RANGES>('all')
  const [viewId, setViewId] = useState('')
  const [withData, setWithData] = useState(true)
  const [limit, setLimit] = useState(150)
  const entries = list.data?.results ?? []
  const open = params.get('r')
  const openId = open ? `r:${open}` : null
  const setOpen = (e: ResultEntry | null) => {
    const p = new URLSearchParams(params)
    if (e) p.set('r', `${e.server}:${e.path}`)
    else p.delete('r')
    setParams(p, { replace: true })
  }

  const servers = [...new Set(entries.map((e) => e.server))]
  const projects = [...new Set(entries.filter((e) => !server || e.server === server).map((e) => e.project))]
  const now = Date.now() / 1000
  const shown = useMemo(() => entries.filter((e) =>
    (!server || e.server === server) && (!project || e.project === project) && (!viewId || e.views.includes(viewId))
    && now - e.mtime <= RANGES[range]
    && (!withData || !e.summary || e.summary.n_scalars > 0 || e.summary.tables.length > 0)
    && (!q || `${e.rel} ${e.server} ${e.project} ${e.run_name ?? ''} ${e.model_name ?? ''} ${e.summary?.tables.map((t) => t.name).join(' ')}`.toLowerCase().includes(q.toLowerCase())),
  ), [entries, server, project, viewId, range, withData, q])

  const navigate = useNavigate()
  const compareView = (v: View) => navigate(viewCompareUrl(v, entries, refs.data?.references ?? []))
  const inSel = (e: ResultEntry) => sel.find((s) => s.id === resId(e))
  const sel_ = 'rounded-md border border-line bg-surface px-2 py-1 text-xs'

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="搜索文件名、项目、模型、表名" className={clsx(sel_, 'w-64 outline-none focus:border-mine/60')} />
        <select className={sel_} value={server} onChange={(e) => { setServer(e.target.value); setProject('') }} aria-label="服务器">
          <option value="">全部服务器</option>{servers.map((s) => <option key={s}>{s}</option>)}
        </select>
        <select className={sel_} value={project} onChange={(e) => setProject(e.target.value)} aria-label="项目">
          <option value="">全部项目</option>{projects.map((p) => <option key={p}>{p}</option>)}
        </select>
        <Segmented value={range} onChange={setRange} options={[{ value: 'all', label: '全部时间' }, { value: '1d', label: '1 天' }, { value: '7d', label: '7 天' }, { value: '30d', label: '30 天' }]} />
        <label className="flex items-center gap-1.5 text-xs text-fg-2"><input type="checkbox" checked={withData} onChange={(e) => setWithData(e.target.checked)} />只看解析出数值的</label>
        <span className="ml-auto flex items-center gap-2 text-xs text-fg-3">
          {list.data?.pending ? `${list.data.pending} 个文件解析中 · ` : ''}{shown.length} / {entries.length} 个
          {sel.length > 0 && (
            <>
              <Button onClick={() => setSel([])}><X size={12} /> 清空已选</Button>
              <Link to={`/results?tab=compare&${sel.map((s) => `s=${encodeURIComponent(`${s.slot}:${s.id}`)}`).join('&')}`}
                className="inline-flex items-center gap-1.5 rounded-lg bg-mine px-2.5 py-1 text-[12px] font-medium text-white hover:opacity-90">
                <GitCompareArrows size={13} /> 对比已选（{sel.length}）
              </Link>
            </>
          )}
        </span>
      </div>
      {!!views.data?.views.length && (
        <div className="flex flex-wrap items-center gap-1.5 text-xs">
          <span className="text-fg-3">视图：</span>
          <button onClick={() => setViewId('')} className={clsx('rounded-full border px-2 py-0.5', !viewId ? 'border-mine/40 bg-mine/10 text-mine' : 'border-line text-fg-2 hover:text-fg')}>全部</button>
          {views.data.views.map((v) => (
            <span key={v.id} className={clsx('inline-flex items-center rounded-full border', viewId === v.id ? 'border-mine/40 bg-mine/10 text-mine' : 'border-line text-fg-2')}>
              <button onClick={() => setViewId(viewId === v.id ? '' : v.id)} className="py-0.5 pl-2 pr-1 hover:text-fg" title={v.description}>{v.name} <span className="opacity-60">{v.count}</span></button>
              {!!v.count && (
                <button onClick={() => compareView(v)} className="border-l border-current/20 px-1.5 py-0.5 hover:text-fg" title={`对比最近的「${v.name}」结果`} aria-label={`对比 ${v.name}`}>
                  <GitCompareArrows size={12} />
                </button>
              )}
            </span>
          ))}
        </div>
      )}

      <div className={clsx('grid grid-cols-1 gap-4', open && 'xl:grid-cols-[minmax(0,5fr)_minmax(0,7fr)]')}>
        <Card bodyClass="p-0">
          {list.isLoading ? <Empty>加载中…</Empty> : !shown.length ? (
            <Empty>{entries.length ? '没有符合条件的结果' : '还没有扫描到结果文件。结果目录、日志旁边、checkpoint 评测目录里的 json / yaml / csv / md / txt 都会被收进来'}</Empty>
          ) : (
            <ul className="divide-y divide-line">
              {shown.slice(0, limit).map((e) => {
                const s = inSel(e)
                const active = openId === resId(e)
                return (
                  <li key={e.id} className={clsx('flex items-start gap-2 px-3 py-2', active ? 'bg-mine/5' : 'hover:bg-surface-2/50')}>
                    <button onClick={() => toggle(resId(e))} disabled={!s && sel.length >= MAX} aria-label={s ? '移出对比' : '加入对比'} aria-pressed={!!s}
                      className={clsx('mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded border disabled:opacity-40', s ? 'border-transparent' : 'border-line hover:border-fg-3')}
                      style={s ? { background: slotColor(s.slot) } : undefined}>
                      {s && <Check size={11} className="text-white" />}
                    </button>
                    <button onClick={() => setOpen(active ? null : e)} className="min-w-0 flex-1 text-left">
                      <div className="flex items-baseline gap-2">
                        <span className="truncate text-[13px] font-medium" title={e.path}>{labelForEntry(e, entries)}</span>
                        {e.live && <span className="shrink-0 rounded bg-mine/10 px-1 text-[10px] text-mine">进行中</span>}
                        <span className="ml-auto shrink-0 text-[11px] text-fg-3">{fmtAgo(e.mtime)}</span>
                      </div>
                      <div className="truncate text-[11px] text-fg-3" title={e.rel}>{e.server} · {e.project} · {ORIGIN[e.origin]} · {e.rel}</div>
                      <Headline e={e} />
                    </button>
                  </li>
                )
              })}
            </ul>
          )}
          {shown.length > limit && <div className="border-t border-line px-3 py-2 text-center"><Button onClick={() => setLimit(limit + 300)}>再显示 {Math.min(300, shown.length - limit)} 个</Button></div>}
        </Card>
        {open && <ResultDetail key={open} id={open} onClose={() => setOpen(null)} selected={!!sel.find((s) => s.id === openId)} toggle={() => toggle(openId!)} />}
      </div>
    </div>
  )
}

function Headline({ e }: { e: ResultEntry }) {
  const s = e.summary
  if (!s) return <div className="text-[11px] text-fg-3">解析中…</div>
  if (s.error && !s.n_scalars && !s.tables.length) return <div className="truncate text-[11px] text-critical-text">解析失败：{s.error}</div>
  return (
    <div className="mt-0.5 flex flex-wrap gap-x-3 gap-y-0.5 text-[11px]">
      {s.tables.slice(0, 3).map((t) => (
        <span key={t.name} className="rounded bg-surface-2 px-1 font-mono text-fg-2">{t.name}<span className="text-fg-3"> {t.rows}×{t.columns}</span></span>
      ))}
      {s.headline.slice(0, s.tables.length ? 1 : 3).map((h) => (
        <span key={h.key} className="min-w-0 truncate text-fg-2"><span className="font-mono text-fg-3">{h.key.split('.').slice(-2).join('.')}</span> <span className="tabular">{fmtNum(h.value)}{h.unit}</span></span>
      ))}
      {!s.tables.length && !s.headline.length && <span className="text-fg-3">没有数值</span>}
    </div>
  )
}

function ResultDetail({ id, onClose, selected, toggle }: { id: string; onClose: () => void; selected: boolean; toggle: () => void }) {
  const i = id.indexOf(':')
  const server = id.slice(0, i), path = id.slice(i + 1)
  const q = useQuery({ queryKey: ['result', server, path], queryFn: () => resultsApi.detail(server, path), refetchInterval: 30_000 })
  const qc = useQueryClient()
  const [refName, setRefName] = useState<string | null>(null)
  const addRef = useMutation({
    mutationFn: () => resultsApi.addReference({ name: refName!, server, path }),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ['references'] }); setRefName(null) },
  })
  const e = q.data?.entry
  return (
    <div className="min-w-0 space-y-4">
      <Card bodyClass="p-0">
        <div className="flex items-start gap-3 px-4 py-3">
          <FileText size={16} className="mt-0.5 shrink-0 text-fg-3" />
          <div className="min-w-0 flex-1">
            <div className="truncate text-sm font-semibold" title={path}>{path.split('/').pop()}</div>
            <div className="break-all font-mono text-[11px] text-fg-3">{server} · {path}</div>
            {e && (
              <div className="mt-1 flex flex-wrap gap-x-3 gap-y-1 text-xs text-fg-2">
                <span>{e.project}</span><span>{ORIGIN[e.origin]}</span><span>{fmtBytes(e.size)}</span><span>{fmtAgo(e.mtime)}</span><span>{e.format}</span>
                {e.run && <Link to={runUrl({ server, path: e.run })} className="text-mine hover:underline">任务 {e.run_name} →</Link>}
                {e.model && <Link to={modelUrl({ server, path: e.model })} className="text-mine hover:underline">模型 {e.model_name} →</Link>}
                {e.origin !== 'eval_log' && <Link to={fileUrl(server, path)} className="inline-flex items-center gap-1 text-mine hover:underline">原文件 <ExternalLink size={11} /></Link>}
              </div>
            )}
          </div>
          <button onClick={onClose} className="text-fg-3 hover:text-fg" aria-label="关闭"><X size={16} /></button>
        </div>
        <div className="flex flex-wrap items-center gap-2 border-t border-line px-4 py-2">
          <Button active={selected} onClick={toggle}><GitCompareArrows size={13} /> {selected ? '已加入对比' : '加入对比'}</Button>
          {refName == null ? (
            <Button onClick={() => setRefName(path.split('/').slice(-2).join('/'))} disabled={!q.data?.parsed}><Bookmark size={13} /> 存为参照值</Button>
          ) : (
            <span className="flex items-center gap-1.5">
              <input autoFocus value={refName} onChange={(ev) => setRefName(ev.target.value)} className="w-56 rounded-md border border-line bg-surface px-2 py-1 text-xs" aria-label="参照值名称" />
              <Button onClick={() => addRef.mutate()} disabled={!refName.trim() || addRef.isPending}>保存</Button>
              <Button onClick={() => setRefName(null)}>取消</Button>
            </span>
          )}
          {addRef.isSuccess && <span className="text-xs text-good-text">已保存为参照值（之后文件变了也不受影响）</span>}
          {addRef.isError && <span className="text-xs text-critical-text">{(addRef.error as Error).message}</span>}
          <span className="ml-auto flex gap-2">
            <AddToBoard panel={() => ({ type: 'result', server, path })} />
            <AddToExperiment member={{ type: 'result', server, key: path }} />
          </span>
        </div>
      </Card>
      {q.isError ? <Card><Empty>{(q.error as Error).message}</Empty></Card> : !q.data ? <Card><Empty>加载中…</Empty></Card>
        : !q.data.parsed ? <Card><Empty>还在解析，稍等几秒</Empty></Card>
          : <ParsedView parsed={q.data.parsed} headline={q.data.entry.summary?.headline} />}
      <Card title="笔记" bodyClass="p-0"><Notes target={{ kind: 'result', server, key: path, label: path.split('/').slice(-2).join('/') }} compact /></Card>
    </div>
  )
}

// ======================================================================= references and views
function Manage() {
  const qc = useQueryClient()
  const refs = useQuery({ queryKey: ['references'], queryFn: resultsApi.references })
  const views = useQuery({ queryKey: ['views'], queryFn: resultsApi.views })
  const list = useQuery({ queryKey: ['results'], queryFn: resultsApi.list })
  const delRef = useMutation({ mutationFn: resultsApi.deleteReference, onSuccess: () => qc.invalidateQueries({ queryKey: ['references'] }) })
  const delView = useMutation({ mutationFn: resultsApi.deleteView, onSuccess: () => qc.invalidateQueries({ queryKey: ['views'] }) })
  return (
    <div className="grid gap-4 xl:grid-cols-2">
      <Card title="参照值" bodyClass="p-0">
        <p className="border-b border-line px-4 py-2 text-xs text-fg-2">
          拿来对比的固定数字。内置的写在 <code className="font-mono">{refs.data?.path}</code>（改完不用重启）；
          在“浏览”里打开任意结果点“存为参照值”会存一份快照在本机。
        </p>
        {refs.data?.error && <div className="px-4 py-2 text-xs text-critical-text">{refs.data.error}</div>}
        <ul className="divide-y divide-line">
          {refs.data?.references.map((r) => (
            <li key={r.id} className="flex items-start gap-3 px-4 py-2.5">
              <Bookmark size={14} className="mt-0.5 shrink-0 text-fg-3" />
              <div className="min-w-0 flex-1">
                <div className="text-[13px] font-medium">{r.name}</div>
                <div className="text-[11px] text-fg-3">{r.source || '—'} · {r.editable ? '页面保存' : 'references.yaml'}</div>
                <div className="mt-0.5 flex flex-wrap gap-1.5 text-[11px]">
                  {r.parsed.tables.map((t) => <span key={t.name} className="rounded bg-surface-2 px-1 font-mono text-fg-2">{t.name} {t.total_rows} 行</span>)}
                  {!!Object.keys(r.parsed.scalars).length && <span className="text-fg-2">{Object.keys(r.parsed.scalars).length} 个数值</span>}
                </div>
              </div>
              {r.editable && (
                <button onClick={() => confirm(`删除参照值「${r.name}」？`) && delRef.mutate(r.id)} className="text-fg-3 hover:text-critical-text" aria-label={`删除 ${r.name}`}>
                  <Trash2 size={14} />
                </button>
              )}
            </li>
          ))}
        </ul>
      </Card>
      <Card title="视图" bodyClass="p-0">
        <p className="border-b border-line px-4 py-2 text-xs text-fg-2">
          某一类结果的固定对比方式（哪张表哪一列、行名怎么对齐、怎么分组、阈值、默认参照值）。内置的在 <code className="font-mono">{views.data?.path}</code>；
          在“对比”里调好后点“保存为视图”也行。
        </p>
        {views.data?.error && <div className="px-4 py-2 text-xs text-critical-text">{views.data.error}</div>}
        <ul className="divide-y divide-line">
          {views.data?.views.map((v) => (
            <li key={v.id} className="flex items-start gap-3 px-4 py-2.5">
              <div className="min-w-0 flex-1">
                <div className="flex items-baseline gap-2 text-[13px] font-medium">{v.name}<span className="text-[11px] font-normal text-fg-3">{v.count} 个结果 · {v.editable ? '页面保存' : 'views.yaml'}</span></div>
                {v.description && <div className="text-[11px] text-fg-2">{v.description}</div>}
                <div className="mt-0.5 flex flex-wrap gap-x-3 font-mono text-[11px] text-fg-3">
                  {Object.entries(v.match).map(([k, x]) => <span key={k}>{k}: {x}</span>)}
                  {v.table && <span>→ {v.table}.{v.column ?? '?'}</span>}
                  {v.threshold && <span>阈值 {v.threshold.value}{v.threshold.mode === 'rel' ? '%' : ''}</span>}
                  {!!v.references.length && <span>参照：{v.references.join('、')}</span>}
                </div>
              </div>
              {!!v.count && (
                <Link to={viewCompareUrl(v, list.data?.results ?? [], refs.data?.references ?? [])} className="shrink-0 text-xs text-mine hover:underline">对比 →</Link>
              )}
              {v.editable && (
                <button onClick={() => confirm(`删除视图「${v.name}」？`) && delView.mutate(v.id)} className="text-fg-3 hover:text-critical-text" aria-label={`删除 ${v.name}`}>
                  <Trash2 size={14} />
                </button>
              )}
            </li>
          ))}
        </ul>
      </Card>
    </div>
  )

}
