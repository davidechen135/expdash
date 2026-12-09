import { useState } from 'react'
import { useSearchParams } from 'react-router-dom'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import clsx from 'clsx'
import { MessageSquarePlus, Trash2 } from 'lucide-react'
import { assistantApi } from '../api'
import { AssistantChat } from '../components/Assistant'
import { FileIcon } from '../components/FileViewer'
import { PageHeader } from '../components/Layout'
import { Empty, Segmented } from '../components/ui'
import { fmtAgo, fmtBytes } from '../lib/format'

export function AssistantPage() {
  const qc = useQueryClient()
  const [params, setParams] = useSearchParams()
  const chatId = params.get('c')
  const [session, setSession] = useState(0)
  const setChat = (id: string | null) => { setParams(id ? { c: id } : {}, { replace: true }); setSession((n) => n + 1) }
  const [side, setSide] = useState<'chats' | 'archive'>('chats')
  const chats = useQuery({ queryKey: ['assistant-chats'], queryFn: assistantApi.chats })
  const archive = useQuery({ queryKey: ['archive'], queryFn: assistantApi.archive, enabled: side === 'archive' })
  const del = useMutation({
    mutationFn: (id: string) => assistantApi.remove(id),
    onSuccess: (_, id) => { qc.invalidateQueries({ queryKey: ['assistant-chats'] }); if (id === chatId) setChat(null) },
  })
  return (
    <div className="flex h-full flex-col">
      <PageHeader title="实验秘书" sub="查找、对比、总结实验数据，把服务器上的结果存到本机。只读服务器，只新增本机记录" />
      <div className="grid min-h-0 flex-1 grid-cols-1 gap-4 px-6 pb-6 lg:grid-cols-[260px_minmax(0,1fr)]">
        <aside className="flex min-h-0 flex-col overflow-hidden rounded-xl border border-line bg-surface">
          <div className="flex items-center justify-between gap-2 border-b border-line px-3 py-2">
            <Segmented value={side} onChange={setSide} options={[{ value: 'chats', label: '对话' }, { value: 'archive', label: '本机存档' }]} />
            {side === 'chats' && <button onClick={() => setChat(null)} title="新对话" className="text-fg-3 hover:text-fg"><MessageSquarePlus size={16} /></button>}
          </div>
          <div className="min-h-0 flex-1 overflow-auto">
            {side === 'chats' ? (
              !chats.data?.length ? <Empty>还没有对话</Empty> : (
                <ul>
                  {chats.data.map((c) => (
                    <li key={c.id} className={clsx('group flex items-center gap-1 px-3 py-1.5 text-[13px] hover:bg-surface-2/60', c.id === chatId && 'bg-mine/10')}>
                      <button onClick={() => setChat(c.id)} className="min-w-0 flex-1 text-left">
                        <div className="truncate">{c.title}</div>
                        <div className="text-[11px] text-fg-3">{c.turns} 轮 · {fmtAgo(c.updated)}</div>
                      </button>
                      <button onClick={() => { if (confirm(`删除对话「${c.title}」？只删除本机的聊天记录。`)) del.mutate(c.id) }}
                        className="text-fg-3 opacity-0 hover:text-critical-text group-hover:opacity-100" aria-label={`删除 ${c.title}`}><Trash2 size={12} /></button>
                    </li>
                  ))}
                </ul>
              )
            ) : archive.isLoading ? <Empty>加载中…</Empty> : !archive.data?.length ? <Empty>还没有存档。让秘书「把某某结果存到本地」即可</Empty> : (
              <ul>
                {archive.data.map((a) => (
                  <li key={a.id}>
                    <a href={assistantApi.archiveUrl(a.id)} target="_blank" rel="noreferrer" className="block px-3 py-1.5 hover:bg-surface-2/60" title={`${a.server}:${a.path}\n本机：~/.cache/expdash/archive/${a.local}`}>
                      <div className="flex items-center gap-1.5 text-[13px]"><FileIcon name={a.path} /><span className="truncate">{a.path.split('/').pop()}</span></div>
                      <div className="truncate text-[11px] text-fg-3">{a.server} · {fmtBytes(a.size)} · {fmtAgo(a.saved_at)}{a.note ? ` · ${a.note}` : ''}</div>
                    </a>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </aside>
        <section className="min-h-[60vh] overflow-hidden rounded-xl border border-line bg-surface">
          <AssistantChat key={session} chatId={chatId} onChatId={(id) => { if (id !== chatId) setParams({ c: id }, { replace: true }) }} />
        </section>
      </div>
    </div>
  )
}
