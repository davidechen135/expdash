"""Job queue endpoints. Every endpoint requires the header `X-Expdash-Client: web|agent|cli` and a localhost Host header:
a web page on another site can't set custom headers without a CORS preflight (which this server never answers), and
the Host check stops DNS-rebinding. Jobs from agents/CLI wait for approval on the page unless that's switched off."""
from __future__ import annotations

import time

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel, Field

from .jobs import MAX_GPUS, NAME_RE, IDLE_SECONDS, JobError, _under, check_in_workdirs, default_log

router = APIRouter()
CLIENTS = ("web", "agent", "cli")
LOCAL_HOSTS = ("127.0.0.1", "localhost", "[::1]", "::1", "testserver")


def client_kind(request: Request) -> str:
    kind = request.headers.get("x-expdash-client", "")
    if kind not in CLIENTS:
        raise HTTPException(403, "排队接口需要请求头 X-Expdash-Client: web / agent / cli")
    if (request.url.hostname or "") not in LOCAL_HOSTS:
        raise HTTPException(403, "只接受本机访问")
    return kind


def _q(request: Request):
    return request.app.state.jobs


def _server(request: Request, name: str):
    s = request.app.state.cfg.server(name)
    if s is None:
        raise HTTPException(404, f"没有服务器 {name}")
    if not s.enabled or not s.launch:
        raise HTTPException(403, f"{name} 没有开启排队启动（config.yaml 里该服务器加 launch: true）")
    return s


class JobIn(BaseModel):
    server: str = Field(max_length=100)
    name: str = Field(max_length=80)
    workdir: str = Field(max_length=1000)
    command: str = Field(min_length=1, max_length=20000)
    gpus: int = Field(default=0, ge=0, le=MAX_GPUS)
    log: str | None = Field(default=None, max_length=1000)
    note: str | None = Field(default=None, max_length=2000)


def _check_platform_layout(s, workdir: str, logp: str) -> None:
    """实验平台使用规则 · 文件放置: a job in a project must log into that project's log dirs (else the platform
    can't find the run), and can't log into a read-only part of it."""
    for p in s.projects:
        root = p.root.rstrip("/")
        if not (_under(workdir, root) or _under(logp, root)):
            continue
        ro = [f"{root}/{r.strip('/')}" for r in p.readonly]
        if any(_under(logp, r) for r in ro):
            raise HTTPException(400, f"日志不能写在只读目录里：{logp}（项目 {p.name} 的只读目录：{', '.join(p.readonly)}）")
        dirs = [f"{root}/{d.strip('/')}" for d in p.log_dirs]
        if not any(_under(logp, d) for d in dirs):
            raise HTTPException(400, f"按平台规则，日志要放在项目 {p.name} 的日志目录里（{', '.join(dirs)}），"
                                     f"否则平台发现不了这个实验：{logp}。不写 log 就用默认位置。")
        return


def _validate(request: Request, body: JobIn, kind: str = "web") -> dict:
    s = _server(request, body.server)
    if not NAME_RE.match(body.name):
        raise HTTPException(400, "任务名只能用字母、数字、中文、下划线、点和短横线，最长 80 个字符")
    if not body.command.strip():
        raise HTTPException(400, "命令不能为空")
    if kind == "agent" and not (body.note or "").strip():
        raise HTTPException(400, "按平台规则，Agent 提交的实验要写 note：目的、和哪组对照、改了什么")
    try:
        workdir = check_in_workdirs(s, body.workdir, "工作目录")
        logp = check_in_workdirs(s, body.log or default_log(s, workdir, body.name), "日志路径")
    except JobError as e:
        raise HTTPException(400, str(e))
    _check_platform_layout(s, workdir, logp)
    data = (request.app.state.poller.state.get(s.name) or {}).get("data") or {}
    n_gpus = len(data.get("gpus", []))
    if n_gpus and body.gpus > n_gpus:
        raise HTTPException(400, f"{s.name} 只有 {n_gpus} 张卡，不能要 {body.gpus} 张")
    for j in _q(request).jobs():
        if j["server"] == s.name and j["status"] in ("pending", "queued", "launching") and (j["name"] == body.name or j["log"] == logp):
            raise HTTPException(409, f"队列里已经有同名任务或同一个日志文件：{j['name']}")
    return {"server": s.name, "name": body.name, "workdir": workdir, "command": body.command.strip("\n"),
            "gpus": body.gpus, "log": logp, "note": body.note or ""}


def _enrich(request: Request, jobs: list[dict]) -> list[dict]:
    q, poller = _q(request), request.app.state.poller
    pos: dict[str, int] = {}
    out = []
    for j in jobs:
        j = dict(j)
        if j["status"] == "queued":
            pos[j["server"]] = pos.get(j["server"], 0) + 1
            j["position"] = pos[j["server"]]
            if q.paused(j["server"]):
                j["waiting"] = "队列已暂停"
            elif j["position"] > 1:
                j["waiting"] = f"排第 {j['position']} 位，等前面的任务先启动"
            else:
                st = q.gpu_state(j["server"])
                if not st["online"]:
                    j["waiting"] = "服务器离线或数据过期，恢复后再判断"
                elif j["gpus"] == 0:
                    j["waiting"] = "下一轮检查时启动"
                else:
                    ready = len(st["idle"])
                    almost = [g for g in st["gpus"] if 0 < g["idle_for"] < IDLE_SECONDS and not g["reserved"]]
                    j["waiting"] = f"需要 {j['gpus']} 张空闲卡，现在空闲 {ready} 张" + (
                        f"（另有 {len(almost)} 张刚空出来，持续空闲 {IDLE_SECONDS // 60} 分钟后计入）" if almost else "")
        if j["status"] == "launched":
            tr = poller.trackers.get(j["server"])
            run = tr.runs.get(j.get("log_abs") or j["log"]) if tr else None
            if run:
                j["run"] = {"path": run["path"], "status": run["status"]}
        out.append(j)
    return out


def rules_for(request: Request, server: str) -> dict:
    from .platform_settings import effective_rules  # generated for the current agent mode, or hand-edited in Settings

    s = request.app.state.cfg.server(server)
    if s is None or not s.enabled:
        raise HTTPException(404, f"没有服务器 {server}")
    return {"server": s.name, "markdown": effective_rules(request.app.state, s)}


@router.get("/api/rules")
def rules(request: Request, server: str):
    """实验平台使用规则 for one server (markdown)."""
    return rules_for(request, server)


@router.get("/api/jobs")
def list_jobs(request: Request, _kind: str = Depends(client_kind)):
    q = _q(request)
    servers = {}
    for s in request.app.state.cfg.servers:
        if s.enabled and s.launch:
            st = q.gpu_state(s.name)
            servers[s.name] = {"label": s.label, "paused": q.paused(s.name), "online": st["online"], "gpus": st["gpus"],
                               "idle": st["idle"], "workdirs": s.workdirs,
                               "projects": [{"name": p.name, "root": p.root} for p in s.projects],
                               "agent": getattr(request.app.state, "tunnels", None) and request.app.state.tunnels.status.get(s.name)}
    return {"jobs": _enrich(request, q.jobs()), "servers": servers, "agent_auto": q.agent_auto(), "agent_mode": q.agent_mode(), "idle_seconds": IDLE_SECONDS}


def _check_file(request: Request, body, kind: str) -> list[dict]:
    from .jobfile import JobFileError, parse_job_text

    try:
        items = parse_job_text(body.text)
    except JobFileError as e:
        raise HTTPException(400, str(e))
    checked = []
    for it in items:
        try:
            checked.append(_validate(request, JobIn(**it), kind))
        except HTTPException as e:
            raise HTTPException(e.status_code, f"{it['name']}：{e.detail}" if len(items) > 1 else e.detail)
        except ValueError as e:  # pydantic
            raise HTTPException(400, f"{it['name']}：{e}")
    return checked


async def run_file_as(request: Request, body, kind: str):
    """Start the job(s) in a file right now on idle GPUs, skipping the queue. Agents only when the user chose
    「空闲时直接启动」in Settings; people (web / cli) always."""
    q = _q(request)
    if kind == "agent" and q.agent_mode() != "direct":
        raise HTTPException(403, "用户没有允许 Agent 直接启动（设置 → Agent 权限）；请用 submit 排队")
    checked = _check_file(request, body, kind)
    if len({c["server"] for c in checked}) != 1:
        raise HTTPException(400, "一次直接启动的任务要在同一台服务器上")
    s = request.app.state.cfg.server(checked[0]["server"])
    if body.dry_run:
        state = q.gpu_state(s.name)
        return {"jobs": [{**c, "status": "dry_run"} for c in checked], "idle_now": state["idle_now"],
                "need": sum(c["gpus"] for c in checked)}
    store = request.app.state.store

    def create() -> list[dict]:  # called by run_now under the queue lock, after its checks pass
        orders = [j.get("order", 0) for j in q.jobs()]
        base = max(orders) if orders else 0
        ids = [store.add_doc("job", {**c, "status": "launching", "order": base + 1 + i, "source": kind,
                                     "submitted_at": time.time(), "direct": True}) for i, c in enumerate(checked)]
        return [q.get(i) for i in ids]

    try:
        started = await q.run_now(s, sum(c["gpus"] for c in checked), create)
    except JobError as e:
        raise HTTPException(409, str(e))
    return {"jobs": _enrich(request, started)}


def _queue(request: Request, data: dict, kind: str) -> dict:
    q = _q(request)
    orders = [j.get("order", 0) for j in q.jobs()]
    needs_ok = kind != "web" and not q.agent_auto()
    data.update(status="pending" if needs_ok else "queued", order=(max(orders) + 1) if orders else 1, source=kind,
                submitted_at=time.time())
    jid = request.app.state.store.add_doc("job", data)
    return _enrich(request, [q.get(jid)])[0]


def add_job_as(request: Request, body: JobIn, kind: str, dry_run: bool = False):
    data = _validate(request, body, kind)
    if dry_run:  # validation only: what would be queued
        return {**data, "status": "dry_run", "would_need_approval": kind != "web" and not _q(request).agent_auto()}
    return _queue(request, data, kind)


@router.post("/api/jobs")
def add_job(request: Request, body: JobIn, kind: str = Depends(client_kind), dry_run: bool = False):
    return add_job_as(request, body, kind, dry_run)


class JobFileIn(BaseModel):
    text: str = Field(max_length=200_000)
    dry_run: bool = False


def add_file_as(request: Request, body: JobFileIn, kind: str):
    """A whole *.job.yaml: every job is validated before any is queued."""
    checked = _check_file(request, body, kind)
    if body.dry_run:
        auto = kind == "web" or _q(request).agent_auto()
        return {"jobs": [{**c, "status": "dry_run", "would_need_approval": not auto} for c in checked]}
    return {"jobs": [_queue(request, c, kind) for c in checked]}


@router.post("/api/jobs/run")
async def run_file(request: Request, body: JobFileIn, kind: str = Depends(client_kind)):
    return await run_file_as(request, body, kind)


@router.post("/api/jobs/file")
def add_file(request: Request, body: JobFileIn, kind: str = Depends(client_kind)):
    return add_file_as(request, body, kind)


class Reorder(BaseModel):
    server: str
    ids: list[str] = Field(max_length=500)


@router.post("/api/jobs/reorder")
def reorder(request: Request, body: Reorder, _kind: str = Depends(client_kind)):
    q = _q(request)
    jobs = {j["id"]: j for j in q.jobs() if j["server"] == body.server and j["status"] in ("pending", "queued")}
    if set(body.ids) != set(jobs):
        raise HTTPException(409, "队列刚刚变了，刷新后再排")
    slots = sorted(j.get("order", 0) for j in jobs.values())
    for jid, order in zip(body.ids, slots):
        q.save(jobs[jid], order=order)
    return {"ok": True}


def _get(request: Request, jid: str) -> dict:
    j = _q(request).get(jid)
    if j is None:
        raise HTTPException(404, "没有这个排队任务")
    return j


@router.post("/api/jobs/{jid}/approve")
def approve(request: Request, jid: str, kind: str = Depends(client_kind)):
    if kind != "web":
        raise HTTPException(403, "只能在 expdash 页面上批准")
    j = _get(request, jid)
    if j["status"] != "pending":
        raise HTTPException(409, "这个任务不在待批准状态")
    return _enrich(request, [_q(request).save(j, status="queued", approved_at=time.time())])[0]


def cancel_as(request: Request, jid: str, kind: str):
    j = _get(request, jid)
    if kind == "agent" and j.get("source") != "agent":
        raise HTTPException(403, "Agent 只能取消 Agent 提交的任务")
    if j["status"] not in ("pending", "queued"):
        raise HTTPException(409, "只能取消还没启动的任务；已经启动的请到服务器上自己处理")
    return _enrich(request, [_q(request).save(j, status="cancelled", cancelled_at=time.time())])[0]


@router.post("/api/jobs/{jid}/cancel")
def cancel(request: Request, jid: str, kind: str = Depends(client_kind)):
    return cancel_as(request, jid, kind)


@router.delete("/api/jobs/{jid}")
def forget(request: Request, jid: str, _kind: str = Depends(client_kind)):
    """Remove the local record of a finished/cancelled job. Doesn't touch the server."""
    j = _get(request, jid)
    if j["status"] in ("pending", "queued", "launching"):
        raise HTTPException(409, "排队中的任务请先取消")
    request.app.state.store.delete_doc("job", jid)
    return {"ok": True}


class Pause(BaseModel):
    server: str
    paused: bool


@router.post("/api/jobs/pause")
def pause(request: Request, body: Pause, _kind: str = Depends(client_kind)):
    _server(request, body.server)
    _q(request).set_paused(body.server, body.paused)
    return {"ok": True}


class Settings(BaseModel):
    agent_auto: bool  # older switch on the 排队 page; same as agent_mode approve / auto


@router.put("/api/jobs/settings")
def settings(request: Request, body: Settings, kind: str = Depends(client_kind)):
    if kind != "web":
        raise HTTPException(403, "只能在 expdash 页面上修改")
    request.app.state.store.set_kv("agent_mode", "auto" if body.agent_auto else "approve")
    return {"agent_auto": body.agent_auto}
