import clsx from 'clsx'
import { BarChart3, Beaker, ListOrdered, Bot, X, Box, FlaskConical, NotebookPen, FolderKanban, LayoutDashboard, LayoutPanelTop, ListChecks, Moon, Settings, Sun } from 'lucide-react'
import { NavLink, Outlet, useLocation } from 'react-router-dom'
import { useState } from 'react'
import { AssistantChat } from './Assistant'
import { useQuery } from '@tanstack/react-query'
import { api, runsApi } from '../api'
import { useTheme } from '../lib/theme'
import { StatusDot } from './ui'

const NAV: { to: string; label: string; icon: typeof LayoutDashboard; end?: boolean; soon?: string }[] = [
  { to: '/', label: '总览', icon: LayoutDashboard, end: true },
  { to: '/boards', label: '拼版', icon: LayoutPanelTop },
  { to: '/runs', label: '任务', icon: ListChecks },
  { to: '/queue', label: '排队', icon: ListOrdered },
  { to: '/experiments', label: '实验', icon: Beaker },
  { to: '/results', label: '结果', icon: BarChart3 },
  { to: '/projects', label: '项目', icon: FolderKanban },
  { to: '/models', label: '模型', icon: Box },
  { to: '/notes', label: '笔记', icon: NotebookPen },
  { to: '/assistant', label: '实验秘书', icon: Bot },
  { to: '/settings', label: '设置', icon: Settings },
]

const linkCls = ({ isActive }: { isActive: boolean }) =>
  clsx(
    'flex items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-[13px] transition-colors',
    isActive ? 'bg-mine/10 font-medium text-mine' : 'text-fg-2 hover:bg-surface-2 hover:text-fg',
  )

export function Layout() {
  const [theme, toggle] = useTheme()
  const { data: servers } = useQuery({ queryKey: ['servers'], queryFn: api.servers, refetchInterval: 5000 })
  const { data: meta } = useQuery({ queryKey: ['meta'], queryFn: api.meta, staleTime: Infinity })
  const { data: runs } = useQuery({ queryKey: ['runs'], queryFn: runsApi.list, refetchInterval: 5000 })
  const live = runs?.runs.filter((r) => !r.companion_of && (r.status === 'running' || r.status === 'stalled')).length ?? 0
  const failedRecent = runs?.runs.filter((r) => r.status === 'failed' && r.ended_at && Date.now() / 1000 - r.ended_at < 86400).length ?? 0

  return (
    <div className="flex h-full">
      <aside className="flex w-56 shrink-0 flex-col border-r border-line bg-surface">
        <div className="flex items-center gap-2 px-4 py-4">
          <div className="flex size-7 items-center justify-center rounded-lg bg-mine text-white">
            <FlaskConical size={16} />
          </div>
          <div>
            <div className="text-sm font-semibold leading-tight">expdash</div>
            <div className="text-[11px] leading-tight text-fg-3">实验管理平台</div>
          </div>
        </div>

        <nav className="flex flex-col gap-0.5 px-2">
          {NAV.map((n) => (
            <NavLink key={n.to} to={n.to} end={n.end} className={linkCls}>
              <n.icon size={16} />
              <span className="flex-1">{n.label}</span>
              {n.soon && <span className="rounded bg-surface-2 px-1 text-[10px] text-fg-3">{n.soon}</span>}
              {n.to === '/runs' && failedRecent > 0 && (
                <span className="tabular rounded-full bg-critical/15 px-1.5 text-[10px] font-medium text-critical-text" title="24 小时内失败的任务">{failedRecent}</span>
              )}
              {n.to === '/runs' && live > 0 && (
                <span className="tabular rounded-full bg-mine/15 px-1.5 text-[10px] font-medium text-mine" title="运行中的任务">{live}</span>
              )}
            </NavLink>
          ))}
        </nav>

        <div className="mt-5 px-4 pb-1 text-[11px] font-medium uppercase tracking-wide text-fg-3">服务器</div>
        <nav className="flex flex-col gap-0.5 px-2">
          {servers?.map((s) => (
            <NavLink key={s.name} to={`/servers/${s.name}`} className={linkCls}>
              <StatusDot status={s.status} />
              <span className={clsx('flex-1 truncate', !s.enabled && 'text-fg-3')}>{s.name}</span>
              {s.data && s.data.summary.gpu_count > 0 && (
                <span className="tabular text-[11px] text-fg-3" title="空闲 GPU / 总数">
                  {s.data.summary.gpu_free}/{s.data.summary.gpu_count}
                </span>
              )}
            </NavLink>
          ))}
        </nav>

        <div className="mt-auto flex items-center justify-between border-t border-line px-4 py-3 text-[11px] text-fg-3">
          <span>{meta?.mock ? '演示数据' : '只读采集'}</span>
          <button
            onClick={toggle}
            className="rounded-md p-1.5 text-fg-2 hover:bg-surface-2 hover:text-fg"
            title={theme === 'dark' ? '切换到浅色' : '切换到深色'}
            aria-label="切换主题"
          >
            {theme === 'dark' ? <Sun size={15} /> : <Moon size={15} />}
          </button>
        </div>
      </aside>

      <main className="min-w-0 flex-1 overflow-y-auto">
        {meta?.mock && (
          <div className="border-b border-warning/40 bg-warning/15 px-6 py-1.5 text-xs text-warning-text">
            当前为演示模式（EXPDASH_MOCK=1），显示的是模拟数据，没有连接真实服务器。
          </div>
        )}
        <Outlet />
      </main>
      <AssistantDrawer />
    </div>
  )
}

/** The 实验秘书 on every page: a button bottom-right opening a side panel that knows which page you're on. */
function AssistantDrawer() {
  const { pathname } = useLocation()
  const [open, setOpen] = useState(false)
  const [chatId, setChatId] = useState<string | null>(() => sessionStorage.getItem('expdash-drawer-chat'))
  const [session, setSession] = useState(0)
  if (pathname.startsWith('/assistant')) return null
  return (
    <>
      {!open && (
        <button onClick={() => setOpen(true)} title="实验秘书" aria-label="打开实验秘书"
          className="fixed bottom-5 right-5 z-40 flex items-center gap-1.5 rounded-full bg-mine px-3.5 py-2 text-sm font-medium text-white shadow-lg hover:opacity-90">
          <Bot size={16} /> 实验秘书
        </button>
      )}
      {open && (
        <aside className="fixed inset-y-0 right-0 z-40 flex w-[min(440px,100vw)] flex-col border-l border-line bg-surface shadow-2xl" aria-label="实验秘书">
          <header className="flex items-center gap-2 border-b border-line px-3 py-2 text-sm">
            <Bot size={15} className="text-mine" /><span className="flex-1 font-medium">实验秘书</span>
            <button onClick={() => { setChatId(null); sessionStorage.removeItem('expdash-drawer-chat'); setSession((n) => n + 1) }} className="text-xs text-fg-3 hover:text-fg">新对话</button>
            <button onClick={() => setOpen(false)} className="text-fg-3 hover:text-fg" aria-label="关闭"><X size={16} /></button>
          </header>
          <div className="min-h-0 flex-1">
            <AssistantChat key={session} compact chatId={chatId}
              onChatId={(id) => { setChatId(id); sessionStorage.setItem('expdash-drawer-chat', id) }} />
          </div>
        </aside>
      )}
    </>
  )
}

export function PageHeader({ title, sub, actions }: { title: React.ReactNode; sub?: React.ReactNode; actions?: React.ReactNode }) {
  return (
    <div className="flex flex-wrap items-end justify-between gap-3 px-6 pb-4 pt-6">
      <div className="min-w-0">
        <h1 className="text-xl font-semibold tracking-tight">{title}</h1>
        {sub && <div className="mt-1 text-[13px] text-fg-2">{sub}</div>}
      </div>
      {actions && <div className="flex items-center gap-2">{actions}</div>}
    </div>
  )
}
