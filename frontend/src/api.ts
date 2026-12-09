export type Status = 'online' | 'offline' | 'unknown' | 'disabled'

export interface Gpu {
  index: number
  uuid: string
  name: string
  util: number | null
  mem_used: number | null // MiB
  mem_total: number | null // MiB
  temp: number | null
  power: number | null
  power_limit: number | null
  procs: number[]
}

export interface GpuProc {
  pid: number
  gpu_index: number | null
  mem_mb: number | null
  user: string | null
  etime: number | null
  cmd: string
  cwd: string
  mine: boolean
}

export interface TopProc {
  pid: number
  user: string
  cpu: number | null
  rss: number | null
  etime: number | null
  cmd: string
  mine: boolean
}

export interface Disk {
  path: string
  mount?: string
  fs?: string
  total?: number
  used?: number
  avail?: number
  pct?: number | null
  error?: string
}

export interface Summary {
  gpu_count: number
  gpu_free: number
  gpu_mine: number
  gpu_others: number
  gpu_util_avg: number | null
  gpu_mem_used: number | null
  gpu_mem_total: number | null
  procs_mine: number
  procs_others: number
}

export interface Snapshot {
  host: {
    hostname: string | null
    arch: string | null
    uptime_sec: number | null
    nproc: number | null
    load: number[] | null
    cpu_pct: number | null
    mem_total: number | null
    mem_used: number | null
    swap_total: number | null
    swap_used: number | null
    power_mode: string | null
  }
  disks: Disk[]
  gpus: Gpu[]
  gpu_procs: GpuProc[]
  top_procs: TopProc[]
  summary: Summary
}

export interface ServerState {
  name: string
  label: string
  role: string
  enabled: boolean
  local: boolean
  ssh_hosts: string[]
  status: Status
  via: string | null
  latency_ms: number | null
  last_ok: number | null
  last_try: number | null
  error: string | null
  stale: boolean
  disk_warn_pct?: number | null  // per server; null = no disk warnings
  data: Snapshot | null
}

export interface HistoryPoint {
  ts: number
  cpu: number | null
  mem: number | null
  gpu_util: number | null
  gpu_mem: number | null
  per_gpu: (number | null)[]
}

export interface History {
  since: number
  bucket_sec: number
  gpu_ids: number[]
  points: HistoryPoint[]
}

export interface EventItem {
  id: number
  ts: number
  server: string
  level: 'info' | 'warn' | 'error'
  kind: string
  message: string
}

export interface Meta {
  mock: boolean
  config_path: string
  data_dir: string
  poll_interval_sec: number
  history_retention_days: number
  disk_warn_pct: number
  ignore_gpu_procs: string[]
  servers: {
    name: string
    label: string
    role: string
    enabled: boolean
    local: boolean
    ssh_hosts: string[]
    disks: string[]
    workdirs: string[]
    mine: { user: string | null; path_contains: string[] }
  }[]
  now: number
}

async function get<T>(path: string): Promise<T> {
  const r = await fetch(path)
  if (!r.ok) throw new Error(`${r.status} ${r.statusText}`)
  return r.json()
}

export const api = {
  meta: () => get<Meta>('/api/meta'),
  servers: () => get<ServerState[]>('/api/servers'),
  server: (name: string) => get<ServerState>(`/api/servers/${encodeURIComponent(name)}`),
  history: (name: string, range: string) =>
    get<History>(`/api/servers/${encodeURIComponent(name)}/history?range=${range}`),
  events: (limit = 50, server?: string) =>
    get<EventItem[]>(`/api/events?limit=${limit}${server ? `&server=${encodeURIComponent(server)}` : ''}`),
  refresh: (name: string) => fetch(`/api/servers/${encodeURIComponent(name)}/refresh`, { method: 'POST' }),
}

// ---------------------------------------------------------------- runs (M2)
export type RunStatus = 'running' | 'stalled' | 'completed' | 'failed' | 'ended'

export interface RunProc {
  pid: number
  etime: number | null
  cmd: string
}

export interface Run {
  id: string
  server: string
  project: string
  root: string
  path: string
  rel: string
  stage: string
  name: string
  kind: 'log' | 'tensorboard'
  size: number
  mtime: number
  status: RunStatus
  reason: string
  last_line: string
  procs: RunProc[]
  proc_count: number
  cmd: string | null
  started_at: number | null
  ended_at: number | null
  first_seen: number
  results: string[]
  companions: string[]
  companion_of: string | null
  gpus: number[]
  gpu_mem_mb: number | null
  companion_runs?: Run[]
  event_files?: string[]
  model: string | null
  model_name: string | null
}

export interface RunsResponse {
  runs: Run[]
  scans: Record<string, { last_scan: number | null; error: string | null; count: number; projects: string[] }>
  stall_minutes: number
}

export interface LogChunk {
  size: number
  start: number
  end: number
  text: string
}

export interface GrepMatch {
  line: number
  offset: number
  text: string
}

async function getJson<T>(path: string, params: Record<string, string | number | boolean>): Promise<T> {
  const qs = new URLSearchParams(Object.entries(params).map(([k, v]) => [k, String(v)]))
  const r = await fetch(`${path}?${qs}`)
  if (!r.ok) {
    let msg = `${r.status} ${r.statusText}`
    try {
      msg = (await r.json()).detail ?? msg
    } catch {
      /* not json */
    }
    throw new Error(msg)
  }
  return r.json()
}

export const runsApi = {
  list: () => get<RunsResponse>('/api/runs'),
  detail: (server: string, path: string) => getJson<Run>('/api/runs/detail', { server, path }),
  log: (server: string, path: string, offset: number, max: number, align = false) =>
    getJson<LogChunk>('/api/runs/log', { server, path, offset, max, align }),
  grep: (server: string, path: string, q: string) =>
    getJson<{ matches: GrepMatch[] }>('/api/runs/grep', { server, path, q }),
  refresh: () => fetch('/api/runs/refresh', { method: 'POST' }),
}

export const runUrl = (r: { server: string; path: string }) =>
  `/runs/detail?server=${encodeURIComponent(r.server)}&path=${encodeURIComponent(r.path)}`

// ---------------------------------------------------------------- M3: metrics, models, media, projects
export interface MetricSeries {
  key: string
  count: number
  last: number
  min: number
  max: number
  points: [number, number][]
}

export interface MetricsResponse {
  source: 'log' | 'tensorboard' | 'trainer_state' | null
  x_label: string
  series: MetricSeries[]
  success: Record<string, number> | null
  model?: string | null
  meta?: Record<string, number | null>
  path?: string
}

export interface Checkpoint {
  path: string
  name: string
  step: number | null
  mtime: number
  trainer_state: string | null
  weights_bytes: number
}

export interface EvalDir {
  path: string
  name: string
  checkpoint: string | null
  results: string | null
  mtime: number
  parsed?: { tasks: Record<string, number>; average: Record<string, number> | null } | null
}

export interface Model {
  server: string
  path: string
  name: string
  project: string
  root: string
  checkpoints: Checkpoint[]
  evals: EvalDir[]
  weights_bytes: number
  has_weights: boolean
  trainer_state: string | null
  launch_cmd: string | null
  mtime: number
  latest_step: number | null
  train_runs: string[]
  eval_runs: string[]
  status: RunStatus | null
  launch_cmd_text?: string | null
}

export interface MediaItem {
  path: string
  size: number
  mtime: number
  kind: 'video' | 'image'
}

export interface Project {
  server: string
  name: string
  doc_id: string | null
  root: string
  missing: boolean
  run_count: number
  status_counts: Record<RunStatus, number>
  stages: Record<string, Partial<Record<RunStatus, number>>>
  last_activity: number | null
  models: Model[]
  results: { path: string; rel: string; size: number; mtime: number }[]
  disk: { total: number | null; dirs: { name: string; bytes: number }[] } | null
  disk_at: number | null
  timeline: { path: string; name: string; stage: string; status: RunStatus; start: number | null; end: number | null }[]
}

export const m3Api = {
  runMetrics: (server: string, path: string) => getJson<MetricsResponse>('/api/runs/metrics', { server, path }),
  curveIndex: () => get<Record<string, number | null>>('/api/runs/curve_index'),
  models: () => get<Model[]>('/api/models'),
  model: (server: string, path: string) => getJson<Model>('/api/models/detail', { server, path }),
  modelMetrics: (server: string, path: string) => getJson<MetricsResponse>('/api/models/metrics', { server, path }),
  runMedia: (server: string, path: string) =>
    getJson<{ dirs: string[]; total: number; items: MediaItem[] }>('/api/runs/media', { server, path }),
  projects: () => get<Project[]>('/api/projects'),
}

export const mediaUrl = (server: string, path: string) =>
  `/api/media?server=${encodeURIComponent(server)}&path=${encodeURIComponent(path)}`
export const modelUrl = (m: { server: string; path: string }) =>
  `/models/detail?server=${encodeURIComponent(m.server)}&path=${encodeURIComponent(m.path)}`
export const fileUrl = (server: string, path: string) =>
  `/files?server=${encodeURIComponent(server)}&path=${encodeURIComponent(path)}`

// ---------------------------------------------------------------- M4: comparison, notes, notifications
export interface Note {
  id: number
  created: number
  updated: number
  kind: 'run' | 'model' | 'project' | 'server' | 'free' | 'experiment' | 'result'
  server: string
  key: string
  label: string
  text: string
}

export interface NotifySettings {
  desktop: boolean
  kinds: string[]
  available: boolean
  binary: string | null
  last_error: string | null
  all_kinds: { kind: string; label: string }[]
}

async function send<T>(method: string, url: string, body?: unknown): Promise<T> {
  const r = await fetch(url, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  })
  if (!r.ok) throw new Error((await r.json().catch(() => null))?.detail ?? `${r.status}`)
  return r.json()
}

export const m4Api = {
  notes: (p: { kind?: string; server?: string; key?: string; q?: string } = {}) =>
    getJson<Note[]>('/api/notes', Object.fromEntries(Object.entries(p).filter(([, v]) => v != null && v !== '')) as Record<string, string>),
  noteCounts: () => get<Record<string, number>>('/api/notes/counts'),
  addNote: (n: Pick<Note, 'kind' | 'server' | 'key' | 'label' | 'text'>) => send<Note>('POST', '/api/notes', n),
  editNote: (id: number, text: string) => send<Note>('PUT', `/api/notes/${id}`, { text }),
  deleteNote: (id: number) => send<{ ok: boolean }>('DELETE', `/api/notes/${id}`),
  notify: () => get<NotifySettings>('/api/notify'),
  saveNotify: (desktop: boolean, kinds: string[]) => send<NotifySettings>('PUT', '/api/notify', { desktop, kinds }),
  testNotify: () => send<{ ok: boolean; error: string | null }>('POST', '/api/notify/test'),
}

export type CompareKind = 'r' | 'm' // run log/tensorboard, or model trainer_state
export const compareUrl = (items: { kind: CompareKind; server: string; path: string }[]) =>
  `/results?tab=curves&` + items.map((it, i) => `c=${encodeURIComponent(`${i}:${it.kind}:${it.server}:${it.path}`)}`).join('&')

// ---------------------------------------------------------------- results, references, views
export type Cell = number | string
export interface ResultTable {
  name: string
  columns: string[]
  numeric: string[]
  x: string | null
  rows: { key: string; cells: Record<string, Cell> }[]
  total_rows: number
}
export interface Parsed {
  format: string
  scalars: Record<string, number>
  units: Record<string, string>
  strings: Record<string, string>
  tables: ResultTable[]
  arrays: Record<string, number[]>
  error: string | null
}
export interface ResultSummary {
  format: string
  n_scalars: number
  tables: { name: string; rows: number; columns: number; curve: boolean }[]
  headline: { key: string; value: number; unit: string }[]
  error: string | null
}
export interface ResultEntry {
  id: string
  server: string
  path: string
  rel: string
  project: string
  size: number
  mtime: number
  origin: 'result_dir' | 'near_log' | 'checkpoint' | 'eval_log'
  run: string | null
  run_name: string | null
  model: string | null
  model_name: string | null
  format: string
  summary: ResultSummary | null
  views: string[]
  live?: boolean
}
export interface Reference {
  id: string
  name: string
  source: string
  editable: boolean
  parsed: Parsed
}
export interface ViewGroup { name: string; match: string; scalar?: string | null }
export interface View {
  id: string
  name: string
  description: string
  editable: boolean
  match: { path?: string; table?: string; scalar?: string }
  table: string | null
  column: string | null
  row_key_strip: string[]
  groups: ViewGroup[]
  group_column: string | null
  total_scalar: string | null
  unit: string
  better: 'higher' | 'lower' | null
  threshold: { value: number; mode: 'abs' | 'rel' } | null
  references: string[]
  scalars: string[]
  count?: number
}
export type ViewIn = Omit<View, 'id' | 'editable' | 'count'>

export interface ExpRule { server: string; path: string }
export interface ExpMember { type: 'run' | 'model' | 'result'; server: string; key: string }
export interface Experiment {
  id: string
  name: string
  description: string
  rules: ExpRule[]
  members: ExpMember[]
  created: number
  updated: number
  counts: { runs: number; models: number; results: number } & Record<RunStatus, number>
  servers: string[]
  last_activity: number | null
}
export interface ExperimentDetail extends Experiment {
  runs: (Run & { manual: boolean })[]
  models: (Model & { manual: boolean })[]
  results: (ResultEntry & { manual: boolean })[]
}
export interface DiscoverCandidate {
  root: string
  name: string
  markers: string[]
  mtime: number
  log_dirs: string[]
  result_dirs: string[]
  checkpoint_dirs: string[]
}

export const resultsApi = {
  list: () => get<{ results: ResultEntry[]; pending: number; indexed_at: Record<string, number | null> }>('/api/results'),
  detail: (server: string, path: string) => getJson<{ entry: ResultEntry; parsed: Parsed | null }>('/api/results/detail', { server, path }),
  references: () => get<{ references: Reference[]; error: string | null; path: string }>('/api/references'),
  addReference: (b: { name: string; source?: string; server: string; path: string }) => send<{ id: string }>('POST', '/api/references', b),
  editReference: (id: string, b: { name: string; source: string }) => send<{ ok: boolean }>('PUT', `/api/references/${encodeURIComponent(id)}`, b),
  deleteReference: (id: string) => send<{ ok: boolean }>('DELETE', `/api/references/${encodeURIComponent(id)}`),
  views: () => get<{ views: View[]; error: string | null; path: string }>('/api/views'),
  addView: (v: ViewIn) => send<{ id: string }>('POST', '/api/views', v),
  editView: (id: string, v: ViewIn) => send<{ ok: boolean }>('PUT', `/api/views/${encodeURIComponent(id)}`, v),
  deleteView: (id: string) => send<{ ok: boolean }>('DELETE', `/api/views/${encodeURIComponent(id)}`),
}

export const expApi = {
  list: () => get<Experiment[]>('/api/experiments'),
  suggest: () => get<{ name: string; rules: ExpRule[]; projects: { server: string; root: string; project: string }[] }[]>('/api/experiments/suggest'),
  detail: (id: string) => get<ExperimentDetail>(`/api/experiments/${encodeURIComponent(id)}`),
  add: (b: { name: string; description?: string; rules: ExpRule[]; members?: ExpMember[] }) => send<{ id: string }>('POST', '/api/experiments', b),
  edit: (id: string, b: { name: string; description: string; rules: ExpRule[]; members: ExpMember[] }) => send<{ ok: boolean }>('PUT', `/api/experiments/${encodeURIComponent(id)}`, b),
  remove: (id: string) => send<{ ok: boolean }>('DELETE', `/api/experiments/${encodeURIComponent(id)}`),
  addMember: (id: string, m: ExpMember) => send<{ ok: boolean }>('POST', `/api/experiments/${encodeURIComponent(id)}/members`, m),
  removeMember: (id: string, m: ExpMember) =>
    send<{ ok: boolean }>('DELETE', `/api/experiments/${encodeURIComponent(id)}/members?` + new URLSearchParams({ type: m.type, server: m.server, key: m.key })),
  discover: () => get<{ server: string; error: string | null; workdirs?: string[]; candidates: DiscoverCandidate[] }[]>('/api/discover'),
  addProject: (b: { server: string; name: string; root: string; log_dirs: string[]; result_dirs: string[]; checkpoint_dirs: string[] }) =>
    send<{ id: string }>('POST', '/api/projects/local', b),
  removeProject: (docId: string) => send<{ ok: boolean }>('DELETE', `/api/projects/local/${encodeURIComponent(docId)}`),
}

export const resultUrl = (server: string, path: string) => `/results?r=${encodeURIComponent(`${server}:${path}`)}`
export const experimentUrl = (id: string) => `/experiments/${encodeURIComponent(id)}`

// ======================================================================= boards (拼版)
export type PanelType = 'note' | 'result' | 'compare' | 'curves' | 'runs' | 'server' | 'file' | 'upload' | 'web'
export interface Panel {
  type: PanelType
  title?: string
  text?: string                 // note
  server?: string               // result / file / runs / server
  path?: string                 // result / file
  query?: string                // compare / curves: the results-page query string
  upload?: string               // upload id
  name?: string                 // upload file name
  status?: 'live' | 'failed' | 'all'
  project?: string
  limit?: number
  url?: string                  // web
}
export interface BoardCol { id: string; w: number; panel: Panel | null }
export interface BoardRow { id: string; h: number; cols: BoardCol[] }
export interface Board { id: string; name: string; rows: BoardRow[]; created: number; updated: number }
export interface BoardSummary { id: string; name: string; panels: number; created: number; updated: number }
export interface FsItem { name: string; dir: boolean; size: number; mtime: number }
export interface Upload { id: string; name: string; size: number; mime: string; created: number }

export const boardApi = {
  list: () => get<BoardSummary[]>('/api/boards'),
  get: (id: string) => get<Board>(`/api/boards/${encodeURIComponent(id)}`),
  add: (b: { name: string; rows: BoardRow[] }) => send<{ id: string }>('POST', '/api/boards', b),
  save: (id: string, b: { name: string; rows: BoardRow[] }) => send<{ ok: boolean }>('PUT', `/api/boards/${encodeURIComponent(id)}`, b),
  remove: (id: string) => send<{ ok: boolean }>('DELETE', `/api/boards/${encodeURIComponent(id)}`),
}

export const fsApi = {
  roots: () => get<{ server: string; label: string; roots: string[] }[]>('/api/fs/roots'),
  ls: (server: string, path: string) => getJson<{ path: string; items: FsItem[] }>('/api/fs/ls', { server, path }),
  parse: (server: string, path: string) => getJson<{ size: number; truncated: boolean; parsed: Parsed }>('/api/fs/parse', { server, path }),
  rawUrl: (server: string, path: string) => `/api/fs/raw?${new URLSearchParams({ server, path })}`,
}

export const uploadApi = {
  list: () => get<Upload[]>('/api/uploads'),
  upload: async (file: File, onProgress?: (frac: number) => void) =>
    new Promise<{ id: string; name: string; size: number }>((resolve, reject) => {
      const x = new XMLHttpRequest()
      x.open('POST', `/api/uploads?${new URLSearchParams({ name: file.name })}`)
      x.upload.onprogress = (e) => e.lengthComputable && onProgress?.(e.loaded / e.total)
      x.onload = () => {
        let body: { detail?: string } | null = null
        try { body = JSON.parse(x.responseText) } catch { /* not json */ }
        if (x.status >= 200 && x.status < 300 && body) resolve(body as { id: string; name: string; size: number })
        else reject(new Error(body?.detail ?? `${x.status}`))
      }
      x.onerror = () => reject(new Error('上传失败'))
      x.send(file)
    }),
  rawUrl: (id: string) => `/api/uploads/${encodeURIComponent(id)}/raw`,
  parse: (id: string) => get<{ size: number; truncated: boolean; parsed: Parsed }>(`/api/uploads/${encodeURIComponent(id)}/parse`),
  remove: (id: string) => send<{ ok: boolean }>('DELETE', `/api/uploads/${encodeURIComponent(id)}`),
}
export const boardUrl = (id: string) => `/boards/${encodeURIComponent(id)}`

// ======================================================================= 实验秘书 (assistant)
export interface AsstPart { kind: 'text' | 'tool'; text?: string; name?: string; input?: Record<string, unknown>; result?: string; is_error?: boolean; sources?: string[]; write?: boolean }
export interface AsstTurn { user: string; page?: string | null; parts: AsstPart[]; unverified: string[]; error: string | null; at: number }
export interface AsstChat { id: string; title: string; log: AsstTurn[]; updated: number }
export interface ArchiveItem { id: string; server: string; path: string; size: number; sha256: string; saved_at: number; note: string; local: string }
export type AsstEvent =
  | { t: 'chat'; id: string; title: string }
  | { t: 'text'; v: string }
  | { t: 'tool_start'; name: string }
  | { t: 'tool_end'; name: string; input: Record<string, unknown>; is_error: boolean; sources: string[]; summary: string; write: boolean }
  | { t: 'error'; v: string }
  | { t: 'done'; unverified: string[] }

export const assistantApi = {
  status: () => get<{ engine: 'claude-code' | 'api'; configured: boolean; via?: string | null; model: string; effort: string | null }>('/api/assistant/status'),
  chats: () => get<{ id: string; title: string; updated: number; turns: number }[]>('/api/assistant/chats'),
  chat: (id: string) => get<AsstChat>(`/api/assistant/chats/${encodeURIComponent(id)}`),
  remove: (id: string) => send<{ ok: boolean }>('DELETE', `/api/assistant/chats/${encodeURIComponent(id)}`),
  archive: () => get<ArchiveItem[]>('/api/archive'),
  archiveUrl: (id: string) => `/api/archive/${encodeURIComponent(id)}/raw`,
  /** POST a message and read the server-sent events until the turn ends. */
  async stream(body: { chat_id?: string | null; message: string; page?: string }, onEvent: (e: AsstEvent) => void, signal?: AbortSignal) {
    const r = await fetch('/api/assistant/chat', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal })
    if (!r.ok || !r.body) throw new Error((await r.json().catch(() => null))?.detail ?? `${r.status}`)
    const reader = r.body.getReader()
    const dec = new TextDecoder()
    let buf = ''
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      buf += dec.decode(value, { stream: true })
      let i
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const chunk = buf.slice(0, i)
        buf = buf.slice(i + 2)
        if (chunk.startsWith('data: ')) onEvent(JSON.parse(chunk.slice(6)))
      }
    }
  },
}

// ======================================================================= job queue
export type JobStatus = 'pending' | 'queued' | 'launching' | 'launched' | 'failed' | 'cancelled' | 'unknown'
export interface Job {
  id: string
  server: string
  name: string
  workdir: string
  command: string
  gpus: number
  log: string
  log_abs?: string
  note?: string
  status: JobStatus
  source: 'web' | 'agent' | 'cli'
  order: number
  created: number
  position?: number
  waiting?: string
  gpu_ids?: number[]
  pid?: number
  started_at?: number
  error?: string | null
  output_tail?: string
  run?: { path: string; status: RunStatus }
}
export interface JobServer {
  label: string
  paused: boolean
  online: boolean
  gpus: { index: number; idle_for: number; reserved: boolean }[]
  idle: number[]
  workdirs: string[]
  projects: { name: string; root: string }[]
  agent?: { state: 'starting' | 'connecting' | 'up' | 'down'; socket: string | null; skills: string[]; error: string | null; since: number } | null
}
export interface JobsInfoMode { agent_mode?: 'approve' | 'auto' | 'direct' }
export interface JobsInfo extends JobsInfoMode { jobs: Job[]; servers: Record<string, JobServer>; agent_auto: boolean; idle_seconds: number }
export type JobIn = Pick<Job, 'server' | 'name' | 'workdir' | 'command' | 'gpus'> & { log?: string; note?: string }

async function jobReq<T>(method: string, url: string, body?: unknown): Promise<T> {
  const headers: Record<string, string> = { 'X-Expdash-Client': 'web' }
  if (body) headers['Content-Type'] = 'application/json'
  const r = await fetch(url, { method, headers, body: body ? JSON.stringify(body) : undefined })
  if (!r.ok) {
    const d = (await r.json().catch(() => null))?.detail
    throw new Error(typeof d === 'string' ? d : Array.isArray(d) ? d.map((x: { msg: string }) => x.msg).join('；') : `${r.status}`)
  }
  return r.json()
}

export const jobsApi = {
  list: () => jobReq<JobsInfo>('GET', '/api/jobs'),
  add: (j: JobIn) => jobReq<Job>('POST', '/api/jobs', j),
  cancel: (id: string) => jobReq<Job>('POST', `/api/jobs/${encodeURIComponent(id)}/cancel`),
  approve: (id: string) => jobReq<Job>('POST', `/api/jobs/${encodeURIComponent(id)}/approve`),
  forget: (id: string) => jobReq<{ ok: boolean }>('DELETE', `/api/jobs/${encodeURIComponent(id)}`),
  reorder: (server: string, ids: string[]) => jobReq<{ ok: boolean }>('POST', '/api/jobs/reorder', { server, ids }),
  pause: (server: string, paused: boolean) => jobReq<{ ok: boolean }>('POST', '/api/jobs/pause', { server, paused }),
  settings: (agent_auto: boolean) => jobReq<{ agent_auto: boolean }>('PUT', '/api/jobs/settings', { agent_auto }),
}

// Settings page: agent permissions, safety boundaries, platform rules / CLAUDE.md (web only)
export type AgentMode = 'approve' | 'auto' | 'direct'
export interface Boundary { workdirs: string[]; launch: boolean; scope: string[]; readonly: Record<string, string[]> }
export interface PlatformServer extends Boundary {
  label: string
  enabled: boolean
  local: boolean
  projects: { name: string; root: string }[]
  config: Boundary
  overridden: boolean
  memory_files: string[]
  skill_dirs: string[]
  rules_md: string
  rules_custom: boolean
  agent_channel: JobServer['agent']
}
export interface PlatformInfo { agent_mode: AgentMode; servers: Record<string, PlatformServer> }
const sv = (n: string) => `/api/platform/servers/${encodeURIComponent(n)}`
export const platformApi = {
  get: () => jobReq<PlatformInfo>('GET', '/api/platform'),
  setMode: (mode: AgentMode) => jobReq<{ agent_mode: AgentMode }>('PUT', '/api/platform/agent_mode', { mode }),
  setBoundary: (n: string, b: Boundary) => jobReq<PlatformServer>('PUT', `${sv(n)}/boundary`, b),
  resetBoundary: (n: string) => jobReq<PlatformServer>('DELETE', `${sv(n)}/boundary`),
  setRules: (n: string, markdown: string | null) => jobReq<PlatformServer>('PUT', `${sv(n)}/rules`, { markdown }),
  push: (n: string) => jobReq<{ written: string[]; errors: string[] }>('POST', `${sv(n)}/push`),
  readMemory: (n: string, path: string) => jobReq<{ path: string; exists: boolean; content: string }>('GET', `${sv(n)}/memory?path=${encodeURIComponent(path)}`),
  writeMemory: (n: string, path: string, content: string) =>
    jobReq<{ ok: boolean; rules_changed: boolean; info: PlatformServer }>('PUT', `${sv(n)}/memory`, { path, content }),
}
