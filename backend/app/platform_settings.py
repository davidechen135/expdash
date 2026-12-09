"""Settings page: what agents may do, each server's safety boundary, and the 实验平台使用规则 / CLAUDE.md on the servers.

Everything here is changed only from the expdash web page (X-Expdash-Client: web, localhost) — never through the agent
gateway, so an agent can't widen its own permissions. Stored in the local SQLite kv table, applied over config.yaml:

- agent_mode: approve (agent jobs wait for approval) | auto (queued directly) | direct (also may start right away
  when GPUs are idle, `expdash-job run`; and the rules let agents start things themselves as long as everything is
  stored the platform's way).
- boundary:<server>: {workdirs, launch, scope: [rules], readonly: {project: [dirs]}} — overrides config.yaml.
- rules_md:<server>: hand-edited rules markdown (replaces the generated one, also inside CLAUDE.md).
"""
from __future__ import annotations

import base64
import json

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel, Field

from .api_jobs import client_kind
from .jobs import JobError, norm_path
from .platform_rules import BEGIN, END, render_rules
from .runs import _q

router = APIRouter()
MODES = ("approve", "auto", "direct")
MAX_FILE = 200_000


# --------------------------------------------------------------------------- state
def agent_mode(store) -> str:
    v = store.get_kv("agent_mode")
    if v in MODES:
        return v
    return "auto" if store.get_kv("jobs_agent_auto") == "1" else "approve"  # older setting


def _orig(s) -> dict:
    """config.yaml's values, captured before any override is applied."""
    if not hasattr(s, "_orig"):
        s._orig = {"workdirs": list(s.workdirs), "launch": s.launch, "scope": list(s.rules.get("scope", [])),
                   "readonly": {p.name: list(p.readonly) for p in s.projects}}
    return s._orig


def boundary(store, s) -> dict | None:
    raw = store.get_kv(f"boundary:{s.name}")
    return json.loads(raw) if raw else None


def apply_boundaries(cfg, store) -> None:
    for s in cfg.servers:
        o, b = _orig(s), boundary(store, s) or {}
        s.workdirs = list(b.get("workdirs", o["workdirs"]))
        s.launch = bool(b.get("launch", o["launch"])) and s.enabled
        scope = b.get("scope", o["scope"])
        s.rules = {**s.rules, "scope": list(scope)} if scope else {k: v for k, v in s.rules.items() if k != "scope"}
        ro = b.get("readonly") or {}
        for p in s.projects:
            p.readonly = list(ro.get(p.name, o["readonly"].get(p.name, [])))


def effective_rules(state, s) -> str:
    custom = state.store.get_kv(f"rules_md:{s.name}")
    return custom if custom else render_rules(state.cfg, s, agent_mode(state.store))


# --------------------------------------------------------------------------- server-side scripts
# scripts run under `sh -s` (dash on Ubuntu): POSIX only. Expand a leading ~/ in $p.
_HOME = 'case "$p" in "~/"*) p="$HOME/${p#??}";; "~") p="$HOME";; esac'


def _read_script(path: str) -> str:
    return f"p={_q(path)}; {_HOME}; if [ -f \"$p\" ]; then echo @@FILE; base64 -w0 -- \"$p\"; echo; else echo @@NONE; fi\n"


def _write_script(path: str, content: str) -> str:
    """printf is a shell builtin, so the content isn't limited by the argv size like an exec'd command would be."""
    b64 = base64.b64encode(content.encode()).decode()
    return (f"p={_q(path)}; {_HOME}; mkdir -p -- \"$(dirname -- \"$p\")\" && "
            f"printf %s '{b64}' | base64 -d > \"$p.expdash.tmp\" && mv -f -- \"$p.expdash.tmp\" \"$p\" && echo \"@@WROTE $p\"\n")


def memory_files(s) -> list[str]:
    return [norm_path(m, "memory_file") for m in ((s.agent or {}).get("memory_files") or [])]


def split_block(text: str) -> str | None:
    if BEGIN in text and END in text:
        a = text.index(BEGIN) + len(BEGIN)
        return text[a:text.index(END, a)].strip("\n")
    return None


# --------------------------------------------------------------------------- API (web only)
def web_only(kind: str = Depends(client_kind)) -> str:
    if kind != "web":
        raise HTTPException(403, "只能在 expdash 页面上修改")
    return kind


def _server(request: Request, name: str):
    s = request.app.state.cfg.server(name)
    if s is None:
        raise HTTPException(404, f"没有服务器 {name}")
    return s


def _info(request: Request, s) -> dict:
    st = request.app.state
    o = _orig(s)
    return {
        "label": s.label, "enabled": s.enabled, "local": s.local,
        "workdirs": s.workdirs, "launch": s.launch, "scope": s.rules.get("scope", []),
        "readonly": {p.name: p.readonly for p in s.projects}, "projects": [{"name": p.name, "root": p.root} for p in s.projects],
        "config": o, "overridden": boundary(st.store, s) is not None,
        "memory_files": memory_files(s), "skill_dirs": list((s.agent or {}).get("skill_dirs") or []),
        "rules_md": effective_rules(st, s), "rules_custom": bool(st.store.get_kv(f"rules_md:{s.name}")),
        "agent_channel": getattr(st, "tunnels", None) and st.tunnels.status.get(s.name),
    }


@router.get("/api/platform")
def get_platform(request: Request, _k: str = Depends(web_only)):
    st = request.app.state
    return {"agent_mode": agent_mode(st.store),
            "servers": {s.name: _info(request, s) for s in st.cfg.servers if s.enabled}}


class ModeIn(BaseModel):
    mode: str


@router.put("/api/platform/agent_mode")
def set_mode(request: Request, body: ModeIn, _k: str = Depends(web_only)):
    if body.mode not in MODES:
        raise HTTPException(400, f"mode 只能是 {', '.join(MODES)}")
    request.app.state.store.set_kv("agent_mode", body.mode)
    return {"agent_mode": body.mode}


class BoundaryIn(BaseModel):
    workdirs: list[str] = Field(max_length=50)
    launch: bool
    scope: list[str] = Field(default_factory=list, max_length=100)
    readonly: dict[str, list[str]] = Field(default_factory=dict)


@router.put("/api/platform/servers/{name}/boundary")
def set_boundary(request: Request, name: str, body: BoundaryIn, _k: str = Depends(web_only)):
    s = _server(request, name)
    try:
        workdirs = [norm_path(w, "可写目录") for w in body.workdirs if w.strip()]
    except JobError as e:
        raise HTTPException(400, str(e))
    if any(w in ("/", "~") for w in workdirs):
        raise HTTPException(400, "可写目录不能是 / 或整个主目录 ~，请写具体的子目录")
    names = {p.name for p in s.projects}
    if set(body.readonly) - names:
        raise HTTPException(400, f"没有这个项目：{', '.join(set(body.readonly) - names)}")
    ro = {}
    for pname, dirs in body.readonly.items():
        clean = [d.strip().strip("/") + "/" for d in dirs if d.strip()]
        if any(".." in d.split("/") or d.startswith("~") for d in clean):
            raise HTTPException(400, "只读目录写项目里的相对路径，例如 DIAL/")
        ro[pname] = clean
    data = {"workdirs": workdirs, "launch": body.launch, "scope": [r.strip() for r in body.scope if r.strip()], "readonly": ro}
    request.app.state.store.set_kv(f"boundary:{s.name}", json.dumps(data, ensure_ascii=False))
    apply_boundaries(request.app.state.cfg, request.app.state.store)
    return _info(request, s)


@router.delete("/api/platform/servers/{name}/boundary")
def reset_boundary(request: Request, name: str, _k: str = Depends(web_only)):
    s = _server(request, name)
    request.app.state.store.set_kv(f"boundary:{s.name}", "")
    apply_boundaries(request.app.state.cfg, request.app.state.store)
    return _info(request, s)


class RulesIn(BaseModel):
    markdown: str | None = Field(default=None, max_length=MAX_FILE)  # None / "" = back to the generated rules


@router.put("/api/platform/servers/{name}/rules")
def set_rules(request: Request, name: str, body: RulesIn, _k: str = Depends(web_only)):
    s = _server(request, name)
    md = (body.markdown or "").strip()
    if BEGIN in md or END in md:
        raise HTTPException(400, "规则里不能包含 expdash 区块标记")
    request.app.state.store.set_kv(f"rules_md:{s.name}", md)
    return _info(request, s)


@router.post("/api/platform/servers/{name}/push")
async def push(request: Request, name: str, _k: str = Depends(web_only)):
    """Write the current rules to the server now: the expdash block in each CLAUDE.md and RULES.md in each skill dir."""
    s = _server(request, name)
    if not memory_files(s) and not (s.agent or {}).get("skill_dirs"):
        raise HTTPException(400, f"{s.name} 没有配置 agent.memory_files / skill_dirs，没有地方可推送")
    from .tunnels import build_rules_script

    st = request.app.state
    md = effective_rules(st, s)
    skill_dirs = [norm_path(d, "skill_dir") for d in (s.agent or {}).get("skill_dirs") or []]
    try:
        out = await st.poller.exec(s, build_rules_script(skill_dirs, memory_files(s), md), timeout=60)
    except Exception as e:  # noqa: BLE001
        raise HTTPException(502, f"推送失败：{e}")
    out = out if isinstance(out, str) else out.decode(errors="replace")
    written = [ln.split(" ", 1)[1] for ln in out.splitlines() if ln.startswith(("@@MEM ", "@@RULES "))]
    errors = [ln[6:].strip() for ln in out.splitlines() if ln.startswith("@@ERR")]
    st.store.add_event(s.name, "info", "rules", f"平台规则已推送到 {len(written)} 个文件")
    return {"written": written, "errors": errors}


@router.get("/api/platform/servers/{name}/memory")
async def read_memory(request: Request, name: str, path: str, _k: str = Depends(web_only)):
    s = _server(request, name)
    if path not in memory_files(s):
        raise HTTPException(403, "只能读写 agent.memory_files 里配置的文件")
    try:
        out = await request.app.state.poller.exec(s, _read_script(path), timeout=30)
    except Exception as e:  # noqa: BLE001
        raise HTTPException(502, f"读取失败：{e}")
    out = out if isinstance(out, str) else out.decode(errors="replace")
    if "@@NONE" in out:
        return {"path": path, "exists": False, "content": ""}
    if "@@FILE" not in out:  # never hand back an empty file the user might then save over the real one
        raise HTTPException(502, f"读取失败：{out.strip()[-300:] or '没有输出'}")
    rest = out.split("@@FILE", 1)[1].strip().splitlines()
    try:
        content = base64.b64decode(rest[0] if rest else "", validate=True).decode("utf-8")
    except (ValueError, UnicodeDecodeError) as e:
        raise HTTPException(502, f"读取失败（内容无法解码）：{e}")
    return {"path": path, "exists": True, "content": content}


class MemoryIn(BaseModel):
    path: str
    content: str = Field(max_length=MAX_FILE)


@router.put("/api/platform/servers/{name}/memory")
async def write_memory(request: Request, name: str, body: MemoryIn, _k: str = Depends(web_only)):
    """Push a whole CLAUDE.md back. If the expdash block in it was edited, that becomes this server's rules."""
    s = _server(request, name)
    if body.path not in memory_files(s):
        raise HTTPException(403, "只能读写 agent.memory_files 里配置的文件")
    st = request.app.state
    block = split_block(body.content)
    rules_changed = block is not None and block.strip() != effective_rules(st, s).strip()
    try:
        out = await st.poller.exec(s, _write_script(body.path, body.content), timeout=30)
    except Exception as e:  # noqa: BLE001
        raise HTTPException(502, f"写入失败：{e}")
    out = out if isinstance(out, str) else out.decode(errors="replace")
    if "@@WROTE" not in out:
        raise HTTPException(502, f"写入失败：{out.strip()[-300:]}")
    if rules_changed:
        st.store.set_kv(f"rules_md:{s.name}", block.strip())
    st.store.add_event(s.name, "info", "rules", f"已从设置页更新 {body.path}")
    return {"ok": True, "rules_changed": rules_changed, "info": _info(request, s)}
