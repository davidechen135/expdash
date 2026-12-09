import { useState } from 'react'
import { Link } from 'react-router-dom'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Check, FlaskConical } from 'lucide-react'
import { expApi, experimentUrl, type ExpMember } from '../api'
import { Button } from './ui'

/** Put a run / model / result into an experiment by hand (rules already cover most things). */
export function AddToExperiment({ member }: { member: ExpMember }) {
  const qc = useQueryClient()
  const [open, setOpen] = useState(false)
  const list = useQuery({ queryKey: ['experiments'], queryFn: expApi.list, enabled: open })
  const add = useMutation({
    mutationFn: (id: string) => expApi.addMember(id, member),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ['experiments'] }); qc.invalidateQueries({ queryKey: ['experiment'] }) },
  })
  return (
    <div className="relative">
      <Button onClick={() => setOpen(!open)} active={open}><FlaskConical size={13} /> 加入实验</Button>
      {open && (
        <div className="absolute right-0 z-20 mt-1 w-64 rounded-lg border border-line bg-surface py-1 shadow-lg">
          {list.isLoading && <div className="px-3 py-2 text-xs text-fg-3">加载中…</div>}
          {list.data && !list.data.length && <div className="px-3 py-2 text-xs text-fg-3">还没有实验，<Link to="/experiments" className="text-mine hover:underline">去新建</Link></div>}
          {list.data?.map((e) => {
            const done = add.isSuccess && add.variables === e.id
            return (
              <button key={e.id} onClick={() => add.mutate(e.id)} disabled={add.isPending}
                className="flex w-full items-center justify-between gap-2 px-3 py-1.5 text-left text-[13px] hover:bg-surface-2/60">
                <span className="truncate">{e.name}</span>
                {done ? <span className="flex items-center gap-1 text-xs text-good-text"><Check size={12} /> 已加入</span> : <span className="text-[11px] text-fg-3">{e.counts.runs} 个任务</span>}
              </button>
            )
          })}
          {add.isError && <div className="px-3 py-1 text-xs text-critical-text">{(add.error as Error).message}</div>}
          {add.isSuccess && <Link to={experimentUrl(add.variables!)} className="block border-t border-line px-3 py-1.5 text-xs text-mine hover:underline">打开实验 →</Link>}
        </div>
      )}
    </div>
  )
}
