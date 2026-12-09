import { useState } from 'react'
import { Link, useNavigate, useParams } from 'react-router-dom'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import clsx from 'clsx'
import { ArrowLeft, FlaskConical, GitCompareArrows, LineChart, Plus, Sparkles, Trash2, X } from 'lucide-react'
import { api, compareUrl, expApi, experimentUrl, modelUrl, resultUrl, type ExpRule, type Experiment, type ExperimentDetail } from '../api'
import { PageHeader } from '../components/Layout'
import { Notes } from '../components/Notes'
import { RunList } from '../components/RunList'
import { Button, Card, Empty, Kpi, RunStatusBadge, Segmented } from '../components/ui'
import { fmtAgo, fmtBytes } from '../lib/format'
import { MAX } from '../lib/selection'
import { Timeline } from './Projects'
import { labelForEntry, resId } from './ResultCompare'
import { ORIGIN } from './Results'

export function Experiments() {
  const qc = useQueryClient()
  const navigate = useNavigate()
  const list = useQuery({ queryKey: ['experiments'], queryFn: expApi.list, refetchInterval: 30_000 })
  const sug = useQuery({ queryKey: ['experiments', 'suggest'], queryFn: expApi.suggest })
  const [creating, setCreating] = useState(false)
  const add = useMutation({
    mutationFn: expApi.add,
    onSuccess: (r) => { qc.invalidateQueries({ queryKey: ['experiments'] }); navigate(experimentUrl(r.id)) },
  })
  const exps = list.data ?? []
  return (
    <div className="pb-10">
      <PageHeader title="实验" sub="把不同服务器上的任务、模型、结果归到同一个实验下：一个实验可以是训练服务器上训练 + 边缘设备上测延迟 + 本机分析"
        actions={<Button onClick={() => setCreating(true)}><Plus size={13} /> 新建实验</Button>} />
      <div className="space-y-4 px-6">
        {creating && (
          <Card title="新建实验">
            <ExpForm onCancel={() => setCreating(false)} onSave={(b) => add.mutate(b)} saving={add.isPending} error={add.error as Error | null} />
          </Card>
        )}
        {!!sug.data?.length && (
          <Card title={<span className="flex items-center gap-1.5"><Sparkles size={14} className="text-fg-3" /> 建议</span>} bodyClass="p-0">
            <ul className="divide-y divide-line">
              {sug.data.map((s) => (
                <li key={s.name + s.rules.map((r) => r.path).join()} className="flex items-center gap-3 px-4 py-2.5">
                  <div className="min-w-0 flex-1">
                    <div className="text-[13px] font-medium">{s.name}</div>
                    <div className="truncate text-[11px] text-fg-3">
                      {s.projects.length > 1 ? `${s.projects.length} 台服务器上的同名目录：` : '项目：'}
                      {s.projects.map((p) => `${p.server}:${p.root}（${p.project}）`).join('、')}
                    </div>
                  </div>
                  <Button onClick={() => add.mutate({ name: s.name, rules: s.rules })} disabled={add.isPending}><Plus size={13} /> 建为实验</Button>
                </li>
              ))}
            </ul>
          </Card>
        )}
        {list.isLoading ? <Empty>加载中…</Empty> : !exps.length ? (
          <Card><Empty>还没有实验。用上面的建议一键创建，或者“新建实验”按路径规则把各服务器上的东西归进来</Empty></Card>
        ) : (
          <div className="grid gap-4 lg:grid-cols-2 2xl:grid-cols-3">
            {exps.map((e) => <ExpCard key={e.id} e={e} />)}
          </div>
        )}
      </div>
    </div>
  )
}

function ExpCard({ e }: { e: Experiment }) {
  const c = e.counts
  return (
    <Link to={experimentUrl(e.id)} className="block rounded-xl border border-line bg-surface p-4 hover:border-mine/40">
      <div className="flex items-center gap-2">
        <FlaskConical size={15} className="text-fg-3" />
        <span className="truncate text-sm font-semibold">{e.name}</span>
        <span className="ml-auto text-[11px] text-fg-3">{e.last_activity ? fmtAgo(e.last_activity) : '—'}</span>
      </div>
      {e.description && <div className="mt-1 line-clamp-2 text-xs text-fg-2">{e.description}</div>}
      <div className="mt-2 flex flex-wrap gap-1.5 text-[11px]">
        {e.servers.map((s) => <span key={s} className="rounded bg-surface-2 px-1.5 py-0.5 text-fg-2">{s}</span>)}
      </div>
      <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-fg-2">
        <span>{c.runs} 个任务</span><span>{c.models} 个模型</span><span>{c.results} 个结果</span>
        {c.running > 0 && <RunStatusBadge status="running" title={`${c.running} 个运行中`} />}
        {c.failed > 0 && <span className="text-critical-text">{c.failed} 个失败</span>}
      </div>
    </Link>
  )
}

function ExpForm({ init, onSave, onCancel, saving, error }: {
  init?: { name: string; description: string; rules: ExpRule[] }
  onSave: (b: { name: string; description: string; rules: ExpRule[] }) => void
  onCancel: () => void
  saving: boolean
  error: Error | null
}) {
  const servers = useQuery({ queryKey: ['servers'], queryFn: api.servers })
  const [name, setName] = useState(init?.name ?? '')
  const [desc, setDesc] = useState(init?.description ?? '')
  const [rules, setRules] = useState<ExpRule[]>(init?.rules.length ? init.rules : [{ server: '', path: '' }])
  const inp = 'rounded-md border border-line bg-surface px-2 py-1 text-xs'
  const setRule = (i: number, r: Partial<ExpRule>) => setRules(rules.map((x, k) => (k === i ? { ...x, ...r } : x)))
  return (
    <div className="space-y-3 text-xs">
      <div className="grid gap-2 md:grid-cols-[16rem_1fr]">
        <input value={name} onChange={(e) => setName(e.target.value)} placeholder="实验名称" className={inp} aria-label="实验名称" />
        <input value={desc} onChange={(e) => setDesc(e.target.value)} placeholder="说明（可空）" className={inp} aria-label="说明" />
      </div>
      <div>
        <div className="mb-1 text-fg-2">归入规则：路径包含这段文字的任务、模型、结果都算这个实验（“re:” 开头写正则）。之后也可以在任务/结果页上单独加入。</div>
        <div className="space-y-1.5">
          {rules.map((r, i) => (
            <div key={i} className="flex items-center gap-2">
              <select value={r.server} onChange={(e) => setRule(i, { server: e.target.value })} className={inp} aria-label="服务器">
                <option value="">任意服务器</option>
                {servers.data?.filter((s) => s.enabled).map((s) => <option key={s.name}>{s.name}</option>)}
              </select>
              <input value={r.path} onChange={(e) => setRule(i, { path: e.target.value })} placeholder="/data/yourname/myproject/  或  re:ablation_\d+" className={clsx(inp, 'flex-1 font-mono')} aria-label="路径" />
              <button onClick={() => setRules(rules.filter((_, k) => k !== i))} className="text-fg-3 hover:text-fg" aria-label="删除规则"><X size={14} /></button>
            </div>
          ))}
        </div>
        <button onClick={() => setRules([...rules, { server: '', path: '' }])} className="mt-1.5 inline-flex items-center gap-1 text-mine hover:underline"><Plus size={12} /> 加一条</button>
      </div>
      <div className="flex items-center gap-2">
        <Button onClick={() => onSave({ name: name.trim(), description: desc, rules: rules.filter((r) => r.path.trim()) })} disabled={!name.trim() || saving}>保存</Button>
        <Button onClick={onCancel}>取消</Button>
        {error && <span className="text-critical-text">{error.message}</span>}
      </div>
    </div>
  )
}

// ======================================================================= detail
export function ExperimentPage() {
  const { id = '' } = useParams()
  const qc = useQueryClient()
  const navigate = useNavigate()
  const q = useQuery({ queryKey: ['experiment', id], queryFn: () => expApi.detail(id), refetchInterval: 15_000 })
  const [tab, setTab] = useState('overview')
  const [editing, setEditing] = useState(false)
  const edit = useMutation({
    mutationFn: (b: { name: string; description: string; rules: ExpRule[] }) => expApi.edit(id, { ...b, members: q.data!.members }),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ['experiment', id] }); qc.invalidateQueries({ queryKey: ['experiments'] }); setEditing(false) },
  })
  const del = useMutation({ mutationFn: () => expApi.remove(id), onSuccess: () => { qc.invalidateQueries({ queryKey: ['experiments'] }); navigate('/experiments') } })
  const e = q.data
  return (
    <div className="pb-10">
      <div className="px-6 pt-5"><Link to="/experiments" className="inline-flex items-center gap-1 text-xs text-fg-3 hover:text-fg"><ArrowLeft size={13} /> 实验</Link></div>
      {q.isError ? <Empty>{(q.error as Error).message}</Empty> : !e ? <Empty>加载中…</Empty> : (
        <>
          <PageHeader title={e.name} sub={e.description || `${e.servers.join('、') || '还没有内容'}`}
            actions={<>
              <Button onClick={() => setEditing(!editing)} active={editing}>编辑</Button>
              <Button onClick={() => confirm(`删除实验「${e.name}」？只删除这个分组，不会动服务器上的任何文件。`) && del.mutate()}><Trash2 size={13} /> 删除</Button>
            </>} />
          <div className="space-y-4 px-6">
            {editing && (
              <Card title="编辑实验">
                <ExpForm init={e} onSave={(b) => edit.mutate(b)} onCancel={() => setEditing(false)} saving={edit.isPending} error={edit.error as Error | null} />
              </Card>
            )}
            <div className="grid grid-cols-2 gap-3 lg:grid-cols-5">
              <Kpi label="任务" value={e.counts.runs} sub={`${e.counts.running} 运行中 · ${e.counts.completed} 完成`} />
              <Kpi label="失败 / 停滞" value={e.counts.failed + e.counts.stalled} tone={e.counts.failed ? 'crit' : e.counts.stalled ? 'warn' : undefined} sub={`${e.counts.failed} 失败 · ${e.counts.stalled} 停滞`} />
              <Kpi label="模型" value={e.counts.models} />
              <Kpi label="结果文件" value={e.counts.results} />
              <Kpi label="服务器" value={e.servers.length} sub={e.servers.join('、')} />
            </div>
            <Segmented value={tab} onChange={setTab} options={[
              { value: 'overview', label: '时间线与任务' },
              { value: 'results', label: `结果（${e.results.length}）` },
              { value: 'models', label: `模型（${e.models.length}）` },
              { value: 'notes', label: '笔记' },
              { value: 'rules', label: '归入规则' },
            ]} />
            {tab === 'overview' && <Overview e={e} />}
            {tab === 'results' && <ExpResults e={e} />}
            {tab === 'models' && <ExpModels e={e} />}
            {tab === 'notes' && <Card bodyClass="p-0"><Notes target={{ kind: 'experiment', server: '', key: e.id, label: e.name }} /></Card>}
            {tab === 'rules' && <Rules e={e} />}
          </div>
        </>
      )}
    </div>
  )
}

function Overview({ e }: { e: ExperimentDetail }) {
  const timeline = e.runs.map((r) => ({ path: r.path, name: r.name, stage: r.stage, status: r.status, server: r.server,
    start: r.started_at, end: r.status === 'running' || r.status === 'stalled' ? null : r.ended_at ?? r.mtime }))
    .sort((a, b) => (a.end ?? Infinity) - (b.end ?? Infinity))
  const curveRuns = e.runs.filter((r) => /train|tensorboard/i.test(`${r.stage}/${r.name}/${r.kind}`)).slice(0, MAX)
  return (
    <div className="space-y-4">
      <Timeline p={{ server: '', timeline }} showServer={e.servers.length > 1} />
      <Card title="任务" bodyClass="p-0" actions={curveRuns.length > 1 && (
        <Link to={compareUrl(curveRuns.map((r) => ({ kind: 'r', server: r.server, path: r.path })))} className="inline-flex items-center gap-1 text-xs text-mine hover:underline">
          <LineChart size={13} /> 对比训练曲线（{curveRuns.length}）
        </Link>
      )}>
        <RunList runs={e.runs} empty="没有任务" />
      </Card>
    </div>
  )
}

function ExpResults({ e }: { e: ExperimentDetail }) {
  const withData = e.results.filter((r) => r.summary?.n_scalars || r.summary?.tables.length)
  const url = `/results?tab=compare&` + withData.slice(0, MAX).map((r, i) => `s=${encodeURIComponent(`${i}:${resId(r)}`)}`).join('&')
  return (
    <Card bodyClass="p-0" actions={withData.length > 1 && (
      <Link to={url} className="inline-flex items-center gap-1 text-xs text-mine hover:underline"><GitCompareArrows size={13} /> 对比最近 {Math.min(MAX, withData.length)} 个</Link>
    )}>
      {!e.results.length ? <Empty>没有结果文件</Empty> : (
        <ul className="divide-y divide-line">
          {e.results.map((r) => (
            <li key={r.id}>
              <Link to={resultUrl(r.server, r.path)} className="flex items-center gap-3 px-4 py-2 text-[13px] hover:bg-surface-2/60">
                <div className="min-w-0 flex-1">
                  <div className="truncate font-medium">{labelForEntry(r, e.results)}{r.manual && <span className="ml-2 text-[11px] font-normal text-fg-3">手动加入</span>}</div>
                  <div className="truncate text-[11px] text-fg-3">{r.server} · {r.project} · {ORIGIN[r.origin]} · {r.rel}</div>
                </div>
                <span className="shrink-0 text-[11px] text-fg-3">{r.summary?.tables.map((t) => t.name).join('、')}</span>
                <span className="w-16 shrink-0 text-right text-[11px] text-fg-3">{fmtAgo(r.mtime)}</span>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </Card>
  )
}

function ExpModels({ e }: { e: ExperimentDetail }) {
  return (
    <Card bodyClass="p-0">
      {!e.models.length ? <Empty>没有模型</Empty> : (
        <ul className="divide-y divide-line">
          {e.models.map((m) => (
            <li key={`${m.server}:${m.path}`}>
              <Link to={modelUrl(m)} className="flex items-center gap-3 px-4 py-2 text-[13px] hover:bg-surface-2/60">
                <div className="min-w-0 flex-1">
                  <div className="truncate font-medium">{m.name}</div>
                  <div className="truncate font-mono text-[11px] text-fg-3">{m.server} · {m.path}</div>
                </div>
                <span className="shrink-0 text-[11px] text-fg-3">{m.checkpoints.length} 个 checkpoint · {m.evals.length} 次评测{m.weights_bytes ? ` · ${fmtBytes(m.weights_bytes)}` : ''}</span>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </Card>
  )
}

function Rules({ e }: { e: ExperimentDetail }) {
  const qc = useQueryClient()
  const rm = useMutation({
    mutationFn: (m: ExperimentDetail['members'][number]) => expApi.removeMember(e.id, m),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['experiment', e.id] }),
  })
  return (
    <div className="grid gap-4 lg:grid-cols-2">
      <Card title="规则" bodyClass="p-0">
        {!e.rules.length ? <Empty>没有规则（点右上角“编辑”添加）</Empty> : (
          <ul className="divide-y divide-line">
            {e.rules.map((r, i) => <li key={i} className="px-4 py-2 font-mono text-xs"><span className="text-fg-3">{r.server || '任意服务器'}</span> · {r.path}</li>)}
          </ul>
        )}
      </Card>
      <Card title="手动加入的" bodyClass="p-0">
        {!e.members.length ? <Empty>没有。在任务页或结果页点“加入实验”</Empty> : (
          <ul className="divide-y divide-line">
            {e.members.map((m) => (
              <li key={`${m.type}:${m.server}:${m.key}`} className="flex items-center gap-2 px-4 py-2 text-xs">
                <span className="rounded bg-surface-2 px-1 text-fg-2">{{ run: '任务', model: '模型', result: '结果' }[m.type]}</span>
                <span className="min-w-0 flex-1 truncate font-mono" title={m.key}>{m.server} · {m.key}</span>
                <button onClick={() => rm.mutate(m)} className="text-fg-3 hover:text-fg" aria-label="移出实验"><X size={13} /></button>
              </li>
            ))}
          </ul>
        )}
      </Card>
    </div>
  )
}
