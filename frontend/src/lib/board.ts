import { BarChart3, FileText, Globe, LineChart, ListChecks, NotebookPen, Server, Table2, Upload } from 'lucide-react'
import { boardApi, type BoardRow, type Panel, type PanelType } from '../api'

export const uid = () => (globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random()}`).slice(0, 12)

export const PANEL_TYPES: { type: PanelType; label: string; desc: string; icon: typeof FileText }[] = [
  { type: 'note', label: '文字', desc: 'Markdown 文本：说明、结论、待办', icon: NotebookPen },
  { type: 'result', label: '结果文件', desc: '一个结果文件的数值和表格', icon: Table2 },
  { type: 'compare', label: '结果对比', desc: '几个结果 / 参照值对齐比较', icon: BarChart3 },
  { type: 'curves', label: '训练曲线', desc: '几个任务 / 模型的曲线叠加', icon: LineChart },
  { type: 'runs', label: '任务列表', desc: '运行中、失败或最近的任务', icon: ListChecks },
  { type: 'server', label: '服务器状态', desc: 'GPU、磁盘、我的进程', icon: Server },
  { type: 'file', label: '服务器文件', desc: '预览服务器上的 md / docx / pdf / 视频 / 图片等（只读）', icon: FileText },
  { type: 'upload', label: '本机文件', desc: '从本机上传 md / docx / pdf / 视频等，只存在本机', icon: Upload },
  { type: 'web', label: '网页', desc: '嵌入一个网页（TensorBoard、W&B、文档…）', icon: Globe },
]
export const panelMeta = (t: PanelType) => PANEL_TYPES.find((p) => p.type === t) ?? PANEL_TYPES[0]

export function panelTitle(p: Panel): string {
  if (p.title) return p.title
  switch (p.type) {
    case 'result': case 'file': return p.path?.split('/').pop() ?? panelMeta(p.type).label
    case 'upload': return p.name ?? '本机文件'
    case 'server': return p.server ?? '服务器'
    case 'runs': return `${p.server ?? '全部服务器'} · ${p.status === 'failed' ? '失败的任务' : p.status === 'all' ? '最近任务' : '运行中的任务'}`
    case 'web': try { return new URL(p.url ?? '').host } catch { return '网页' }
    default: return panelMeta(p.type).label
  }
}

export const newRow = (weights: number[] = [1], h = 380): BoardRow =>
  ({ id: uid(), h, cols: weights.map((w) => ({ id: uid(), w, panel: null })) })

/** Rows of a fresh board: an empty two-column row to start from. */
export const starterRows = (): BoardRow[] => [newRow([1, 1])]

/** Append a panel to a board as its own full-width row. */
export async function appendPanel(boardId: string, panel: Panel, h = 440) {
  const b = await boardApi.get(boardId)
  const row = newRow([1], h)
  row.cols[0].panel = panel
  await boardApi.save(boardId, { name: b.name, rows: [...b.rows, row] })
}

/** The part of a results-page link that a compare/curves panel keeps (selection, view, base). */
export function compareQuery(search: string): string {
  const p = new URLSearchParams(search.includes('?') ? search.split('?')[1] : search)
  p.delete('tab')
  p.delete('r')
  return p.toString()
}
