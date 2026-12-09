import { useState } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { useQuery } from '@tanstack/react-query'
import clsx from 'clsx'
import { AlertTriangle, ArrowLeft, Box, Check, Copy } from 'lucide-react'
import { compareUrl, m3Api, modelUrl, runsApi, runUrl, type Run } from '../api'
import { LogViewer } from '../components/LogViewer'
import { MediaGallery } from '../components/MediaGallery'
import { MetricCharts } from '../components/MetricCharts'
import { Notes, useNoteCount } from '../components/Notes'
import { ResultView, SuccessBars } from '../components/ResultView'
import { PageHeader } from '../components/Layout'
import { AddToExperiment } from '../components/AddToExperiment'
import { Card, Empty, RunStatusBadge } from '../components/ui'
import { fmtAgo, fmtBytes, fmtDuration, fmtMiB, fmtTime } from '../lib/format'
import { runDuration } from './Runs'

export function RunDetail() {
  const [params, setParams] = useSearchParams()
  const server = params.get('server') ?? ''
  const path = params.get('path') ?? ''
  const tab = params.get('tab') ?? 'log'
  const q = useQuery({
    queryKey: ['run', server, path],
    queryFn: () => runsApi.detail(server, path),
    refetchInterval: 5000,
    enabled: !!server && !!path,
  })
  const live0 = q.data?.status === 'running' || q.data?.status === 'stalled'
  const mq = useQuery({
    queryKey: ['run-metrics', server, path],
    queryFn: () => m3Api.runMetrics(server, path),
    refetchInterval: live0 ? 15_000 : false,
    enabled: !!q.data,
  })
  const noteCount = useNoteCount('run', server, path)
  const setTab = (t: string) => {
    const next = new URLSearchParams(params)
    next.set('tab', t)
    setParams(next, { replace: true })
  }

  const back = (
    <Link to="/runs" className="inline-flex items-center gap-1 text-xs text-fg-3 hover:text-fg">
      <ArrowLeft size={13} /> 任务列表
    </Link>
  )
  if (q.isError)
    return (
      <div className="px-6 pt-6">
        {back}
        <Empty>{String((q.error as Error).message)}</Empty>
      </div>
    )
  const r = q.data
  if (!r) return <div className="px-6 pt-6">{back}<Empty>加载中…</Empty></div>

  const live = r.status === 'running' || r.status === 'stalled'
  const m = mq.data
  const tabs = [
    ...(r.kind === 'tensorboard' || m?.series.length ? [{ id: 'curves', label: `曲线${m?.series.length ? `（${m.series.length}）` : ''}` }] : []),
    ...(r.kind === 'log' ? [{ id: 'log', label: '日志' }] : []),
    ...(m?.success ? [{ id: 'eval', label: `评测（${Object.keys(m.success).length} 个任务）` }] : []),
    ...(r.results.length ? [{ id: 'results', label: `结果文件（${r.results.length}）` }] : []),
    ...(r.companion_runs?.length ? [{ id: 'aux', label: `附属日志（${r.companion_runs.length}）` }] : []),
    { id: 'media', label: '视频 / 图片' },
    { id: 'info', label: '进程与命令' },
    { id: 'notes', label: noteCount ? `笔记（${noteCount}）` : '笔记' },
  ]
  const active = tabs.some((t) => t.id === tab) ? tab : tabs[0].id

  return (
    <div className="pb-10">
      <div className="px-6 pt-5">{back}</div>
      <PageHeader
        title={
          <span className="flex flex-wrap items-center gap-2.5">
            {r.stage && <span className="rounded-md bg-surface-2 px-2 py-0.5 text-sm font-normal text-fg-2">{r.stage}</span>}
            <span className="break-all">{r.name}</span>
            <RunStatusBadge status={r.status} />
          </span>
        }
        sub={
          <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <Link to={`/servers/${r.server}`} className="hover:underline">{r.server}</Link>
            <span>{r.project}</span>
            <CopyPath path={r.path} />
            {r.model && (
              <Link to={modelUrl({ server: r.server, path: r.model })} className="inline-flex items-center gap-1 text-mine hover:underline">
                <Box size={12} /> 模型 {r.model_name}
              </Link>
            )}
            {m?.series.length ? (
              <Link to={compareUrl([{ kind: 'r', server: r.server, path: r.path }])} className="text-mine hover:underline">和其他任务对比曲线 →</Link>
            ) : null}
            {r.companion_of && (
              <Link to={runUrl({ server: r.server, path: r.companion_of })} className="text-mine hover:underline">
                ← 主任务 {r.companion_of.split('/').pop()}
              </Link>
            )}
          </span>
        }
        actions={<AddToExperiment member={{ type: 'run', server: r.server, key: r.path }} />}
      />

      <div className="space-y-4 px-6">
        {(r.status === 'failed' || r.status === 'stalled') && r.reason && (
          <div className={clsx(
            'flex items-start gap-2 rounded-lg border px-3 py-2 text-[13px]',
            r.status === 'failed' ? 'border-critical/30 bg-critical/8 text-critical-text' : 'border-warning/40 bg-warning/10 text-warning-text',
          )}>
            <AlertTriangle size={15} className="mt-0.5 shrink-0" />
            <span className="break-all font-mono text-xs leading-5">{r.reason}</span>
          </div>
        )}

        <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
          <Info k="开始" v={r.started_at ? fmtTime(r.started_at) : '未知'} hint={r.started_at ? undefined : '平台启动前就已结束的任务，无法得知开始时间'} />
          <Info k={live ? '已运行' : '时长'} v={fmtDuration(runDuration(r))} />
          <Info k={live ? '最后输出' : '结束'} v={live ? fmtAgo(r.mtime) : fmtTime(r.ended_at ?? r.mtime)} />
          <Info k={r.kind === 'tensorboard' ? '事件文件大小' : '日志大小'} v={fmtBytes(r.size)} />
          <Info k="进程" v={live ? `${r.proc_count} 个` : '—'} />
          <Info k="GPU" v={r.gpus.length ? `${r.gpus.join(', ')}${r.gpu_mem_mb ? ` · ${fmtMiB(r.gpu_mem_mb)}` : ''}` : '—'} />
        </div>

        <Card bodyClass="p-0">
          <div className="flex gap-1 border-b border-line px-3 pt-2" role="tablist">
            {tabs.map((t) => (
              <button
                key={t.id}
                role="tab"
                aria-selected={active === t.id}
                onClick={() => setTab(t.id)}
                className={clsx(
                  '-mb-px border-b-2 px-3 py-1.5 text-[13px] transition-colors',
                  active === t.id ? 'border-mine font-medium text-fg' : 'border-transparent text-fg-2 hover:text-fg',
                )}
              >
                {t.label}
              </button>
            ))}
          </div>
          {active === 'curves' && (
            mq.isLoading ? <Empty>正在读取指标…（第一次需要扫描整个日志）</Empty>
              : mq.isError ? <Empty>{String((mq.error as Error).message)}</Empty>
              : <MetricCharts key={r.path} series={m!.series} xLabel={m!.x_label}
                  note={{ log: '来自日志里的指标行', tensorboard: '来自 TensorBoard 事件文件', trainer_state: '来自模型目录的 trainer_state.json' }[m!.source ?? 'log']} />
          )}
          {active === 'eval' && m?.success && <SuccessBars tasks={m.success} title="日志中的评测结果" />}
          {active === 'media' && <MediaGallery server={r.server} path={r.path} />}
          {active === 'log' && <LogViewer server={r.server} path={r.path} live={live} knownSize={r.size} />}
          {active === 'results' && <Results server={r.server} files={r.results} />}
          {active === 'aux' && <Companions runs={r.companion_runs ?? []} />}
          {active === 'info' && <ProcInfo r={r} />}
          {active === 'notes' && <Notes target={{ kind: 'run', server: r.server, key: r.path, label: `${r.stage ? r.stage + '/' : ''}${r.name}` }} />}
        </Card>
      </div>
    </div>
  )
}

function Info({ k, v, hint }: { k: string; v: string; hint?: string }) {
  return (
    <div className="rounded-xl border border-line bg-surface px-3 py-2" title={hint}>
      <div className="text-[11px] text-fg-3">{k}</div>
      <div className="tabular mt-0.5 truncate text-[14px] font-medium">{v}</div>
    </div>
  )
}

function CopyPath({ path }: { path: string }) {
  const [ok, setOk] = useState(false)
  return (
    <button
      onClick={() => navigator.clipboard?.writeText(path).then(() => { setOk(true); setTimeout(() => setOk(false), 1200) })}
      className="inline-flex max-w-full items-center gap-1 font-mono text-xs text-fg-3 hover:text-fg"
      title="复制路径"
    >
      <span className="truncate">{path}</span>
      {ok ? <Check size={12} className="shrink-0 text-good" /> : <Copy size={12} className="shrink-0" />}
    </button>
  )
}

function ProcInfo({ r }: { r: Run }) {
  return (
    <div className="space-y-4 p-4 text-[13px]">
      <div>
        <div className="mb-1 text-xs text-fg-3">命令{r.procs.length ? '（当前进程）' : r.cmd ? '（上次看到运行时记录）' : ''}</div>
        {r.cmd ? (
          <pre className="whitespace-pre-wrap break-all rounded-lg bg-surface-2 px-3 py-2 font-mono text-xs">{r.cmd}</pre>
        ) : (
          <div className="text-fg-3">未知：这个任务在平台启动前就已经结束了。之后启动的任务会被记录下来。</div>
        )}
      </div>
      {r.procs.length > 0 && (
        <div>
          <div className="mb-1 text-xs text-fg-3">正在写这个日志的进程（{r.proc_count}）</div>
          <table className="w-full text-xs">
            <thead className="text-left text-fg-3">
              <tr className="border-b border-line">
                <th className="w-px whitespace-nowrap py-1 pr-4 font-medium">PID</th>
                <th className="w-px whitespace-nowrap py-1 pr-4 font-medium">运行时长</th>
                <th className="py-1 font-medium">命令</th>
              </tr>
            </thead>
            <tbody>
              {r.procs.map((p) => (
                <tr key={p.pid} className="border-b border-line last:border-0">
                  <td className="tabular py-1 pr-4 font-mono">{p.pid}</td>
                  <td className="tabular whitespace-nowrap py-1 pr-4">{fmtDuration(p.etime)}</td>
                  <td className="max-w-0 py-1"><div className="truncate font-mono" title={p.cmd}>{p.cmd}</div></td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className="mt-2 text-[11px] text-fg-3">只读展示，平台不会终止或修改这些进程。</p>
        </div>
      )}
    </div>
  )
}

function Results({ server, files }: { server: string; files: string[] }) {
  const [sel, setSel] = useState(files[0])
  const q = useQuery({ queryKey: ['file', server, sel], queryFn: () => runsApi.log(server, sel, 0, 1024 * 1024) })
  return (
    <div>
      {files.length > 1 && (
        <div className="flex flex-wrap gap-1.5 border-b border-line px-3 py-2">
          {files.map((f) => (
            <button key={f} onClick={() => setSel(f)} className={clsx('rounded-md px-2 py-0.5 font-mono text-xs', f === sel ? 'bg-mine/10 text-mine' : 'text-fg-2 hover:text-fg')}>
              {f.split('/').pop()}
            </button>
          ))}
        </div>
      )}
      <div className="flex items-center justify-between px-3 py-1.5 text-[11px] text-fg-3">
        <span className="font-mono">{sel}</span>
        {q.data && q.data.end < q.data.size && <span>只显示前 {fmtBytes(q.data.end)}</span>}
      </div>
      {q.isError ? <Empty>{String((q.error as Error).message)}</Empty>
        : q.isLoading ? <Empty>加载中…</Empty>
        : <ResultView key={sel} path={sel} text={q.data!.text} />}
    </div>
  )
}

function Companions({ runs }: { runs: Run[] }) {
  const [sel, setSel] = useState(runs[0]?.path)
  const cur = runs.find((r) => r.path === sel) ?? runs[0]
  if (!cur) return <Empty>无</Empty>
  return (
    <div>
      <div className="flex flex-wrap gap-1.5 border-b border-line px-3 py-2">
        {runs.map((r) => (
          <button key={r.path} onClick={() => setSel(r.path)} className={clsx('rounded-md px-2 py-0.5 font-mono text-xs', r.path === cur.path ? 'bg-mine/10 text-mine' : 'text-fg-2 hover:text-fg')}>
            {r.name}
          </button>
        ))}
      </div>
      <LogViewer key={cur.path} server={cur.server} path={cur.path} live={cur.status === 'running' || cur.status === 'stalled'} knownSize={cur.size} height="60vh" />
    </div>
  )
}
