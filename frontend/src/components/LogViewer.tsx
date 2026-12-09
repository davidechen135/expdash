import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import clsx from 'clsx'
import { ArrowDownToLine, ChevronUp, Search, WrapText, X } from 'lucide-react'
import { runsApi, type GrepMatch } from '../api'
import { fmtBytes } from '../lib/format'
import { Button } from './ui'

const INITIAL = 256 * 1024
const EARLIER = 256 * 1024
const MAX_KEEP_CHARS = 3_000_000 // drop the oldest text past this while following
const FOLLOW_MS = 2000

const ANSI = /\x1b\[[0-9;?]*[A-Za-z]/g
// case-sensitive on purpose: "ValueError:" yes, "errors: 0" / "self._exception" no
const ERR_CS = /Traceback \(most recent call last\)|(?:^|\s)[\w.]*(?:Error|Exception|Interrupt)(?::|$)|CUDA out of memory|Segmentation fault|core dumped|^Killed|\bFATAL\b/
const ERR_CI = /(?<![0-9] )\bfailed\b/i
const isErr = (t: string) => ERR_CS.test(t) || ERR_CI.test(t)
const WARN = /\bwarn(?:ing)?\b/i

const enc = new TextEncoder()

type View = { start: number; end: number; size: number; text: string }

function toLines(text: string): string[] {
  const raw = text.split('\n')
  if (raw.length && raw[raw.length - 1] === '') raw.pop()
  return raw.map((l) => {
    const s = l.replace(ANSI, '')
    return s.includes('\r') ? s.slice(s.lastIndexOf('\r') + 1) : s
  })
}

export function LogViewer({ server, path, live, knownSize, height = '70vh' }: {
  server: string
  path: string
  live: boolean // a process is still writing: poll for new output
  knownSize?: number // size reported by the run list; triggers a fetch when it grows
  height?: string
}) {
  const [view, setView] = useState<View | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [atTail, setAtTail] = useState(true) // showing the end of the file (vs. jumped to a search hit)
  const [stick, setStick] = useState(true) // auto-scroll to bottom
  const [wrap, setWrap] = useState(true)
  const [filter, setFilter] = useState('')
  const [onlyMatches, setOnlyMatches] = useState(false)
  const [onlyErrors, setOnlyErrors] = useState(false)
  const [grepQ, setGrepQ] = useState('')
  const [grep, setGrep] = useState<{ q: string; matches: GrepMatch[] } | null>(null)
  const [grepping, setGrepping] = useState(false)
  const [target, setTarget] = useState<number | null>(null) // byte offset to scroll to
  const box = useRef<HTMLDivElement>(null)
  const busy = useRef(false)
  const scrolledTo = useRef<number | null>(null) // jump targets scroll into view once
  const viewRef = useRef<View | null>(null)
  viewRef.current = view

  const loadTail = useCallback(async () => {
    setLoading(true)
    try {
      const c = await runsApi.log(server, path, -INITIAL, INITIAL)
      setView({ start: c.start, end: c.end, size: c.size, text: c.text })
      setAtTail(true)
      setStick(true)
      setTarget(null)
      setError(null)
    } catch (e) {
      setError(String((e as Error).message ?? e))
    } finally {
      setLoading(false)
    }
  }, [server, path])

  useEffect(() => {
    setView(null)
    setGrep(null)
    loadTail()
  }, [loadTail])

  // Follow: fetch whatever was appended since `end`.
  const follow = useCallback(async () => {
    const v = viewRef.current
    if (!v || busy.current) return
    busy.current = true
    try {
      const c = await runsApi.log(server, path, v.end, 1024 * 1024)
      if (c.size < v.end) {
        await loadTail() // truncated or replaced
        return
      }
      if (c.end > v.end) {
        setView((cur) => {
          if (!cur || cur.end !== v.end) return cur
          let text = cur.text + c.text
          let start = cur.start
          if (text.length > MAX_KEEP_CHARS) {
            const cut = text.indexOf('\n', text.length - MAX_KEEP_CHARS)
            const dropped = text.slice(0, cut + 1)
            start += enc.encode(dropped).length
            text = text.slice(cut + 1)
          }
          return { start, end: c.end, size: c.size, text }
        })
      } else if (c.size !== v.size) {
        setView((cur) => (cur ? { ...cur, size: c.size } : cur))
      }
      setError(null)
    } catch (e) {
      setError(String((e as Error).message ?? e))
    } finally {
      busy.current = false
    }
  }, [server, path, loadTail])

  useEffect(() => {
    if (!live || !atTail) return
    const t = setInterval(follow, FOLLOW_MS)
    return () => clearInterval(t)
  }, [live, atTail, follow])

  useEffect(() => {
    if (atTail && knownSize != null && viewRef.current && knownSize !== viewRef.current.end) follow()
  }, [knownSize, atTail, follow])

  const loadEarlier = async () => {
    const v = viewRef.current
    if (!v || v.start === 0) return
    const el = box.current
    const prevHeight = el?.scrollHeight ?? 0
    const from = Math.max(0, v.start - EARLIER)
    setLoading(true)
    try {
      const c = await runsApi.log(server, path, from, v.start - from, from > 0)
      setStick(false)
      setView((cur) => (cur ? { ...cur, start: c.start, text: c.text + cur.text } : cur))
      // keep the viewport where it was
      requestAnimationFrame(() => {
        if (el) el.scrollTop += el.scrollHeight - prevHeight
      })
    } catch (e) {
      setError(String((e as Error).message ?? e))
    } finally {
      setLoading(false)
    }
  }

  const jumpTo = async (offset: number) => {
    const from = Math.max(0, offset - 48 * 1024)
    setLoading(true)
    try {
      const c = await runsApi.log(server, path, from, 160 * 1024, from > 0)
      setView({ start: c.start, end: c.end, size: c.size, text: c.text })
      setAtTail(c.end >= c.size)
      setStick(false)
      setTarget(offset)
    } catch (e) {
      setError(String((e as Error).message ?? e))
    } finally {
      setLoading(false)
    }
  }

  const runGrep = async () => {
    const q = grepQ.trim()
    if (!q) return
    setGrepping(true)
    try {
      const r = await runsApi.grep(server, path, q)
      setGrep({ q, matches: r.matches })
    } catch (e) {
      setError(String((e as Error).message ?? e))
    } finally {
      setGrepping(false)
    }
  }

  const lines = useMemo(() => (view ? toLines(view.text) : []), [view])
  // byte offset of each line start (only needed to locate a search hit)
  const targetLine = useMemo(() => {
    if (target == null || !view) return null
    let off = view.start
    const raw = view.text.split('\n')
    for (let i = 0; i < raw.length; i++) {
      const next = off + enc.encode(raw[i]).length + 1
      if (target < next) return i
      off = next
    }
    return null
  }, [target, view])

  const needle = filter.trim().toLowerCase()
  const shown = useMemo(() => {
    const out: { i: number; text: string; kind: 'err' | 'warn' | null; hit: boolean }[] = []
    for (let i = 0; i < lines.length; i++) {
      const text = lines[i]
      const kind = isErr(text) ? 'err' : WARN.test(text) ? 'warn' : null
      const hit = !!needle && text.toLowerCase().includes(needle)
      if (onlyErrors && !kind) continue
      if (onlyMatches && needle && !hit) continue
      out.push({ i, text, kind, hit })
    }
    return out
  }, [lines, needle, onlyMatches, onlyErrors])
  const hitCount = needle ? shown.filter((l) => l.hit).length : 0

  // auto-scroll
  useLayoutEffect(() => {
    const el = box.current
    if (!el) return
    if (targetLine != null && scrolledTo.current !== target) {
      const node = el.querySelector(`[data-line="${targetLine}"]`)
      if (node) {
        node.scrollIntoView({ block: 'center' })
        scrolledTo.current = target
      }
    } else if (stick) {
      el.scrollTop = el.scrollHeight
    }
  }, [shown, stick, targetLine, target])

  const onScroll = () => {
    const el = box.current
    if (!el) return
    const bottom = el.scrollHeight - el.scrollTop - el.clientHeight < 30
    if (bottom !== stick && atTail) setStick(bottom)
  }

  const showNumbers = view?.start === 0

  return (
    <div className="flex flex-col">
      <div className="flex flex-wrap items-center gap-2 border-b border-line px-3 py-2">
        <label className="relative">
          <Search size={13} className="pointer-events-none absolute left-2 top-1/2 -translate-y-1/2 text-fg-3" />
          <input
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            placeholder="筛选已加载内容"
            className="w-44 rounded-md border border-line bg-surface py-1 pl-7 pr-2 text-xs outline-none focus:border-mine/60"
          />
        </label>
        {needle && <span className="tabular text-xs text-fg-3">{hitCount} 处</span>}
        <Button active={onlyMatches} onClick={() => setOnlyMatches(!onlyMatches)} disabled={!needle}>只看匹配行</Button>
        <Button active={onlyErrors} onClick={() => setOnlyErrors(!onlyErrors)}>只看错误/警告</Button>
        <Button active={wrap} onClick={() => setWrap(!wrap)} title="自动换行"><WrapText size={13} /></Button>
        <div className="ml-auto flex items-center gap-2">
          <form
            className="flex items-center gap-1"
            onSubmit={(e) => {
              e.preventDefault()
              runGrep()
            }}
          >
            <input
              value={grepQ}
              onChange={(e) => setGrepQ(e.target.value)}
              placeholder="在整个文件中搜索"
              className="w-40 rounded-md border border-line bg-surface px-2 py-1 text-xs outline-none focus:border-mine/60"
            />
            <Button disabled={grepping || !grepQ.trim()}>{grepping ? '搜索中…' : '全文搜索'}</Button>
          </form>
        </div>
      </div>

      {grep && (
        <div className="max-h-48 overflow-y-auto border-b border-line bg-surface-2/50 text-xs">
          <div className="sticky top-0 flex items-center justify-between bg-surface-2 px-3 py-1 text-fg-2">
            <span>“{grep.q}” 共 {grep.matches.length}{grep.matches.length >= 500 ? '+' : ''} 处（点击跳转）</span>
            <button onClick={() => setGrep(null)} className="text-fg-3 hover:text-fg" aria-label="关闭搜索结果"><X size={13} /></button>
          </div>
          {grep.matches.length === 0 && <div className="px-3 py-2 text-fg-3">没有找到</div>}
          {grep.matches.map((m) => (
            <button key={m.offset} onClick={() => jumpTo(m.offset)} className="flex w-full gap-3 px-3 py-0.5 text-left font-mono hover:bg-mine/10">
              <span className="tabular w-14 shrink-0 text-right text-fg-3">{m.line}</span>
              <span className="truncate">{m.text}</span>
            </button>
          ))}
        </div>
      )}

      <div className="flex items-center justify-between border-b border-line bg-surface-2/40 px-3 py-1 text-[11px] text-fg-3">
        <span className="tabular">
          {view ? (
            <>
              已加载 {fmtBytes(view.end - view.start)} / 共 {fmtBytes(view.size)}
              {view.start > 0 && <> · 从第 {fmtBytes(view.start)} 处开始</>}
            </>
          ) : '加载中…'}
        </span>
        <span className="flex items-center gap-2">
          {live && atTail && (
            <span className="flex items-center gap-1 text-mine">
              <span className="size-1.5 animate-pulse rounded-full bg-mine" /> 实时跟随
            </span>
          )}
          {!atTail && <span className="text-warning-text">正在查看文件中间位置，已暂停跟随</span>}
        </span>
      </div>

      {error && <div className="border-b border-line bg-critical/8 px-3 py-1.5 text-xs text-critical-text">{error}</div>}

      <div className="relative">
        <div
          ref={box}
          onScroll={onScroll}
          style={{ height }}
          className={clsx('overflow-auto bg-surface-2/30 py-1 font-mono text-[12px] leading-[1.55]', wrap ? 'whitespace-pre-wrap break-all' : 'whitespace-pre')}
        >
          {view && view.start > 0 && (
            <div className="px-3 py-1">
              <Button onClick={loadEarlier} disabled={loading}><ChevronUp size={13} /> 加载更早的 {fmtBytes(Math.min(EARLIER, view.start))}</Button>
            </div>
          )}
          {view && lines.length === 0 && <div className="px-3 py-2 text-fg-3">（空）</div>}
          {shown.map((l) => (
            <div
              key={l.i}
              data-line={l.i}
              className={clsx(
                'flex px-3',
                l.kind === 'err' && 'bg-critical/10 text-critical-text',
                l.kind === 'warn' && 'bg-warning/10',
                l.hit && 'bg-mine/15',
                targetLine === l.i && 'outline outline-1 outline-mine',
              )}
            >
              {showNumbers && <span className="tabular mr-3 w-12 shrink-0 select-none text-right text-fg-3">{l.i + 1}</span>}
              <span className="min-w-0 flex-1">{l.text || ' '}</span>
            </div>
          ))}
        </div>
        {(!stick || !atTail) && (
          <button
            onClick={() => (atTail ? setStick(true) : loadTail())}
            className="absolute bottom-3 right-5 inline-flex items-center gap-1 rounded-full border border-line bg-surface px-3 py-1 text-xs text-fg-2 shadow-md hover:text-fg"
          >
            <ArrowDownToLine size={13} /> 跳到最新
          </button>
        )}
      </div>
    </div>
  )
}
