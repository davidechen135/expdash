export function fmtBytes(b: number | null | undefined, digits = 1): string {
  if (b == null) return '—'
  const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB']
  let i = 0
  let v = b
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024
    i++
  }
  return `${v.toFixed(v >= 100 || i === 0 ? 0 : digits)} ${units[i]}`
}

export const fmtMiB = (mib: number | null | undefined) => (mib == null ? '—' : fmtBytes(mib * 1024 * 1024))

export function fmtDuration(sec: number | null | undefined): string {
  if (sec == null) return '—'
  const d = Math.floor(sec / 86400)
  const h = Math.floor((sec % 86400) / 3600)
  const m = Math.floor((sec % 3600) / 60)
  if (d > 0) return `${d}天 ${h}小时`
  if (h > 0) return `${h}小时 ${m}分`
  if (m > 0) return `${m}分`
  return `${Math.floor(sec)}秒`
}

export function fmtAgo(ts: number | null | undefined, now = Date.now() / 1000): string {
  if (ts == null) return '从未'
  const s = Math.max(0, now - ts)
  if (s < 10) return '刚刚'
  if (s < 60) return `${Math.floor(s)} 秒前`
  if (s < 3600) return `${Math.floor(s / 60)} 分钟前`
  if (s < 86400) return `${Math.floor(s / 3600)} 小时前`
  return `${Math.floor(s / 86400)} 天前`
}

export function fmtTime(ts: number): string {
  const d = new Date(ts * 1000)
  const today = new Date()
  const hm = d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })
  if (d.toDateString() === today.toDateString()) return hm
  return `${d.getMonth() + 1}/${d.getDate()} ${hm}`
}

export const fmtPct = (v: number | null | undefined, digits = 0) => (v == null ? '—' : `${v.toFixed(digits)}%`)

export const pct = (a: number | null | undefined, b: number | null | undefined) =>
  a == null || !b ? null : (100 * a) / b
