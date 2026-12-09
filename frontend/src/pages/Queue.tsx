import { useMemo, useState } from 'react'
import { Link } from 'react-router-dom'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import clsx from 'clsx'
import { ArrowDown, ArrowUp, Check, ChevronDown, ChevronRight, GripVertical, Pause, Play, Plus, Trash2, X } from 'lucide-react'
import { jobsApi, runUrl, type Job, type JobIn, type JobServer } from '../api'
import { PageHeader } from '../components/Layout'
import { Card, Empty, RunStatusBadge } from '../components/ui'
import { fmtAgo } from '../lib/format'

const inp = 'rounded-md border border-line bg-surface px-2 py-1 text-[13px] outline-none focus:border-mine/60'
const SOURCE: Record<Job['source'], string> = { web: '页面', agent: 'Agent', cli: '命令行' }
const STATUS: Record<Job['status'], [string, string]> = {
  pending: ['待批准', 'bg-warning/15 text-warning-text'],
  queued: ['排队中', 'bg-mine/10 text-mine'],
  launching: ['启动中', 'bg-mine/10 text-mine'],
  launched: ['已启动', 'bg-good/15 text-good-text'],
  failed: ['启动失败', 'bg-critical/15 text-critical-text'],
  cancelled: ['已取消', 'bg-surface-2 text-fg-3'],
  unknown: ['状态不明', 'bg-warning/15 text-warning-text'],
}

function Chip({ s }: { s: Job['status'] }) {
  const [label, cls] = STATUS[s]
  return <span className={clsx('rounded px-1.5 py-0.5 text-[11px] font-medium', cls)}>{label}</span>
}

export function Queue() {
  const qc = useQueryClient()
  const info = useQuery({ queryKey: ['jobs'], queryFn: jobsApi.list, refetchInterval: 5000 })
  const refresh = () => qc.invalidateQueries({ queryKey: ['jobs'] })
  const [err, setErr] = useState<string | null>(null)
  const act = useMutation({
    mutationFn: (f: () => Promise<unknown>) => f(),
    onSuccess: () => { setErr(null); refresh() },
    onError: (e) => setErr((e as Error).message),
  })
  const d = info.data
  const servers = Object.entries(d?.servers ?? {})
  const history = (d?.jobs ?? []).filter((j) => !['pending', 'queued'].includes(j.status)).sort((a, b) => (b.started_at ?? b.created) - (a.started_at ?? a.created))

  return (
    <div className="space-y-4 px-6 pb-8">
      <PageHeader title="排队" sub="GPU 空闲时自动启动你的任务：同一台服务器上严格按顺序，只在 workdirs 里启动，不会停止或终止任何进程。需要 expdash 一直开着" />
      {info.isError && <Empty>读取队列失败：{(info.error as Error).message}</Empty>}
      {d && !servers.length && (
        <Card title="还没有服务器开启排队启动">
          <p className="px-4 py-3 text-[13px] text-fg-2">在 <code>config.yaml</code> 里给允许启动任务的服务器加一行 <code>launch: true</code>，然后重启 expdash。</p>
        </Card>
      )}
      {err && <div className="rounded-lg bg-critical/10 px-3 py-2 text-[13px] text-critical-text">{err}</div>}
      {servers.length > 0 && <AddJob servers={d!.servers} onAdded={refresh} />}
      {servers.map(([name, s]) => (
        <ServerQueue key={name} name={name} s={s} idleSeconds={d!.idle_seconds}
          jobs={d!.jobs.filter((j) => j.server === name && (j.status === 'pending' || j.status === 'queued'))} act={act.mutate} />
      ))}
      {d && servers.length > 0 && (
        <Card title="已处理" actions={
          <label className="flex items-center gap-1.5 text-[12px] text-fg-2" title="Agent 或命令行（expdash-job）提交的任务默认要在这里点「批准」才进入队列">
            <input type="checkbox" checked={d.agent_auto} onChange={(e) => act.mutate(() => jobsApi.settings(e.target.checked))} />
            Agent / 命令行提交的任务不用批准，直接排队
          </label>}>
          {!history.length ? <Empty>还没有启动过任务</Empty> : (
            <ul className="divide-y divide-line">
              {history.map((j) => <HistoryRow key={j.id} j={j} onForget={() => act.mutate(() => jobsApi.forget(j.id))} />)}
            </ul>
          )}
        </Card>
      )}
    </div>
  )
}

function AddJob({ servers, onAdded }: { servers: Record<string, JobServer>; onAdded: () => void }) {
  const names = Object.keys(servers)
  const [open, setOpen] = useState(true)
  const [f, setF] = useState<JobIn>({ server: names[0], name: '', workdir: servers[names[0]]?.projects[0]?.root ?? servers[names[0]]?.workdirs[0] ?? '', command: '', gpus: 1 })
  const [log, setLog] = useState('')
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null)
  const s = servers[f.server]
  const set = (p: Partial<JobIn>) => setF((x) => ({ ...x, ...p }))
  const add = useMutation({
    mutationFn: () => jobsApi.add({ ...f, log: log.trim() || undefined }),
    onSuccess: (j) => { setMsg({ ok: true, text: `已加入 ${j.server} 的队列，第 ${j.position} 位。日志：${j.log}` }); set({ name: '', command: '' }); setLog(''); onAdded() },
    onError: (e) => setMsg({ ok: false, text: (e as Error).message }),
  })
  const submit = () => {
    const gpus = f.gpus ? `需要 ${f.gpus} 张空闲卡（持续空闲 2 分钟才算）` : '不占 GPU，轮到就启动'
    if (confirm(`在 ${f.server} 上排队这个任务？\n\n目录：${f.workdir}\n${gpus}\n命令：\n${f.command}\n\n轮到它、并且有足够空闲卡时会自动启动，用你的 SSH 账号运行。`)) add.mutate()
  }
  return (
    <Card title={<button onClick={() => setOpen(!open)} className="flex items-center gap-1">{open ? <ChevronDown size={15} /> : <ChevronRight size={15} />}<Plus size={15} /> 新的排队任务</button>}>
      {open && (
        <div className="grid gap-3 px-4 py-3 text-[13px] md:grid-cols-[auto_minmax(0,1fr)] md:items-center">
          <span className="text-fg-3">服务器</span>
          <div className="flex flex-wrap items-center gap-2">
            <select className={inp} value={f.server} aria-label="服务器"
              onChange={(e) => { const n = e.target.value; set({ server: n, workdir: servers[n].projects[0]?.root ?? servers[n].workdirs[0] ?? '' }) }}>
              {names.map((n) => <option key={n} value={n}>{servers[n].label || n}</option>)}
            </select>
            {s?.projects.length > 0 && (
              <select className={inp} value="" aria-label="从项目填工作目录" onChange={(e) => e.target.value && set({ workdir: e.target.value })}>
                <option value="">从项目填目录…</option>
                {s.projects.map((p) => <option key={p.root} value={p.root}>{p.name}</option>)}
              </select>
            )}
            <span className="text-[12px] text-fg-3">{s?.gpus.length ?? 0} 张卡，现在可用 {s?.idle.length ?? 0} 张</span>
          </div>
          <span className="text-fg-3">工作目录</span>
          <input className={clsx(inp, 'font-mono')} value={f.workdir} onChange={(e) => set({ workdir: e.target.value })} aria-label="工作目录"
            placeholder={s?.workdirs[0]} title={`必须在 workdirs 里：${s?.workdirs.join('、')}`} />
          <span className="text-fg-3">任务名</span>
          <div className="flex flex-wrap items-center gap-3">
            <input className={clsx(inp, 'w-64 font-mono')} value={f.name} onChange={(e) => set({ name: e.target.value })} placeholder="train_lr3e-4" aria-label="任务名" />
            <label className="flex items-center gap-1.5 text-fg-3">需要 GPU
              <input type="number" min={0} max={s?.gpus.length || 16} className={clsx(inp, 'w-16')} value={f.gpus} aria-label="需要几张 GPU"
                onChange={(e) => set({ gpus: Math.max(0, Number(e.target.value) || 0) })} /> 张
            </label>
          </div>
          <span className="self-start pt-1 text-fg-3">命令</span>
          <div>
            <textarea className={clsx(inp, 'h-24 w-full font-mono')} value={f.command} onChange={(e) => set({ command: e.target.value })} aria-label="命令"
              placeholder={'source .venv/bin/activate\npython train.py --config configs/a.yaml'} />
            <p className="mt-1 text-[11px] text-fg-3">用 <code>bash -lc</code> 在工作目录里运行，自动设置 <code>CUDA_VISIBLE_DEVICES</code>；需要的环境（conda / venv）请在命令里激活。输出追加到日志，任务会出现在「任务」页。</p>
          </div>
          <span className="text-fg-3">日志</span>
          <input className={clsx(inp, 'font-mono')} value={log} onChange={(e) => setLog(e.target.value)} aria-label="日志路径"
            placeholder={`默认：项目的日志目录/${f.name || '<任务名>'}.log`} />
          <span />
          <div className="flex items-center gap-3">
            <button onClick={submit} disabled={!f.name || !f.command.trim() || !f.workdir || add.isPending}
              className="rounded-md bg-mine px-3 py-1.5 text-[13px] font-medium text-white disabled:opacity-40">加入队列</button>
            {msg && <span className={clsx('text-[12px]', msg.ok ? 'text-good-text' : 'text-critical-text')}>{msg.text}</span>}
          </div>
        </div>
      )}
    </Card>
  )
}

function GpuStrip({ s, idleSeconds }: { s: JobServer; idleSeconds: number }) {
  if (!s.online) return <span className="text-[12px] text-fg-3">离线</span>
  return (
    <div className="flex flex-wrap gap-1" aria-label="GPU 空闲情况">
      {s.gpus.map((g) => {
        const ready = g.idle_for >= idleSeconds && !g.reserved
        const t = g.reserved ? '刚分配给排队任务' : ready ? `空闲 ${Math.round(g.idle_for / 60)} 分钟` : g.idle_for > 0 ? `刚空出来 ${g.idle_for} 秒` : '在用'
        return (
          <span key={g.index} title={`GPU ${g.index}：${t}`}
            className={clsx('rounded px-1.5 py-0.5 font-mono text-[11px]', ready ? 'bg-good/15 text-good-text' : g.idle_for > 0 || g.reserved ? 'bg-warning/15 text-warning-text' : 'bg-surface-2 text-fg-3')}>
            {g.index}
          </span>
        )
      })}
    </div>
  )
}

function ServerQueue({ name, s, jobs, idleSeconds, act }: { name: string; s: JobServer; jobs: Job[]; idleSeconds: number; act: (f: () => Promise<unknown>) => void }) {
  const [drag, setDrag] = useState<string | null>(null)
  const ids = useMemo(() => jobs.map((j) => j.id), [jobs])
  const move = (from: string, toIndex: number) => {
    const next = ids.filter((x) => x !== from)
    next.splice(Math.max(0, Math.min(toIndex, next.length)), 0, from)
    if (next.join() !== ids.join()) act(() => jobsApi.reorder(name, next))
  }
  return (
    <Card title={<span className="flex flex-wrap items-center gap-2">{s.label || name}<span className="text-[12px] font-normal text-fg-3">{jobs.length ? `${jobs.length} 个在等` : '队列为空'}</span>
      {s.agent && <span title={s.agent.state === 'up' ? `服务器上的 Claude 可以排队\nsocket：${s.agent.socket}\nskill：${s.agent.skills.join('、')}` : s.agent.error ?? ''}
        className={clsx('rounded px-1.5 py-0.5 text-[11px] font-normal', s.agent.state === 'up' ? 'bg-good/15 text-good-text' : s.agent.state === 'down' ? 'bg-critical/15 text-critical-text' : 'bg-surface-2 text-fg-3')}>
        Agent 通道：{s.agent.state === 'up' ? '已连接' : s.agent.state === 'down' ? `断开${s.agent.error ? '（' + s.agent.error.slice(0, 40) + '）' : ''}` : '连接中'}</span>}</span>}
      actions={
        <div className="flex items-center gap-3">
          <GpuStrip s={s} idleSeconds={idleSeconds} />
          <button onClick={() => act(() => jobsApi.pause(name, !s.paused))}
            className={clsx('flex items-center gap-1 rounded-md border px-2 py-0.5 text-[12px]', s.paused ? 'border-warning/50 text-warning-text' : 'border-line text-fg-2 hover:text-fg')}>
            {s.paused ? <><Play size={12} /> 继续</> : <><Pause size={12} /> 暂停</>}
          </button>
        </div>}>
      {!jobs.length ? <Empty>没有排队的任务</Empty> : (
        <ol className="divide-y divide-line">
          {jobs.map((j, i) => (
            <li key={j.id} draggable onDragStart={() => setDrag(j.id)} onDragEnd={() => setDrag(null)}
              onDragOver={(e) => e.preventDefault()} onDrop={() => { if (drag) move(drag, i); setDrag(null) }}
              className={clsx('flex items-start gap-2 px-3 py-2 text-[13px]', drag === j.id && 'opacity-40')}>
              <GripVertical size={14} className="mt-0.5 shrink-0 cursor-grab text-fg-3" aria-hidden />
              <span className="w-5 shrink-0 pt-px text-right font-mono text-[12px] text-fg-3">{i + 1}</span>
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-medium">{j.name}</span><Chip s={j.status} />
                  <span className="text-[12px] text-fg-3">{j.gpus ? `${j.gpus} 张卡` : '不占 GPU'} · {SOURCE[j.source]}提交 · {fmtAgo(j.created)}</span>
                </div>
                <Cmd j={j} />
                {j.status === 'pending'
                  ? <div className="text-[12px] text-warning-text">由{SOURCE[j.source]}提交，批准后才会进入队列</div>
                  : j.waiting && <div className="text-[12px] text-fg-3">{j.waiting}</div>}
              </div>
              <div className="flex shrink-0 items-center gap-1">
                {j.status === 'pending' && (
                  <button onClick={() => { if (confirm(`批准 ${j.name}？\n\n目录：${j.workdir}\n命令：\n${j.command}`)) act(() => jobsApi.approve(j.id)) }}
                    className="flex items-center gap-1 rounded-md bg-mine px-2 py-0.5 text-[12px] text-white"><Check size={12} /> 批准</button>
                )}
                <button disabled={i === 0} onClick={() => move(j.id, i - 1)} className="p-1 text-fg-3 hover:text-fg disabled:opacity-30" aria-label={`上移 ${j.name}`}><ArrowUp size={13} /></button>
                <button disabled={i === jobs.length - 1} onClick={() => move(j.id, i + 1)} className="p-1 text-fg-3 hover:text-fg disabled:opacity-30" aria-label={`下移 ${j.name}`}><ArrowDown size={13} /></button>
                <button onClick={() => { if (confirm(`取消排队任务 ${j.name}？`)) act(() => jobsApi.cancel(j.id)) }}
                  className="p-1 text-fg-3 hover:text-critical-text" aria-label={`取消 ${j.name}`}><X size={14} /></button>
              </div>
            </li>
          ))}
        </ol>
      )}
    </Card>
  )
}

function Cmd({ j }: { j: Job }) {
  const [open, setOpen] = useState(false)
  const lines = j.command.split('\n')
  return (
    <div className="mt-0.5 font-mono text-[12px] text-fg-2">
      <span className="text-fg-3">{j.workdir} $ </span>
      {open || lines.length === 1 ? <span className="whitespace-pre-wrap break-all">{j.command}</span>
        : <button onClick={() => setOpen(true)} className="hover:underline">{lines[0]} …（共 {lines.length} 行）</button>}
    </div>
  )
}

function HistoryRow({ j, onForget }: { j: Job; onForget: () => void }) {
  return (
    <li className="group flex items-start gap-2 px-4 py-2 text-[13px]">
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-medium">{j.name}</span>
          <span className="text-[12px] text-fg-3">{j.server}</span>
          <Chip s={j.status} />
          {j.run && <Link to={runUrl({ server: j.server, path: j.run.path })} className="flex items-center gap-1 hover:underline"><RunStatusBadge status={j.run.status} /></Link>}
          <span className="text-[12px] text-fg-3">
            {j.started_at ? `${fmtAgo(j.started_at)}启动` : ''}{j.gpu_ids?.length ? ` · GPU ${j.gpu_ids.join(',')}` : ''}{j.pid ? ` · PID ${j.pid}` : ''}
          </span>
        </div>
        <Cmd j={j} />
        <div className="font-mono text-[11px] text-fg-3">日志：{j.log_abs ?? j.log}</div>
        {j.error && <div className="text-[12px] text-critical-text">{j.error}</div>}
        {j.output_tail && <pre className="mt-1 max-h-32 overflow-auto rounded bg-surface-2 p-2 text-[11px]">{j.output_tail}</pre>}
      </div>
      <button onClick={() => { if (confirm(`从列表里删掉 ${j.name} 这条记录？只删本机记录，不影响服务器上的任务和日志。`)) onForget() }}
        className="p-1 text-fg-3 opacity-0 hover:text-fg group-hover:opacity-100" aria-label={`删除记录 ${j.name}`}><Trash2 size={13} /></button>
    </li>
  )
}
