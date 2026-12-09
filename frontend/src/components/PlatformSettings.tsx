import { useEffect, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import clsx from 'clsx'
import { platformApi, type AgentMode, type Boundary, type PlatformInfo, type PlatformServer } from '../api'
import { Button, Card, Empty, Segmented } from './ui'

const MODES: { value: AgentMode; label: string; desc: string }[] = [
  { value: 'approve', label: '提交后要我批准', desc: 'Agent 提交的任务先进「待批准」，你在排队页点「批准」才进入队列。' },
  { value: 'auto', label: '提交后直接排队', desc: '不用批准，直接进入队列，GPU 持续空闲 2 分钟后按顺序启动。' },
  { value: 'direct', label: '空闲时直接启动', desc: 'GPU 空闲时 Agent 可以用 expdash-job run 立刻启动，不排队、不批准；规则也允许它自己启动，前提是所有数据和实验都按平台方式存储、能在平台上看到。卡不够时仍然排队。' },
]

const lines = (v: string) => v.split('\n').map((x) => x.trim()).filter(Boolean)

export function PlatformSettings() {
  const q = useQuery({ queryKey: ['platform'], queryFn: platformApi.get })
  if (q.isError) return <Card title="Agent 与平台规则"><p className="text-[13px] text-critical-text">{String(q.error)}</p></Card>
  if (!q.data) return null
  return (
    <>
      <AgentModeCard info={q.data} />
      <BoundaryCard info={q.data} />
      <RulesCard info={q.data} />
    </>
  )
}

function useSaveInfo() {
  const qc = useQueryClient()
  return (name: string, s: PlatformServer) =>
    qc.setQueryData<PlatformInfo>(['platform'], (d) => d && { ...d, servers: { ...d.servers, [name]: s } })
}

function AgentModeCard({ info }: { info: PlatformInfo }) {
  const qc = useQueryClient()
  const set = useMutation({
    mutationFn: platformApi.setMode,
    onSuccess: () => { qc.invalidateQueries({ queryKey: ['platform'] }); qc.invalidateQueries({ queryKey: ['jobs'] }) },
  })
  return (
    <div id="agent">
      <Card title="Agent 权限">
        <div className="space-y-2 text-[13px]">
          {MODES.map((m) => (
            <label key={m.value} className={clsx('flex cursor-pointer gap-2 rounded-md border px-3 py-2',
              info.agent_mode === m.value ? 'border-[var(--series-1)] bg-surface-2' : 'border-line')}>
              <input type="radio" name="agent_mode" className="mt-0.5 accent-[var(--series-1)]" checked={info.agent_mode === m.value}
                onChange={() => set.mutate(m.value)} disabled={set.isPending} />
              <span><span className="font-medium">{m.label}</span><span className="block text-xs text-fg-3">{m.desc}</span></span>
            </label>
          ))}
          {set.isError && <p className="text-xs text-critical-text">{String(set.error)}</p>}
          <p className="text-xs text-fg-3">
            对所有服务器上的 Agent 生效，立即生效。服务器上的规则（CLAUDE.md）里的启动方式会随之改变，到下面「实验平台使用规则」点「推送到服务器」同步过去。
            你自己在网页或命令行提交的任务不受影响。只能在这个页面修改，Agent 改不了自己的权限。
          </p>
        </div>
      </Card>
    </div>
  )
}

function BoundaryCard({ info }: { info: PlatformInfo }) {
  const names = Object.keys(info.servers)
  const [sel, setSel] = useState(names[0])
  const s = info.servers[sel]
  return (
    <Card title="安全边界" actions={names.length > 1 && <Segmented value={sel} onChange={setSel} options={names.map((n) => ({ value: n, label: n }))} />}>
      {s ? <BoundaryForm key={sel} name={sel} s={s} /> : <Empty>没有服务器</Empty>}
    </Card>
  )
}

function BoundaryForm({ name, s }: { name: string; s: PlatformServer }) {
  const saveInfo = useSaveInfo()
  const init = () => ({
    workdirs: s.workdirs.join('\n'), launch: s.launch, scope: s.scope.join('\n'),
    readonly: Object.fromEntries(s.projects.map((p) => [p.name, (s.readonly[p.name] ?? []).join('\n')])),
  })
  const [f, setF] = useState(init)
  useEffect(() => setF(init()), [s]) // eslint-disable-line react-hooks/exhaustive-deps
  const body = (): Boundary => ({ workdirs: lines(f.workdirs), launch: f.launch, scope: lines(f.scope),
    readonly: Object.fromEntries(Object.entries(f.readonly).map(([k, v]) => [k, lines(v)])) })
  const save = useMutation({ mutationFn: () => platformApi.setBoundary(name, body()), onSuccess: (d) => saveInfo(name, d) })
  const reset = useMutation({ mutationFn: () => platformApi.resetBoundary(name), onSuccess: (d) => saveInfo(name, d) })
  const dirty = JSON.stringify(body()) !== JSON.stringify({ workdirs: s.workdirs, launch: s.launch, scope: s.scope,
    readonly: Object.fromEntries(s.projects.map((p) => [p.name, s.readonly[p.name] ?? []])) })
  const ta = 'mt-1 w-full rounded-md border border-line bg-surface px-2 py-1.5 font-mono text-xs'
  return (
    <div className="space-y-4 text-[13px]">
      <div className="grid gap-4 lg:grid-cols-2">
        <label className="block">
          <span className="font-medium">可写目录</span>
          <span className="ml-2 text-xs text-fg-3">每行一个；排队启动只能在这里面，规则里写为「其他位置只读」</span>
          <textarea className={ta} rows={3} value={f.workdirs} onChange={(e) => setF({ ...f, workdirs: e.target.value })} />
          <span className="text-xs text-fg-3">config.yaml：{s.config.workdirs.join('、') || '无'}</span>
        </label>
        <label className="block">
          <span className="font-medium">这台机器的禁区和约定</span>
          <span className="ml-2 text-xs text-fg-3">每行一条，写进规则的「平台范围」</span>
          <textarea className={ta} rows={3} value={f.scope} onChange={(e) => setF({ ...f, scope: e.target.value })} />
        </label>
      </div>
      {s.projects.map((p) => (
        <label key={p.name} className="block">
          <span className="font-medium">只读目录 · {p.name}</span>
          <span className="ml-2 font-mono text-xs text-fg-3">{p.root}/</span>
          <span className="ml-2 text-xs text-fg-3">项目里的相对路径，每行一个；不能修改，排队任务的日志也不能写进去</span>
          <textarea className={ta} rows={2} value={f.readonly[p.name] ?? ''} onChange={(e) => setF({ ...f, readonly: { ...f.readonly, [p.name]: e.target.value } })} />
        </label>
      ))}
      <label className="flex items-center gap-2">
        <input type="checkbox" className="accent-[var(--series-1)]" checked={f.launch} onChange={(e) => setF({ ...f, launch: e.target.checked })} />
        <span className="font-medium">允许平台在这台机器上启动任务</span>
        <span className="text-xs text-fg-3">关掉后只查看，排队和直接启动都会被拒绝{s.config.launch !== f.launch && '（与 config.yaml 不同）'}</span>
      </label>
      <div className="flex flex-wrap items-center gap-2">
        <Button onClick={() => save.mutate()} disabled={!dirty || save.isPending} active={dirty}>保存</Button>
        {s.overridden && <Button onClick={() => reset.mutate()} disabled={reset.isPending}>恢复 config.yaml 的设置</Button>}
        {s.overridden && <span className="text-xs text-warning-text">已在设置页修改，覆盖 config.yaml</span>}
        {(save.error || reset.error) && <span className="text-xs text-critical-text">{String(save.error || reset.error)}</span>}
        {save.isSuccess && !dirty && <span className="text-xs text-good-text">已保存，立即生效；规则变了的话记得推送到服务器</span>}
      </div>
    </div>
  )
}

function RulesCard({ info }: { info: PlatformInfo }) {
  const names = Object.keys(info.servers)
  const [sel, setSel] = useState(names[0])
  const s = info.servers[sel]
  return (
    <Card title="实验平台使用规则 · CLAUDE.md" actions={names.length > 1 && <Segmented value={sel} onChange={setSel} options={names.map((n) => ({ value: n, label: n }))} />}>
      {s ? <RulesForm key={sel} name={sel} s={s} /> : <Empty>没有服务器</Empty>}
    </Card>
  )
}

function RulesForm({ name, s }: { name: string; s: PlatformServer }) {
  const saveInfo = useSaveInfo()
  const [md, setMd] = useState(s.rules_md)
  useEffect(() => setMd(s.rules_md), [s.rules_md])
  const save = useMutation({ mutationFn: (v: string | null) => platformApi.setRules(name, v), onSuccess: (d) => saveInfo(name, d) })
  const push = useMutation({ mutationFn: async () => { if (md !== s.rules_md) saveInfo(name, await platformApi.setRules(name, md)); return platformApi.push(name) } })
  const canPush = s.memory_files.length > 0 || s.skill_dirs.length > 0
  const dirty = md !== s.rules_md
  return (
    <div className="space-y-3 text-[13px]">
      <p className="text-xs text-fg-3">
        {s.rules_custom ? '已手动编辑（不再随安全边界和 Agent 权限自动更新）。' : '根据通用规则、config.yaml 和上面的安全边界自动生成。'}
        推送后写进 {canPush ? <>{s.memory_files.map((m) => <code key={m} className="mx-0.5 font-mono">{m}</code>)} 的 expdash 区块（文件其余内容不动）和 skill 目录的 RULES.md</> : '——这台机器没配置 agent.memory_files，无处推送'}。
        Agent 也可以随时用 <code className="font-mono">expdash-job rules</code> 读到最新版本。
      </p>
      <textarea className="h-96 w-full rounded-md border border-line bg-surface px-3 py-2 font-mono text-xs leading-relaxed" value={md} onChange={(e) => setMd(e.target.value)} spellCheck={false} />
      <div className="flex flex-wrap items-center gap-2">
        <Button onClick={() => save.mutate(md)} disabled={!dirty || save.isPending} active={dirty}>保存</Button>
        {canPush && <Button onClick={() => push.mutate()} disabled={push.isPending}>{push.isPending ? '推送中…' : dirty ? '保存并推送到服务器' : '推送到服务器'}</Button>}
        {s.rules_custom && <Button onClick={() => save.mutate(null)} disabled={save.isPending}>恢复自动生成</Button>}
        {save.isError && <span className="text-xs text-critical-text">{String(save.error)}</span>}
        {push.isError && <span className="text-xs text-critical-text">{String(push.error)}</span>}
        {push.data && <span className={push.data.errors.length ? 'text-xs text-critical-text' : 'text-xs text-good-text'}>
          {push.data.errors.length ? `部分失败：${push.data.errors.join('；')}` : `已写入 ${push.data.written.length} 个文件`}</span>}
      </div>
      {s.memory_files.map((p) => <MemoryFile key={p} name={name} path={p} />)}
    </div>
  )
}

function MemoryFile({ name, path }: { name: string; path: string }) {
  const qc = useQueryClient()
  const [open, setOpen] = useState(false)
  const [text, setText] = useState<string | null>(null)
  const file = useQuery({ queryKey: ['memory', name, path], queryFn: () => platformApi.readMemory(name, path), enabled: open, staleTime: 0 })
  useEffect(() => { if (file.data) setText(file.data.content) }, [file.data])
  const write = useMutation({
    mutationFn: () => platformApi.writeMemory(name, path, text ?? ''),
    onSuccess: (d) => { qc.setQueryData<PlatformInfo>(['platform'], (x) => x && { ...x, servers: { ...x.servers, [name]: d.info } }); file.refetch() },
  })
  const dirty = file.data != null && text !== file.data.content
  return (
    <div className="rounded-md border border-line">
      <button className="flex w-full items-center justify-between px-3 py-2 text-left" onClick={() => setOpen(!open)}>
        <span>编辑服务器上的完整文件 <code className="font-mono text-xs">{path}</code></span>
        <span className="text-xs text-fg-3">{open ? '收起' : '展开'}</span>
      </button>
      {open && (
        <div className="space-y-2 border-t border-line p-3">
          {file.isLoading && <p className="text-xs text-fg-3">从 {name} 读取中…</p>}
          {file.isError && <p className="text-xs text-critical-text">{String(file.error)}</p>}
          {file.data && <>
            {!file.data.exists && <p className="text-xs text-fg-3">服务器上还没有这个文件，保存后会创建。</p>}
            <textarea className="h-80 w-full rounded-md border border-line bg-surface px-3 py-2 font-mono text-xs leading-relaxed" value={text ?? ''} onChange={(e) => setText(e.target.value)} spellCheck={false} />
            <p className="text-xs text-fg-3">
              <code className="font-mono">{'<!-- expdash:rules begin/end -->'}</code> 之间是平台规则：在这里改了，会同时成为这台机器的规则；删掉整段的话，下次同步（重启 expdash 或推送）会重新加上。其余内容是你自己的，平台不会动。
            </p>
            <div className="flex items-center gap-2">
              <Button onClick={() => write.mutate()} disabled={!dirty || write.isPending} active={dirty}>{write.isPending ? '写入中…' : '保存到服务器'}</Button>
              <Button onClick={() => file.refetch()} disabled={file.isFetching}>重新读取</Button>
              {write.isError && <span className="text-xs text-critical-text">{String(write.error)}</span>}
              {write.data && !dirty && <span className="text-xs text-good-text">已写入{write.data.rules_changed ? '，平台规则也已更新' : ''}</span>}
            </div>
          </>}
        </div>
      )}
    </div>
  )
}
