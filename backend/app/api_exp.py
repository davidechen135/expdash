"""Experiments (groups of runs / models / results across servers), discovery of new
experiment folders, and projects added from the web page."""
from __future__ import annotations

import os
import re
import shlex

from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel, Field

from .config import Project
from .index import public
from .runner import ProbeError

router = APIRouter()


# ------------------------------------------------------------------ experiments
class Rule(BaseModel):
    server: str = ""                     # empty = any server
    path: str = Field(min_length=1)      # substring of the path; "re:" prefix for a regex


class Member(BaseModel):
    type: str = Field(pattern="^(run|model|result)$")
    server: str
    key: str


class ExpIn(BaseModel):
    name: str = Field(min_length=1, max_length=200)
    description: str = ""
    rules: list[Rule] = Field(default_factory=list)
    members: list[Member] = Field(default_factory=list)


def rule_matches(rule: dict, server: str, path: str) -> bool:
    if rule.get("server") and rule["server"] != server:
        return False
    pat = rule.get("path") or ""
    if pat.startswith("re:"):
        try:
            return re.search(pat[3:], path) is not None
        except re.error:
            return False
    return bool(pat) and pat in path


def in_experiment(exp: dict, typ: str, server: str, path: str) -> bool:
    if any(m["type"] == typ and m["server"] == server and m["key"] == path for m in exp.get("members", [])):
        return True
    return any(rule_matches(r, server, path) for r in exp.get("rules", []))


def _items(app):
    """All runs, models and results on all servers."""
    for name, tr in app.state.poller.trackers.items():
        for r in tr.runs.values():
            if not r["companion_of"]:
                yield "run", name, r["path"], r
        for m in tr.models:
            yield "model", name, m["path"], m
        for e in getattr(tr, "rindex", {}).values():
            yield "result", name, e["path"], e


def _summary(app, exp: dict) -> dict:
    runs, models, results, servers = [], 0, 0, set()
    for typ, server, path, obj in _items(app):
        if not in_experiment(exp, typ, server, path):
            continue
        servers.add(server)
        if typ == "run":
            runs.append(obj)
        elif typ == "model":
            models += 1
        else:
            results += 1
    st = {s: sum(1 for r in runs if r["status"] == s) for s in ("running", "stalled", "failed", "completed", "ended")}
    return {**exp, "counts": {"runs": len(runs), "models": models, "results": results, **st}, "servers": sorted(servers),
            "last_activity": max((r["mtime"] for r in runs), default=None)}


def _exp(app, exp_id: str) -> dict:
    e = next((x for x in app.state.store.docs("experiment") if x["id"] == exp_id), None)
    if e is None:
        raise HTTPException(404, "实验不存在")
    return e


@router.get("/api/experiments")
def experiments(request: Request):
    return [_summary(request.app, e) for e in request.app.state.store.docs("experiment")]


@router.get("/api/experiments/suggest")
def suggest(request: Request):
    """Projects on different servers whose folders share a name are probably one experiment."""
    app = request.app
    have = [e for e in app.state.store.docs("experiment")]
    groups: dict[str, list[dict]] = {}
    for name, tr in app.state.poller.trackers.items():
        s = app.state.cfg.server(name)
        for i, pr in enumerate(s.projects):
            root = tr.roots.get(i)
            if root:
                groups.setdefault(root.rstrip("/").rsplit("/", 1)[-1], []).append({"server": name, "root": root, "project": pr.name})
    out = []
    for base, ps in groups.items():
        rules = [{"server": p["server"], "path": p["root"] + "/"} for p in ps]
        if any(all(any(r2.get("server") == r["server"] and r2.get("path") == r["path"] for r2 in e.get("rules", [])) for r in rules) for e in have):
            continue
        out.append({"name": base.upper() if len(base) <= 5 else base, "rules": rules, "projects": ps})
    out.sort(key=lambda x: -len(x["projects"]))
    return out


@router.post("/api/experiments")
def add_experiment(request: Request, body: ExpIn):
    return {"id": request.app.state.store.add_doc("experiment", body.model_dump())}


@router.put("/api/experiments/{exp_id}")
def edit_experiment(request: Request, exp_id: str, body: ExpIn):
    if not request.app.state.store.update_doc("experiment", exp_id, body.model_dump()):
        raise HTTPException(404, "实验不存在")
    return {"ok": True}


@router.delete("/api/experiments/{exp_id}")
def delete_experiment(request: Request, exp_id: str):
    if not request.app.state.store.delete_doc("experiment", exp_id):
        raise HTTPException(404, "实验不存在")
    return {"ok": True}


def _save_members(app, exp: dict, members: list[dict]):
    data = {k: exp[k] for k in ("name", "description", "rules") if k in exp} | {"members": members}
    app.state.store.update_doc("experiment", exp["id"], data)


@router.post("/api/experiments/{exp_id}/members")
def add_member(request: Request, exp_id: str, m: Member):
    exp = _exp(request.app, exp_id)
    members = [x for x in exp.get("members", []) if not (x["type"] == m.type and x["server"] == m.server and x["key"] == m.key)]
    _save_members(request.app, exp, members + [m.model_dump()])
    return {"ok": True}


@router.delete("/api/experiments/{exp_id}/members")
def remove_member(request: Request, exp_id: str, type: str, server: str, key: str):
    exp = _exp(request.app, exp_id)
    members = [x for x in exp.get("members", []) if not (x["type"] == type and x["server"] == server and x["key"] == key)]
    if len(members) == len(exp.get("members", [])):
        raise HTTPException(400, "这一项是按规则自动归入的，改规则才能去掉")
    _save_members(request.app, exp, members)
    return {"ok": True}


@router.get("/api/experiments/{exp_id}")
def experiment_detail(request: Request, exp_id: str):
    app = request.app
    exp = _exp(app, exp_id)
    from .main import _enrich  # run objects as /api/runs returns them

    runs, models, results = [], [], []
    for typ, server, path, obj in _items(app):
        if not in_experiment(exp, typ, server, path):
            continue
        manual = any(m["type"] == typ and m["server"] == server and m["key"] == path for m in exp.get("members", []))
        if typ == "run":
            runs.append({**_enrich(obj), "manual": manual})
        elif typ == "model":
            from .api_m3 import _model_summary

            models.append({**_model_summary(app.state.poller.trackers[server], obj), "server": server, "manual": manual})
        else:
            results.append({**public(obj), "manual": manual})
    runs.sort(key=lambda r: -r["mtime"])
    models.sort(key=lambda m: -m["mtime"])
    results.sort(key=lambda r: -r["mtime"])
    return {**_summary(app, exp), "runs": runs, "models": models, "results": results}


# ------------------------------------------------------------------ discovery
MARKERS = ("logs", "log", "results", "checkpoints", "ckpt", "runs", "outputs", "output", "wandb", "eval", "evals", "tb", "tensorboard")
HEAVY = (".git", "node_modules", "__pycache__", "site-packages", ".venv", "venv", "env", ".cache", "hf_home", "conda", "miniconda3", ".local")


def build_discover_script(workdirs: list[str], known_roots: list[str]) -> str:
    from .runs import _q

    names = " -o ".join(f"-name {shlex.quote(m)}" for m in MARKERS)
    heavy = " -o ".join(f"-name {shlex.quote(h)}" for h in HEAVY)
    known = " -o ".join(f"-path {shlex.quote(r.rstrip('/'))}" for r in known_roots)
    prune = f"\\( {heavy}{' -o ' + known if known else ''} \\) -prune -o"
    out = ["export LC_ALL=C"]
    for w in workdirs:
        out.append(f"if W=$(cd {_q(w)} 2>/dev/null && pwd -P); then printf '@@W\\t%s\\n' \"$W\"; "
                   f"timeout 60 find \"$W\" -mindepth 1 -maxdepth 4 {prune} -type d \\( {names} \\) -printf 'D\\t%h\\t%f\\t%T@\\n' -prune 2>/dev/null | head -n 400; fi")
    out.append("echo '@@END'")
    return "\n".join(out) + "\n"


def parse_discover(text: str, known_roots: list[str]) -> list[dict]:
    if "@@END" not in text:
        raise ValueError("discovery output truncated")
    cands: dict[str, dict] = {}
    for line in text.splitlines():
        p = line.split("\t")
        if len(p) == 4 and p[0] == "D":
            parent, marker, mtime = p[1], p[2], float(p[3])
            if any(parent == r or parent.startswith(r.rstrip("/") + "/") for r in known_roots):
                continue
            c = cands.setdefault(parent, {"root": parent, "markers": [], "mtime": 0.0})
            if marker not in c["markers"]:
                c["markers"].append(marker)
            c["mtime"] = max(c["mtime"], mtime)
    # a folder whose parent is also a candidate is part of that experiment
    roots = sorted(cands)
    keep = [c for c in (cands[r] for r in roots) if not any(c["root"].startswith(o + "/") for o in roots if o != c["root"])]
    # source trees often have an eval/ package; on its own that isn't an experiment folder
    keep = [c for c in keep if not set(c["markers"]) <= {"eval", "evals"}]
    keep.sort(key=lambda c: -c["mtime"])
    return keep


def _suggest_dirs(markers: list[str]) -> dict:
    log_dirs = [m for m in markers if m in ("logs", "log", "runs", "outputs", "output", "wandb", "eval", "evals", "tb", "tensorboard")]
    return {"log_dirs": log_dirs or ["."], "result_dirs": [m for m in markers if m == "results"],
            "checkpoint_dirs": [m for m in markers if m in ("checkpoints", "ckpt")]}


@router.get("/api/discover")
async def discover(request: Request):
    app = request.app
    poller = app.state.poller
    out = []
    for s in app.state.cfg.servers:
        if not s.enabled or not s.workdirs:
            continue
        tr = poller.trackers.get(s.name)
        known = list(tr.roots.values()) if tr else []
        try:
            if poller.mock:
                from .mock import mock_discover

                cands = mock_discover(s)
            else:
                cands = parse_discover(await poller.exec(s, build_discover_script(s.workdirs, known), timeout=90), known)
        except (ProbeError, ValueError) as e:
            out.append({"server": s.name, "error": str(e), "candidates": []})
            continue
        out.append({"server": s.name, "error": None, "workdirs": s.workdirs,
                    "candidates": [{**c, "name": c["root"].rstrip("/").rsplit("/", 1)[-1], **_suggest_dirs(c["markers"])} for c in cands]})
    return out


class ProjectIn(BaseModel):
    server: str
    name: str = Field(min_length=1, max_length=100)
    root: str = Field(min_length=2)
    log_dirs: list[str] = Field(default_factory=lambda: ["logs"])
    result_dirs: list[str] = Field(default_factory=list)
    checkpoint_dirs: list[str] = Field(default_factory=list)
    patterns: list[str] = Field(default_factory=lambda: ["*.log", "*.out", "events.out.tfevents.*"])


_SAFE_SUB = re.compile(r"^(\.|[A-Za-z0-9_.\-][A-Za-z0-9_.\- /]*)$")


def _under(path: str, workdirs: list[str], home: str) -> bool:
    def norm(p: str) -> str:
        p = p.replace("~", home, 1) if p.startswith("~") else p
        return os.path.normpath(p)

    p = norm(path)
    return any(p == norm(w) or p.startswith(norm(w).rstrip("/") + "/") for w in workdirs)


def project_from_doc(d: dict) -> Project:
    return Project(name=d["name"], root=d["root"], log_dirs=d["log_dirs"], result_dirs=d["result_dirs"],
                   checkpoint_dirs=d["checkpoint_dirs"], patterns=d["patterns"], media=["{dir}/videos"], doc_id=d.get("id"))


@router.post("/api/projects/local")
def add_project(request: Request, body: ProjectIn):
    app = request.app
    s = app.state.cfg.server(body.server)
    if s is None or not s.enabled:
        raise HTTPException(404, "服务器不存在或未接入")
    # only folders inside your own work dirs (the same boundary the plan docs set)
    home = (app.state.poller.trackers.get(s.name).roots.get(0, "") if app.state.poller.trackers.get(s.name) else "")
    home = re.sub(r"^(/home/[^/]+|/root).*", r"\1", home) or os.path.expanduser("~")
    if ".." in body.root.split("/") or not _under(body.root, s.workdirs, home):
        raise HTTPException(403, f"只能添加 {', '.join(s.workdirs)} 下面的目录")
    for d in body.log_dirs + body.result_dirs + body.checkpoint_dirs:
        if ".." in d.split("/") or d.startswith("/") or not _SAFE_SUB.match(d):
            raise HTTPException(422, f"子目录名不合法：{d}")
    if any(p.name == body.name for p in s.projects):
        raise HTTPException(409, f"{s.name} 上已经有叫 {body.name} 的项目")
    data = body.model_dump()
    doc_id = app.state.store.add_doc("project", data)
    app.state.poller.add_project(s, project_from_doc({**data, "id": doc_id}))
    return {"id": doc_id}


@router.delete("/api/projects/local/{doc_id}")
def remove_project(request: Request, doc_id: str):
    app = request.app
    doc = next((d for d in app.state.store.docs("project") if d["id"] == doc_id), None)
    if doc is None:
        raise HTTPException(400, "只能移除在页面上添加的项目；config.yaml 里的请改文件")
    app.state.store.delete_doc("project", doc_id)
    s = app.state.cfg.server(doc["server"])
    if s:
        app.state.poller.remove_project(s, doc_id)
    return {"ok": True}
