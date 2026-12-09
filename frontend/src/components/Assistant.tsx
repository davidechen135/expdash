import { useEffect, useRef, useState } from 'react'
import { Link, useLocation } from 'react-router-dom'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import clsx from 'clsx'
import { AlertTriangle, Bot, ChevronDown, ChevronRight, Database, FilePlus2, Loader2, Send, Square, Wrench } from 'lucide-react'
import { assistantApi, fsApi, type AsstPart, type AsstTurn } from '../api'
import { renderMd } from './Notes'
import { Empty } from './ui'

const TOOL_LABEL: Record<string, string> = {
  overview: '查看服务器状态', list_runs: '列出任务', run_info: '查看任务详情', read_log: '读日志', list_results: '列出结果',
  get_result: '读取结果', compare_results: '对齐对比结果', list_models: '列出模型', model_info: '查看模型', list_experiments: '列出实验',
  experiment_info: '查看实验', list_references_and_views: '查看参照值与视图', list_files: '浏览目录', read_file: '读文件',
  search_notes: '搜索笔记', list_archive: '查看本机存档', calculate: '计算', archive_files: '存到本机', save_report: '保存为笔记',
  create_board: '新建拼版',
}

const EXAMPLES = [
  '现在各服务器上有哪些任务在跑？有没有失败或卡住的？',
  '总结一下最近一次评测结果，和参照值比一比',
  '把各服务器 results 目录下最新的结果都存到本地',
  '整理一份这周的实验进展周报，存成笔记',
]

function argText(input?: Record<string, unknown>): string {
  if (!input) return ''
  const v = Object.entries(input).filter(([, x]) => x != null && x !== '').map(([k, x]) =>
    typeof x === 'string' ? (k === 'path' ? x.split('/').slice(-2).join('/') : x) : k === 'files' || k === 'items' ? `${(x as unknown[]).length} 项` : k === 'markdown' || k === 'rows' ? '' : JSON.stringify(x))
  return v.filter(Boolean).join(' · ').slice(0, 120)
}

function SourceLink({ s }: { s: string }) {
  const i = s.indexOf(':')
  if (i < 0 || s.startsWith('参照值')) return <span className="rounded bg-surface-2 px-1 font-mono">{s}</span>
  const server = s.slice(0, i), path = s.slice(i + 1)
  return <a href={fsApi.rawUrl(server, path)} target="_blank" rel="noreferrer" title={s}
    className="rounded bg-surface-2 px-1 font-mono hover:text-fg hover:underline">{server}:{path.split('/').slice(-2).join('/')}</a>
}

function ToolChip({ p, running }: { p: AsstPart; running?: boolean }) {
  const [open, setOpen] = useState(false)
  return (
    <div className={clsx('rounded-lg border text-xs', p.is_error ? 'border-critical/40 bg-critical/5' : p.write ? 'border-mine/40 bg-mine/5' : 'border-line bg-surface-2/40')}>
      <button onClick={() => setOpen(!open)} className="flex w-full items-center gap-1.5 px-2 py-1 text-left text-fg-2" disabled={running}>
        {running ? <Loader2 size={12} className="animate-spin" /> : p.write ? <FilePlus2 size={12} className="text-mine" /> : <Wrench size={12} className="text-fg-3" />}
        <span className="font-medium">{TOOL_LABEL[p.name ?? ''] ?? p.name}</span>
        <span className="min-w-0 flex-1 truncate text-fg-3">{argText(p.input)}</span>
        {p.is_error && <span className="text-critical-text">失败</span>}
        {!running && (open ? <ChevronDown size={12} /> : <ChevronRight size={12} />)}
      </button>
      {!!p.sources?.length && <div className="flex flex-wrap gap-1 px-2 pb-1 text-[11px] text-fg-3">{p.sources.slice(0, 8).map((s) => <SourceLink key={s} s={s} />)}</div>}
      {open && p.result && <pre className="max-h-60 overflow-auto whitespace-pre-wrap break-all border-t border-line px-2 py-1.5 font-mono text-[11px] text-fg-3">{p.result}</pre>}
    </div>
  )
}

function Turn({ t, live }: { t: AsstTurn; live?: { runningTool: string | null } }) {
  return (
    <div className="space-y-2">
      <div className="ml-auto w-fit max-w-[85%] whitespace-pre-wrap rounded-2xl rounded-br-sm bg-mine px-3 py-2 text-sm text-white">{t.user}</div>
      <div className="space-y-1.5">
        {t.parts.map((p, i) => p.kind === 'tool'
          ? <ToolChip key={i} p={p} />
          : <div key={i} className="markdown text-sm" dangerouslySetInnerHTML={{ __html: renderMd(p.text ?? '') }} />)}
        {live?.runningTool && <ToolChip p={{ kind: 'tool', name: live.runningTool }} running />}
        {live && !live.runningTool && !t.parts.length && <div className="flex items-center gap-1.5 text-xs text-fg-3"><Loader2 size={12} className="animate-spin" /> 思考中…</div>}
        {t.error && <div className="flex items-start gap-1.5 rounded-lg bg-critical/10 px-2 py-1.5 text-xs text-critical-text"><AlertTriangle size={13} className="mt-0.5 shrink-0" />{t.error}</div>}
        {t.unverified?.length > 0 && (
          <div className="flex items-start gap-1.5 rounded-lg bg-warning/10 px-2 py-1.5 text-xs text-warning-text">
            <AlertTriangle size={13} className="mt-0.5 shrink-0" />
            <span>这些数字没在本次读取到的数据里直接出现：<b className="font-mono">{t.unverified.join('、')}</b>。可能是推算或笔误，使用前请核对来源。</span>
          </div>
        )}
      </div>
    </div>
  )
}

/** Chat with the 实验秘书. `chatId` null = a new chat (created on the first message). */
export function AssistantChat({ chatId, onChatId, compact }: { chatId: string | null; onChatId: (id: string) => void; compact?: boolean }) {
  const qc = useQueryClient()
  const loc = useLocation()
  const status = useQuery({ queryKey: ['assistant-status'], queryFn: assistantApi.status, staleTime: 60_000 })
  const saved = useQuery({ queryKey: ['assistant-chat', chatId], queryFn: () => assistantApi.chat(chatId!), enabled: !!chatId })
  const [turns, setTurns] = useState<AsstTurn[]>([])
  const [live, setLive] = useState<{ runningTool: string | null } | null>(null)
  const [draft, setDraft] = useState('')
  const abort = useRef<AbortController | null>(null)
  const bottom = useRef<HTMLDivElement>(null)
  const idRef = useRef(chatId)

  useEffect(() => { idRef.current = chatId; if (!chatId) setTurns([]) }, [chatId])
  useEffect(() => { if (saved.data && !live) setTurns(saved.data.log) }, [saved.data])
  useEffect(() => { bottom.current?.scrollIntoView({ block: 'end' }) }, [turns, live])

  const sendMsg = async (text: string) => {
    if (!text.trim() || live) return
    setDraft('')
    const turn: AsstTurn = { user: text, page: loc.pathname + loc.search, parts: [], unverified: [], error: null, at: Date.now() / 1000 }
    setTurns((ts) => [...ts, turn])
    setLive({ runningTool: null })
    const update = (f: (t: AsstTurn) => AsstTurn) => setTurns((ts) => [...ts.slice(0, -1), f(ts[ts.length - 1])])
    abort.current = new AbortController()
    try {
      await assistantApi.stream({ chat_id: idRef.current, message: text, page: loc.pathname + loc.search }, (e) => {
        if (e.t === 'chat') { idRef.current = e.id; onChatId(e.id) }
        else if (e.t === 'text') update((t) => {
          const parts = [...t.parts]
          const last = parts[parts.length - 1]
          if (last?.kind === 'text') parts[parts.length - 1] = { ...last, text: (last.text ?? '') + e.v }
          else parts.push({ kind: 'text', text: e.v })
          return { ...t, parts }
        })
        else if (e.t === 'tool_start') setLive({ runningTool: e.name })
        else if (e.t === 'tool_end') {
          setLive({ runningTool: null })
          update((t) => ({ ...t, parts: [...t.parts, { kind: 'tool', name: e.name, input: e.input, result: e.summary, is_error: e.is_error, sources: e.sources, write: e.write }] }))
        } else if (e.t === 'error') update((t) => ({ ...t, error: e.v }))
        else if (e.t === 'done') update((t) => ({ ...t, unverified: e.unverified }))
      }, abort.current.signal)
    } catch (err) {
      if ((err as Error).name !== 'AbortError') update((t) => ({ ...t, error: (err as Error).message }))
      else update((t) => ({ ...t, error: '已停止' }))
    } finally {
      setLive(null)
      abort.current = null
      qc.invalidateQueries({ queryKey: ['assistant-chats'] })
      qc.invalidateQueries({ queryKey: ['assistant-chat', idRef.current] })
      qc.invalidateQueries({ queryKey: ['notes'] })
      qc.invalidateQueries({ queryKey: ['boards'] })
      qc.invalidateQueries({ queryKey: ['archive'] })
    }
  }

  const notReady = status.data && !status.data.configured
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className={clsx('min-h-0 flex-1 space-y-5 overflow-auto', compact ? 'px-3 py-3' : 'px-5 py-4')}>
        {notReady && (
          <div className="rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-xs leading-relaxed text-fg-2">
            {status.data?.engine === 'claude-code' ? <>
              <div className="mb-1 font-medium text-warning-text">找不到 Claude Code</div>
              实验秘书通过本机的 Claude Code（<code className="rounded bg-surface-2 px-1">claude</code> 命令）运行。请确认已安装并登录，然后重启 <code className="rounded bg-surface-2 px-1">./start.sh</code>。
            </> : <>
              <div className="mb-1 font-medium text-warning-text">还没有配置 Claude API 凭据</div>
              在终端运行 <code className="rounded bg-surface-2 px-1">ant auth login</code>（浏览器登录 Claude Console 账号），或者设置环境变量 <code className="rounded bg-surface-2 px-1">ANTHROPIC_API_KEY</code>，然后重启 <code className="rounded bg-surface-2 px-1">./start.sh</code>。
            </>}
          </div>
        )}
        {!turns.length && (
          <div className={clsx('space-y-3', compact ? 'pt-2' : 'pt-6')}>
            <div className="flex items-center gap-2 text-sm font-medium"><Bot size={18} className="text-mine" /> 实验秘书</div>
            <p className="text-xs leading-relaxed text-fg-3">
              帮你查任务、日志、结果、模型和实验，做对比和总结，把服务器上的结果存到本机。所有数字都来自它实际读到的数据，并标出来源；回答里没有出处的数字会被标黄提醒。
              它只能读服务器，不能改或删任何文件和记录，只会新增本机存档、笔记和拼版。
            </p>
            <div className="grid gap-1.5">
              {EXAMPLES.map((x) => (
                <button key={x} onClick={() => sendMsg(x)} disabled={!!notReady}
                  className="rounded-lg border border-line px-3 py-1.5 text-left text-xs text-fg-2 hover:border-mine/50 hover:text-fg disabled:opacity-50">{x}</button>
              ))}
            </div>
          </div>
        )}
        {saved.isLoading && <Empty>加载对话…</Empty>}
        {turns.map((t, i) => <Turn key={i} t={t} live={live && i === turns.length - 1 ? live : undefined} />)}
        <div ref={bottom} />
      </div>
      <form onSubmit={(e) => { e.preventDefault(); sendMsg(draft) }} className="border-t border-line p-2">
        <div className="flex items-end gap-2 rounded-xl border border-line bg-surface px-2 py-1.5 focus-within:border-mine/50">
          <textarea value={draft} onChange={(e) => setDraft(e.target.value)} rows={compact ? 2 : 3} aria-label="给实验秘书的消息"
            onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); sendMsg(draft) } }}
            placeholder="问点什么，例如「昨天的评测结果怎么样？」（Enter 发送，Shift+Enter 换行）"
            className="min-h-0 flex-1 resize-none bg-transparent text-sm outline-none" />
          {live
            ? <button type="button" onClick={() => abort.current?.abort()} className="rounded-lg bg-surface-2 p-1.5 text-fg-2 hover:text-fg" aria-label="停止"><Square size={15} /></button>
            : <button type="submit" disabled={!draft.trim() || !!notReady} className="rounded-lg bg-mine p-1.5 text-white disabled:opacity-40" aria-label="发送"><Send size={15} /></button>}
        </div>
        <div className="mt-1 px-1 text-[10px] text-fg-3">{status.data?.engine === 'claude-code' ? '通过你的 Claude Code 登录运行，提问和它读到的数据会发给 Claude 处理' : `提问和它读到的数据会发给 Claude API（${status.data?.model ?? '…'}）处理`} · <Link to="/assistant" className="hover:underline"><Database size={10} className="inline" /> 本机存档与历史对话</Link></div>
      </form>
    </div>
  )
}
