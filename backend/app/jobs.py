"""Job queue: start your own jobs on a server once enough GPUs are idle.

This is the only part of expdash that changes anything on a server, and it is deliberately narrow:

* only servers with ``launch: true`` in config.yaml (never a disabled one);
* only in a directory under that server's ``workdirs``, writing its output to a new log file under ``workdirs``;
* only commands somebody put in the queue (web page, or an agent/CLI with approval), run as your SSH user, no sudo;
* it never stops, kills or signals anything — queued jobs can be cancelled, running ones are left alone.

The queue lives in the local SQLite (docs of kind "job") and the scheduler runs inside the expdash backend,
so jobs only start while expdash is running. Jobs on one server start strictly in order: a job waits until
the ones before it have started.
"""
from __future__ import annotations

import asyncio
import json
import logging
import re
import shlex
import time

from .runs import _q

log = logging.getLogger("expdash.jobs")

IDLE_UTIL = 5            # % — below this a GPU counts as idle ...
IDLE_MEM_MB = 2048       # ... if it also holds less memory than this and runs no (non-ignored) process
IDLE_SECONDS = 120       # ... continuously for this long
RESERVE_SECONDS = 600    # GPUs given to a job count as busy this long, until its processes show up
MAX_GPUS = 16
NAME_RE = re.compile(r"^[\w.\-]{1,80}$")
STATUSES = ("pending", "queued", "launching", "launched", "failed", "cancelled", "unknown")


class JobError(ValueError):
    pass


# --------------------------------------------------------------------------- paths
def norm_path(p: str, what: str) -> str:
    p = (p or "").strip()
    if not p:
        raise JobError(f"{what}不能为空")
    if not (p.startswith("/") or p == "~" or p.startswith("~/")):
        raise JobError(f"{what}要写绝对路径（或 ~/ 开头）：{p}")
    if any(part == ".." for part in p.split("/")):
        raise JobError(f"{what}里不能有 ..：{p}")
    if any(c in p for c in "\n\r\0"):
        raise JobError(f"{what}里有非法字符")
    return re.sub(r"/+", "/", p).rstrip("/") or "/"


def _under(path: str, root: str) -> bool:
    root = root.rstrip("/") or "/"
    return path == root or path.startswith(root + "/") or root == "/"


def check_in_workdirs(s, path: str, what: str) -> str:
    """Logical check here; the launch script re-checks on the server (symlinks resolved)."""
    path = norm_path(path, what)
    roots = [norm_path(w, "workdir") for w in s.workdirs]
    if not roots:
        raise JobError(f"{s.name} 没有配置 workdirs，不能在上面启动任务")
    if not any(_under(path, r) for r in roots):
        raise JobError(f"{what} {path} 不在 {s.name} 的 workdirs（{', '.join(roots)}）里")
    return path


def default_log(s, workdir: str, name: str) -> str:
    """<project root>/<first log dir>/<name>.log for the project containing workdir, so the run shows up in 任务."""
    for p in s.projects:
        root = p.root.rstrip("/")
        if _under(workdir, root) or _under(root, workdir):
            return f"{root}/{(p.log_dirs or ['logs'])[0].strip('/')}/{name}.log"
    return f"{workdir}/logs/{name}.log"


# --------------------------------------------------------------------------- launch script
def build_launch_script(workdirs: list[str], job: dict, gpu_ids: list[int]) -> str:
    """Start one job. Checks (on the server) that workdir and the log lie inside workdirs, refuses to reuse an existing
    log, then runs the command detached (setsid + nohup), output appended to the log. Prints @@LOG/@@PID and whether
    the process is still alive after 3 seconds."""
    marker = json.dumps({"id": job.get("id"), "name": job["name"], "log": job["log"], "gpus": gpu_ids}, ensure_ascii=False)
    lines = [
        ": " + shlex.quote("@@LAUNCH " + marker),
        f"w={_q(job['workdir'])}",
        f"lg={_q(job['log'])}",
        'ld=$(dirname -- "$lg")',
        'wf=$(readlink -f -- "$w" 2>/dev/null) || wf=""',
        'a="$ld"; while [ ! -e "$a" ] && [ "$a" != / ]; do a=$(dirname -- "$a"); done',
        'af=$(cd "$a" 2>/dev/null && pwd -P) || af=""',
        "okw=0; okl=0",
    ]
    for r in workdirs:
        q = _q(r.rstrip("/") or "/")
        lines += [
            f'L=$(cd {q} 2>/dev/null && pwd -L) && R=$(cd {q} 2>/dev/null && pwd -P) && {{',
            '  case "$w/" in "$L"/*) case "$wf/" in "$R"/*) okw=1;; esac;; esac',
            '  case "$lg" in "$L"/*) case "$af/" in "$R"/*|"$R") okl=1;; esac;; esac',
            "}",
        ]
    env = f"CUDA_VISIBLE_DEVICES={','.join(map(str, gpu_ids))} " if gpu_ids else ""
    header = (f"# expdash 排队任务 {job['name']}（{job.get('id', '')}）\n# 目录：{job['workdir']}\n"
              f"# GPU：{','.join(map(str, gpu_ids)) or '不指定'}\n# 命令：\n"
              + "".join(f"#   {ln}\n" for ln in job["command"].splitlines()))
    lines += [
        '[ "$okw" = 1 ] || { echo "@@ERR denied-workdir"; exit 0; }',
        '[ -d "$w" ] || { echo "@@ERR notdir"; exit 0; }',
        '[ "$okl" = 1 ] || { echo "@@ERR denied-log"; exit 0; }',
        '{ [ -e "$lg" ] || [ -L "$lg" ]; } && { echo "@@ERR exists"; exit 0; }',
        'mkdir -p -- "$ld" || { echo "@@ERR mkdir"; exit 0; }',
        'cd "$w" || { echo "@@ERR cd"; exit 0; }',
        f'{{ echo "# 启动时间：$(date \'+%F %T\')"; printf %s {shlex.quote(header)}; }} >> "$lg"',
        "S=; command -v setsid >/dev/null 2>&1 && S=setsid",
        f'{env}EXPDASH_JOB={shlex.quote(str(job.get("id", "")))} $S nohup bash -lc {shlex.quote(job["command"])} >> "$lg" 2>&1 < /dev/null &',
        "pid=$!",
        'echo "@@LOG $(cd "$ld" && pwd -L)/$(basename -- "$lg")"',
        'echo "@@PID $pid"',
        "sleep 3",
        'if [ -d "/proc/$pid" ]; then echo "@@ALIVE"; else echo "@@EXITED"; tail -c 2000 -- "$lg"; fi',
    ]
    return "\n".join(lines) + "\n"


_LAUNCH_ERRS = {
    "denied-workdir": "工作目录不在 workdirs 里（按服务器上的真实路径检查）",
    "notdir": "工作目录不存在",
    "denied-log": "日志路径不在 workdirs 里",
    "exists": "日志文件已经存在，不覆盖。换个任务名或日志路径",
    "mkdir": "建不了日志目录",
    "cd": "进不去工作目录",
}


def parse_launch(out: str) -> dict:
    m = re.search(r"^@@ERR (\S+)", out, re.M)
    if m:
        return {"ok": False, "error": _LAUNCH_ERRS.get(m.group(1), m.group(1))}
    pid = re.search(r"^@@PID (\d+)", out, re.M)
    logp = re.search(r"^@@LOG (.+)$", out, re.M)
    if not pid:
        return {"ok": False, "error": "启动脚本没有返回进程号：" + out.strip()[-300:]}
    res = {"ok": True, "pid": int(pid.group(1)), "log_abs": logp.group(1).strip() if logp else None}
    if "@@EXITED" in out:
        res.update(ok=False, error="进程 3 秒内就退出了", tail=out.split("@@EXITED", 1)[1].strip()[-2000:])
    return res


# --------------------------------------------------------------------------- scheduler
def gpu_is_idle(g: dict, busy_idx: set) -> bool:
    if g.get("index") in busy_idx:
        return False
    util, mem = g.get("util"), g.get("mem_used")
    return (util is None or util < IDLE_UTIL) and (mem is None or mem < IDLE_MEM_MB)


class JobQueue:
    def __init__(self, poller, store, cfg):
        self.poller, self.store, self.cfg = poller, store, cfg
        self.idle_since: dict[str, dict[int, float]] = {}
        self.reserved: dict[str, dict[int, float]] = {}
        self._task: asyncio.Task | None = None
        self._lock = asyncio.Lock()
        for j in self.jobs():  # expdash stopped in the middle of a launch: we can't know what happened
            if j["status"] == "launching":
                self.save(j, status="unknown", error="启动过程中 expdash 退出了，请到服务器上确认这个任务有没有在跑")

    # -- storage
    def jobs(self) -> list[dict]:
        return sorted(self.store.docs("job"), key=lambda j: (j.get("order", 0), j["created"]))

    def get(self, jid: str) -> dict | None:
        return next((j for j in self.jobs() if j["id"] == jid), None)

    def save(self, j: dict, **kw) -> dict:
        j.update(kw)
        self.store.update_doc("job", j["id"], {k: v for k, v in j.items() if k not in ("id", "created", "updated", "editable")})
        return j

    def paused(self, server: str) -> bool:
        return self.store.get_kv(f"jobs_paused:{server}") == "1"

    def set_paused(self, server: str, paused: bool) -> None:
        self.store.set_kv(f"jobs_paused:{server}", "1" if paused else "0")

    def agent_mode(self) -> str:
        from .platform_settings import agent_mode

        return agent_mode(self.store)

    def agent_auto(self) -> bool:  # agent jobs skip approval
        return self.agent_mode() != "approve"

    # -- GPU state
    def gpu_state(self, server: str, now: float | None = None) -> dict:
        """Update idle tracking from the latest snapshot; -> {online, gpus: [{index, idle_for, reserved}], idle: [index]}"""
        now = now or time.time()
        st = self.poller.state.get(server) or {}
        data = st.get("data")
        fresh = st.get("status") == "online" and not st.get("stale") and data is not None \
            and now - (st.get("last_ok") or 0) < 3 * max(self.cfg.poll_interval_sec, 5)
        since = self.idle_since.setdefault(server, {})
        res = self.reserved.setdefault(server, {})
        for k in [k for k, until in res.items() if until < now]:
            del res[k]
        if not fresh:
            since.clear()
            return {"online": False, "gpus": [], "idle": []}
        busy = {p.get("gpu_index") for p in data.get("gpu_procs", [])}
        gpus = []
        for g in data.get("gpus", []):
            i = g.get("index")
            if gpu_is_idle(g, busy):
                since.setdefault(i, now)
            else:
                since.pop(i, None)
            idle_for = now - since[i] if i in since else 0
            gpus.append({"index": i, "idle_for": round(idle_for), "reserved": i in res, "idle_now": i in since})
        idle = [g["index"] for g in gpus if g["idle_for"] >= IDLE_SECONDS and not g["reserved"]]
        return {"online": True, "gpus": gpus, "idle": idle,
                "idle_now": [g["index"] for g in gpus if g["idle_now"] and not g["reserved"]]}

    async def run_now(self, s, need: int, create) -> list[dict]:
        """Start jobs right away on GPUs that are idle at this moment (no 2-minute wait, no queue). Refused if the
        server is offline, its own queue has jobs waiting, or there aren't `need` idle GPUs. `create()` stores the
        jobs (only once the checks pass) and returns them."""
        async with self._lock:
            state = self.gpu_state(s.name)
            if not state["online"]:
                raise JobError(f"{s.name} 现在连不上，无法确认 GPU 空闲；请用 submit 排队")
            if self.paused(s.name):
                raise JobError(f"{s.name} 的队列被用户暂停了，现在不启动新任务")
            waiting = [j for j in self.jobs() if j["server"] == s.name and j["status"] == "queued"]
            if waiting:
                raise JobError(f"{s.name} 的队列里还有 {len(waiting)} 个任务在等，直接启动会插队；请用 submit 排队")
            idle = list(state["idle_now"])
            if need > len(idle):
                raise JobError(f"{s.name} 现在空闲的 GPU 只有 {len(idle)} 张（{idle or '无'}），需要 {need} 张；请用 submit 排队")
            out = []
            for j in create():
                n = int(j.get("gpus", 0))
                ids, idle = idle[:n], idle[n:]
                await self.launch(s, j, ids)
                out.append(self.get(j["id"]))
            return out

    # -- loop
    def start(self) -> None:
        self._task = asyncio.create_task(self._loop(), name="jobs")

    async def stop(self) -> None:
        if self._task:
            self._task.cancel()
            await asyncio.gather(self._task, return_exceptions=True)

    async def _loop(self) -> None:
        while True:
            try:
                await self.tick()
            except Exception:  # noqa: BLE001
                log.exception("job queue tick failed")
            await asyncio.sleep(max(self.cfg.poll_interval_sec, 5))

    async def tick(self, now: float | None = None) -> None:
        async with self._lock:
            for s in self.cfg.servers:
                if not (s.enabled and s.launch):
                    continue
                state = self.gpu_state(s.name, now)
                if self.paused(s.name) or not state["online"]:
                    continue
                idle = list(state["idle"])
                for j in [j for j in self.jobs() if j["server"] == s.name and j["status"] == "queued"]:
                    n = int(j.get("gpus", 0))
                    if n > len(idle):
                        break  # strict order: later jobs wait for this one
                    ids, idle = idle[:n], idle[n:]
                    await self.launch(s, j, ids)

    async def launch(self, s, j: dict, gpu_ids: list[int]) -> None:
        now = time.time()
        for i in gpu_ids:
            self.reserved.setdefault(s.name, {})[i] = now + RESERVE_SECONDS
        self.save(j, status="launching", gpu_ids=gpu_ids)
        try:
            out = await self.poller.exec(s, build_launch_script(s.workdirs, j, gpu_ids), timeout=60)
            r = parse_launch(out if isinstance(out, str) else out.decode(errors="replace"))
        except Exception as e:  # noqa: BLE001  timeout / ssh error: we don't know whether it started
            self.save(j, status="unknown", error=f"启动时出错，不确定是否已启动：{e}", started_at=now)
            self.store.add_event(s.name, "warn", "job_failed", f"排队任务 {j['name']} 启动时出错，请到服务器上确认：{e}")
            return
        if r["ok"]:
            self.save(j, status="launched", pid=r["pid"], log_abs=r.get("log_abs") or j["log"], started_at=now, error=None)
            gpus = f"GPU {','.join(map(str, gpu_ids))}" if gpu_ids else "不占 GPU"
            self.store.add_event(s.name, "info", "job_started", f"排队任务 {j['name']} 已启动 · {gpus} · PID {r['pid']}")
            if hasattr(self.poller, "refresh_runs"):
                self.poller.refresh_runs(s.name)
        else:
            for i in gpu_ids:
                self.reserved.get(s.name, {}).pop(i, None)
            self.save(j, status="failed", error=r["error"], output_tail=r.get("tail"), pid=r.get("pid"),
                      log_abs=r.get("log_abs"), started_at=now)
            self.store.add_event(s.name, "error", "job_failed", f"排队任务 {j['name']} 启动失败：{r['error']}")
