import { useState } from 'react'
import { Link } from 'react-router-dom'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { experimentUrl, m4Api, modelUrl, resultUrl, runUrl, type Note } from '../api'
import { PageHeader } from '../components/Layout'
import { NoteItem, Notes } from '../components/Notes'
import { Card, Empty, Segmented } from '../components/ui'

const KIND_LABEL: Record<Note['kind'], string> = { run: '任务', model: '模型', project: '项目', server: '服务器', free: '随手记', experiment: '实验', result: '结果' }

function targetLink(n: Note): string | null {
  if (n.kind === 'run') return runUrl({ server: n.server, path: n.key })
  if (n.kind === 'model') return modelUrl({ server: n.server, path: n.key })
  if (n.kind === 'project') return '/projects'
  if (n.kind === 'server') return `/servers/${n.server}`
  if (n.kind === 'experiment') return experimentUrl(n.key)
  if (n.kind === 'result') return resultUrl(n.server, n.key)
  return null
}

export function NotesPage() {
  const qc = useQueryClient()
  const [q, setQ] = useState('')
  const [kind, setKind] = useState<'' | Note['kind']>('')
  const notes = useQuery({ queryKey: ['notes', 'all', q, kind], queryFn: () => m4Api.notes({ q, kind: kind || undefined }) })
  const changed = () => {
    qc.invalidateQueries({ queryKey: ['notes'] })
    qc.invalidateQueries({ queryKey: ['note-counts'] })
  }
  return (
    <div className="pb-10">
      <PageHeader title="笔记" sub="写在任务、模型、项目上的笔记都在这里，按更新时间排列。只保存在本机的 SQLite 里。" />
      <div className="grid gap-4 px-6 xl:grid-cols-[1fr_380px]">
        <Card
          bodyClass="p-0"
          title={
            <div className="flex flex-wrap items-center gap-3">
              <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="搜索笔记内容或对象名"
                className="w-56 rounded-md border border-line bg-surface px-2 py-1 text-xs font-normal outline-none focus:border-mine/60" />
              <Segmented value={kind} onChange={setKind}
                options={[{ value: '', label: '全部' }, ...(['run', 'model', 'experiment', 'result', 'project', 'free'] as const).map((k) => ({ value: k, label: KIND_LABEL[k] }))]} />
            </div>
          }
        >
          {notes.isLoading ? <Empty>加载中…</Empty> : !notes.data?.length ? (
            <Empty>{q || kind ? '没有匹配的笔记' : '还没有笔记。在任务、模型、项目页面都可以写。'}</Empty>
          ) : (
            <ul className="space-y-2 p-4">
              {notes.data.map((n) => {
                const href = targetLink(n)
                return (
                  <NoteItem key={n.id} n={n} onChanged={changed} header={
                    <span className="flex min-w-0 items-center gap-1.5">
                      <span className="rounded bg-surface-2 px-1.5 py-px text-fg-2">{KIND_LABEL[n.kind]}</span>
                      {n.server && <span>{n.server}</span>}
                      {href && n.label ? <Link to={href} className="truncate font-mono text-mine hover:underline" title={n.key}>{n.label}</Link> : n.label && <span className="truncate">{n.label}</span>}
                    </span>
                  } />
                )
              })}
            </ul>
          )}
        </Card>
        <Card title="随手记" bodyClass="p-0">
          <Notes compact hideList target={{ kind: 'free', server: '', key: '', label: '' }} />
          <p className="px-4 pb-3 text-[11px] text-fg-3">不属于某个任务的想法、待办、汇报草稿。</p>
        </Card>
      </div>
    </div>
  )
}
