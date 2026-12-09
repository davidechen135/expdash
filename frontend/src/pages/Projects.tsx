import { useState } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import clsx from 'clsx'
import { ArrowLeft, FileText, FolderSearch, Plus, Trash2 } from 'lucide-react'
import { expApi, m3Api, modelUrl, resultUrl, runsApi, runUrl, type DiscoverCandidate, type Project, type RunStatus } from '../api'
import { PageHeader } from '../components/Layout'
import { ResultView } from '../components/ResultView'
import { Notes } from '../components/Notes'
import { Button, Card, Empty, Kpi, RUN_STATUS, RunStatusBadge, Segmented } from '../components/ui'
import { fmtAgo, fmtBytes, fmtTime } from '../lib/format'

const STATUSES: RunStatus[] = ['running', 'stalled', 'failed', 'completed', 'ended']
const BAR: Record<RunStatus, string> = {
  running: 'bg-mine', stalled: 'bg-warning', failed: 'bg-critical', completed: 'bg-good', ended: 'bg-fg-3/60',
}

export function Projects() {
  const q = useQuery({ queryKey: ['projects'], queryFn: m3Api.projects, refetchInterval: 30_000 })
  const projects = q.data ?? []
  return (
    <div className="pb-10">
      <PageHeader title="项目" sub="config.yaml 里的项目和在页面上添加的项目：任务统计、阶段 × 状态、目录占用、模型、结果文件和时间线" />
      <div className="space-y-6 px-6">
        <Discover />
        {q.isLoading && <Empty>加载中…</Empty>}
        {projects.map((p) => <ProjectCard key={p.server + p.name} p={p} />)}
      </div>
    </div>
  )
}

function RemoveProject({ p }: { p: Project }) {
  const qc = useQueryClient()
  const rm = useMutation({ mutationFn: () => expApi.removeProject(p.doc_id!), onSuccess: () => qc.invalidateQueries({ queryKey: ['projects'] }) })
  return (
    <span className="flex items-center gap-2 text-xs">
      <span className="rounded bg-surface-2 px-1.5 text-fg-2">页面添加</span>
      <button onClick={() => confirm(`不再扫描「${p.name}」？只是从平台里移除，服务器上的文件不会动。`) && rm.mutate()}
        className="inline-flex items-center gap-1 text-fg-3 hover:text-critical-text"><Trash2 size={12} /> 移除</button>
    </span>
  )
}

/** Look for experiment-looking folders (logs/, checkpoints/, results/ …) under each server's work dirs that no project covers yet. */
function Discover() {
  const [run, setRun] = useState(false)
  const q = useQuery({ queryKey: ['discover'], queryFn: expApi.discover, enabled: run, staleTime: 60_000 })
  const total = q.data?.reduce((n, s) => n + s.candidates.length, 0) ?? 0
  return (
    <Card bodyClass="p-0"
      title={<span className="flex items-center gap-1.5"><FolderSearch size={14} className="text-fg-3" /> 发现新的实验目录</span>}
      actions={<Button onClick={() => (run ? q.refetch() : setRun(true))} disabled={q.isFetching}>{q.isFetching ? '扫描中…' : run ? '重新扫描' : '扫描'}</Button>}>
      {!run ? (
        <p className="px-4 py-3 text-xs text-fg-2">在各服务器的工作目录（config.yaml 的 workdirs）下面找含有 logs / checkpoints / results / wandb 等子目录、但还不属于任何项目的文件夹，一键加成项目。只读扫描，不会在服务器上写任何东西。</p>
      ) : q.isError ? <Empty>{(q.error as Error).message}</Empty> : !q.data ? <Empty>扫描中…</Empty> : !total && !q.data.some((s) => s.error) ? (
        <Empty>没有发现新目录，工作目录下的实验都已经是项目了</Empty>
      ) : (
        <ul className="divide-y divide-line">
          {q.data.map((s) => (
            <li key={s.server}>
              {s.error && <div className="px-4 py-2 text-xs text-critical-text">{s.server}：{s.error}</div>}
              {s.candidates.map((c) => <Candidate key={c.root} server={s.server} c={c} />)}
            </li>
          ))}
        </ul>
      )}
    </Card>
  )
}

function Candidate({ server, c }: { server: string; c: DiscoverCandidate }) {
  const qc = useQueryClient()
  const [open, setOpen] = useState(false)
  const [name, setName] = useState(c.name)
  const [logs, setLogs] = useState(c.log_dirs.join(', '))
  const [results, setResults] = useState(c.result_dirs.join(', '))
  const [ckpts, setCkpts] = useState(c.checkpoint_dirs.join(', '))
  const split = (s: string) => s.split(',').map((x) => x.trim()).filter(Boolean)
  const add = useMutation({
    mutationFn: () => expApi.addProject({ server, name: name.trim(), root: c.root, log_dirs: split(logs), result_dirs: split(results), checkpoint_dirs: split(ckpts) }),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ['projects'] }); qc.invalidateQueries({ queryKey: ['discover'] }) },
  })
  const inp = 'rounded-md border border-line bg-surface px-2 py-1 font-mono text-xs'
  return (
    <div className="px-4 py-2.5">
      <div className="flex items-center gap-3">
        <div className="min-w-0 flex-1">
          <div className="text-[13px] font-medium">{c.name}<span className="ml-2 text-xs font-normal text-fg-3">{server}</span></div>
          <div className="truncate font-mono text-[11px] text-fg-3" title={c.root}>{c.root}</div>
        </div>
        <div className="flex shrink-0 flex-wrap gap-1">{c.markers.map((m) => <span key={m} className="rounded bg-surface-2 px-1.5 py-0.5 font-mono text-[11px] text-fg-2">{m}/</span>)}</div>
        <span className="w-20 shrink-0 text-right text-[11px] text-fg-3">{fmtAgo(c.mtime)}</span>
        {add.isSuccess ? <span className="text-xs text-good-text">已添加</span> : <Button onClick={() => setOpen(!open)} active={open}><Plus size={13} /> 加为项目</Button>}
      </div>
      {open && !add.isSuccess && (
        <div className="mt-2 grid gap-2 rounded-lg border border-line bg-surface-2/40 p-3 text-xs md:grid-cols-2">
          <label className="flex flex-col gap-1 text-fg-2">项目名<input value={name} onChange={(e) => setName(e.target.value)} className={inp} /></label>
          <label className="flex flex-col gap-1 text-fg-2">日志目录（逗号分隔，相对项目目录）<input value={logs} onChange={(e) => setLogs(e.target.value)} className={inp} /></label>
          <label className="flex flex-col gap-1 text-fg-2">结果目录<input value={results} onChange={(e) => setResults(e.target.value)} className={inp} /></label>
          <label className="flex flex-col gap-1 text-fg-2">checkpoint 目录<input value={ckpts} onChange={(e) => setCkpts(e.target.value)} className={inp} /></label>
          <div className="flex items-center gap-2 md:col-span-2">
            <Button onClick={() => add.mutate()} disabled={!name.trim() || add.isPending}>添加</Button>
            <span className="text-fg-3">保存在本机，不改 config.yaml，也不动服务器</span>
            {add.isError && <span className="text-critical-text">{(add.error as Error).message}</span>}
          </div>
        </div>
      )}
    </div>
  )
}

function ProjectCard({ p }: { p: Project }) {
  const live = p.status_counts.running + p.status_counts.stalled
  const stages = Object.entries(p.stages).sort((a, b) => a[0].localeCompare(b[0]))
  return (
    <section className="space-y-3">
      <div className="flex flex-wrap items-baseline gap-x-3">
        <h2 className="text-lg font-semibold">{p.name}</h2>
        <Link to={`/servers/${p.server}`} className="text-sm text-fg-2 hover:underline">{p.server}</Link>
        <span className="font-mono text-xs text-fg-3">{p.root}</span>
        {p.missing && <span className="text-xs text-warning-text">目录不存在</span>}
        {p.doc_id && <RemoveProject p={p} />}
      </div>
      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        <Kpi label="任务" value={p.run_count} sub={<Link className="hover:underline" to={`/runs?project=${encodeURIComponent(p.name)}`}>查看全部 →</Link>} />
        <Kpi label="运行中" value={live} sub={p.status_counts.stalled ? `${p.status_counts.stalled} 个疑似卡住` : undefined} tone={p.status_counts.stalled ? 'warn' : undefined} />
        <Kpi label="失败" value={p.status_counts.failed} tone={p.status_counts.failed ? 'crit' : undefined} />
        <Kpi label="最近活动" value={p.last_activity ? fmtAgo(p.last_activity) : '—'} sub={p.disk?.total ? `目录共 ${fmtBytes(p.disk.total)}` : undefined} />
      </div>
      <div className="grid gap-4 xl:grid-cols-2">
        <Card title="阶段 × 状态" bodyClass="p-0">
          {!stages.length ? <Empty>没有任务</Empty> : (
            <table className="w-full text-[13px]">
              <thead className="text-xs text-fg-3">
                <tr className="border-b border-line">
                  <th className="w-full px-4 py-1.5 text-left font-medium">阶段</th>
                  {STATUSES.map((s) => <th key={s} className="w-px whitespace-nowrap px-3 py-1.5 text-right font-medium">{RUN_STATUS[s].label}</th>)}
                </tr>
              </thead>
              <tbody>
                {stages.map(([stage, c]) => (
                  <tr key={stage} className="border-b border-line last:border-0">
                    <td className="max-w-0 px-4 py-1.5">
                      <Link to={`/runs?project=${encodeURIComponent(p.name)}&q=${encodeURIComponent(stage)}`} className="block truncate hover:underline" title={stage}>{stage}</Link>
                    </td>
                    {STATUSES.map((s) => (
                      <td key={s} className={clsx('tabular px-3 py-1.5 text-right', !c[s] && 'text-fg-3')}>
                        {c[s] ? <Link to={`/runs?project=${encodeURIComponent(p.name)}&status=${s}&q=${encodeURIComponent(stage)}`} className="hover:underline">{c[s]}</Link> : '·'}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </Card>
        <DiskCard p={p} />
      </div>
      <Timeline p={p} />
      <div className="grid gap-4 xl:grid-cols-2">
        <Card title={`模型（${p.models.length}）`} bodyClass="p-0">
          {!p.models.length ? <Empty>没有模型目录</Empty> : (
            <ul>
              {p.models.slice(0, 12).map((m) => (
                <li key={m.path} className="flex items-center gap-3 border-b border-line px-4 py-2 text-[13px] last:border-0">
                  <Link to={modelUrl(m)} className="min-w-0 flex-1 truncate font-medium hover:underline" title={m.path}>{m.name}</Link>
                  {m.status && <RunStatusBadge status={m.status} />}
                  <span className="tabular shrink-0 text-xs text-fg-3">
                    {m.checkpoints.length ? `${m.checkpoints.length} 个检查点 · ` : ''}{m.evals.length ? `${m.evals.length} 次评测 · ` : ''}{fmtAgo(m.mtime)}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </Card>
        <Card title={`结果文件（${p.results.length}）`} bodyClass="p-0"
          actions={!!p.results.length && <Link to="/results" className="text-xs text-mine hover:underline">在结果页对比 →</Link>}>
          {!p.results.length ? <Empty>没有扫描到结果文件</Empty> : (
            <ul className="max-h-80 overflow-auto">
              {p.results.map((f) => (
                <li key={f.path} className="flex items-center gap-2 border-b border-line px-4 py-1.5 text-[13px] last:border-0">
                  <FileText size={13} className="shrink-0 text-fg-3" />
                  <Link to={resultUrl(p.server, f.path)} className="min-w-0 flex-1 truncate font-mono text-xs hover:underline" title={f.path}>{f.rel}</Link>
                  <span className="tabular shrink-0 text-xs text-fg-3">{fmtBytes(f.size)} · {fmtAgo(f.mtime)}</span>
                </li>
              ))}
            </ul>
          )}
        </Card>
      </div>
      <Card title="项目笔记" bodyClass="p-0">
        <Notes target={{ kind: 'project', server: p.server, key: p.name, label: p.name }} />
      </Card>
    </section>
  )
}

function DiskCard({ p }: { p: Project }) {
  const d = p.disk
  const max = Math.max(1, ...(d?.dirs ?? []).map((x) => x.bytes))
  return (
    <Card title="目录占用" actions={p.disk_at && <span className="text-[11px] text-fg-3">{fmtAgo(p.disk_at)}统计 · 低优先级 du</span>} bodyClass="p-0">
      {!d ? <Empty>正在统计…（大目录可能需要几分钟）</Empty> : (
        <ul className="py-1">
          {[...d.dirs].sort((a, b) => b.bytes - a.bytes).slice(0, 10).map((x) => (
            <li key={x.name} className="grid grid-cols-[minmax(6rem,10rem)_1fr_4.5rem] items-center gap-3 px-4 py-1 text-[13px]">
              <span className="truncate font-mono text-xs" title={x.name}>{x.name}/</span>
              <span className="h-2 rounded-full bg-surface-2">
                <span className="block h-2 rounded-full bg-mine" style={{ width: `${Math.max(1, (x.bytes / max) * 100)}%` }} />
              </span>
              <span className="tabular text-right text-xs">{fmtBytes(x.bytes)}</span>
            </li>
          ))}
          {d.dirs.length > 10 && <li className="px-4 py-1 text-xs text-fg-3">另有 {d.dirs.length - 10} 个子目录</li>}
        </ul>
      )}
    </Card>
  )
}

const RANGES = { '1d': 86400, '7d': 7 * 86400, '30d': 30 * 86400 } as const

export type TimelineItem = Project['timeline'][number] & { server?: string }

export function Timeline({ p, showServer }: { p: { server: string; timeline: TimelineItem[] }; showServer?: boolean }) {
  const [range, setRange] = useState<keyof typeof RANGES>('7d')
  const now = Date.now() / 1000
  const t0 = now - RANGES[range]
  const items = p.timeline.filter((t) => (t.end ?? now) >= t0).slice(-40)
  const x = (t: number) => `${Math.max(0, Math.min(100, ((t - t0) / (now - t0)) * 100))}%`
  const ticks = Array.from({ length: 5 }, (_, i) => t0 + ((now - t0) * i) / 4)
  return (
    <Card
      title="时间线"
      actions={<Segmented value={range} onChange={setRange} options={[{ value: '1d', label: '1 天' }, { value: '7d', label: '7 天' }, { value: '30d', label: '30 天' }]} />}
      bodyClass="p-0"
    >
      {!items.length ? <Empty>这段时间没有任务</Empty> : (
        <div className="px-4 py-3">
          <div className="mb-2 flex flex-wrap gap-3 text-[11px] text-fg-2">
            {STATUSES.map((s) => <span key={s} className="flex items-center gap-1"><span className={clsx('h-2 w-3 rounded-sm', BAR[s])} />{RUN_STATUS[s].label}</span>)}
            <span className="flex items-center gap-1"><span className="h-2 w-2 rounded-full border border-fg-3" />开始时间未知（只知道结束时间）</span>
          </div>
          <div className="space-y-px">
            {items.map((t) => {
              const end = t.end ?? now
              return (
                <Link key={`${t.server ?? p.server}:${t.path}`} to={runUrl({ server: t.server ?? p.server, path: t.path })}
                  className="group grid grid-cols-[minmax(8rem,16rem)_1fr] items-center gap-3 rounded py-0.5 hover:bg-surface-2/60"
                  title={`${t.stage ? t.stage + '/' : ''}${t.name}\n${t.start ? fmtTime(t.start) : '开始未知'} → ${t.end ? fmtTime(t.end) : '进行中'}`}>
                  <span className="truncate font-mono text-[11px]">{showServer && <span className="text-fg-3">{t.server} · </span>}{t.stage && <span className="text-fg-3">{t.stage}/</span>}{t.name}</span>
                  <span className="relative h-3">
                    {t.start ? (
                      <span className={clsx('absolute top-0.5 h-2 min-w-1 rounded-full', BAR[t.status])}
                        style={{ left: x(t.start), width: `calc(${x(end)} - ${x(t.start)})` }} />
                    ) : (
                      <span className={clsx('absolute top-0.5 h-2 w-2 -translate-x-1 rounded-full border-2 border-current', {
                        'text-mine': t.status === 'running', 'text-warning': t.status === 'stalled', 'text-critical': t.status === 'failed',
                        'text-good': t.status === 'completed', 'text-fg-3': t.status === 'ended' })} style={{ left: x(end) }} />
                    )}
                  </span>
                </Link>
              )
            })}
          </div>
          <div className="mt-1 grid grid-cols-[minmax(8rem,16rem)_1fr] gap-3 text-[11px] text-fg-3">
            <span />
            <span className="flex justify-between">{ticks.map((t) => <span key={t} className="tabular">{fmtTime(t)}</span>)}</span>
          </div>
        </div>
      )}
    </Card>
  )
}

/** Read-only view of a single result file (only files the scanner has seen are allowed by the backend). */
export function FileView() {
  const [params] = useSearchParams()
  const server = params.get('server') ?? ''
  const path = params.get('path') ?? ''
  const q = useQuery({ queryKey: ['file', server, path], queryFn: () => runsApi.log(server, path, 0, 1024 * 1024) })
  return (
    <div className="pb-10">
      <div className="px-6 pt-5"><Link to="/projects" className="inline-flex items-center gap-1 text-xs text-fg-3 hover:text-fg"><ArrowLeft size={13} /> 项目</Link></div>
      <PageHeader title={path.split('/').pop() ?? ''} sub={<span className="font-mono text-xs">{server} · {path}</span>} />
      <div className="px-6">
        <Card bodyClass="p-0">
          {q.isError ? <Empty>{String((q.error as Error).message)}</Empty> : q.isLoading ? <Empty>加载中…</Empty> : (
            <>
              {q.data!.end < q.data!.size && <div className="px-4 pt-2 text-[11px] text-fg-3">只显示前 {fmtBytes(q.data!.end)}（共 {fmtBytes(q.data!.size)}）</div>}
              <ResultView path={path} text={q.data!.text} />
            </>
          )}
        </Card>
      </div>
    </div>
  )
}
