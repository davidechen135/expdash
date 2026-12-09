import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Link, useNavigate, useParams } from 'react-router-dom'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import clsx from 'clsx'
import {
  ArrowDown, ArrowLeft, ArrowLeftRight, ArrowUp, Check, ChevronLeft, ChevronRight, Columns2, Copy, ExternalLink,
  LayoutPanelTop, Pencil, Plus, Trash2, Upload as UploadIcon, X,
} from 'lucide-react'
import {
  api, boardApi, boardUrl, resultsApi, resultUrl, uploadApi,
  type Board, type BoardRow, type Panel, type PanelType,
} from '../api'
import { PageHeader } from '../components/Layout'
import { FileBrowser, FileIcon, FileViewer } from '../components/FileViewer'
import { renderMd } from '../components/Notes'
import { ParsedView } from '../components/ParsedView'
import { RunList } from '../components/RunList'
import { ServerCard } from '../components/ServerCard'
import { Button, Card, Empty } from '../components/ui'
import { compareQuery, newRow, PANEL_TYPES, panelMeta, panelTitle, starterRows, uid } from '../lib/board'
import { fmtAgo, fmtBytes } from '../lib/format'
import { MAX, ParamsCtx } from '../lib/selection'
import { CurveCompare } from './CurveCompare'
import { labelForEntry, refId, resId, ResultCompare } from './ResultCompare'
import { useRuns } from './Runs'
import { viewCompareUrl } from './Results'

const MAX_COLS = 6
const MIN_H = 140

// ======================================================================= list
export function Boards() {
  const qc = useQueryClient()
  const nav = useNavigate()
  const list = useQuery({ queryKey: ['boards'], queryFn: boardApi.list })
  const [name, setName] = useState('')
  const add = useMutation({
    mutationFn: () => boardApi.add({ name: name.trim() || '未命名拼版', rows: starterRows() }),
    onSuccess: ({ id }) => { qc.invalidateQueries({ queryKey: ['boards'] }); nav(`${boardUrl(id)}?edit=1`) },
  })
  return (
    <div className="pb-10">
      <PageHeader title="拼版" sub="自由分栏，把结果、对比、曲线、任务、文档和视频拼在一页上。只存在本机" />
      <div className="space-y-4 px-6">
        <form onSubmit={(e) => { e.preventDefault(); add.mutate() }} className="flex max-w-lg gap-2">
          <input value={name} onChange={(e) => setName(e.target.value)} placeholder="新拼版名称，例如「本周周报」"
            className="flex-1 rounded-lg border border-line bg-surface px-3 py-1.5 text-sm" />
          <button type="submit" disabled={add.isPending}
            className="inline-flex items-center gap-1 rounded-lg bg-mine px-3 py-1.5 text-sm font-medium text-white disabled:opacity-50"><Plus size={14} /> 新建</button>
        </form>
        {list.isLoading ? <Empty>加载中…</Empty> : !list.data?.length ? (
          <Card><Empty>还没有拼版。新建一个，然后在格子里放结果、对比、文档、视频……也可以在结果页点「加到拼版」。</Empty></Card>
        ) : (
          <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
            {list.data.map((b) => (
              <Link key={b.id} to={boardUrl(b.id)} className="rounded-xl border border-line bg-surface px-4 py-3 hover:border-mine/50">
                <div className="flex items-center gap-2 font-medium"><LayoutPanelTop size={15} className="text-mine" /> <span className="truncate">{b.name}</span></div>
                <div className="mt-1 text-xs text-fg-3">{b.panels} 格 · 更新于 {fmtAgo(b.updated)}</div>
              </Link>
            ))}
          </div>
        )}
      </div>
    </div>
  )
}

// ======================================================================= one board
export function BoardPage() {
  const { id = '' } = useParams()
  const qc = useQueryClient()
  const nav = useNavigate()
  const q = useQuery({ queryKey: ['board', id], queryFn: () => boardApi.get(id) })
  const [edit, setEdit] = useState(() => new URLSearchParams(location.search).has('edit'))
  const [draft, setDraft] = useState<{ name: string; rows: BoardRow[] } | null>(null)
  const [saving, setSaving] = useState<'idle' | 'pending' | 'saved' | 'error'>('idle')
  const timer = useRef<number | undefined>(undefined)
  const [editing, setEditing] = useState<{ row: string; col: string } | null>(null)

  useEffect(() => { if (q.data && !draft) setDraft({ name: q.data.name, rows: q.data.rows }) }, [q.data])
  useEffect(() => () => window.clearTimeout(timer.current), [])

  const persist = (next: { name: string; rows: BoardRow[] }) => {
    setDraft(next)
    setSaving('pending')
    window.clearTimeout(timer.current)
    timer.current = window.setTimeout(() => {
      boardApi.save(id, next).then(() => {
        setSaving('saved')
        qc.setQueryData<Board>(['board', id], (b) => (b ? { ...b, ...next } : b))
        qc.invalidateQueries({ queryKey: ['boards'] })
      }, () => setSaving('error'))
    }, 500)
  }
  const setRows = (f: (rows: BoardRow[]) => BoardRow[]) => draft && persist({ ...draft, rows: f(draft.rows) })
  const patchRow = (rid: string, f: (r: BoardRow) => BoardRow) => setRows((rows) => rows.map((r) => (r.id === rid ? f(r) : r)))
  const setPanel = (rid: string, cid: string, panel: Panel | null) =>
    patchRow(rid, (r) => ({ ...r, cols: r.cols.map((c) => (c.id === cid ? { ...c, panel } : c)) }))

  const remove = useMutation({
    mutationFn: () => boardApi.remove(id),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ['boards'] }); nav('/boards') },
  })
  const dup = useMutation({
    mutationFn: () => boardApi.add({ name: `${draft!.name} 副本`, rows: draft!.rows }),
    onSuccess: ({ id: nid }) => { qc.invalidateQueries({ queryKey: ['boards'] }); setDraft(null); nav(boardUrl(nid)) },
  })

  if (q.isError) return <div className="p-6"><Empty>{(q.error as Error).message}</Empty></div>
  if (!draft) return <div className="p-6"><Empty>加载中…</Empty></div>
  const editingCol = editing && draft.rows.find((r) => r.id === editing.row)?.cols.find((c) => c.id === editing.col)

  return (
    <div className="pb-16">
      <div className="px-6 pt-5"><Link to="/boards" className="inline-flex items-center gap-1 text-xs text-fg-3 hover:text-fg"><ArrowLeft size={13} /> 拼版</Link></div>
      <PageHeader
        title={edit ? (
          <input value={draft.name} onChange={(e) => persist({ ...draft, name: e.target.value })} aria-label="拼版名称"
            className="w-80 rounded-md border border-line bg-surface px-2 py-0.5 text-lg font-semibold" />
        ) : draft.name}
        sub={<span className="text-xs">{draft.rows.reduce((a, r) => a + r.cols.length, 0)} 格 · {
          saving === 'pending' ? '保存中…' : saving === 'error' ? <span className="text-critical-text">保存失败</span> : saving === 'saved' ? '已保存' : `更新于 ${fmtAgo(q.data!.updated)}`}</span>}
        actions={<>
          {edit && <Button onClick={() => dup.mutate()} title="复制一份拼版"><Copy size={13} /> 复制</Button>}
          {edit && <Button onClick={() => { if (confirm(`删除拼版「${draft.name}」？只删除本机里的这张拼版，不影响任何文件。`)) remove.mutate() }}><Trash2 size={13} /> 删除</Button>}
          <Button onClick={() => setEdit(!edit)} active={edit}>{edit ? <><Check size={13} /> 完成</> : <><Pencil size={13} /> 编辑</>}</Button>
        </>}
      />
      <div className="space-y-3 px-6">
        {!draft.rows.length && <Card><Empty>空拼版。{edit ? '在下面加一行。' : '点右上角「编辑」开始拼。'}</Empty></Card>}
        {draft.rows.map((row, ri) => (
          <RowView key={row.id} row={row} edit={edit}
            onChange={(r) => patchRow(row.id, () => r)}
            onMove={(d) => setRows((rows) => { const n = [...rows]; const j = ri + d; if (j < 0 || j >= n.length) return rows; [n[ri], n[j]] = [n[j], n[ri]]; return n })}
            onDelete={() => { if (!row.cols.some((c) => c.panel) || confirm('删除这一行和里面的内容？')) setRows((rows) => rows.filter((r) => r.id !== row.id)) }}
            onEditPanel={(cid) => setEditing({ row: row.id, col: cid })}
            onPanel={(cid, p) => setPanel(row.id, cid, p)}
            first={ri === 0} last={ri === draft.rows.length - 1} />
        ))}
        {edit && <AddRow onAdd={(w) => setRows((rows) => [...rows, newRow(w)])} />}
      </div>
      {editing && editingCol && (
        <PanelEditor initial={editingCol.panel} onClose={() => setEditing(null)}
          onSave={(p) => { setPanel(editing.row, editing.col, p); setEditing(null) }} />
      )}
    </div>
  )
}

function AddRow({ onAdd }: { onAdd: (weights: number[]) => void }) {
  const presets: { w: number[]; label: string }[] = [
    { w: [1], label: '1 栏' }, { w: [1, 1], label: '2 栏' }, { w: [1, 1, 1], label: '3 栏' },
    { w: [1, 2], label: '1 : 2' }, { w: [2, 1], label: '2 : 1' }, { w: [1, 1, 1, 1], label: '4 栏' },
  ]
  return (
    <div className="flex flex-wrap items-center gap-2 rounded-xl border border-dashed border-line px-4 py-3 text-xs text-fg-3">
      <Plus size={14} /> 新增一行：
      {presets.map((p) => (
        <button key={p.label} onClick={() => onAdd(p.w)} title={p.label}
          className="flex items-center gap-1.5 rounded-md border border-line bg-surface px-2 py-1 text-fg-2 hover:border-mine/50 hover:text-fg">
          <span className="flex h-3.5 w-10 gap-0.5">{p.w.map((x, i) => <span key={i} className="rounded-sm bg-fg-3/40" style={{ flex: x }} />)}</span>
          {p.label}
        </button>
      ))}
    </div>
  )
}

// ======================================================================= rows & columns
function RowView({ row, edit, onChange, onMove, onDelete, onEditPanel, onPanel, first, last }: {
  row: BoardRow
  edit: boolean
  onChange: (r: BoardRow) => void
  onMove: (d: -1 | 1) => void
  onDelete: () => void
  onEditPanel: (colId: string) => void
  onPanel: (colId: string, p: Panel | null) => void
  first: boolean
  last: boolean
}) {
  const ref = useRef<HTMLDivElement>(null)
  const auto = !row.h
  const total = row.cols.reduce((a, c) => a + c.w, 0)

  const dragCol = (i: number) => (e: React.PointerEvent) => {
    e.preventDefault()
    const el = ref.current!
    const width = el.getBoundingClientRect().width - (row.cols.length - 1) * 12
    const x0 = e.clientX
    const w0 = row.cols.map((c) => c.w)
    const min = total * 0.08
    const move = (ev: PointerEvent) => {
      const d = ((ev.clientX - x0) / width) * total
      const a = Math.max(min, Math.min(w0[i] + w0[i + 1] - min, w0[i] + d))
      const ws = [...w0]
      ws[i + 1] = w0[i] + w0[i + 1] - a
      ws[i] = a
      onChange({ ...row, cols: row.cols.map((c, k) => ({ ...c, w: Math.round(ws[k] * 1000) / 1000 })) })
    }
    const up = () => { window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up) }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
  }
  const dragH = (e: React.PointerEvent) => {
    e.preventDefault()
    const y0 = e.clientY
    const h0 = row.h || ref.current!.getBoundingClientRect().height
    const move = (ev: PointerEvent) => onChange({ ...row, h: Math.max(MIN_H, Math.round((h0 + ev.clientY - y0) / 10) * 10) })
    const up = () => { window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up) }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
  }
  const moveCol = (i: number, d: -1 | 1) => {
    const j = i + d
    if (j < 0 || j >= row.cols.length) return
    const cols = [...row.cols];
    [cols[i], cols[j]] = [cols[j], cols[i]]
    onChange({ ...row, cols })
  }
  const removeCol = (i: number) => {
    if (row.cols[i].panel && !confirm('删除这一栏和里面的内容？')) return
    if (row.cols.length === 1) return onDelete()
    onChange({ ...row, cols: row.cols.filter((_, k) => k !== i) })
  }
  const addCol = () => row.cols.length < MAX_COLS && onChange({ ...row, cols: [...row.cols, { id: uid(), w: total / row.cols.length, panel: null }] })
  const even = () => onChange({ ...row, cols: row.cols.map((c) => ({ ...c, w: 1 })) })

  return (
    <div className={clsx(edit && 'rounded-xl outline-1 outline-dashed outline-line outline-offset-4')}>
      {edit && (
        <div className="mb-1.5 flex flex-wrap items-center gap-1 text-[11px] text-fg-3">
          <span className="mr-1">{row.cols.length} 栏 · {auto ? '自动高度' : `${row.h}px`}</span>
          <IconBtn label="加一栏" onClick={addCol} disabled={row.cols.length >= MAX_COLS}><Columns2 size={12} /> 加一栏</IconBtn>
          <IconBtn label="等宽" onClick={even}><ArrowLeftRight size={12} /> 等宽</IconBtn>
          <IconBtn label={auto ? '改成固定高度' : '改成自动高度'} onClick={() => onChange({ ...row, h: auto ? 380 : 0 })}>{auto ? '固定高度' : '自动高度'}</IconBtn>
          <IconBtn label="上移" onClick={() => onMove(-1)} disabled={first}><ArrowUp size={12} /></IconBtn>
          <IconBtn label="下移" onClick={() => onMove(1)} disabled={last}><ArrowDown size={12} /></IconBtn>
          <IconBtn label="删除这一行" onClick={onDelete}><Trash2 size={12} /></IconBtn>
        </div>
      )}
      <div ref={ref} className="flex" style={auto ? undefined : { height: row.h }}>
        {row.cols.map((c, i) => (
          <div key={c.id} className="contents">
            <div className="min-w-0" style={{ flex: `${c.w} 1 0` }}>
              <PanelFrame panel={c.panel} edit={edit} auto={auto}
                onEdit={() => onEditPanel(c.id)}
                onClear={() => { if (confirm('清空这一格？')) onPanel(c.id, null) }}
                onChange={(p) => onPanel(c.id, p)}
                colTools={edit && (
                  <>
                    <IconBtn label="左移" onClick={() => moveCol(i, -1)} disabled={i === 0}><ChevronLeft size={12} /></IconBtn>
                    <IconBtn label="右移" onClick={() => moveCol(i, 1)} disabled={i === row.cols.length - 1}><ChevronRight size={12} /></IconBtn>
                    <IconBtn label="删除这一栏" onClick={() => removeCol(i)}><X size={12} /></IconBtn>
                  </>
                )}
                width={`${Math.round((c.w / total) * 100)}%`} />
            </div>
            {i < row.cols.length - 1 && (
              <div onPointerDown={edit ? dragCol(i) : undefined} role={edit ? 'separator' : undefined} aria-orientation="vertical"
                aria-label={edit ? '拖动调整栏宽' : undefined}
                className={clsx('group flex w-3 shrink-0 justify-center', edit && 'cursor-col-resize')}>
                {edit && <div className="h-full w-0.5 rounded bg-line group-hover:bg-mine" />}
              </div>
            )}
          </div>
        ))}
      </div>
      {edit && !auto && (
        <div onPointerDown={dragH} role="separator" aria-orientation="horizontal" aria-label="拖动调整行高"
          className="group flex h-3 cursor-row-resize items-center justify-center">
          <div className="h-0.5 w-16 rounded bg-line group-hover:bg-mine" />
        </div>
      )}
    </div>
  )
}

function IconBtn({ children, label, onClick, disabled }: { children: ReactNode; label: string; onClick: () => void; disabled?: boolean }) {
  return (
    <button onClick={onClick} disabled={disabled} title={label} aria-label={label}
      className="inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 text-fg-3 hover:bg-surface-2 hover:text-fg disabled:opacity-30">
      {children}
    </button>
  )
}

// ======================================================================= one cell
function panelLink(p: Panel): string | null {
  switch (p.type) {
    case 'result': return p.server && p.path ? resultUrl(p.server, p.path) : null
    case 'compare': return `/results?tab=compare&${p.query ?? ''}`
    case 'curves': return `/results?tab=curves&${p.query ?? ''}`
    case 'server': return p.server ? `/servers/${p.server}` : null
    case 'runs': return '/runs'
    case 'file': return p.server && p.path ? `/api/fs/raw?${new URLSearchParams({ server: p.server, path: p.path })}` : null
    case 'upload': return p.upload ? uploadApi.rawUrl(p.upload) : null
    case 'web': return p.url ?? null
    default: return null
  }
}

function PanelFrame({ panel, edit, auto, onEdit, onClear, onChange, colTools, width }: {
  panel: Panel | null
  edit: boolean
  auto: boolean
  onEdit: () => void
  onClear: () => void
  onChange: (p: Panel) => void
  colTools: ReactNode
  width: string
}) {
  if (!panel) {
    return (
      <div className={clsx('flex h-full flex-col rounded-xl border border-dashed border-line', auto && 'min-h-40')}>
        {edit && <div className="flex items-center justify-end gap-0.5 px-2 pt-1.5 text-[11px] text-fg-3"><span className="mr-auto">{width}</span>{colTools}</div>}
        <div className="flex flex-1 items-center justify-center">
          {edit ? (
            <button onClick={onEdit} className="inline-flex items-center gap-1 rounded-lg border border-line bg-surface px-3 py-1.5 text-sm text-fg-2 hover:border-mine/50 hover:text-fg">
              <Plus size={14} /> 添加内容
            </button>
          ) : <span className="text-xs text-fg-3">空</span>}
        </div>
      </div>
    )
  }
  const meta = panelMeta(panel.type)
  const link = panelLink(panel)
  const external = panel.type === 'web' || panel.type === 'file' || panel.type === 'upload'
  return (
    <section className={clsx('flex h-full min-h-0 flex-col overflow-hidden rounded-xl border border-line bg-surface', auto && 'min-h-40')}>
      <header className="flex flex-wrap items-center gap-x-2 gap-y-0.5 border-b border-line px-3 py-1.5">
        <meta.icon size={13} className="shrink-0 text-fg-3" aria-hidden />
        <h3 className="min-w-20 flex-1 truncate text-[13px] font-semibold" title={panelTitle(panel)}>{panelTitle(panel)}</h3>
        {edit && <span className="text-[11px] text-fg-3">{width}</span>}
        {link && (external
          ? <a href={link} target="_blank" rel="noreferrer" className="text-fg-3 hover:text-fg" title="在新标签页打开"><ExternalLink size={13} /></a>
          : <Link to={link} className="text-fg-3 hover:text-fg" title="打开详情页"><ExternalLink size={13} /></Link>)}
        {edit && <>
          <IconBtn label="设置这一格" onClick={onEdit}><Pencil size={12} /></IconBtn>
          <IconBtn label="清空这一格" onClick={onClear}><Trash2 size={12} /></IconBtn>
          {colTools}
        </>}
      </header>
      <div className={clsx('min-h-0 flex-1', panel.type !== 'file' && panel.type !== 'upload' && panel.type !== 'web' && 'overflow-auto')}>
        <PanelBody panel={panel} onChange={onChange} />
      </div>
    </section>
  )
}

function PanelBody({ panel, onChange }: { panel: Panel; onChange: (p: Panel) => void }) {
  switch (panel.type) {
    case 'note': return panel.text?.trim()
      ? <div className="markdown px-4 py-3 text-sm" dangerouslySetInnerHTML={{ __html: renderMd(panel.text) }} />
      : <Empty>（空白文字）</Empty>
    case 'result': return <ResultPanel server={panel.server!} path={panel.path!} />
    case 'compare': case 'curves': return <ComparePanel panel={panel} onChange={onChange} />
    case 'runs': return <RunsPanel panel={panel} />
    case 'server': return <ServerPanel server={panel.server!} />
    case 'file': return <FileViewer src={{ kind: 'remote', server: panel.server!, path: panel.path! }} />
    case 'upload': return <FileViewer src={{ kind: 'upload', id: panel.upload!, name: panel.name ?? '' }} />
    case 'web': return <iframe title={panelTitle(panel)} src={panel.url} className="h-full w-full" sandbox="allow-scripts allow-same-origin allow-forms allow-popups" />
  }
}

function ResultPanel({ server, path }: { server: string; path: string }) {
  const q = useQuery({ queryKey: ['result', server, path], queryFn: () => resultsApi.detail(server, path), staleTime: 30_000 })
  if (q.isLoading) return <Empty>加载中…</Empty>
  if (q.isError) return <Empty>{(q.error as Error).message}</Empty>
  if (!q.data?.parsed) return <Empty>这个文件还没有解析结果</Empty>
  return <div className="p-3"><ParsedView parsed={q.data.parsed} headline={q.data.entry.summary?.headline} /></div>
}

/** The comparison components read their selection from these params instead of the page URL; changes are kept in the panel. */
function ComparePanel({ panel, onChange }: { panel: Panel; onChange: (p: Panel) => void }) {
  const params = useMemo(() => new URLSearchParams(panel.query ?? ''), [panel.query])
  const ctx = useMemo<[URLSearchParams, (p: URLSearchParams) => void]>(
    () => [params, (p) => onChange({ ...panel, query: p.toString() })], [params, panel, onChange])
  return (
    <ParamsCtx.Provider value={ctx}>
      <div className="p-3">{panel.type === 'compare' ? <ResultCompare embedded /> : <CurveCompare embedded />}</div>
    </ParamsCtx.Provider>
  )
}

function RunsPanel({ panel }: { panel: Panel }) {
  const runs = useRuns()
  const now = Date.now() / 1000
  const list = (runs.data?.runs ?? []).filter((r) => !r.companion_of
    && (!panel.server || r.server === panel.server)
    && (!panel.project || r.project === panel.project)
    && (panel.status === 'all' ? true : panel.status === 'failed' ? r.status === 'failed' : r.status === 'running' || r.status === 'stalled'))
    .sort((a, b) => (b.ended_at ?? b.mtime ?? now) - (a.ended_at ?? a.mtime ?? now))
    .slice(0, panel.limit || 20)
  if (runs.isLoading) return <Empty>加载中…</Empty>
  return <RunList runs={list} empty={panel.status === 'failed' ? '没有失败的任务' : panel.status === 'all' ? '没有任务' : '没有运行中的任务'} showServer={!panel.server} />
}

function ServerPanel({ server }: { server: string }) {
  const servers = useQuery({ queryKey: ['servers'], queryFn: api.servers, refetchInterval: 5000 })
  const meta = useQuery({ queryKey: ['meta'], queryFn: api.meta, staleTime: Infinity })
  const s = servers.data?.find((x) => x.name === server)
  if (servers.isLoading) return <Empty>加载中…</Empty>
  if (!s) return <Empty>没有服务器 {server}</Empty>
  return <div className="[&>*]:rounded-none [&>*]:border-0"><ServerCard s={s} warnPct={meta.data?.disk_warn_pct ?? 90} /></div>
}

// ======================================================================= add / edit a cell
function PanelEditor({ initial, onSave, onClose }: { initial: Panel | null; onSave: (p: Panel) => void; onClose: () => void }) {
  const [p, setP] = useState<Panel>(initial ?? { type: 'note', text: '' })
  const set = (patch: Partial<Panel>) => setP((x) => ({ ...x, ...patch }))
  const pickType = (t: PanelType) => setP((x) => (x.type === t ? x : { type: t, title: x.title, status: t === 'runs' ? 'live' : undefined, limit: t === 'runs' ? 20 : undefined }))
  const valid = (() => {
    switch (p.type) {
      case 'result': case 'file': return !!(p.server && p.path)
      case 'compare': case 'curves': return new URLSearchParams(p.query ?? '').getAll(p.type === 'compare' ? 's' : 'c').length > 0
      case 'server': return !!p.server
      case 'upload': return !!p.upload
      case 'web': return /^https?:\/\//.test(p.url ?? '')
      default: return true
    }
  })()
  useEffect(() => {
    const esc = (e: KeyboardEvent) => e.key === 'Escape' && onClose()
    window.addEventListener('keydown', esc)
    return () => window.removeEventListener('keydown', esc)
  }, [onClose])
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-6" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div role="dialog" aria-label="设置这一格" className="flex h-[80vh] w-full max-w-4xl flex-col overflow-hidden rounded-xl border border-line bg-surface shadow-2xl">
        <header className="flex items-center justify-between border-b border-line px-4 py-2.5">
          <h2 className="text-sm font-semibold">{initial ? '设置这一格' : '添加内容'}</h2>
          <button onClick={onClose} aria-label="关闭" className="text-fg-3 hover:text-fg"><X size={16} /></button>
        </header>
        <div className="flex min-h-0 flex-1">
          <nav className="w-48 shrink-0 space-y-0.5 overflow-auto border-r border-line p-2">
            {PANEL_TYPES.map((t) => (
              <button key={t.type} onClick={() => pickType(t.type)} aria-pressed={p.type === t.type}
                className={clsx('flex w-full items-start gap-2 rounded-lg px-2 py-1.5 text-left', p.type === t.type ? 'bg-mine/10 text-mine' : 'text-fg-2 hover:bg-surface-2')}>
                <t.icon size={14} className="mt-0.5 shrink-0" />
                <span className="min-w-0"><span className="block text-[13px] font-medium">{t.label}</span><span className="block text-[11px] leading-snug text-fg-3">{t.desc}</span></span>
              </button>
            ))}
          </nav>
          <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-3 p-4">
            <label className="flex items-center gap-2 text-xs text-fg-2">
              标题
              <input value={p.title ?? ''} onChange={(e) => set({ title: e.target.value || undefined })} placeholder={panelTitle({ ...p, title: undefined })}
                className="flex-1 rounded-md border border-line bg-surface px-2 py-1 text-sm" />
            </label>
            <div className="min-h-0 flex-1">
              <PanelForm p={p} set={set} />
            </div>
          </div>
        </div>
        <footer className="flex items-center justify-end gap-2 border-t border-line px-4 py-2.5">
          <Button onClick={onClose}>取消</Button>
          <button onClick={() => onSave(p)} disabled={!valid}
            className="rounded-lg bg-mine px-3 py-1.5 text-sm font-medium text-white disabled:opacity-40">{initial ? '保存' : '添加'}</button>
        </footer>
      </div>
    </div>
  )
}

const inputCls = 'rounded-md border border-line bg-surface px-2 py-1 text-sm'

function PanelForm({ p, set }: { p: Panel; set: (patch: Partial<Panel>) => void }) {
  switch (p.type) {
    case 'note':
      return (
        <div className="grid h-full grid-cols-2 gap-3">
          <textarea value={p.text ?? ''} onChange={(e) => set({ text: e.target.value })} autoFocus aria-label="Markdown 文本"
            placeholder={'支持 Markdown：\n## 结论\n- stage1 收敛\n| 任务 | 成功率 |\n|---|---|'}
            className="h-full resize-none rounded-lg border border-line bg-surface p-3 font-mono text-[13px]" />
          <div className="markdown h-full overflow-auto rounded-lg border border-line px-3 py-2 text-sm" dangerouslySetInnerHTML={{ __html: renderMd(p.text ?? '') }} />
        </div>
      )
    case 'result': return <ResultPick p={p} set={set} />
    case 'compare': return <ComparePick p={p} set={set} />
    case 'curves': return <CurvesPick p={p} set={set} />
    case 'runs': return <RunsForm p={p} set={set} />
    case 'server': return <ServerPick p={p} set={set} />
    case 'file':
      return (
        <div className="flex h-full flex-col gap-2">
          <div className="text-xs text-fg-3">{p.path ? <>已选：<span className="font-mono text-fg">{p.server} · {p.path}</span></> : '在服务器的工作目录里选一个文件（只读）：Markdown、Word(.docx)、PDF、视频、图片、表格、日志…'}</div>
          <div className="min-h-0 flex-1 overflow-hidden rounded-lg border border-line">
            <FileBrowser picked={p.server && p.path ? `${p.server}:${p.path}` : undefined} onPick={(server, path) => set({ server, path })} />
          </div>
        </div>
      )
    case 'upload': return <UploadPick p={p} set={set} />
    case 'web':
      return (
        <div className="space-y-2 text-xs text-fg-3">
          <input value={p.url ?? ''} onChange={(e) => set({ url: e.target.value.trim() })} placeholder="https://… 或 http://localhost:6006" autoFocus className={clsx(inputCls, 'w-full')} />
          <div>有些网站不允许被嵌入（会显示空白），这时可以点格子右上角在新标签页打开。</div>
        </div>
      )
  }
}

function Filter({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  return <input value={value} onChange={(e) => onChange(e.target.value)} placeholder="筛选" className={clsx(inputCls, 'w-full')} />
}

function ResultPick({ p, set }: { p: Panel; set: (patch: Partial<Panel>) => void }) {
  const list = useQuery({ queryKey: ['results'], queryFn: resultsApi.list })
  const [f, setF] = useState('')
  const entries = list.data?.results ?? []
  const shown = entries.filter((e) => !f || `${e.server} ${e.project} ${e.rel}`.toLowerCase().includes(f.toLowerCase())).slice(0, 300)
  return (
    <div className="flex h-full flex-col gap-2">
      <Filter value={f} onChange={setF} />
      <ul className="min-h-0 flex-1 overflow-auto rounded-lg border border-line">
        {list.isLoading && <Empty>加载中…</Empty>}
        {shown.map((e) => (
          <li key={`${e.server}:${e.path}`}>
            <button onClick={() => set({ server: e.server, path: e.path })} aria-pressed={p.server === e.server && p.path === e.path}
              className={clsx('w-full px-3 py-1.5 text-left hover:bg-surface-2/60', p.server === e.server && p.path === e.path && 'bg-mine/10')}>
              <div className="truncate text-[13px] font-medium">{labelForEntry(e, entries)}</div>
              <div className="truncate text-[11px] text-fg-3">{e.server} · {e.project} · {e.rel} · {fmtAgo(e.mtime)}</div>
            </button>
          </li>
        ))}
      </ul>
    </div>
  )
}

/** A multi-select over items whose ids go into the query as `slot:id`. */
function MultiPick({ p, set, param, items, extra }: {
  p: Panel
  set: (patch: Partial<Panel>) => void
  param: 's' | 'c'
  items: { id: string; label: string; sub: string }[]
  extra?: ReactNode
}) {
  const [f, setF] = useState('')
  const q = new URLSearchParams(p.query ?? '')
  const sel = q.getAll(param).map((v) => ({ slot: Number(v.slice(0, v.indexOf(':'))) || 0, id: v.slice(v.indexOf(':') + 1) }))
  const toggle = (id: string) => {
    const next = sel.some((s) => s.id === id) ? sel.filter((s) => s.id !== id) : sel.length >= MAX ? sel
      : [...sel, { id, slot: [...Array(MAX).keys()].find((i) => !sel.some((s) => s.slot === i)) ?? 0 }]
    q.delete(param)
    next.forEach((s) => q.append(param, `${s.slot}:${s.id}`))
    set({ query: q.toString() })
  }
  const shown = items.filter((it) => !f || `${it.label} ${it.sub}`.toLowerCase().includes(f.toLowerCase())).slice(0, 400)
  return (
    <div className="flex h-full flex-col gap-2">
      {extra}
      <div className="flex items-center gap-2"><Filter value={f} onChange={setF} /><span className="shrink-0 text-xs text-fg-3">已选 {sel.length} / {MAX}</span></div>
      <ul className="min-h-0 flex-1 overflow-auto rounded-lg border border-line">
        {shown.map((it) => {
          const on = sel.some((s) => s.id === it.id)
          return (
            <li key={it.id}>
              <label className={clsx('flex cursor-pointer items-start gap-2 px-3 py-1.5 hover:bg-surface-2/60', on && 'bg-mine/5')}>
                <input type="checkbox" checked={on} onChange={() => toggle(it.id)} className="mt-1" />
                <span className="min-w-0"><span className="block truncate text-[13px] font-medium">{it.label}</span><span className="block truncate text-[11px] text-fg-3">{it.sub}</span></span>
              </label>
            </li>
          )
        })}
      </ul>
    </div>
  )
}

function ComparePick({ p, set }: { p: Panel; set: (patch: Partial<Panel>) => void }) {
  const list = useQuery({ queryKey: ['results'], queryFn: resultsApi.list })
  const refs = useQuery({ queryKey: ['references'], queryFn: resultsApi.references })
  const views = useQuery({ queryKey: ['views'], queryFn: resultsApi.views })
  const entries = list.data?.results ?? []
  const items = [
    ...(refs.data?.references ?? []).map((r) => ({ id: refId(r.id), label: `参照值 · ${r.name}`, sub: r.source || '' })),
    ...entries.filter((e) => e.summary?.n_scalars || e.summary?.tables.length)
      .map((e) => ({ id: resId(e), label: labelForEntry(e, entries), sub: `${e.server} · ${e.project} · ${e.rel} · ${fmtAgo(e.mtime)}` })),
  ]
  const [link, setLink] = useState('')
  return (
    <MultiPick p={p} set={set} param="s" items={items} extra={
      <div className="flex flex-wrap items-center gap-2 text-xs text-fg-3">
        <select value="" onChange={(e) => {
          const v = views.data?.views.find((x) => x.id === e.target.value)
          if (v) set({ query: compareQuery(viewCompareUrl(v, entries, refs.data?.references ?? [])) })
        }} className={inputCls} aria-label="按视图生成">
          <option value="">按视图生成（最新结果 + 参照值）…</option>
          {views.data?.views.map((v) => <option key={v.id} value={v.id}>{v.name}（{v.count}）</option>)}
        </select>
        或粘贴结果页的对比链接
        <input value={link} onChange={(e) => { setLink(e.target.value); if (e.target.value.includes('s=')) set({ query: compareQuery(e.target.value) }) }}
          placeholder="http://localhost:5173/results?tab=compare&s=…" className={clsx(inputCls, 'min-w-60 flex-1')} />
      </div>
    } />
  )
}

function CurvesPick({ p, set }: { p: Panel; set: (patch: Partial<Panel>) => void }) {
  const runs = useRuns()
  const items = (runs.data?.runs ?? []).filter((r) => !r.companion_of).map((r) => ({
    id: `r:${r.server}:${r.path}`, label: `${r.stage ? r.stage + '/' : ''}${r.name}`, sub: `${r.server} · ${r.project} · ${fmtAgo(r.mtime)}`,
  }))
  return <MultiPick p={p} set={set} param="c" items={items} />
}

function RunsForm({ p, set }: { p: Panel; set: (patch: Partial<Panel>) => void }) {
  const servers = useQuery({ queryKey: ['servers'], queryFn: api.servers })
  return (
    <div className="flex flex-wrap items-center gap-3 text-xs text-fg-2">
      <label className="flex items-center gap-1.5">服务器
        <select value={p.server ?? ''} onChange={(e) => set({ server: e.target.value || undefined })} className={inputCls}>
          <option value="">全部</option>
          {servers.data?.filter((s) => s.enabled).map((s) => <option key={s.name} value={s.name}>{s.name}</option>)}
        </select>
      </label>
      <label className="flex items-center gap-1.5">显示
        <select value={p.status ?? 'live'} onChange={(e) => set({ status: e.target.value as Panel['status'] })} className={inputCls}>
          <option value="live">运行中 / 疑似卡住</option><option value="failed">失败的</option><option value="all">最近的全部任务</option>
        </select>
      </label>
      <label className="flex items-center gap-1.5">最多
        <input type="number" min={1} max={200} value={p.limit ?? 20} onChange={(e) => set({ limit: Number(e.target.value) || 20 })} className={clsx(inputCls, 'w-20')} /> 条
      </label>
    </div>
  )
}

function ServerPick({ p, set }: { p: Panel; set: (patch: Partial<Panel>) => void }) {
  const servers = useQuery({ queryKey: ['servers'], queryFn: api.servers })
  return (
    <div className="flex flex-wrap gap-2">
      {servers.data?.filter((s) => s.enabled).map((s) => (
        <button key={s.name} onClick={() => set({ server: s.name })} aria-pressed={p.server === s.name}
          className={clsx('rounded-lg border px-3 py-2 text-left text-sm', p.server === s.name ? 'border-mine bg-mine/10' : 'border-line hover:border-mine/50')}>
          <div className="font-medium">{s.name}</div><div className="text-[11px] text-fg-3">{s.label}</div>
        </button>
      ))}
    </div>
  )
}

function UploadPick({ p, set }: { p: Panel; set: (patch: Partial<Panel>) => void }) {
  const qc = useQueryClient()
  const list = useQuery({ queryKey: ['uploads'], queryFn: uploadApi.list })
  const [progress, setProgress] = useState<number | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const onFile = async (file: File | undefined) => {
    if (!file) return
    setErr(null)
    setProgress(0)
    try {
      const u = await uploadApi.upload(file, setProgress)
      set({ upload: u.id, name: u.name })
      qc.invalidateQueries({ queryKey: ['uploads'] })
    } catch (e) {
      setErr((e as Error).message)
    } finally {
      setProgress(null)
    }
  }
  const del = useMutation({
    mutationFn: (id: string) => uploadApi.remove(id),
    onSuccess: (_, id) => { qc.invalidateQueries({ queryKey: ['uploads'] }); if (p.upload === id) set({ upload: undefined, name: undefined }) },
  })
  return (
    <div className="flex h-full flex-col gap-3">
      <label onDragOver={(e) => e.preventDefault()} onDrop={(e) => { e.preventDefault(); onFile(e.dataTransfer.files[0]) }}
        className="flex cursor-pointer flex-col items-center gap-1 rounded-lg border border-dashed border-line px-4 py-6 text-sm text-fg-2 hover:border-mine/50">
        <UploadIcon size={18} className="text-fg-3" />
        {progress != null ? `上传中 ${Math.round(progress * 100)}%…` : '点击选择或拖进来：md、docx、pdf、mp4、图片、csv…'}
        <span className="text-[11px] text-fg-3">文件只保存在本机（~/.cache/expdash/uploads），不会传到服务器</span>
        <input type="file" className="hidden" onChange={(e) => onFile(e.target.files?.[0])} />
      </label>
      {err && <div className="text-xs text-critical-text">{err}</div>}
      <div className="text-xs text-fg-3">或者用之前上传过的：</div>
      <ul className="min-h-0 flex-1 overflow-auto rounded-lg border border-line">
        {!list.data?.length && <Empty>还没有上传过文件</Empty>}
        {list.data?.map((u) => (
          <li key={u.id} className={clsx('flex items-center gap-2 px-3 py-1.5 text-[13px] hover:bg-surface-2/60', p.upload === u.id && 'bg-mine/10')}>
            <button onClick={() => set({ upload: u.id, name: u.name })} className="flex min-w-0 flex-1 items-center gap-2 text-left">
              <FileIcon name={u.name} /><span className="truncate">{u.name}</span>
              <span className="tabular ml-auto shrink-0 text-[11px] text-fg-3">{fmtBytes(u.size)} · {fmtAgo(u.created)}</span>
            </button>
            <button onClick={() => { if (confirm(`从本机删除「${u.name}」？用到它的格子会显示文件不存在。`)) del.mutate(u.id) }}
              className="text-fg-3 hover:text-critical-text" aria-label={`删除 ${u.name}`}><Trash2 size={12} /></button>
          </li>
        ))}
      </ul>
    </div>
  )
}
