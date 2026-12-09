import asyncio
import json
import os
import time
from types import SimpleNamespace as NS

os.environ["EXPDASH_MOCK"] = "1"

from fastapi.testclient import TestClient

from app.assistant import ChatIn, ToolError, _internal, calc, chat_events, echo_content, run_tool, tool_defs, unverified_numbers


def test_calc_and_check():
    assert calc("mean(0.72, 0.66)") == 0.69
    assert abs(calc("(41.2-38.9)/38.9*100") - 5.9126) < 1e-3
    for bad in ("__import__('os')", "open('x')", "2**10000", "a+1"):
        try:
            calc(bad)
            assert False, bad
        except ToolError:
            pass
    corpus = '{"value":0.62083,"median_ms":41.2,"rows":12}'
    assert unverified_numbers("成功率 62.1%，延迟 41.2 ms，共 12 行，第 3 名", corpus) == []
    assert unverified_numbers("延迟 39.7 ms，成功率 0.6208", corpus) == ["39.7"]
    assert unverified_numbers("见 `ckpt 6000` 和 2026 年", corpus) == []


def test_echo_content_after_fallback():
    c = [{"type": "thinking", "thinking": "", "signature": "x"}, {"type": "text", "text": "a"},
         {"type": "fallback"}, {"type": "thinking", "thinking": "", "signature": "y"}, {"type": "tool_use", "id": "t", "name": "overview", "input": {}}]
    out = echo_content(c)
    assert [b["type"] for b in out] == ["text", "fallback", "thinking", "tool_use"]
    assert echo_content(c[:2]) == c[:2]


def test_tool_schemas():
    for t in tool_defs():
        assert t["input_schema"]["type"] == "object" and t["eager_input_streaming"] is True
        assert "title" not in t["input_schema"]


def _wait_index(c):
    for _ in range(60):
        if c.get("/api/results").json()["results"]:
            return
        time.sleep(0.25)


def test_tools_on_mock_data():
    from app.main import app

    with TestClient(app) as c:
        _wait_index(c)

        async def go():
            async with _internal(app) as api:
                out = {}
                for name, args in [
                    ("overview", {}), ("list_runs", {"limit": 5}), ("list_results", {"limit": 5}),
                    ("list_experiments", {}), ("list_references_and_views", {}), ("list_models", {}),
                    ("list_files", {"server": "b300", "path": "/data/alice/dial/docs"}),
                    ("read_file", {"server": "b300", "path": "/data/alice/dial/docs/README.md"}),
                    ("read_file", {"server": "b300", "path": "/data/alice/dial/docs/周报_1208.docx"}),
                    ("calculate", {"expression": "1/4"}), ("search_notes", {}), ("list_archive", {}),
                ]:
                    out[name + json.dumps(args, ensure_ascii=False)] = await run_tool(app, api, name, args)
                runs = json.loads((await run_tool(app, api, "list_runs", {"limit": 1}))[0])["runs"]
                out["run_info"] = await run_tool(app, api, "run_info", {"server": runs[0]["server"], "path": runs[0]["path"]})
                out["read_log"] = await run_tool(app, api, "read_log", {"server": runs[0]["server"], "path": runs[0]["path"], "tail_kb": 2})
                res = json.loads((await run_tool(app, api, "list_results", {"server": "thor", "query": "ablation"}))[0])["results"]
                out["get_result"] = await run_tool(app, api, "get_result", {"server": "thor", "path": res[0]["path"], "max_rows": 3})
                out["compare"] = await run_tool(app, api, "compare_results", {"items": [{"server": "thor", "path": r["path"]} for r in res[:2]]})
                # errors stay errors
                for name, args in [("read_file", {"server": "b300", "path": "/etc/passwd"}), ("read_file", {"server": "b300", "path": "/data/alice/dial/docs/plan.pdf"}),
                                   ("list_runs", {"limit": "x", "bogus": 1}), ("delete_file", {})]:
                    try:
                        await run_tool(app, api, name, args)
                        assert False, name
                    except ToolError:
                        pass
                # local-only writes
                arc = json.loads((await run_tool(app, api, "archive_files", {"files": [{"server": "thor", "path": res[0]["path"]}], "note": "t"}))[0])
                again = json.loads((await run_tool(app, api, "archive_files", {"files": [{"server": "thor", "path": res[0]["path"]}]}))[0])
                rep = json.loads((await run_tool(app, api, "save_report", {"title": "测试", "markdown": "# x", "sources": ["thor:a"]}))[0])
                brd = json.loads((await run_tool(app, api, "create_board", {"name": "秘书测试", "rows": [[{"type": "note", "text": "hi"}, {"type": "compare", "items": [{"server": "thor", "path": r["path"]} for r in res[:2]]}]]}))[0])
                return out, arc, again, rep, brd

        out, arc, again, rep, brd = asyncio.run(go())
        assert "DIAL 复现记录" in out['read_file{"server": "b300", "path": "/data/alice/dial/docs/README.md"}'][0]
        assert "本周完成 stage1" in out['read_file{"server": "b300", "path": "/data/alice/dial/docs/周报_1208.docx"}'][0]
        assert '"metrics"' in out["run_info"][0] and '"points"' not in out["run_info"][0]
        cmp = json.loads(out["compare"][0])
        assert cmp["rows"] and "diff_vs_base" in cmp["rows"][0]
        a0 = arc["archived"][0]
        assert a0.get("id") and again["archived"][0]["skipped"]
        assert c.get(f"/api/archive/{a0['id']}/raw").status_code == 200
        assert any(n["id"] == rep["saved_note_id"] for n in c.get("/api/notes").json())
        b = c.get(f"/api/boards/{brd['board_id']}").json()
        assert b["rows"][0]["cols"][1]["panel"]["query"].count("s=") == 2
        c.delete(f"/api/boards/{brd['board_id']}")
        c.delete(f"/api/notes/{rep['saved_note_id']}")


# ---------------------------------------------------------------- the loop, with a scripted fake client
class Block(NS):
    def to_dict(self):
        return {k: v for k, v in self.__dict__.items()}


class FakeStream:
    def __init__(self, msg):
        self.msg = msg

    async def __aenter__(self):
        return self

    async def __aexit__(self, *a):
        return False

    def __aiter__(self):
        async def gen():
            for b in self.msg.content:
                if b.type == "tool_use":
                    yield NS(type="content_block_start", content_block=b)
                elif b.type == "text":
                    yield NS(type="content_block_delta", delta=NS(type="text_delta", text=b.text))
        return gen()

    async def get_final_message(self):
        return self.msg


class FakeClient:
    def __init__(self, script):
        self.script, self.calls = list(script), []
        self.beta = NS(messages=NS(stream=self._stream))

    def _stream(self, **kw):
        self.calls.append(kw)
        return FakeStream(self.script.pop(0))


def test_agent_loop_with_fake_client():
    from app.main import app

    script = [
        NS(stop_reason="tool_use", stop_details=None, content=[
            Block(type="thinking", thinking="", signature="sig"),
            Block(type="tool_use", id="tu1", name="calculate", input={"expression": "41.2-38.9"})]),
        NS(stop_reason="end_turn", stop_details=None, content=[Block(type="text", text="差值是 2.3 ms，另外 99.9 是编的")]),
    ]
    fake = FakeClient(script)
    with TestClient(app) as c:
        async def go():
            evs = []
            async for raw in chat_events(app, ChatIn(message="算一下差值", page="/results"), client_factory=lambda: fake):
                evs.append(json.loads(raw.decode()[6:]))
            return evs
        evs = asyncio.run(go())
        kinds = [e["t"] for e in evs]
        assert kinds[0] == "chat" and "tool_start" in kinds and "tool_end" in kinds and kinds[-1] == "done"
        assert evs[-1]["unverified"] == ["99.9"]
        second = fake.calls[1]
        assert second["fallbacks"] == "default" and second["thinking"] == {"type": "adaptive"}
        msgs = second["messages"]
        assert msgs[1]["content"][0]["type"] == "thinking"  # thinking blocks are passed back unchanged
        assert msgs[2]["content"][0]["tool_use_id"] == "tu1"
        cid = evs[0]["id"]
        d = c.get(f"/api/assistant/chats/{cid}").json()
        assert d["log"][0]["parts"][0]["name"] == "calculate" and d["log"][0]["unverified"] == ["99.9"]
        assert c.delete(f"/api/assistant/chats/{cid}").json()["ok"]


def test_claude_code_engine_is_locked_down():
    from pathlib import Path

    from app.assistant_cc import TOOL_TOKEN, _split_sources, build_args
    from app.main import app
    args = build_args("/bin/claude", Path("/tmp/x.json"), None)
    assert args[args.index("--tools") + 1] == ""  # no shell / file / web tools
    assert "--strict-mcp-config" in args and args[args.index("--setting-sources") + 1] == ""
    assert args[args.index("--allowedTools") + 1] == "mcp__expdash"
    assert _split_sources("abc\n[sources] thor:/a, b300:/b") == ("abc", ["thor:/a", "b300:/b"])
    with TestClient(app) as c:
        assert c.get("/api/assistant/tools").status_code == 403
        assert c.post("/api/assistant/tool", json={"name": "calculate", "arguments": {}}).status_code == 403
        h = {"X-Expdash-Tool-Token": TOOL_TOKEN}
        names = {t["name"] for t in c.get("/api/assistant/tools", headers=h).json()}
        assert "read_file" in names and not any(w in n for n in names for w in ("delete", "remove", "edit", "write", "exec", "shell", "kill"))
        r = c.post("/api/assistant/tool", headers=h, json={"name": "calculate", "arguments": {"expression": "(146.53-80.86)/146.53*100"}}).json()
        assert not r["is_error"] and "44.8167" in r["text"]
        assert c.post("/api/assistant/tool", headers=h, json={"name": "rm", "arguments": {}}).json()["is_error"]
