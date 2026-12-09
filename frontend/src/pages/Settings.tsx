import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { api, m4Api } from '../api'
import { PageHeader } from '../components/Layout'
import { PlatformSettings } from '../components/PlatformSettings'
import { Button, Card, StatusBadge } from '../components/ui'

export function Settings() {
  const { data: m } = useQuery({ queryKey: ['meta'], queryFn: api.meta, staleTime: Infinity })
  if (!m) return <PageHeader title="设置" sub="加载中…" />
  return (
    <div className="pb-10">
      <PageHeader title="设置" sub={<>修改 <code className="font-mono">{m.config_path}</code> 后重启 <code className="font-mono">./start.sh</code> 生效</>} />
      <div className="space-y-5 px-6">
        <Card title="采集">
          <dl className="grid grid-cols-2 gap-4 text-[13px] lg:grid-cols-4">
            <Item k="采集间隔" v={`${m.poll_interval_sec} 秒`} />
            <Item k="历史保留" v={`${m.history_retention_days} 天`} />
            <Item k="磁盘告警阈值" v={`${m.disk_warn_pct}%`} />
            <Item k="本地数据目录" v={<code className="font-mono text-xs">{m.data_dir}</code>} />
            <Item k="忽略的 GPU 进程" v={<code className="font-mono text-xs">{m.ignore_gpu_procs.join(', ') || '—'}</code>} />
          </dl>
        </Card>
        <NotifyCard />
        <Card title="服务器" bodyClass="p-0">
          <div className="overflow-x-auto">
            <table className="w-full text-[13px]">
              <thead className="text-left text-xs text-fg-3">
                <tr className="border-b border-line">
                  <th className="px-4 py-2 font-medium">名称</th>
                  <th className="px-3 py-2 font-medium">状态</th>
                  <th className="px-3 py-2 font-medium">连接</th>
                  <th className="px-3 py-2 font-medium">监控磁盘</th>
                  <th className="px-3 py-2 font-medium">我的目录</th>
                  <th className="px-4 py-2 font-medium">"我的进程"规则</th>
                </tr>
              </thead>
              <tbody>
                {m.servers.map((s) => (
                  <tr key={s.name} className="border-b border-line align-top last:border-0">
                    <td className="px-4 py-2">
                      <div className="font-medium">{s.name}</div>
                      <div className="text-xs text-fg-3">{s.label}</div>
                    </td>
                    <td className="px-3 py-2">{s.enabled ? <span className="text-xs text-fg-2">已接入</span> : <StatusBadge status="disabled" />}</td>
                    <td className="px-3 py-2 font-mono text-xs">{s.local ? '本机' : s.ssh_hosts.join(' → ')}</td>
                    <td className="px-3 py-2 font-mono text-xs">{s.disks.join(', ')}</td>
                    <td className="px-3 py-2 font-mono text-xs">{s.workdirs.join(', ') || '—'}</td>
                    <td className="px-4 py-2 text-xs">
                      {s.mine.user ? <>用户 = <code className="font-mono">{s.mine.user}</code></> : '—'}
                      {s.mine.path_contains.length > 0 && (
                        <> 且路径含 <code className="font-mono">{s.mine.path_contains.join(' 或 ')}</code></>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Card>
        <PlatformSettings />
        <Card title="平台本身">
          <ul className="list-disc space-y-1 pl-5 text-[13px] text-fg-2">
            <li>后端只监听 127.0.0.1，局域网内其他机器访问不到。上面这些设置只能在这个页面修改，Agent 通道改不了。</li>
            <li>SSH 使用你的 <code className="font-mono">~/.ssh/config</code> 和密钥，<code className="font-mono">BatchMode=yes</code>，不会弹出或保存密码。</li>
            <li>采集只执行固定的只读命令（nvidia-smi、ps、df、find、head/tail/awk/grep、低优先级 du、读取 /proc），不安装任何东西，不终止任何进程。</li>
            <li>会写服务器的只有：在允许启动的机器上启动任务（只在可写目录里）；Agent 通道的 socket、skill 文件和 CLAUDE.md 里的 expdash 区块，以及你在这里编辑并保存的 CLAUDE.md。</li>
            <li>笔记、通知设置、任务历史只保存在本机的 SQLite 里。桌面通知用本机的 notify-send，不会发到任何外部服务。</li>
          </ul>
        </Card>
      </div>
    </div>
  )
}

function Item({ k, v }: { k: string; v: React.ReactNode }) {
  return (
    <div>
      <dt className="text-xs text-fg-3">{k}</dt>
      <dd className="mt-0.5">{v}</dd>
    </div>
  )
}

function NotifyCard() {
  const qc = useQueryClient()
  const q = useQuery({ queryKey: ['notify'], queryFn: m4Api.notify })
  const save = useMutation({
    mutationFn: (v: { desktop: boolean; kinds: string[] }) => m4Api.saveNotify(v.desktop, v.kinds),
    onSuccess: (d) => qc.setQueryData(['notify'], d),
  })
  const test = useMutation({ mutationFn: m4Api.testNotify })
  const n = q.data
  if (!n) return null
  const setKind = (k: string, on: boolean) => save.mutate({ desktop: n.desktop, kinds: on ? [...n.kinds, k] : n.kinds.filter((x) => x !== k) })
  return (
    <Card title="桌面通知" actions={
      <>
        {test.data && <span className={test.data.ok ? 'text-xs text-good-text' : 'text-xs text-critical-text'}>{test.data.ok ? '已发送，看看屏幕右上角' : test.data.error}</span>}
        <Button onClick={() => test.mutate()} disabled={!n.available || test.isPending}>发送测试通知</Button>
      </>
    }>
      <div className="space-y-3 text-[13px]">
        <label className="flex items-center gap-2">
          <input type="checkbox" checked={n.desktop} disabled={!n.available} onChange={(e) => save.mutate({ desktop: e.target.checked, kinds: n.kinds })} className="accent-[var(--series-1)]" />
          <span className="font-medium">事件发生时弹出桌面通知</span>
          <span className="text-xs text-fg-3">{n.available ? `通过本机的 ${n.binary}，浏览器页面关着也会提醒` : '本机没有 notify-send 或没有桌面会话，无法使用'}</span>
        </label>
        <fieldset disabled={!n.desktop} className="grid gap-x-6 gap-y-1.5 disabled:opacity-50 sm:grid-cols-2 lg:grid-cols-3">
          {n.all_kinds.map((k) => (
            <label key={k.kind} className="flex items-center gap-2">
              <input type="checkbox" checked={n.kinds.includes(k.kind)} onChange={(e) => setKind(k.kind, e.target.checked)} className="accent-[var(--series-1)]" />
              {k.label}
            </label>
          ))}
        </fieldset>
        <p className="text-xs text-fg-3">每分钟最多 6 条，超出的会合并成一条。设置保存在本机，立即生效。</p>
      </div>
    </Card>
  )
}
