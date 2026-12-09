import { useState } from 'react'
import { Link } from 'react-router-dom'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Check, LayoutPanelTop, Plus } from 'lucide-react'
import { boardApi, boardUrl, type Panel } from '../api'
import { appendPanel } from '../lib/board'
import { Button } from './ui'

/** Put this result / comparison / file onto a board (as a new full-width row). */
export function AddToBoard({ panel, disabled }: { panel: () => Panel; disabled?: boolean }) {
  const qc = useQueryClient()
  const [open, setOpen] = useState(false)
  const list = useQuery({ queryKey: ['boards'], queryFn: boardApi.list, enabled: open })
  const add = useMutation({
    mutationFn: async (id: string | null) => {
      const bid = id ?? (await boardApi.add({ name: `拼版 ${new Date().toLocaleDateString()}`, rows: [] })).id
      await appendPanel(bid, panel())
      return bid
    },
    onSuccess: (bid) => { qc.invalidateQueries({ queryKey: ['boards'] }); qc.invalidateQueries({ queryKey: ['board', bid] }) },
  })
  return (
    <div className="relative">
      <Button onClick={() => setOpen(!open)} active={open} disabled={disabled} title="把它作为新的一行放到拼版里"><LayoutPanelTop size={13} /> 加到拼版</Button>
      {open && (
        <div className="absolute right-0 z-30 mt-1 w-64 rounded-lg border border-line bg-surface py-1 shadow-lg">
          {list.isLoading && <div className="px-3 py-2 text-xs text-fg-3">加载中…</div>}
          {list.data?.map((b) => (
            <button key={b.id} onClick={() => add.mutate(b.id)} disabled={add.isPending}
              className="flex w-full items-center justify-between gap-2 px-3 py-1.5 text-left text-[13px] hover:bg-surface-2/60">
              <span className="truncate">{b.name}</span>
              {add.isSuccess && add.data === b.id ? <span className="flex items-center gap-1 text-xs text-good-text"><Check size={12} /> 已加入</span>
                : <span className="text-[11px] text-fg-3">{b.panels} 格</span>}
            </button>
          ))}
          <button onClick={() => add.mutate(null)} disabled={add.isPending}
            className="flex w-full items-center gap-1.5 border-t border-line px-3 py-1.5 text-left text-[13px] text-fg-2 hover:bg-surface-2/60">
            <Plus size={13} /> 新建拼版并加入
          </button>
          {add.isError && <div className="px-3 py-1 text-xs text-critical-text">{(add.error as Error).message}</div>}
          {add.isSuccess && <Link to={boardUrl(add.data)} className="block border-t border-line px-3 py-1.5 text-xs text-mine hover:underline">打开拼版 →</Link>}
        </div>
      )}
    </div>
  )
}
