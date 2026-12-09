import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { marked } from 'marked'
import DOMPurify from 'dompurify'
import { Pencil, Trash2 } from 'lucide-react'
import { m4Api, type Note } from '../api'
import { fmtTime } from '../lib/format'
import { Button } from './ui'

type Target = { kind: Note['kind']; server: string; key: string; label: string }

export function renderMd(text: string) {
  return DOMPurify.sanitize(marked.parse(text, { async: false, breaks: true }) as string)
}

/** Local notes attached to a run / model / project (stored in this machine's SQLite, never on the servers). */
export function Notes({ target, compact, hideList }: { target: Target; compact?: boolean; hideList?: boolean }) {
  const qc = useQueryClient()
  const key = ['notes', target.kind, target.server, target.key]
  const q = useQuery({ queryKey: key, queryFn: () => m4Api.notes({ kind: target.kind, server: target.server, key: target.key }) })
  const [draft, setDraft] = useState('')
  const invalidate = () => {
    qc.invalidateQueries({ queryKey: ['notes'] })
    qc.invalidateQueries({ queryKey: ['note-counts'] })
  }
  const add = useMutation({
    mutationFn: () => m4Api.addNote({ ...target, text: draft }),
    onSuccess: () => { setDraft(''); invalidate() },
  })
  const notes = q.data ?? []
  return (
    <div className={compact ? 'p-3' : 'p-4'}>
      {!hideList && notes.length > 0 && (
        <ul className="mb-3 space-y-2">
          {notes.map((n) => <NoteItem key={n.id} n={n} onChanged={invalidate} />)}
        </ul>
      )}
      <div className="space-y-2">
        <textarea
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && draft.trim()) add.mutate() }}
          rows={compact ? 2 : 3}
          placeholder="写点什么：这次改了什么、为什么失败、下一步… 支持 Markdown，Ctrl+Enter 保存"
          className="w-full resize-y rounded-lg border border-line bg-surface px-3 py-2 text-[13px] outline-none placeholder:text-fg-3 focus:border-mine/60"
        />
        <div className="flex items-center gap-2">
          <Button onClick={() => add.mutate()} disabled={!draft.trim() || add.isPending} active>保存笔记</Button>
          {add.isError && <span className="text-xs text-critical-text">{String((add.error as Error).message)}</span>}
          <span className="ml-auto text-[11px] text-fg-3">只保存在本机</span>
        </div>
      </div>
    </div>
  )
}

export function NoteItem({ n, onChanged, header }: { n: Note; onChanged: () => void; header?: React.ReactNode }) {
  const [editing, setEditing] = useState(false)
  const [text, setText] = useState(n.text)
  const save = useMutation({ mutationFn: () => m4Api.editNote(n.id, text), onSuccess: () => { setEditing(false); onChanged() } })
  const del = useMutation({ mutationFn: () => m4Api.deleteNote(n.id), onSuccess: onChanged })
  return (
    <li className="rounded-lg border border-line bg-surface-2/40 px-3 py-2">
      <div className="mb-1 flex items-center gap-2 text-[11px] text-fg-3">
        {header}
        <span className="tabular">{fmtTime(n.created)}{n.updated - n.created > 60 && ` · 编辑于 ${fmtTime(n.updated)}`}</span>
        <span className="ml-auto flex gap-1">
          <button onClick={() => { setText(n.text); setEditing(!editing) }} className="rounded p-1 hover:bg-surface-2 hover:text-fg" title="编辑" aria-label="编辑笔记"><Pencil size={12} /></button>
          <button
            onClick={() => { if (window.confirm('删除这条笔记？删除后无法恢复。')) del.mutate() }}
            className="rounded p-1 hover:bg-surface-2 hover:text-critical-text" title="删除" aria-label="删除笔记"
          ><Trash2 size={12} /></button>
        </span>
      </div>
      {editing ? (
        <div className="space-y-2">
          <textarea value={text} onChange={(e) => setText(e.target.value)} rows={4}
            className="w-full resize-y rounded-lg border border-line bg-surface px-3 py-2 text-[13px] outline-none focus:border-mine/60" />
          <div className="flex gap-2">
            <Button active onClick={() => save.mutate()} disabled={!text.trim() || save.isPending}>保存</Button>
            <Button onClick={() => setEditing(false)}>取消</Button>
          </div>
        </div>
      ) : (
        <div className="markdown text-[13px]" dangerouslySetInnerHTML={{ __html: renderMd(n.text) }} />
      )}
    </li>
  )
}

/** Note count for a target, for tab labels / badges. */
export function useNoteCount(kind: string, server: string, key: string) {
  const q = useQuery({ queryKey: ['note-counts'], queryFn: m4Api.noteCounts, staleTime: 10_000 })
  return q.data?.[`${kind}|${server}|${key}`] ?? 0
}
