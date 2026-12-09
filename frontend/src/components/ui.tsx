import clsx from 'clsx'
import { Activity, AlertTriangle, CheckCircle2, CircleSlash, CircleStop, Loader2, XCircle } from 'lucide-react'
import type { ReactNode } from 'react'
import type { RunStatus, Status } from '../api'

export function Card({ title, actions, children, className, bodyClass }: {
  title?: ReactNode
  actions?: ReactNode
  children: ReactNode
  className?: string
  bodyClass?: string
}) {
  return (
    <section className={clsx('rounded-xl border border-line bg-surface', className)}>
      {(title || actions) && (
        <header className="flex items-center justify-between gap-3 border-b border-line px-4 py-2.5">
          <h2 className="text-[13px] font-semibold text-fg">{title}</h2>
          {actions && <div className="flex items-center gap-2">{actions}</div>}
        </header>
      )}
      <div className={clsx('p-4', bodyClass)}>{children}</div>
    </section>
  )
}

const STATUS: Record<Status | 'stale', { label: string; icon: typeof CheckCircle2; cls: string }> = {
  online: { label: '在线', icon: CheckCircle2, cls: 'text-good-text bg-good/10' },
  offline: { label: '离线', icon: XCircle, cls: 'text-critical-text bg-critical/10' },
  stale: { label: '离线·旧数据', icon: AlertTriangle, cls: 'text-warning-text bg-warning/15' },
  unknown: { label: '连接中', icon: Loader2, cls: 'text-fg-2 bg-surface-2' },
  disabled: { label: '未接入', icon: CircleSlash, cls: 'text-fg-3 bg-surface-2' },
}

export function StatusBadge({ status, stale }: { status: Status; stale?: boolean }) {
  const s = STATUS[status === 'offline' && stale ? 'stale' : status]
  const Icon = s.icon
  return (
    <span className={clsx('inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium', s.cls)}>
      <Icon size={13} className={status === 'unknown' ? 'animate-spin' : undefined} aria-hidden />
      {s.label}
    </span>
  )
}

export function StatusDot({ status }: { status: Status }) {
  const color = { online: 'bg-good', offline: 'bg-critical', unknown: 'bg-fg-3', disabled: 'bg-track' }[status]
  return <span className={clsx('inline-block size-2 shrink-0 rounded-full', color)} aria-label={STATUS[status].label} />
}

/** Horizontal meter. `warn`/`crit` thresholds switch to status colours (always with an icon). */
export function Meter({ value, warn, crit, className, color = 'bg-mine', height = 'h-1.5' }: {
  value: number | null | undefined
  warn?: number
  crit?: number
  className?: string
  color?: string
  height?: string
}) {
  const v = value == null ? 0 : Math.max(0, Math.min(100, value))
  const fill = crit != null && v >= crit ? 'bg-critical' : warn != null && v >= warn ? 'bg-warning' : color
  return (
    <div className={clsx('w-full overflow-hidden rounded-full bg-track', height, className)}>
      <div className={clsx('h-full rounded-full transition-[width] duration-500', fill)} style={{ width: `${v}%` }} />
    </div>
  )
}

export function Owner({ kind }: { kind: 'mine' | 'others' | 'free' | 'mixed' | 'busy' }) {
  const map = {
    mine: { label: '我的', cls: 'text-mine bg-mine/10' },
    others: { label: '他人', cls: 'text-other bg-other/10' },
    mixed: { label: '共用', cls: 'text-fg-2 bg-surface-2' },
    free: { label: '空闲', cls: 'text-fg-3 bg-surface-2' },
    busy: { label: '占用', cls: 'text-fg-2 bg-surface-2' },
  }[kind]
  return <span className={clsx('rounded px-1.5 py-px text-[11px] font-medium', map.cls)}>{map.label}</span>
}

export function Kpi({ label, value, sub, tone }: {
  label: string
  value: ReactNode
  sub?: ReactNode
  tone?: 'warn' | 'crit'
}) {
  return (
    <div className="rounded-xl border border-line bg-surface px-4 py-3">
      <div className="flex items-center gap-1.5 text-xs text-fg-2">
        {tone && <AlertTriangle size={13} className={tone === 'crit' ? 'text-critical' : 'text-warning'} aria-hidden />}
        {label}
      </div>
      <div className="tabular mt-1 text-2xl font-semibold tracking-tight">{value}</div>
      {sub && <div className="mt-0.5 text-xs text-fg-3">{sub}</div>}
    </div>
  )
}

export function Segmented<T extends string>({ value, options, onChange }: {
  value: T
  options: { value: T; label: ReactNode; title?: string }[]
  onChange: (v: T) => void
}) {
  return (
    <div className="inline-flex rounded-lg bg-surface-2 p-0.5 text-xs" role="tablist">
      {options.map((o) => (
        <button
          key={o.value}
          role="tab"
          aria-selected={value === o.value}
          title={o.title}
          onClick={() => onChange(o.value)}
          className={clsx(
            'rounded-md px-2.5 py-1 font-medium transition-colors',
            value === o.value ? 'bg-surface text-fg shadow-sm' : 'text-fg-2 hover:text-fg',
          )}
        >
          {o.label}
        </button>
      ))}
    </div>
  )
}

export function Empty({ children }: { children: ReactNode }) {
  return <div className="py-6 text-center text-sm text-fg-3">{children}</div>
}

export const RUN_STATUS: Record<RunStatus, { label: string; icon: typeof CheckCircle2; cls: string }> = {
  running: { label: '运行中', icon: Activity, cls: 'text-mine bg-mine/10' },
  stalled: { label: '疑似卡住', icon: AlertTriangle, cls: 'text-warning-text bg-warning/15' },
  failed: { label: '失败', icon: XCircle, cls: 'text-critical-text bg-critical/10' },
  completed: { label: '完成', icon: CheckCircle2, cls: 'text-good-text bg-good/10' },
  ended: { label: '已结束', icon: CircleStop, cls: 'text-fg-2 bg-surface-2' },
}

export function RunStatusBadge({ status, title }: { status: RunStatus; title?: string }) {
  const s = RUN_STATUS[status]
  const Icon = s.icon
  return (
    <span title={title} className={clsx('inline-flex items-center gap-1 whitespace-nowrap rounded-full px-2 py-0.5 text-xs font-medium', s.cls)}>
      <Icon size={13} className={status === 'running' ? 'animate-pulse' : undefined} aria-hidden />
      {s.label}
    </span>
  )
}

export function Button({ children, onClick, disabled, active, title, className }: {
  children: ReactNode
  onClick?: () => void
  disabled?: boolean
  active?: boolean
  title?: string
  className?: string
}) {
  return (
    <button
      onClick={onClick}
      disabled={disabled}
      title={title}
      aria-pressed={active}
      className={clsx(
        'inline-flex items-center gap-1.5 whitespace-nowrap rounded-lg border px-2.5 py-1 text-[12px] transition-colors disabled:opacity-50',
        active ? 'border-mine/40 bg-mine/10 text-mine' : 'border-line bg-surface text-fg-2 hover:text-fg',
        className,
      )}
    >
      {children}
    </button>
  )
}
