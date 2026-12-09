#!/usr/bin/env python3
"""Minimal MCP stdio server exposing the 实验秘书 tools to Claude Code.

Standalone (stdlib only): it forwards every tool call to the running expdash backend
(`EXPDASH_URL`, authenticated with `EXPDASH_TOOL_TOKEN`), which runs it with the same
guards as the web UI. Tools: read-only queries plus add-only local records — see assistant.py.
"""
import json
import os
import sys
import urllib.error
import urllib.request

URL = os.environ.get("EXPDASH_URL", "http://127.0.0.1:8787").rstrip("/")
TOKEN = os.environ.get("EXPDASH_TOOL_TOKEN", "")
CHAT = os.environ.get("EXPDASH_CHAT_ID", "")


def call(path, body=None, timeout=300):
    req = urllib.request.Request(URL + path, data=None if body is None else json.dumps(body).encode(),
                                 headers={"Content-Type": "application/json", "X-Expdash-Tool-Token": TOKEN, "X-Expdash-Chat": CHAT},
                                 method="GET" if body is None else "POST")
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read())


def reply(id_, result=None, error=None):
    msg = {"jsonrpc": "2.0", "id": id_}
    if error is not None:
        msg["error"] = error
    else:
        msg["result"] = result
    sys.stdout.write(json.dumps(msg, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def main():
    tools = None
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            msg = json.loads(line)
        except ValueError:
            continue
        method, id_ = msg.get("method"), msg.get("id")
        if id_ is None:
            continue  # notifications
        try:
            if method == "initialize":
                reply(id_, {"protocolVersion": (msg.get("params") or {}).get("protocolVersion", "2025-06-18"),
                            "capabilities": {"tools": {}}, "serverInfo": {"name": "expdash", "version": "1.0"}})
            elif method == "ping":
                reply(id_, {})
            elif method == "tools/list":
                if tools is None:
                    tools = call("/api/assistant/tools")
                reply(id_, {"tools": tools})
            elif method == "tools/call":
                p = msg.get("params") or {}
                try:
                    r = call("/api/assistant/tool", {"name": p.get("name"), "arguments": p.get("arguments") or {}})
                    text = r["text"]
                    if r.get("sources"):
                        text += "\n[sources] " + ", ".join(r["sources"])
                    reply(id_, {"content": [{"type": "text", "text": text}], "isError": bool(r.get("is_error"))})
                except urllib.error.HTTPError as e:
                    reply(id_, {"content": [{"type": "text", "text": f"expdash 返回 {e.code}: {e.read()[:500].decode(errors='replace')}"}], "isError": True})
                except Exception as e:  # noqa: BLE001
                    reply(id_, {"content": [{"type": "text", "text": f"连不上 expdash：{e}"}], "isError": True})
            else:
                reply(id_, error={"code": -32601, "message": f"method not found: {method}"})
        except Exception as e:  # noqa: BLE001
            reply(id_, error={"code": -32603, "message": str(e)})


if __name__ == "__main__":
    main()
