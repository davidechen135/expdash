"""Results across all servers, reference values, and views."""
from __future__ import annotations

import re
from pathlib import Path

import yaml
from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel, Field

from .config import ROOT, config_file  # noqa: F401
from .index import public

router = APIRouter()
def _refs_file():
    return config_file("references.yaml")


def _views_file():
    return config_file("views.yaml")


def _yaml_list(path: Path, key: str) -> tuple[list[dict], str | None]:
    try:
        raw = yaml.safe_load(path.read_text()) or {}
    except FileNotFoundError:
        return [], None
    except yaml.YAMLError as e:
        return [], f"{path.name} 解析失败：{e}"
    items = raw.get(key) or []
    return [x for x in items if isinstance(x, dict)], None


# ------------------------------------------------------------------ results
def _entries(app):
    for tr in app.state.poller.trackers.values():
        yield from getattr(tr, "rindex", {}).values()


def view_matches(view: dict, entry: dict) -> bool:
    m = view.get("match") or {}
    parsed = entry.get("parsed")
    if not m or not parsed:
        return False
    try:
        if m.get("path") and not re.search(m["path"], entry["path"]):
            return False
    except re.error:
        return False
    if m.get("table") and not any(t["name"] == m["table"] for t in parsed["tables"]):
        return False
    if m.get("scalar") and m["scalar"] not in parsed["scalars"]:
        return False
    return True


@router.get("/api/results")
def results(request: Request):
    app = request.app
    views, _ = load_views(app)
    out = []
    pending = 0
    for e in _entries(app):
        if e.get("parsed") is None:
            pending += 1
        out.append({**public(e), "views": [v["id"] for v in views if view_matches(v, e)]})
    out.sort(key=lambda e: -e["mtime"])
    at = {name: getattr(tr, "rindex_at", None) for name, tr in app.state.poller.trackers.items()}
    return {"results": out, "pending": pending, "indexed_at": at}


@router.get("/api/results/detail")
def result_detail(request: Request, server: str, path: str):
    tr = request.app.state.poller.trackers.get(server)
    e = getattr(tr, "rindex", {}).get(path) if tr else None
    if e is None:
        raise HTTPException(404, "结果不存在（可能还没扫描到）")
    views, _ = load_views(request.app)
    return {"entry": {**public(e), "views": [v["id"] for v in views if view_matches(v, e)]}, "parsed": e.get("parsed")}


# ------------------------------------------------------------------ references
def _ref_from_yaml(r: dict) -> dict:
    tables = []
    for name, rows in (r.get("tables") or {}).items():
        if not isinstance(rows, dict) or not rows:
            continue
        trs = []
        for k, v in rows.items():
            if isinstance(v, (int, float)) and not isinstance(v, bool):
                trs.append({"key": str(k), "cells": {"value": float(v)}})
            elif isinstance(v, dict):
                trs.append({"key": str(k), "cells": {str(c): float(x) for c, x in v.items() if isinstance(x, (int, float)) and not isinstance(x, bool)}})
        cols: list[str] = []
        for row in trs:
            cols += [c for c in row["cells"] if c not in cols]
        tables.append({"name": str(name), "columns": cols, "numeric": cols, "x": None, "rows": trs, "total_rows": len(trs)})
    scalars = {str(k): float(v) for k, v in (r.get("scalars") or {}).items() if isinstance(v, (int, float)) and not isinstance(v, bool)}
    return {"id": f"yaml:{r.get('name')}", "name": str(r.get("name", "参照")), "source": str(r.get("source", "")), "editable": False,
            "parsed": {"format": "reference", "scalars": scalars, "units": {}, "strings": {}, "arrays": {}, "tables": tables, "error": None}}


def load_references(app) -> tuple[list[dict], str | None]:
    items, err = _yaml_list(_refs_file(), "references")
    refs = [_ref_from_yaml(r) for r in items]
    refs += app.state.store.docs("reference")
    return refs, err


class RefIn(BaseModel):
    name: str = Field(min_length=1, max_length=200)
    source: str = ""
    server: str | None = None
    path: str | None = None


@router.get("/api/references")
def references(request: Request):
    refs, err = load_references(request.app)
    return {"references": refs, "error": err, "path": str(_refs_file())}


@router.post("/api/references")
def add_reference(request: Request, body: RefIn):
    """Snapshot an indexed result as a reference (kept even if the file changes later)."""
    if not body.server or not body.path:
        raise HTTPException(400, "需要 server 和 path")
    tr = request.app.state.poller.trackers.get(body.server)
    e = getattr(tr, "rindex", {}).get(body.path) if tr else None
    if not e or not e.get("parsed"):
        raise HTTPException(404, "结果不存在或还没解析")
    src = body.source or f"{body.server}:{e['rel']}"
    doc_id = request.app.state.store.add_doc("reference", {"name": body.name, "source": src, "parsed": e["parsed"],
                                                           "from": {"server": body.server, "path": body.path, "mtime": e["mtime"]}})
    return {"id": doc_id}


class RefEdit(BaseModel):
    name: str = Field(min_length=1, max_length=200)
    source: str = ""


@router.put("/api/references/{ref_id}")
def edit_reference(request: Request, ref_id: str, body: RefEdit):
    store = request.app.state.store
    cur = next((r for r in store.docs("reference") if r["id"] == ref_id), None)
    if cur is None:
        raise HTTPException(400, "只能修改在页面上保存的参照值；references.yaml 里的请直接改文件")
    data = {k: v for k, v in cur.items() if k not in ("id", "created", "updated", "editable")}
    store.update_doc("reference", ref_id, {**data, "name": body.name, "source": body.source})
    return {"ok": True}


@router.delete("/api/references/{ref_id}")
def delete_reference(request: Request, ref_id: str):
    if not request.app.state.store.delete_doc("reference", ref_id):
        raise HTTPException(400, "只能删除在页面上保存的参照值")
    return {"ok": True}


# ------------------------------------------------------------------ views
class Threshold(BaseModel):
    value: float
    mode: str = Field("rel", pattern="^(abs|rel)$")


class Group(BaseModel):
    name: str
    match: str
    scalar: str | None = None    # used for sources that have this group's average but no per-row values


class ViewIn(BaseModel):
    name: str = Field(min_length=1, max_length=200)
    description: str = ""
    match: dict = Field(default_factory=dict)
    table: str | None = None
    column: str | None = None
    row_key_strip: list[str] = Field(default_factory=list)
    groups: list[Group] = Field(default_factory=list)
    group_column: str | None = None
    total_scalar: str | None = None
    unit: str = ""
    better: str | None = Field(None, pattern="^(higher|lower)$")
    threshold: Threshold | None = None
    references: list[str] = Field(default_factory=list)
    scalars: list[str] = Field(default_factory=list)


def _normalize_view(v: dict, vid: str, editable: bool) -> dict:
    return {"id": vid, "name": str(v.get("name", vid)), "description": str(v.get("description", "")), "editable": editable,
            "match": {k: str(x) for k, x in (v.get("match") or {}).items() if k in ("path", "table", "scalar") and x},
            "table": v.get("table"), "column": v.get("column"),
            "row_key_strip": [str(x) for x in v.get("row_key_strip") or []],
            "groups": [{"name": str(g.get("name")), "match": str(g.get("match")), "scalar": g.get("scalar")}
                       for g in v.get("groups") or [] if isinstance(g, dict)],
            "group_column": v.get("group_column"), "total_scalar": v.get("total_scalar"), "unit": str(v.get("unit") or ""), "better": v.get("better"),
            "threshold": v.get("threshold"), "references": [str(x) for x in v.get("references") or []],
            "scalars": [str(x) for x in v.get("scalars") or []]}


def load_views(app) -> tuple[list[dict], str | None]:
    items, err = _yaml_list(_views_file(), "views")
    views = [_normalize_view(v, str(v.get("id") or f"yaml:{i}"), False) for i, v in enumerate(items)]
    views += [_normalize_view(v, v["id"], True) for v in app.state.store.docs("view")]
    return views, err


def _check_regexes(body: ViewIn):
    for pat in [body.match.get("path") or ""] + body.row_key_strip + [g.match for g in body.groups]:
        try:
            re.compile(pat)
        except re.error as e:
            raise HTTPException(422, f"正则写错了：{pat}（{e}）")


@router.get("/api/views")
def views(request: Request):
    vs, err = load_views(request.app)
    entries = list(_entries(request.app))
    return {"views": [{**v, "count": sum(1 for e in entries if view_matches(v, e))} for v in vs], "error": err, "path": str(_views_file())}


@router.post("/api/views")
def add_view(request: Request, body: ViewIn):
    _check_regexes(body)
    return {"id": request.app.state.store.add_doc("view", body.model_dump())}


@router.put("/api/views/{view_id}")
def edit_view(request: Request, view_id: str, body: ViewIn):
    _check_regexes(body)
    if not request.app.state.store.update_doc("view", view_id, body.model_dump()):
        raise HTTPException(400, "views.yaml 里的内置视图只读，可以“另存为”一个新视图")
    return {"ok": True}


@router.delete("/api/views/{view_id}")
def delete_view(request: Request, view_id: str):
    if not request.app.state.store.delete_doc("view", view_id):
        raise HTTPException(400, "只能删除在页面上保存的视图")
    return {"ok": True}
