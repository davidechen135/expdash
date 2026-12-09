import { createContext, useContext, useState } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import clsx from 'clsx'
import { Check, ClipboardCopy } from 'lucide-react'
import { Button, Empty } from '../components/ui'
import { cssVar } from './theme'

/** Shared pieces for comparison pages: up to 8 selected items, each keeping its color slot. */
export const MAX = 8
export const slotColor = (slot: number) => cssVar(`--series-${(slot % MAX) + 1}`)
export const SHAPES = ['circle', 'diamond', 'triangle', 'rect', 'pin', 'roundRect', 'arrow', 'circle']

export type Sel = { slot: number; id: string }

type ParamsPair = [URLSearchParams, (p: URLSearchParams, opts?: { replace?: boolean }) => void]
/** When set, comparison components read/write these params instead of the page URL (used by board panels). */
export const ParamsCtx = createContext<ParamsPair | null>(null)
export function useUrlParams(): ParamsPair {
  const ctx = useContext(ParamsCtx)
  const [params, setParams] = useSearchParams()
  return ctx ?? [params, (p, o) => setParams(p, o)]
}

/** Selected items live in the URL as `slot:id`, so a link reproduces the comparison and colors stay with their item. */
export function useSelection(param: string): [Sel[], (id: string) => void, (next: Sel[]) => void] {
  const [params, setParams] = useUrlParams()
  const sel: Sel[] = params.getAll(param).map((v) => {
    const i = v.indexOf(':')
    return { slot: Number(v.slice(0, i)) || 0, id: v.slice(i + 1) }
  })
  const write = (next: Sel[]) => {
    const p = new URLSearchParams(params)
    p.delete(param)
    next.forEach((s) => p.append(param, `${s.slot}:${s.id}`))
    setParams(p, { replace: true })
  }
  const toggle = (id: string) => {
    if (sel.some((s) => s.id === id)) return write(sel.filter((s) => s.id !== id))
    if (sel.length >= MAX) return
    const used = new Set(sel.map((s) => s.slot))
    const slot = [...Array(MAX).keys()].find((i) => !used.has(i)) ?? 0
    write([...sel, { slot, id }])
  }
  return [sel, toggle, write]
}

/** While nothing is chosen the defaults are shown; the first click turns the defaults into a real selection. */
export function pick(sel: Sel[], effective: Sel[], id: string, toggle: (id: string) => void, set: (next: Sel[]) => void) {
  if (sel.length) return toggle(id)
  if (effective.some((s) => s.id === id)) return set(effective.filter((s) => s.id !== id))
  if (effective.length >= MAX) return
  const used = new Set(effective.map((s) => s.slot))
  set([...effective, { slot: [...Array(MAX).keys()].find((i) => !used.has(i)) ?? 0, id }])
}

/** Legend marker; with `shape` it matches the dot-plot symbol of the slot (circle, diamond, triangle, square, …). */
export function Swatch({ slot, shape }: { slot: number; shape?: boolean }) {
  const color = slotColor(slot)
  const kind = shape ? SHAPES[slot % SHAPES.length] : 'circle'
  const d = kind === 'diamond' ? 'M5 0L10 5L5 10L0 5Z' : kind === 'triangle' ? 'M5 0.5L9.8 9.5H0.2Z' : kind === 'rect' || kind === 'roundRect' ? 'M1 1H9V9H1Z' : kind === 'pin' ? 'M5 0A4 4 0 0 1 9 4C9 7 5 10 5 10C5 10 1 7 1 4A4 4 0 0 1 5 0Z' : kind === 'arrow' ? 'M5 0L10 10L5 7.5L0 10Z' : ''
  return (
    <svg width="10" height="10" viewBox="0 0 10 10" className="shrink-0" aria-hidden>
      {d ? <path d={d} fill={color} /> : <circle cx="5" cy="5" r="5" fill={color} />}
    </svg>
  )
}

export function Picker<T extends { id: string }>({ items, sel, toggle, render, empty, filterText }: {
  items: T[]
  sel: Sel[]
  toggle: (id: string) => void
  render: (it: T) => React.ReactNode
  empty: string
  filterText: (it: T) => string
}) {
  const [q, setQ] = useState('')
  const shown = items.filter((it) => !q || filterText(it).toLowerCase().includes(q.toLowerCase()))
  return (
    <div>
      <div className="flex items-center gap-2 border-b border-line px-3 py-2">
        <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="筛选"
          className="w-full rounded-md border border-line bg-surface px-2 py-1 text-xs outline-none focus:border-mine/60" />
        <span className="shrink-0 text-[11px] text-fg-3">已选 {sel.length}/{MAX}</span>
      </div>
      {!items.length ? <Empty>{empty}</Empty> : (
        <ul className="max-h-72 overflow-auto py-1">
          {shown.map((it) => {
            const s = sel.find((x) => x.id === it.id)
            return (
              <li key={it.id}>
                <button onClick={() => toggle(it.id)} disabled={!s && sel.length >= MAX}
                  className={clsx('flex w-full items-center gap-2 px-3 py-1.5 text-left text-[13px] hover:bg-surface-2/60 disabled:opacity-40', s && 'bg-surface-2/50')}>
                  <span className={clsx('flex h-4 w-4 shrink-0 items-center justify-center rounded border', s ? 'border-transparent' : 'border-line')}
                    style={s ? { background: slotColor(s.slot) } : undefined}>
                    {s && <Check size={11} className="text-white" />}
                  </span>
                  <span className="min-w-0 flex-1">{render(it)}</span>
                </button>
              </li>
            )
          })}
        </ul>
      )}
    </div>
  )
}

export function CopyButton({ text, label = '复制为 Markdown' }: { text: () => string; label?: string }) {
  const [ok, setOk] = useState(false)
  return (
    <Button onClick={() => navigator.clipboard?.writeText(text()).then(() => { setOk(true); setTimeout(() => setOk(false), 1200) })}>
      {ok ? <Check size={13} /> : <ClipboardCopy size={13} />} {ok ? '已复制' : label}
    </Button>
  )
}

/** Drop the leading " / "-separated parts every label shares (usually the model name). */
export function shortLabels(items: { id: string; label: string }[]): Record<string, string> {
  const parts = items.map((i) => i.label.split(' / '))
  let n = 0
  while (items.length > 1 && parts.every((p) => p.length > n + 1 && p[n] === parts[0][n])) n++
  return Object.fromEntries(items.map((i, k) => [i.id, parts[k].slice(n).join(' / ')]))
}

export function Legend({ items }: { items: { label: string; color: string; href?: string }[] }) {
  return (
    <div className="flex flex-wrap gap-x-4 gap-y-1 border-b border-line px-4 py-2 text-xs">
      {items.map((it) => (
        <span key={it.label} className="inline-flex min-w-0 items-center gap-1.5">
          <span className="h-2.5 w-2.5 shrink-0 rounded-full" style={{ background: it.color }} />
          {it.href ? <Link to={it.href} className="truncate hover:underline">{it.label}</Link> : <span className="truncate">{it.label}</span>}
        </span>
      ))}
    </div>
  )
}

