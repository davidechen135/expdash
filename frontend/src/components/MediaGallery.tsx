import { useEffect, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import clsx from 'clsx'
import { ChevronLeft, ChevronRight, Film, Image as ImageIcon, X } from 'lucide-react'
import { m3Api, mediaUrl, type MediaItem } from '../api'
import { fmtBytes } from '../lib/format'
import { Button, Empty } from './ui'

const PAGE = 24

/** Videos / images found near a run. Videos only load when opened (each byte comes over SSH). */
export function MediaGallery({ server, path }: { server: string; path: string }) {
  const q = useQuery({ queryKey: ['media', server, path], queryFn: () => m3Api.runMedia(server, path), staleTime: 60_000 })
  const [page, setPage] = useState(0)
  const [open, setOpen] = useState<number | null>(null)
  const [filter, setFilter] = useState('')

  const items = (q.data?.items ?? []).filter((m) => !filter || m.path.toLowerCase().includes(filter.toLowerCase()))
  const pages = Math.max(1, Math.ceil(items.length / PAGE))
  const slice = items.slice(page * PAGE, page * PAGE + PAGE)

  useEffect(() => {
    if (open == null) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(null)
      if (e.key === 'ArrowRight') setOpen((i) => (i == null ? i : Math.min(items.length - 1, i + 1)))
      if (e.key === 'ArrowLeft') setOpen((i) => (i == null ? i : Math.max(0, i - 1)))
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, items.length])

  if (q.isLoading) return <Empty>正在查找视频和图片…</Empty>
  if (q.isError) return <Empty>{String((q.error as Error).message)}</Empty>
  const d = q.data!
  if (!d.total)
    return (
      <div className="px-4 py-6 text-center text-sm text-fg-3">
        没有找到视频或图片。查找过的目录：
        <ul className="mt-2 space-y-0.5 font-mono text-xs">{d.dirs.map((x) => <li key={x}>{x}</li>)}</ul>
      </div>
    )

  const cur = open != null ? items[open] : null
  return (
    <div>
      <div className="flex flex-wrap items-center gap-2 border-b border-line px-4 py-2 text-xs text-fg-2">
        <span>共 {d.total} 个文件{d.total > d.items.length && `（显示前 ${d.items.length} 个）`}</span>
        <input value={filter} onChange={(e) => { setFilter(e.target.value); setPage(0) }} placeholder="按文件名筛选"
          className="w-40 rounded-md border border-line bg-surface px-2 py-1 text-xs outline-none focus:border-mine/60" />
        <span className="ml-auto flex items-center gap-1">
          <Button onClick={() => setPage(Math.max(0, page - 1))} disabled={page === 0}><ChevronLeft size={13} /></Button>
          <span className="tabular px-1">{page + 1} / {pages}</span>
          <Button onClick={() => setPage(Math.min(pages - 1, page + 1))} disabled={page >= pages - 1}><ChevronRight size={13} /></Button>
        </span>
      </div>
      <div className="grid grid-cols-2 gap-2 p-3 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-6">
        {slice.map((m, i) => (
          <Tile key={m.path} m={m} server={server} onOpen={() => setOpen(page * PAGE + i)} />
        ))}
      </div>
      {cur && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-6" onClick={() => setOpen(null)}>
          <div className="flex max-h-full w-full max-w-5xl flex-col overflow-hidden rounded-xl bg-surface" onClick={(e) => e.stopPropagation()}>
            <div className="flex items-center gap-2 border-b border-line px-3 py-2 text-xs">
              <span className="truncate font-mono" title={cur.path}>{cur.path.split('/').slice(-2).join('/')}</span>
              <span className="text-fg-3">{fmtBytes(cur.size)} · {open! + 1}/{items.length}</span>
              <span className="ml-auto flex gap-1">
                <Button onClick={() => setOpen(Math.max(0, open! - 1))} disabled={open === 0}><ChevronLeft size={13} /> 上一个</Button>
                <Button onClick={() => setOpen(Math.min(items.length - 1, open! + 1))} disabled={open === items.length - 1}>下一个 <ChevronRight size={13} /></Button>
                <Button onClick={() => setOpen(null)}><X size={13} /></Button>
              </span>
            </div>
            <div className="flex min-h-0 flex-1 items-center justify-center bg-black">
              {cur.kind === 'video' ? (
                <video key={cur.path} src={mediaUrl(server, cur.path)} controls autoPlay className="max-h-[75vh] max-w-full" />
              ) : (
                <img src={mediaUrl(server, cur.path)} alt={cur.path} className="max-h-[75vh] max-w-full object-contain" />
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

function Tile({ m, server, onOpen }: { m: MediaItem; server: string; onOpen: () => void }) {
  const name = m.path.split('/').pop()
  return (
    <button onClick={onOpen} className="group overflow-hidden rounded-lg border border-line bg-surface-2/40 text-left hover:border-mine/50" title={m.path}>
      <div className="flex aspect-video items-center justify-center bg-surface-2">
        {m.kind === 'image' ? (
          <img src={mediaUrl(server, m.path)} alt={name} loading="lazy" className="h-full w-full object-cover" />
        ) : (
          <Film size={28} className="text-fg-3 group-hover:text-mine" aria-hidden />
        )}
      </div>
      <div className={clsx('flex items-center gap-1 px-2 py-1 text-[11px]')}>
        {m.kind === 'video' ? <Film size={11} className="shrink-0 text-fg-3" /> : <ImageIcon size={11} className="shrink-0 text-fg-3" />}
        <span className="truncate font-mono">{name}</span>
        <span className="ml-auto shrink-0 text-fg-3">{fmtBytes(m.size)}</span>
      </div>
    </button>
  )
}
