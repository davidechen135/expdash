import { useEffect, useMemo, useRef, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import clsx from 'clsx'
import { ChevronRight, Download, File, FileText, Film, Folder, Image as ImageIcon, RefreshCw } from 'lucide-react'
import { fsApi, uploadApi } from '../api'
import { fmtAgo, fmtBytes } from '../lib/format'
import { renderMd } from './Notes'
import { ParsedView } from './ParsedView'
import { Empty, Segmented } from './ui'

export type FileSrc = { kind: 'remote'; server: string; path: string } | { kind: 'upload'; id: string; name: string }

const EXT = {
  image: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg'],
  video: ['mp4', 'webm', 'mov', 'm4v', 'mkv', 'ogv'],
  audio: ['mp3', 'wav', 'ogg', 'flac', 'm4a'],
  pdf: ['pdf'],
  md: ['md', 'markdown'],
  docx: ['docx'],
  office: ['doc', 'ppt', 'pptx', 'xls', 'xlsx', 'odt', 'odp', 'ods', 'rtf'],
  html: ['html', 'htm'],
  data: ['json', 'jsonl', 'yaml', 'yml', 'csv', 'tsv'],
}
type Kind = keyof typeof EXT | 'text'

export const extOf = (name: string) => (name.includes('.') ? name.split('.').pop()!.toLowerCase() : '')
export function kindOf(name: string): Kind {
  const e = extOf(name)
  for (const [k, list] of Object.entries(EXT)) if (list.includes(e)) return k as Kind
  return 'text'
}
export function FileIcon({ name, size = 14 }: { name: string; size?: number }) {
  const k = kindOf(name)
  const I = k === 'image' ? ImageIcon : k === 'video' ? Film : k === 'text' ? File : FileText
  return <I size={size} className="shrink-0 text-fg-3" aria-hidden />
}

export const srcName = (s: FileSrc) => (s.kind === 'remote' ? s.path.split('/').pop() ?? s.path : s.name)
export const srcUrl = (s: FileSrc) => (s.kind === 'remote' ? fsApi.rawUrl(s.server, s.path) : uploadApi.rawUrl(s.id))

const TEXT_MAX = 4 * 1024 * 1024

/** First TEXT_MAX bytes as text, plus the full size when the file is longer. */
async function fetchText(url: string): Promise<{ text: string; size: number | null; binary: boolean }> {
  const r = await fetch(url, { headers: { Range: `bytes=0-${TEXT_MAX - 1}` } })
  if (!r.ok) throw new Error((await r.json().catch(() => null))?.detail ?? `${r.status}`)
  const buf = new Uint8Array(await r.arrayBuffer())
  const total = r.headers.get('content-range')?.split('/')[1]
  const binary = buf.subarray(0, 8000).includes(0)
  return { text: new TextDecoder().decode(buf), size: total ? Number(total) : null, binary }
}

/** Resolve a markdown-relative link against the file's directory (remote files only). */
function resolveRel(dir: string, rel: string): string | null {
  if (/^([a-z]+:|\/\/|#|data:)/i.test(rel)) return null
  const parts = (rel.startsWith('/') ? [] : dir.split('/')).concat(rel.split('/'))
  const out: string[] = []
  for (const p of parts) {
    if (p === '..') out.pop()
    else if (p !== '.' && p !== '') out.push(p)
  }
  return (dir.startsWith('~') && !rel.startsWith('/') ? '' : '/') + out.join('/')
}

function Markdown({ src, text }: { src: FileSrc; text: string }) {
  const html = useMemo(() => {
    const doc = new DOMParser().parseFromString(renderMd(text), 'text/html')
    if (src.kind === 'remote') {
      const dir = src.path.slice(0, src.path.lastIndexOf('/'))
      doc.querySelectorAll('img[src]').forEach((el) => {
        const p = resolveRel(dir, el.getAttribute('src')!)
        if (p) el.setAttribute('src', fsApi.rawUrl(src.server, p))
      })
    }
    doc.querySelectorAll('a[href]').forEach((el) => { el.setAttribute('target', '_blank'); el.setAttribute('rel', 'noreferrer') })
    return doc.body.innerHTML
  }, [src, text])
  return <div className="markdown px-5 py-4 text-sm" dangerouslySetInnerHTML={{ __html: html }} />
}

function Docx({ url }: { url: string }) {
  const ref = useRef<HTMLDivElement>(null)
  const [err, setErr] = useState<string | null>(null)
  const [busy, setBusy] = useState(true)
  useEffect(() => {
    let dead = false
    setBusy(true)
    setErr(null)
    ;(async () => {
      try {
        const r = await fetch(url)
        if (!r.ok) throw new Error((await r.json().catch(() => null))?.detail ?? `${r.status}`)
        const buf = await r.arrayBuffer()
        const { renderAsync } = await import('docx-preview')
        if (dead || !ref.current) return
        ref.current.innerHTML = ''
        await renderAsync(buf, ref.current, undefined, { inWrapper: true, ignoreLastRenderedPageBreak: true, breakPages: true, useBase64URL: true })
      } catch (e) {
        if (!dead) setErr((e as Error).message || 'Word 文档解析失败')
      } finally {
        if (!dead) setBusy(false)
      }
    })()
    return () => { dead = true }
  }, [url])
  return (
    <div className="docx-host">
      {busy && <Empty>加载 Word 文档…</Empty>}
      {err && <Empty>{err}</Empty>}
      <div ref={ref} />
    </div>
  )
}

function TextLike({ src, kind }: { src: FileSrc; kind: 'md' | 'html' | 'text' | 'data' }) {
  const url = srcUrl(src)
  const q = useQuery({ queryKey: ['file-text', url], queryFn: () => fetchText(url), staleTime: 60_000 })
  const [mode, setMode] = useState<'parsed' | 'raw'>(kind === 'data' ? 'parsed' : 'raw')
  const parsed = useQuery({
    queryKey: ['file-parsed', url],
    queryFn: () => (src.kind === 'remote' ? fsApi.parse(src.server, src.path) : uploadApi.parse(src.id)),
    enabled: kind === 'data' && mode === 'parsed',
    staleTime: 60_000,
  })
  if (q.isLoading) return <Empty>加载中…</Empty>
  if (q.isError) return <Empty>{(q.error as Error).message}</Empty>
  const { text, size, binary } = q.data!
  if (binary) return <Unsupported src={src} why="二进制文件，不能按文本预览" />
  const trunc = size != null && size > TEXT_MAX && <div className="px-4 pt-2 text-[11px] text-fg-3">只显示前 {fmtBytes(TEXT_MAX)}（共 {fmtBytes(size)}）</div>
  if (kind === 'md') return <>{trunc}<Markdown src={src} text={text} /></>
  if (kind === 'html') return <iframe title={srcName(src)} sandbox="" srcDoc={text} className="h-full min-h-80 w-full bg-white" />
  return (
    <>
      {kind === 'data' && (
        <div className="flex justify-end px-3 pt-2">
          <Segmented value={mode} onChange={setMode} options={[{ value: 'parsed', label: '表格' }, { value: 'raw', label: '原文' }]} />
        </div>
      )}
      {trunc}
      {kind === 'data' && mode === 'parsed' ? (
        parsed.isLoading ? <Empty>解析中…</Empty> : parsed.isError ? <Empty>{(parsed.error as Error).message}</Empty> : <div className="p-3"><ParsedView parsed={parsed.data!.parsed} /></div>
      ) : (
        <pre className="whitespace-pre-wrap break-words px-4 py-3 font-mono text-[12px] leading-relaxed text-fg-2">{text}</pre>
      )}
    </>
  )
}

function Unsupported({ src, why }: { src: FileSrc; why: string }) {
  return (
    <div className="flex flex-col items-center gap-2 px-4 py-10 text-center text-sm text-fg-3">
      <FileIcon name={srcName(src)} size={28} />
      <div>{why}</div>
      <a href={srcUrl(src)} download={srcName(src)} className="inline-flex items-center gap-1 text-mine hover:underline"><Download size={13} /> 下载到本机查看</a>
    </div>
  )
}

/** Preview any file: documents, Markdown, Word, PDF, images, video/audio, tables, plain text. */
export function FileViewer({ src, className }: { src: FileSrc; className?: string }) {
  const name = srcName(src)
  const url = srcUrl(src)
  const kind = kindOf(name)
  let body: React.ReactNode
  switch (kind) {
    case 'image': body = <div className="flex h-full items-center justify-center p-2"><img src={url} alt={name} className="max-h-full max-w-full object-contain" /></div>; break
    case 'video': body = <div className="flex h-full items-center justify-center bg-black"><video key={url} src={url} controls preload="metadata" className="max-h-full w-full" /></div>; break
    case 'audio': body = <div className="p-4"><audio src={url} controls className="w-full" /></div>; break
    case 'pdf': body = <iframe title={name} src={url} className="h-full min-h-96 w-full" />; break
    case 'docx': body = <Docx url={url} />; break
    case 'office': body = <Unsupported src={src} why={`.${extOf(name)} 暂不支持在线预览（.docx / PDF / Markdown 可以），可以另存为 .docx 或 PDF`} />; break
    default: body = <TextLike key={url} src={src} kind={kind} />
  }
  return <div className={clsx('h-full overflow-auto', className)}>{body}</div>
}

/** Read-only browser over a server's workdirs and project roots. */
export function FileBrowser({ onPick, picked }: { onPick: (server: string, path: string) => void; picked?: string }) {
  const roots = useQuery({ queryKey: ['fs-roots'], queryFn: fsApi.roots })
  const [server, setServer] = useState<string | null>(null)
  const [path, setPath] = useState<string | null>(null)
  const [filter, setFilter] = useState('')
  const cur = roots.data?.find((r) => r.server === server) ?? roots.data?.[0]
  const dir = path ?? cur?.roots[0] ?? null
  const ls = useQuery({ queryKey: ['fs-ls', cur?.server, dir], queryFn: () => fsApi.ls(cur!.server, dir!), enabled: !!cur && !!dir })
  if (roots.isLoading) return <Empty>加载中…</Empty>
  if (!roots.data?.length) return <Empty>没有可浏览的服务器（需要在 config.yaml 里配置 workdirs 或项目）</Empty>
  const crumbs = (() => {
    const d = ls.data?.path ?? dir ?? ''
    const root = cur!.roots.find((r) => d === r || d.startsWith(r + '/')) ?? cur!.roots.find((r) => (ls.data?.path ?? '').startsWith(r)) ?? ''
    const shownRoot = root && d.startsWith(root) ? root : ''
    const rest = d.slice(shownRoot.length).split('/').filter(Boolean)
    const out = [{ label: shownRoot || '/', path: shownRoot || '/' }]
    rest.forEach((p, i) => out.push({ label: p, path: `${shownRoot}/${rest.slice(0, i + 1).join('/')}` }))
    return out
  })()
  const base = ls.data?.path ?? dir ?? ''
  const items = (ls.data?.items ?? []).filter((i) => !filter || i.name.toLowerCase().includes(filter.toLowerCase()))
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex flex-wrap items-center gap-2 border-b border-line px-3 py-2 text-xs">
        <select value={cur!.server} onChange={(e) => { setServer(e.target.value); setPath(null) }} aria-label="服务器"
          className="rounded-md border border-line bg-surface px-2 py-1">
          {roots.data.map((r) => <option key={r.server} value={r.server}>{r.server}</option>)}
        </select>
        <select value={cur!.roots.includes(dir ?? '') ? dir! : ''} onChange={(e) => e.target.value && setPath(e.target.value)} aria-label="起始目录"
          className="max-w-56 rounded-md border border-line bg-surface px-2 py-1">
          {!cur!.roots.includes(dir ?? '') && <option value="">起始目录…</option>}
          {cur!.roots.map((r) => <option key={r} value={r}>{r}</option>)}
        </select>
        <input value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="筛选" className="w-28 rounded-md border border-line bg-surface px-2 py-1" />
        <button onClick={() => ls.refetch()} className="ml-auto text-fg-3 hover:text-fg" aria-label="刷新"><RefreshCw size={13} className={ls.isFetching ? 'animate-spin' : undefined} /></button>
      </div>
      <div className="flex flex-wrap items-center gap-0.5 px-3 py-1.5 font-mono text-[11px] text-fg-3">
        {crumbs.map((c, i) => (
          <span key={c.path} className="inline-flex items-center gap-0.5">
            {i > 0 && <ChevronRight size={11} />}
            <button onClick={() => setPath(c.path)} className="hover:text-fg hover:underline">{c.label}</button>
          </span>
        ))}
      </div>
      <div className="min-h-0 flex-1 overflow-auto">
        {ls.isLoading ? <Empty>读取目录…</Empty> : ls.isError ? <Empty>{(ls.error as Error).message}</Empty> : !items.length ? <Empty>空目录</Empty> : (
          <ul>
            {items.map((it) => {
              const p = `${base.replace(/\/$/, '')}/${it.name}`
              return (
                <li key={it.name}>
                  <button onClick={() => (it.dir ? (setPath(p), setFilter('')) : onPick(cur!.server, p))}
                    className={clsx('flex w-full items-center gap-2 px-3 py-1 text-left text-[13px] hover:bg-surface-2/60', picked === `${cur!.server}:${p}` && 'bg-mine/10')}>
                    {it.dir ? <Folder size={14} className="shrink-0 text-mine" aria-hidden /> : <FileIcon name={it.name} />}
                    <span className="flex-1 truncate">{it.name}</span>
                    {!it.dir && <span className="tabular shrink-0 text-[11px] text-fg-3">{fmtBytes(it.size)}</span>}
                    <span className="tabular w-16 shrink-0 text-right text-[11px] text-fg-3">{fmtAgo(it.mtime)}</span>
                  </button>
                </li>
              )
            })}
          </ul>
        )}
      </div>
    </div>
  )
}
