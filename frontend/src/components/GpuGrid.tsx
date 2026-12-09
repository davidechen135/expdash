import clsx from 'clsx'
import type { Gpu, GpuProc } from '../api'
import { fmtMiB, pct } from '../lib/format'
import { Owner } from './ui'

export type OwnerKind = 'mine' | 'others' | 'free' | 'mixed' | 'busy'

export function gpuOwner(g: Gpu, procs: GpuProc[]): OwnerKind {
  const on = procs.filter((p) => p.gpu_index === g.index)
  const mine = on.some((p) => p.mine)
  const others = on.some((p) => !p.mine)
  if (mine && others) return 'mixed'
  if (mine) return 'mine'
  if (others) return 'others'
  const busy = (g.util ?? 0) >= 5 || (g.mem_used ?? 0) >= 2048
  return busy ? 'busy' : 'free' // busy but no visible process: owner unknown
}

/** Compact per-GPU tiles: utilisation (filled column) + memory bar + owner label. */
export function GpuGrid({ gpus, procs, compact }: { gpus: Gpu[]; procs: GpuProc[]; compact?: boolean }) {
  if (!gpus.length) return <div className="text-xs text-fg-3">无 GPU</div>
  return (
    <div className={clsx('grid gap-1.5', gpus.length > 1 ? 'grid-cols-4 sm:grid-cols-8' : 'grid-cols-1')}>
      {gpus.map((g) => {
        const owner = gpuOwner(g, procs)
        const util = g.util ?? 0
        const memPct = pct(g.mem_used, g.mem_total)
        const users = [...new Set(procs.filter((p) => p.gpu_index === g.index).map((p) => p.user ?? '?'))]
        const title = [
          `GPU ${g.index} · ${g.name}`,
          `利用率 ${g.util ?? '—'}%`,
          g.mem_total ? `显存 ${fmtMiB(g.mem_used)} / ${fmtMiB(g.mem_total)}` : '显存：统一内存（见主机内存）',
          g.temp != null ? `温度 ${g.temp}°C` : '',
          users.length ? `用户：${users.join(', ')}` : '',
        ].filter(Boolean).join('\n')
        return (
          <div key={g.index} title={title} className="rounded-lg border border-line bg-surface-2/60 p-1.5">
            <div className="flex items-center justify-between text-[11px] text-fg-2">
              <span className="tabular font-medium">#{g.index}</span>
              {!compact && <Owner kind={owner} />}
            </div>
            <div className="relative mt-1 h-9 overflow-hidden rounded bg-track">
              <div
                className={clsx('absolute inset-x-0 bottom-0 rounded-t-[3px] transition-[height] duration-500',
                  owner === 'mine' || owner === 'mixed' ? 'bg-mine' : owner === 'others' ? 'bg-other' : 'bg-fg-3/50')}
                style={{ height: `${Math.max(util, 0)}%` }}
              />
              <span className="tabular absolute inset-0 flex items-center justify-center text-[11px] font-semibold text-fg mix-blend-normal">
                <span className="rounded bg-surface/80 px-1">{g.util == null ? '—' : `${util}%`}</span>
              </span>
            </div>
            <div className="mt-1 h-1 overflow-hidden rounded-full bg-track" aria-label="显存">
              {memPct != null && <div className="h-full rounded-full bg-fg-2" style={{ width: `${memPct}%` }} />}
            </div>
            {compact && (
              <div
                className={clsx(
                  'mt-1 whitespace-nowrap text-center text-[10px] font-medium leading-none',
                  owner === 'mine' ? 'text-mine' : owner === 'others' ? 'text-other' : 'text-fg-3',
                )}
              >
                {{ mine: '我', others: '他人', mixed: '共用', free: '空闲', busy: '占用' }[owner]}
              </div>
            )}
          </div>
        )
      })}
    </div>
  )
}
