"""实验秘书 on Claude Code: each message runs `claude -p` headless, using the user's Claude Code login.

Claude Code gets *no* built-in tools (`--tools ""`: no shell, no file read/write/edit, no web), ignores the
user's settings, hooks, plugins and other MCP servers, and can only call the expdash MCP server
(app/mcp_expdash.py), which forwards to /api/assistant/tool below — the same tools as the API mode.
"""
from __future__ import annotations

import asyncio
import json
import os
import secrets
import shutil
import sys
import time
from pathlib import Path

from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel, Field

from .assistant import (SYSTEM, WRITE_TOOLS, ChatIn, ToolError, _chat_get, _chat_save, _fmt_ts, _internal, _sse, _MODELS,
                        TOOL_SPECS, _schema, run_tool, unverified_numbers)
from .config import DATA_DIR

router = APIRouter()
TOOL_TOKEN = secrets.token_hex(16)  # only processes started by this backend know it
PREFIX = "mcp__expdash__"
WORKDIR = DATA_DIR / "assistant-cc"
MCP_SCRIPT = Path(__file__).with_name("mcp_expdash.py")
CC_MODEL = os.environ.get("EXPDASH_ASSISTANT_MODEL")  # unset: Claude Code's default model
TIMEOUT = 30 * 60

SYSTEM_CC = SYSTEM + """

（你运行在 Claude Code 里，但这里只开放了 expdash 的工具（名字以 mcp__expdash__ 开头）。工具结果最后一行的 [sources] 是数据来源，引用时用它。）"""


def claude_bin() -> str | None:
    return shutil.which("claude") or next((str(p) for p in (Path.home() / ".local/bin/claude", Path("/usr/local/bin/claude")) if p.exists()), None)


def cc_status() -> dict:
    b = claude_bin()
    return {"engine": "claude-code", "configured": b is not None, "claude": b, "model": CC_MODEL or "Claude Code 默认模型", "effort": None}


# ------------------------------------------------------------------ tool endpoints for the MCP server
def _check_token(request: Request):
    if not secrets.compare_digest(request.headers.get("x-expdash-tool-token", ""), TOOL_TOKEN):
        raise HTTPException(403, "只供实验秘书内部使用")


@router.get("/api/assistant/tools")
def tools_for_mcp(request: Request):
    _check_token(request)
    return [{"name": n, "description": d, "inputSchema": _schema(m)} for n, m, d in TOOL_SPECS]


class ToolCall(BaseModel):
    name: str = Field(max_length=100)
    arguments: dict = Field(default_factory=dict)


@router.post("/api/assistant/tool")
async def tool_call(request: Request, body: ToolCall):
    _check_token(request)
    if body.name not in _MODELS:
        return {"text": f"没有这个工具：{body.name}", "sources": [], "is_error": True}
    async with _internal(request.app) as api:
        try:
            text, sources = await run_tool(request.app, api, body.name, body.arguments)
            return {"text": text, "sources": sources, "is_error": False}
        except ToolError as e:
            return {"text": f"错误：{e}", "sources": [], "is_error": True}
        except Exception as e:  # noqa: BLE001
            return {"text": f"错误：{type(e).__name__}: {e}", "sources": [], "is_error": True}


# ------------------------------------------------------------------ chat runner
def _tool_text(content) -> str:
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return "\n".join(c.get("text", "") for c in content if isinstance(c, dict))
    return ""


def _split_sources(text: str) -> tuple[str, list[str]]:
    head, sep, tail = text.rpartition("\n[sources] ")
    if not sep:
        return text, []
    return head, [s.strip() for s in tail.split(",") if s.strip()]


def build_args(binary: str, mcp_config: Path, session: str | None) -> list[str]:
    args = [binary, "-p", "--output-format", "stream-json", "--verbose", "--include-partial-messages",
            "--tools", "", "--mcp-config", str(mcp_config), "--strict-mcp-config",
            "--allowedTools", "mcp__expdash", "--permission-mode", "dontAsk", "--setting-sources", "",
            "--system-prompt", SYSTEM_CC]
    if session:
        args += ["--resume", session]
    if CC_MODEL:
        args += ["--model", CC_MODEL]
    return args


async def cc_chat_events(app, body: ChatIn, base_url: str):
    store = app.state.store
    if body.chat_id:
        chat = _chat_get(store, body.chat_id)
        if chat is None:
            yield _sse({"t": "error", "v": "对话不存在"})
            return
        cid = body.chat_id
    else:
        cid = store.add_doc("chat", {"title": body.message.strip().splitlines()[0][:40], "messages": [], "log": [], "engine": "claude-code"})
        chat = _chat_get(store, cid)
    yield _sse({"t": "chat", "id": cid, "title": chat["title"]})

    entry = {"user": body.message, "page": body.page, "parts": [], "unverified": [], "error": None, "at": time.time()}
    chat.setdefault("log", []).append(entry)
    binary = claude_bin()
    if binary is None:
        entry["error"] = "找不到 claude 命令（Claude Code）。请确认已安装，并且 expdash 能在 PATH 里找到它"
        _chat_save(store, cid, chat)
        yield _sse({"t": "error", "v": entry["error"]})
        return

    WORKDIR.mkdir(parents=True, exist_ok=True)
    cfg = WORKDIR / f"mcp-{cid.replace(':', '_')}.json"
    cfg.write_text(json.dumps({"mcpServers": {"expdash": {
        "command": sys.executable, "args": [str(MCP_SCRIPT)],
        "env": {"EXPDASH_URL": base_url.rstrip("/"), "EXPDASH_TOOL_TOKEN": TOOL_TOKEN, "EXPDASH_CHAT_ID": cid}}}}))
    cfg.chmod(0o600)
    ctx = f"[当前时间 {_fmt_ts(time.time())}" + (f"；用户正在看的页面：{body.page}" if body.page else "") + "]"
    prompt = f"{ctx}\n{body.message}"

    proc = await asyncio.create_subprocess_exec(
        *build_args(binary, cfg, chat.get("cc_session")), cwd=str(WORKDIR),
        stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE, limit=16 * 1024 * 1024)
    proc.stdin.write(prompt.encode())
    await proc.stdin.drain()
    proc.stdin.close()

    corpus = [p.get("result", "") for e in chat["log"] for p in e.get("parts", []) if p.get("kind") == "tool"]
    uses: dict[str, dict] = {}
    text_part: dict | None = None
    final_text = ""
    started = time.monotonic()
    try:
        while True:
            try:
                line = await asyncio.wait_for(proc.stdout.readline(), timeout=max(1, TIMEOUT - (time.monotonic() - started)))
            except asyncio.TimeoutError:
                entry["error"] = "超时，已停止"
                yield _sse({"t": "error", "v": entry["error"]})
                break
            if not line:
                break
            try:
                ev = json.loads(line)
            except ValueError:
                continue
            t = ev.get("type")
            if t == "system" and ev.get("subtype") == "init":
                if ev.get("session_id") and chat.get("cc_session") != ev["session_id"]:
                    chat["cc_session"] = ev["session_id"]
                    _chat_save(store, cid, chat)
                bad = [s for s in ev.get("mcp_servers", []) if s.get("name") == "expdash" and s.get("status") != "connected"]
                if bad:
                    entry["error"] = f"expdash 工具没有连上（{bad[0].get('status')}）"
                    yield _sse({"t": "error", "v": entry["error"]})
            elif t == "stream_event":
                se = ev.get("event") or {}
                if se.get("type") == "content_block_start" and (se.get("content_block") or {}).get("type") == "tool_use":
                    yield _sse({"t": "tool_start", "name": se["content_block"]["name"].removeprefix(PREFIX)})
                elif se.get("type") == "content_block_delta" and (se.get("delta") or {}).get("type") == "text_delta":
                    if text_part is None:
                        text_part = {"kind": "text", "text": ""}
                        entry["parts"].append(text_part)
                    text_part["text"] += se["delta"]["text"]
                    yield _sse({"t": "text", "v": se["delta"]["text"]})
            elif t == "assistant":
                for b in (ev.get("message") or {}).get("content", []):
                    if b.get("type") == "tool_use":
                        uses[b["id"]] = {"name": b["name"].removeprefix(PREFIX), "input": b.get("input")}
            elif t == "user":
                content = (ev.get("message") or {}).get("content")
                for b in content if isinstance(content, list) else []:
                    if b.get("type") != "tool_result":
                        continue
                    u = uses.get(b.get("tool_use_id"), {"name": "?", "input": None})
                    raw = _tool_text(b.get("content"))
                    out, sources = _split_sources(raw)
                    err = bool(b.get("is_error"))
                    corpus.append(out)
                    text_part = None
                    entry["parts"].append({"kind": "tool", "name": u["name"], "input": u["input"], "result": out[:4000], "is_error": err,
                                           "sources": sources, "write": u["name"] in WRITE_TOOLS})
                    yield _sse({"t": "tool_end", "name": u["name"], "input": u["input"], "is_error": err, "sources": sources,
                                "summary": out[:300], "write": u["name"] in WRITE_TOOLS})
            elif t == "result":
                if ev.get("is_error") or ev.get("subtype") not in (None, "success"):
                    entry["error"] = f"Claude Code 出错：{str(ev.get('result') or ev.get('subtype'))[:500]}"
                    yield _sse({"t": "error", "v": entry["error"]})
                else:
                    final_text = ev.get("result") or ""
                if ev.get("session_id"):
                    chat["cc_session"] = ev["session_id"]
        rc = await proc.wait()
        if rc != 0 and not entry["error"]:
            err = (await proc.stderr.read()).decode(errors="replace").strip()[-800:]
            entry["error"] = f"Claude Code 退出码 {rc}" + (f"：{err}" if err else "")
            yield _sse({"t": "error", "v": entry["error"]})
    finally:
        if proc.returncode is None:
            proc.kill()
            await proc.wait()
            if not entry["error"]:
                entry["error"] = "已停止"
        all_text = final_text or "\n".join(p["text"] for p in entry["parts"] if p["kind"] == "text")
        entry["unverified"] = unverified_numbers(all_text, "\n".join(corpus), body.message) if all_text else []
        _chat_save(store, cid, chat)
    yield _sse({"t": "done", "unverified": entry["unverified"]})
