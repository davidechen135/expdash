"""M3 endpoints: metric curves, checkpoints/models, evaluation results, media, projects."""
from __future__ import annotations

import json
import re
import time

from fastapi import APIRouter, HTTPException, Query, Request
from fastapi.responses import Response

from .artifacts import MIME, build_cat_script, build_media_script, build_range_script, media_dirs, parse_cat, parse_media, parse_range
from .metrics import LogMetrics, build_log_extract_script, pack, parse_log_extract, trainer_state_series
from .runner import ProbeError, run_probe
from .tfevents import parse_scalars

router = APIRouter()
MEDIA_CHUNK = 4 * 1024 * 1024
TB_CHUNK = 16 * 1024 * 1024


from .cache import Caches  # noqa: E402,F401  (re-exported for older imports)


def _app(request: Request):
    return request.app


def _ctx(request: Request, server: str):
    app = request.app
    tr = app.state.poller.trackers.get(server)
    if tr is None:
        raise HTTPException(404, f"no projects configured for {server}")
    return app, tr, app.state.cfg.server(server), app.state.poller.m3


async def _run(app, cfg, script: str, timeout: float = 60, raw: bool = False):
    """`app` may be the FastAPI app or the Poller itself (background indexing)."""
    poller = getattr(getattr(app, "state", None), "poller", None) or app
    try:
        return await poller.exec(cfg, script, timeout=timeout, raw=raw)
    except ProbeError as e:
        raise HTTPException(502, str(e))


# ------------------------------------------------------------------ linking
def model_for_run(tr, run: dict) -> dict | None:
    for m in tr.models:
        if run["path"].startswith(m["path"] + "/"):  # an eval log inside the model dir
            return m
    base = run["name"]
    cands = [m for m in tr.models if m["path"].rsplit("/", 1)[-1] == base]  # logs/train/<NAME>.log <-> checkpoints/<NAME>
    return cands[0] if cands else None


def runs_for_model(tr, model: dict) -> dict:
    base = model["path"].rsplit("/", 1)[-1]
    train = [r for r in tr.runs.values() if r["name"] == base and not r["path"].startswith(model["path"] + "/")]
    evals = [r for r in tr.runs.values() if r["path"].startswith(model["path"] + "/")]
    return {"train": train, "evals": evals}


# ------------------------------------------------------------------ metrics
async def _trainer_state(app, cfg, cache: Caches, server: str, path: str, mtime: float):
    key = (server, path)
    hit = cache.state.get(key)
    if hit and hit[0] == mtime:
        return hit[1], hit[2]
    text = parse_cat(await _run(app, cfg, build_cat_script([path], 64 * 1024 * 1024), timeout=120), [path]).get(path, "")
    try:
        series, meta = trainer_state_series(text)
    except (json.JSONDecodeError, ValueError):
        series, meta = {}, {}
    cache.state[key] = (mtime, series, meta)
    return series, meta


async def _log_metrics(app, cfg, cache: Caches, server: str, path: str, size: int) -> LogMetrics:
    key = (server, path)
    lm = cache.logs.get(key)
    if lm is None or size < lm.offset:  # new or truncated file
        lm = cache.logs[key] = LogMetrics()
    for _ in range(8):  # catch up in <=64MB steps
        if lm.offset >= size and lm.size == size:
            break
        out = await _run(app, cfg, build_log_extract_script(path, lm.offset), timeout=120)
        fsize, start, used, lines = parse_log_extract(out)
        if start != lm.offset:  # file shrank: start over
            lm = cache.logs[key] = LogMetrics()
            continue
        lm.feed(lines)
        lm.offset, lm.size = start + used, fsize
        if used == 0:
            break
    return lm


async def _tb_metrics(app, cfg, cache: Caches, server: str, files: list[str]) -> dict:
    merged: dict[str, list] = {}
    for f in files:
        st = cache.tb.setdefault((server, f), {"offset": 0, "series": {}})
        for _ in range(16):
            raw = await _run(app, cfg, build_range_script(f, st["offset"], TB_CHUNK), timeout=120, raw=True)
            try:
                size, data = parse_range(raw)
            except FileNotFoundError:
                break
            series, used = parse_scalars(data)
            for k, pts in series.items():
                st["series"].setdefault(k, []).extend((float(s), v) for s, v, _w in pts)
            st["offset"] += used
            if used == 0 or st["offset"] >= size:
                break
        for k, pts in st["series"].items():
            merged.setdefault(k, []).extend(pts)
    for k in merged:
        merged[k].sort(key=lambda p: p[0])
    return merged


@router.get("/api/runs/metrics")
async def run_metrics(request: Request, server: str, path: str):
    app, tr, cfg, cache = _ctx(request, server)
    run = tr.runs.get(path)
    if run is None:
        raise HTTPException(404, "任务不存在")
    model = model_for_run(tr, run)
    out = {"source": None, "x_label": "step", "series": [], "success": None, "model": model["path"] if model else None,
           "scanned": None, "size": run["size"]}
    if run["kind"] == "tensorboard":
        series = await _tb_metrics(app, cfg, cache, server, run.get("event_files", []))
        out.update(source="tensorboard", series=pack(series))
        return out
    lm = await _log_metrics(app, cfg, cache, server, path, run["size"])
    out["scanned"] = lm.offset
    if lm.success:
        out["success"] = lm.success
    if lm.curves():
        out.update(source="log", series=pack(lm.curves()), x_label=lm.x_label)
    elif model and model.get("trainer_state"):
        series, _meta = await _trainer_state(app, cfg, cache, server, model["trainer_state"], model["mtime"])
        out.update(source="trainer_state", series=pack(series))
    return out


@router.get("/api/runs/curve_index")
async def run_curve_index(request: Request):
    """How many plottable series each run has -> {"server:path": n}; n=None if it couldn't be read.
    Uses the same incremental caches as /api/runs/metrics, so after the first call only new log bytes are read."""
    import asyncio
    app = request.app
    poller = app.state.poller
    out: dict[str, int | None] = {}

    async def one(server: str, tr, cfg, sem, run: dict):
        async with sem:
            try:
                if run["kind"] == "tensorboard":
                    n = len(await _tb_metrics(app, cfg, poller.m3, server, run.get("event_files", [])))
                else:
                    n = len((await _log_metrics(app, cfg, poller.m3, server, run["path"], run["size"])).curves())
                    if not n:
                        model = model_for_run(tr, run)
                        n = 1 if model and model.get("trainer_state") else 0
            except Exception:  # noqa: BLE001  unreachable server, vanished file, ...
                n = None
            out[f"{server}:{run['path']}"] = n

    jobs = []
    for server, tr in poller.trackers.items():
        cfg, sem = app.state.cfg.server(server), asyncio.Semaphore(4)
        jobs += [one(server, tr, cfg, sem, r) for r in list(tr.runs.values()) if not r.get("companion_of")]
    await asyncio.gather(*jobs)
    return out


# ------------------------------------------------------------------ models
def _model_summary(tr, m: dict) -> dict:
    linked = runs_for_model(tr, m)
    return {**m, "train_runs": [r["path"] for r in linked["train"]], "eval_runs": [r["path"] for r in linked["evals"]],
            "status": next((r["status"] for r in linked["train"]), None)}


@router.get("/api/models")
def models(request: Request, server: str | None = None):
    app = request.app
    out = []
    for name, tr in app.state.poller.trackers.items():
        if server and name != server:
            continue
        out.extend({**_model_summary(tr, m), "server": name} for m in tr.models)
    out.sort(key=lambda m: -m["mtime"])
    return out


def _parse_eval_results(text: str) -> dict | None:
    try:
        d = json.loads(text)
    except json.JSONDecodeError:
        return None
    tasks = d.get("tasks") if isinstance(d, dict) else None
    if not isinstance(tasks, dict):
        return None
    return {"tasks": {k: v for k, v in tasks.items() if isinstance(v, (int, float))},
            "average": d.get("average_success_rate") if isinstance(d.get("average_success_rate"), dict) else None}


@router.get("/api/models/detail")
async def model_detail(request: Request, server: str, path: str):
    app, tr, cfg, cache = _ctx(request, server)
    m = next((x for x in tr.models if x["path"] == path), None)
    if m is None:
        raise HTTPException(404, "模型目录不存在")
    want = [p for p in [m.get("launch_cmd")] + [e["results"] for e in m["evals"] if e.get("results")] if p]
    files = parse_cat(await _run(app, cfg, build_cat_script(want, 2 * 1024 * 1024)), want) if want else {}
    evals = []
    for e in m["evals"]:
        res = _parse_eval_results(files.get(e["results"], "")) if e.get("results") else None
        evals.append({**e, "parsed": res})
    out = {**_model_summary(tr, m), "server": server, "evals": evals,
           "launch_cmd_text": files.get(m["launch_cmd"]) if m.get("launch_cmd") else None}
    return out


@router.get("/api/models/metrics")
async def model_metrics(request: Request, server: str, path: str):
    app, tr, cfg, cache = _ctx(request, server)
    m = next((x for x in tr.models if x["path"] == path), None)
    if m is None or not m.get("trainer_state"):
        return {"source": None, "series": [], "meta": {}}
    series, meta = await _trainer_state(app, cfg, cache, server, m["trainer_state"], m["mtime"])
    return {"source": "trainer_state", "path": m["trainer_state"], "series": pack(series), "meta": meta, "x_label": "step"}


# ------------------------------------------------------------------ media
@router.get("/api/runs/media")
async def run_media(request: Request, server: str, path: str, limit: int = Query(300, ge=1, le=2000)):
    app, tr, cfg, cache = _ctx(request, server)
    run = tr.runs.get(path)
    if run is None:
        raise HTTPException(404, "任务不存在")
    pr = next((p for p in cfg.projects if p.name == run["project"]), None)
    dirs = media_dirs(pr, run) if pr else []
    # an eval log's model dir: also look at <eval dir>/videos (already {dir}/videos) — nothing extra needed
    items = parse_media(await _run(app, cfg, build_media_script(dirs))) if dirs else []
    allowed = cache.media.setdefault(server, set())
    if len(allowed) > 200_000:
        allowed.clear()
    shown = items[:limit]
    allowed.update(i["path"] for i in shown)
    return {"dirs": dirs, "total": len(items), "items": shown}


_RANGE = re.compile(r"bytes=(\d*)-(\d*)")


@router.get("/api/media")
async def media(request: Request, server: str, path: str):
    app, tr, cfg, cache = _ctx(request, server)
    if path not in cache.media.get(server, set()):
        raise HTTPException(403, "只能读取任务媒体列表里出现过的文件")
    ext = path.rsplit(".", 1)[-1].lower()
    mime = MIME.get(ext, "application/octet-stream")
    rng = request.headers.get("range")
    start, end = 0, None
    if rng:
        m = _RANGE.match(rng.strip())
        if m:
            start = int(m.group(1) or 0)
            end = int(m.group(2)) if m.group(2) else None
    length = MEDIA_CHUNK if end is None else min(end - start + 1, MEDIA_CHUNK)
    if not rng and mime.startswith("image/"):
        length = 32 * 1024 * 1024  # images: whole file in one go
    raw = await _run(app, cfg, build_range_script(path, start, length), timeout=60, raw=True)
    try:
        size, data = parse_range(raw)
    except FileNotFoundError:
        raise HTTPException(404, "文件不存在")
    headers = {"Accept-Ranges": "bytes", "Cache-Control": "private, max-age=300"}
    if not rng and len(data) >= size:
        return Response(data, media_type=mime, headers=headers)
    if start >= size and size > 0:
        return Response(status_code=416, headers={"Content-Range": f"bytes */{size}"})
    headers["Content-Range"] = f"bytes {start}-{start + len(data) - 1}/{size}"
    return Response(data, status_code=206, media_type=mime, headers=headers)


# ------------------------------------------------------------------ projects
@router.get("/api/projects")
def projects(request: Request):
    app = request.app
    out = []
    for name, tr in app.state.poller.trackers.items():
        cfg = app.state.cfg.server(name)
        for i, pr in enumerate(cfg.projects):
            runs = [r for r in tr.runs.values() if r["project"] == pr.name and not r["companion_of"]]
            by_stage: dict[str, dict[str, int]] = {}
            for r in runs:
                st = by_stage.setdefault(r["stage"] or "（根目录）", {})
                st[r["status"]] = st.get(r["status"], 0) + 1
            root = tr.roots.get(i, "")
            results = [f for f in tr.result_files if f["project"] == i]
            out.append({
                "server": name,
                "name": pr.name,
                "doc_id": pr.doc_id,
                "root": root or pr.root,
                "missing": not root and tr.last_scan is not None,
                "run_count": len(runs),
                "status_counts": {s: sum(1 for r in runs if r["status"] == s) for s in ("running", "stalled", "failed", "completed", "ended")},
                "stages": by_stage,
                "last_activity": max((r["mtime"] for r in runs), default=None),
                "models": [{**_model_summary(tr, m), "server": name} for m in tr.models if m["project"] == pr.name],
                "results": sorted(({"path": f["path"], "rel": f["path"][len(root) + 1:] if root else f["path"], "size": f["size"], "mtime": f["mtime"]} for f in results), key=lambda f: -f["mtime"]),
                "disk": tr.du.get(i),
                "disk_at": tr.du_at,
                "timeline": sorted(
                    ({"path": r["path"], "name": r["name"], "stage": r["stage"], "status": r["status"],
                      "start": r["started_at"], "end": None if r["status"] in ("running", "stalled") else (r["ended_at"] or r["mtime"])}
                     for r in runs),
                    key=lambda t: t["end"] or time.time()),
            })
    return out
