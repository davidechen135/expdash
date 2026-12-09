from __future__ import annotations

import asyncio
import logging
import os
import time
from contextlib import asynccontextmanager

from fastapi import FastAPI, HTTPException, Query
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles

from .config import DATA_DIR, ROOT, load_config
from .poller import Poller
from .store import Store

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")

MOCK = os.environ.get("EXPDASH_MOCK", "") not in ("", "0", "false")
RANGES = {"1h": 3600, "6h": 6 * 3600, "24h": 86400, "7d": 7 * 86400}


@asynccontextmanager
async def lifespan(app: FastAPI):
    cfg = load_config()
    store = Store(DATA_DIR / ("mock.sqlite" if MOCK else "expdash.sqlite"))
    if MOCK:
        from .mock import backfill

        backfill(store, cfg.servers)
    # projects added from the web page (appended after config.yaml's, so indices stay stable)
    from .api_exp import project_from_doc

    for d in store.docs("project"):
        s = cfg.server(d.get("server", ""))
        if s and s.enabled and not any(p.name == d["name"] for p in s.projects):
            s.projects.append(project_from_doc(d))
    poller = Poller(cfg, store, mock=MOCK)
    from .notify import Notifier

    app.state.notifier = Notifier(store, mock=MOCK)
    poller.start()
    from .jobs import JobQueue

    jobs = JobQueue(poller, store, cfg)
    jobs.start()
    app.state.cfg, app.state.store, app.state.poller, app.state.jobs = cfg, store, poller, jobs
    # agents on the servers: jobs-only gateway + SSH reverse tunnels to it (never in demo mode)
    from .gateway import gateway_port, serve_gateway
    from .tunnels import Tunnels

    from .platform_settings import apply_boundaries, effective_rules

    apply_boundaries(cfg, store)  # Settings-page overrides of config.yaml
    tunnels = Tunnels(cfg, poller, gateway_port(), rules_for=lambda s: effective_rules(app.state, s))
    app.state.tunnels = tunnels
    gw_task = None
    if not MOCK and tunnels.servers():
        gw_task = asyncio.create_task(serve_gateway(app, gateway_port()), name="gateway")
        tunnels.start()
    yield
    await tunnels.stop()
    if gw_task:
        gw_task.cancel()
        await asyncio.gather(gw_task, return_exceptions=True)
    await jobs.stop()
    await poller.stop()


app = FastAPI(title="expdash", lifespan=lifespan)

from .api_m3 import model_for_run, router as m3_router  # noqa: E402

app.include_router(m3_router)

from .api_m4 import router as m4_router  # noqa: E402

app.include_router(m4_router)

from .api_results import router as results_router  # noqa: E402

app.include_router(results_router)

from .api_exp import router as exp_router  # noqa: E402

app.include_router(exp_router)

from .api_board import router as board_router  # noqa: E402

app.include_router(board_router)

from .assistant import router as assistant_router  # noqa: E402

app.include_router(assistant_router)

from .assistant_cc import router as assistant_cc_router  # noqa: E402

app.include_router(assistant_cc_router)

from .api_jobs import router as jobs_router  # noqa: E402
from .platform_settings import router as platform_router  # noqa: E402

app.include_router(platform_router)

app.include_router(jobs_router)


def _poller(app_: FastAPI) -> Poller:
    return app_.state.poller


@app.get("/api/meta")
def meta():
    cfg = app.state.cfg
    return {
        "mock": MOCK,
        "config_path": cfg.path,
        "data_dir": str(DATA_DIR),
        "poll_interval_sec": cfg.poll_interval_sec,
        "history_retention_days": cfg.history_retention_days,
        "disk_warn_pct": cfg.disk_warn_pct,
        "ignore_gpu_procs": cfg.ignore_gpu_procs,
        "servers": [
            {
                "name": s.name,
                "label": s.label,
                "role": s.role,
                "enabled": s.enabled,
                "local": s.local,
                "ssh_hosts": s.ssh_hosts,
                "disks": s.disks,
                "workdirs": s.workdirs,
                "mine": {"user": s.mine.user, "path_contains": s.mine.path_contains},
            }
            for s in cfg.servers
        ],
        "now": time.time(),
    }


@app.get("/api/servers")
def servers():
    return list(_poller(app).state.values())


@app.get("/api/servers/{name}")
def server(name: str):
    st = _poller(app).state.get(name)
    if st is None:
        raise HTTPException(404, f"unknown server {name}")
    return st


@app.post("/api/servers/{name}/refresh")
def refresh(name: str):
    if name not in _poller(app).state:
        raise HTTPException(404, f"unknown server {name}")
    return {"ok": _poller(app).refresh(name)}


@app.get("/api/servers/{name}/history")
def history(name: str, range: str = Query("24h", pattern="^(1h|6h|24h|7d)$")):
    if name not in _poller(app).state:
        raise HTTPException(404, f"unknown server {name}")
    return app.state.store.history(name, time.time() - RANGES[range])


@app.get("/api/events")
def events(limit: int = Query(50, ge=1, le=500), server: str | None = None):
    return app.state.store.events(limit=limit, server=server)


# ---------------------------------------------------------------- runs (M2)
MAX_READ = 1024 * 1024


def _enrich(run: dict) -> dict:
    """Attach GPU indices / memory from the latest server snapshot to a run's processes."""
    snap = (_poller(app).state.get(run["server"]) or {}).get("data") or {}
    by_pid = {}
    for gp in snap.get("gpu_procs", []):
        by_pid.setdefault(gp["pid"], []).append(gp)
    gpus, mem = set(), 0.0
    for p in run["procs"]:
        for gp in by_pid.get(p["pid"], []):
            if gp["gpu_index"] is not None:
                gpus.add(gp["gpu_index"])
            mem += gp["mem_mb"] or 0
    tr = _poller(app).trackers.get(run["server"])
    m = model_for_run(tr, run) if tr else None
    return {**run, "gpus": sorted(gpus), "gpu_mem_mb": mem or None, "model": m["path"] if m else None,
            "model_name": m["name"] if m else None}


def _tracker(server: str):
    tr = _poller(app).trackers.get(server)
    if tr is None:
        raise HTTPException(404, f"no run discovery configured for {server}")
    return tr


def _allowed(server: str, path: str):
    tr = _tracker(server)
    if path not in tr.allowed:
        raise HTTPException(403, "只能读取已发现的任务日志或结果文件")
    return tr


@app.get("/api/runs")
def runs():
    p = _poller(app)
    out = []
    for tr in p.trackers.values():
        out.extend(_enrich(r) for r in tr.runs.values())
    out.sort(key=lambda r: r["mtime"], reverse=True)
    scans = {
        name: {"last_scan": tr.last_scan, "error": tr.error, "count": len(tr.runs),
               "projects": [pr.name for pr in tr.server.projects]}
        for name, tr in p.trackers.items()
    }
    return {"runs": out, "scans": scans, "stall_minutes": app.state.cfg.stall_minutes}


@app.get("/api/runs/detail")
def run_detail(server: str, path: str):
    tr = _tracker(server)
    r = tr.runs.get(path)
    if r is None:
        raise HTTPException(404, "任务不存在（可能已被删除或移动）")
    out = _enrich(r)
    out["companion_runs"] = [_enrich(tr.runs[c]) for c in r["companions"] if c in tr.runs]
    return out


@app.post("/api/runs/refresh")
def runs_refresh(server: str | None = None):
    _poller(app).refresh_runs(server)
    return {"ok": True}


@app.get("/api/runs/log")
async def run_log(server: str, path: str, offset: int = -256 * 1024, max: int = Query(256 * 1024, ge=1, le=MAX_READ), align: bool = False):
    """offset >= 0 reads forward from that byte; offset < 0 reads the last |offset| bytes."""
    _allowed(server, path)
    cfg = app.state.cfg.server(server)
    if MOCK:
        from .mock import mock_read

        raw = mock_read(path, offset, max)
    else:
        from .runner import ProbeError, run_probe
        from .runs import build_read_script

        try:
            raw, _, _ = await run_probe(cfg, build_read_script(path, offset, max), timeout=30, raw=True)
        except ProbeError as e:
            raise HTTPException(502, str(e))
    from .runs import parse_read

    try:
        return parse_read(raw, aligned_start=offset < 0 or align)
    except FileNotFoundError:
        raise HTTPException(404, "文件不存在")


@app.get("/api/runs/grep")
async def run_grep(server: str, path: str, q: str = Query(..., min_length=1, max_length=200)):
    _allowed(server, path)
    from .runs import build_grep_script, parse_grep

    if MOCK:
        from .mock import mock_grep

        return {"matches": mock_grep(path, q)}
    from .runner import ProbeError, run_probe

    try:
        out, _, _ = await run_probe(app.state.cfg.server(server), build_grep_script(path, q), timeout=30)
    except ProbeError as e:
        raise HTTPException(502, str(e))
    return {"matches": parse_grep(out)}


# Serve the built frontend (production mode). In dev, Vite serves it and proxies /api.
DIST = ROOT / "frontend" / "dist"
if DIST.is_dir():
    app.mount("/assets", StaticFiles(directory=DIST / "assets"), name="assets")

    @app.get("/{path:path}", include_in_schema=False)
    def spa(path: str):
        f = DIST / path
        if path and f.is_file() and DIST in f.resolve().parents:
            return FileResponse(f)
        return FileResponse(DIST / "index.html")
