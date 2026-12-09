import { useState } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { useQuery } from '@tanstack/react-query'
import clsx from 'clsx'
import { ArrowLeft } from 'lucide-react'
import { compareUrl, m3Api, modelUrl, runUrl, type Model } from '../api'
import { PageHeader } from '../components/Layout'
import { MetricCharts, fmtNum } from '../components/MetricCharts'
import { SuccessBars } from '../components/ResultView'
import { Notes } from '../components/Notes'
import { Card, Empty, Kpi, RunStatusBadge } from '../components/ui'
import { fmtAgo, fmtBytes, fmtTime } from '../lib/format'

const weights = (m: Model) => m.weights_bytes + m.checkpoints.reduce((a, c) => a + c.weights_bytes, 0)

export function Models() {
  const q = useQuery({ queryKey: ['models'], queryFn: m3Api.models, refetchInterval: 30_000 })
  const models = q.data ?? []
  return (
    <div className="pb-10">
      <PageHeader title="模型与检查点" sub="来自各项目 checkpoint_dirs 的模型目录，含 checkpoint-*、trainer_state.json 和 evaluation_* 评测结果" />
      <div className="px-6">
        <Card bodyClass="p-0">
          {q.isLoading ? <Empty>加载中…</Empty> : !models.length ? (
            <Empty>还没有发现模型目录。在 config.yaml 的项目里配置 checkpoint_dirs 后，训练产生的 checkpoint 会出现在这里。</Empty>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-[13px]">
                <thead className="text-left text-xs text-fg-3">
                  <tr className="border-b border-line">
                    <th className="px-4 py-2 font-medium">模型</th>
                    <th className="w-px whitespace-nowrap px-3 py-2 font-medium">服务器 / 项目</th>
                    <th className="w-px whitespace-nowrap px-3 py-2 font-medium">训练</th>
                    <th className="w-px whitespace-nowrap px-3 py-2 text-right font-medium">最新 step</th>
                    <th className="w-px whitespace-nowrap px-3 py-2 text-right font-medium">检查点</th>
                    <th className="w-px whitespace-nowrap px-3 py-2 text-right font-medium">评测</th>
                    <th className="w-px whitespace-nowrap px-3 py-2 text-right font-medium">权重</th>
                    <th className="w-px whitespace-nowrap px-4 py-2 text-right font-medium">更新</th>
                  </tr>
                </thead>
                <tbody>
                  {models.map((m) => (
                    <tr key={m.server + m.path} className="border-b border-line last:border-0 hover:bg-surface-2/50">
                      <td className="px-4 py-2">
                        <Link to={modelUrl(m)} className="font-medium hover:underline">{m.name}</Link>
                        <div className="truncate font-mono text-[11px] text-fg-3" title={m.path}>{m.path}</div>
                      </td>
                      <td className="whitespace-nowrap px-3 py-2 text-fg-2">{m.server} · {m.project}</td>
                      <td className="whitespace-nowrap px-3 py-2">{m.status ? <RunStatusBadge status={m.status} /> : <span className="text-fg-3">—</span>}</td>
                      <td className="tabular px-3 py-2 text-right">{m.latest_step ?? '—'}</td>
                      <td className="tabular px-3 py-2 text-right">{m.checkpoints.length || '—'}</td>
                      <td className="tabular px-3 py-2 text-right">{m.evals.length || '—'}</td>
                      <td className="tabular whitespace-nowrap px-3 py-2 text-right">{weights(m) ? fmtBytes(weights(m)) : '—'}</td>
                      <td className="tabular whitespace-nowrap px-4 py-2 text-right text-fg-2">{fmtAgo(m.mtime)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Card>
      </div>
    </div>
  )
}

export function ModelDetail() {
  const [params] = useSearchParams()
  const server = params.get('server') ?? ''
  const path = params.get('path') ?? ''
  const q = useQuery({ queryKey: ['model', server, path], queryFn: () => m3Api.model(server, path), refetchInterval: 30_000 })
  const mq = useQuery({ queryKey: ['model-metrics', server, path], queryFn: () => m3Api.modelMetrics(server, path), enabled: !!q.data?.trainer_state })
  const [ev, setEv] = useState(0)
  const back = <Link to="/models" className="inline-flex items-center gap-1 text-xs text-fg-3 hover:text-fg"><ArrowLeft size={13} /> 模型列表</Link>
  if (q.isError) return <div className="px-6 pt-6">{back}<Empty>{String((q.error as Error).message)}</Empty></div>
  const m = q.data
  if (!m) return <div className="px-6 pt-6">{back}<Empty>加载中…</Empty></div>
  const meta = mq.data?.meta ?? {}
  const evals = m.evals.filter((e) => e.parsed)
  const cur = evals[Math.min(ev, evals.length - 1)]
  const progress = meta.max_steps && meta.global_step != null ? `${fmtNum(meta.global_step)} / ${fmtNum(meta.max_steps)}` : (m.latest_step ?? '—')

  return (
    <div className="pb-10">
      <div className="px-6 pt-5">{back}</div>
      <PageHeader
        title={<span className="flex flex-wrap items-center gap-2.5"><span className="break-all">{m.name}</span>{m.status && <RunStatusBadge status={m.status} />}</span>}
        sub={<span className="flex flex-wrap gap-x-3"><Link to={`/servers/${m.server}`} className="hover:underline">{m.server}</Link><span>{m.project}</span><span className="font-mono text-xs">{m.path}</span></span>}
      />
      <div className="space-y-4 px-6">
        <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
          <Kpi label="训练进度（step）" value={String(progress)} sub={meta.epoch != null ? `epoch ${fmtNum(meta.epoch)}` : undefined} />
          <Kpi label="检查点" value={String(m.checkpoints.length)} sub={m.has_weights ? '目录本身也有权重' : undefined} />
          <Kpi label="评测" value={String(m.evals.length)} sub={evals.length ? `${evals.length} 个有 results.json` : undefined} />
          <Kpi label="权重大小" value={weights(m) ? fmtBytes(weights(m)) : '—'} sub={`更新于 ${fmtAgo(m.mtime)}`} />
        </div>

        {(m.train_runs.length > 0 || m.eval_runs.length > 0) && (
          <Card title="关联任务">
            <div className="flex flex-wrap gap-2 text-[13px]">
              {m.train_runs.map((p) => <Link key={p} to={runUrl({ server: m.server, path: p })} className="rounded-md bg-mine/10 px-2 py-0.5 font-mono text-xs text-mine hover:underline">训练 · {p.split('/').pop()}</Link>)}
              {m.eval_runs.map((p) => <Link key={p} to={runUrl({ server: m.server, path: p })} className="rounded-md bg-surface-2 px-2 py-0.5 font-mono text-xs hover:underline">评测 · {p.split('/').slice(-2).join('/')}</Link>)}
            </div>
          </Card>
        )}

        {m.trainer_state && (
          <Card title="训练曲线" actions={<>
            <span className="font-mono text-[11px] text-fg-3">{m.trainer_state.slice(m.path.length + 1)}</span>
            <Link to={compareUrl([{ kind: 'm', server: m.server, path: m.path }])} className="text-xs text-mine hover:underline">对比 →</Link>
          </>} bodyClass="p-0">
            {mq.isLoading ? <Empty>读取 trainer_state.json…</Empty> : mq.isError ? <Empty>{String((mq.error as Error).message)}</Empty>
              : <MetricCharts series={mq.data!.series} xLabel="step" note={meta.logging_steps ? `每 ${meta.logging_steps} step 记录一次` : undefined} />}
          </Card>
        )}

        {evals.length > 0 && (
          <Card title={<span className="flex items-center gap-3">评测结果<Link to="/compare?tab=evals" className="text-xs font-normal text-mine hover:underline">与论文基线对比 →</Link></span>} bodyClass="p-0" actions={evals.length > 1 && (
            <div className="flex flex-wrap gap-1">
              {evals.map((e, i) => (
                <button key={e.path} onClick={() => setEv(i)} className={clsx('rounded-md px-2 py-0.5 font-mono text-[11px]', i === ev ? 'bg-mine/10 text-mine' : 'text-fg-2 hover:text-fg')}>
                  {e.checkpoint ? `${e.checkpoint}/` : ''}{e.name}
                </button>
              ))}
            </div>
          )}>
            <SuccessBars key={cur.path} tasks={cur.parsed!.tasks} average={cur.parsed!.average} title={`${cur.checkpoint ? cur.checkpoint + '/' : ''}${cur.name}`} />
          </Card>
        )}

        {m.checkpoints.length > 0 && (
          <Card title={`检查点（${m.checkpoints.length}）`} bodyClass="p-0">
            <table className="w-full text-[13px]">
              <thead className="text-left text-xs text-fg-3">
                <tr className="border-b border-line">
                  <th className="px-4 py-1.5 font-medium">名称</th>
                  <th className="w-px whitespace-nowrap px-3 py-1.5 text-right font-medium">step</th>
                  <th className="w-px whitespace-nowrap px-3 py-1.5 text-right font-medium">权重</th>
                  <th className="w-px whitespace-nowrap px-4 py-1.5 text-right font-medium">保存时间</th>
                </tr>
              </thead>
              <tbody>
                {[...m.checkpoints].reverse().map((c) => (
                  <tr key={c.path} className="border-b border-line last:border-0">
                    <td className="px-4 py-1.5 font-mono text-xs">{c.name}</td>
                    <td className="tabular px-3 py-1.5 text-right">{c.step ?? '—'}</td>
                    <td className="tabular whitespace-nowrap px-3 py-1.5 text-right">{c.weights_bytes ? fmtBytes(c.weights_bytes) : '—'}</td>
                    <td className="tabular whitespace-nowrap px-4 py-1.5 text-right text-fg-2">{fmtTime(c.mtime)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Card>
        )}

        <Card title="笔记" bodyClass="p-0">
          <Notes target={{ kind: 'model', server: m.server, key: m.path, label: m.name }} />
        </Card>

        {m.launch_cmd_text && (
          <Card title="启动命令（launch_cmd.txt）">
            <pre className="whitespace-pre-wrap break-all rounded-lg bg-surface-2 px-3 py-2 font-mono text-xs">{m.launch_cmd_text}</pre>
          </Card>
        )}
      </div>
    </div>
  )
}
