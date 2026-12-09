"""Background index of every result file on every server (parsed with app.results)."""
from __future__ import annotations

import logging
import time

from .artifacts import build_cat_script, parse_cat
from .results import detect_format, extract, summarize

log = logging.getLogger("expdash.index")

READ_BATCH = 40
MAX_PER_CYCLE = 400          # files parsed per scan cycle; the rest follow next cycle
MAX_READ = 2 * 1024 * 1024


def is_eval_run(tr, r: dict) -> bool:
    if any(r["path"].startswith(m["path"] + "/") for m in tr.models):
        return True
    return "eval" in f"{r['stage']}/{r['name']}".lower()


def _entry(tr, s, f: dict, runs_by_stem: dict, runs_by_dir: dict) -> dict:
    pi = f["project"]
    pr = s.projects[pi] if pi < len(s.projects) else None
    root = tr.roots.get(pi, "")
    path = f["path"]
    d, _, name = path.rpartition("/")
    stem = name.rsplit(".", 1)[0]
    run = runs_by_stem.get((pi, stem))
    if run is None and len(runs_by_dir.get(d, [])) == 1:
        run = runs_by_dir[d][0]
    model = next((m for m in tr.models if path.startswith(m["path"] + "/")), None)
    return {
        "id": f"{s.name}:{path}",
        "server": s.name,
        "path": path,
        "rel": path[len(root) + 1:] if root and path.startswith(root + "/") else path,
        "project": pr.name if pr else "",
        "size": f["size"],
        "mtime": f["mtime"],
        "origin": f.get("origin", "result_dir"),
        "run": run["path"] if run else None,
        "run_name": run["name"] if run else None,
        "model": model["path"] if model else None,
        "model_name": model["name"] if model else None,
    }


async def index_results(poller, s) -> None:
    tr = poller.trackers[s.name]
    prefixes = tuple(poller.cfg.companion_prefixes)
    files = [f for f in tr.result_files
             if not (f.get("origin") == "near_log" and f["path"].rsplit("/", 1)[-1].startswith(prefixes))]
    old: dict[str, dict] = getattr(tr, "rindex", {})
    runs = [r for r in tr.runs.values() if not r["companion_of"]]
    runs_by_stem = {(next((i for i, p in enumerate(s.projects) if p.name == r["project"]), -1), r["name"]): r for r in runs}
    runs_by_dir: dict[str, list] = {}
    for r in runs:
        runs_by_dir.setdefault(r["path"].rsplit("/", 1)[0], []).append(r)

    new: dict[str, dict] = {}
    todo = []
    for f in files:
        e = _entry(tr, s, f, runs_by_stem, runs_by_dir)
        prev = old.get(f["path"])
        if prev and prev.get("parsed") is not None and prev["mtime"] == f["mtime"] and prev["size"] == f["size"]:
            e["parsed"], e["summary"] = prev["parsed"], prev["summary"]
        else:
            e["parsed"], e["summary"] = None, None
            todo.append(f["path"])
        new[f["path"]] = e

    for i in range(0, min(len(todo), MAX_PER_CYCLE), READ_BATCH):
        chunk = todo[i : i + READ_BATCH]
        try:
            texts = parse_cat(await poller.exec(s, build_cat_script(chunk, MAX_READ), timeout=120), chunk)
        except Exception as ex:
            log.warning("index read %s: %s", s.name, ex)
            break
        for p in chunk:
            parsed = extract(p, texts.get(p, ""))
            new[p]["parsed"], new[p]["summary"] = parsed, summarize(parsed)

    # evaluation logs that print per-task results become results too (unless the same dir has a parsed file)
    covered = {p.rsplit("/", 1)[0] for p, e in new.items() if e["parsed"] and any(t["name"] == "tasks" for t in e["parsed"]["tables"])}
    for r in runs:
        if r["kind"] != "log" or not is_eval_run(tr, r) or r["path"].rsplit("/", 1)[0] in covered:
            continue
        try:
            from .api_m3 import _log_metrics

            lm = await _log_metrics(poller, s, poller.m3, s.name, r["path"], r["size"])
        except Exception as ex:
            log.warning("eval log %s: %s", r["path"], ex)
            continue
        if not lm.success:
            continue
        vals = list(lm.success.values())
        parsed = {"format": "log", "scalars": {"success_rate.mean": sum(vals) / len(vals), "tasks.count": float(len(vals))},
                  "units": {}, "strings": {}, "arrays": {}, "error": None,
                  "tables": [{"name": "tasks", "columns": ["value"], "numeric": ["value"], "x": None, "total_rows": len(vals),
                              "rows": [{"key": k, "cells": {"value": v}} for k, v in lm.success.items()]}]}
        pi = next((i for i, p in enumerate(s.projects) if p.name == r["project"]), 0)
        e = _entry(tr, s, {"project": pi, "path": r["path"], "size": r["size"], "mtime": r["mtime"], "origin": "eval_log"}, runs_by_stem, runs_by_dir)
        e.update(run=r["path"], run_name=r["name"], parsed=parsed, summary=summarize(parsed), live=r["status"] in ("running", "stalled"))
        new[r["path"]] = e
    tr.rindex = new
    tr.rindex_at = time.time()


def public(e: dict) -> dict:
    """Index entry without the (possibly large) parsed content."""
    return {k: v for k, v in e.items() if k != "parsed"} | {"format": (e.get("summary") or {}).get("format") or detect_format(e["path"])}
