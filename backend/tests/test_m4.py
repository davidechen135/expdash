import time
from pathlib import Path

from app.notify import Notifier
from app.store import Store

FIX = Path(__file__).parent / "fixtures"
ROOT = Path(__file__).resolve().parents[2]


def test_notes_crud(tmp_path):
    s = Store(tmp_path / "t.sqlite")
    n = s.add_note("run", "b300", "/data/x.log", "x", "第一版 lr 太大")
    assert s.notes(kind="run", server="b300", key="/data/x.log")[0]["text"] == "第一版 lr 太大"
    assert s.update_note(n["id"], "改成 1e-4")["text"] == "改成 1e-4"
    assert s.notes(q="1e-4") and not s.notes(q="nothing")
    assert s.note_counts() == {"run|b300|/data/x.log": 1}
    assert s.delete_note(n["id"]) and not s.notes()


def test_notifier_filters_and_rate_limits(tmp_path, monkeypatch):
    s = Store(tmp_path / "t.sqlite")
    n = Notifier(s)
    sent = []
    monkeypatch.setattr(n, "send", lambda t, b, u="normal": sent.append((t, b, u)) or True)
    n.save(True, ["run_failed"])
    s.add_event("b300", "info", "run_done", "完成")              # kind not selected
    s.add_event("b300", "error", "run_failed", "旧的", ts=time.time() - 3600)  # back-dated
    s.add_event("b300", "error", "run_failed", "任务失败 · step1/a")
    assert sent == [("expdash · b300 · 任务失败", "任务失败 · step1/a", "critical")]
    for i in range(10):
        n.sent.append(time.time())  # simulate a burst
    s.add_event("b300", "error", "run_failed", "又一个")
    assert len(sent) == 1 and n.suppressed == 1
    n.save(False, ["run_failed"])
    n.sent.clear()
    s.add_event("b300", "error", "run_failed", "关掉之后")
    assert len(sent) == 1


def test_api_m4_mock(tmp_path, monkeypatch):
    monkeypatch.setenv("EXPDASH_MOCK", "1")
    monkeypatch.setenv("EXPDASH_DATA", str(tmp_path))
    import importlib

    import app.config
    import app.main

    importlib.reload(app.config)
    importlib.reload(app.main)
    from fastapi.testclient import TestClient

    with TestClient(app.main.app) as c:
        time.sleep(0.6)
        res = None
        for _ in range(40):  # the index fills in right after the first run scan
            res = c.get("/api/results").json()
            if not res["pending"] and len(res["results"]) >= 6:
                break
            time.sleep(0.25)
        by = {r["rel"]: r for r in res["results"]}
        dial = [r for r in res["results"] if "dial-sim-eval" in r["views"]]
        assert len(dial) == 2 and all(r["model"] for r in dial)
        assert "bench-stages" in by["results/bench_1208.txt"]["views"]
        assert "ablation-latency" in by["results/ablation_1208_run1.json"]["views"]
        d = c.get("/api/results/detail", params={"server": "thor", "path": by["results/bench_1208.txt"]["path"]}).json()
        assert d["parsed"]["tables"][0]["name"] == "lines"

        refs = c.get("/api/references").json()
        names = [r["name"] for r in refs["references"]]
        assert refs["error"] is None and "DIAL 论文 · 全量数据" in names
        ref3060 = next(r for r in refs["references"] if r["name"].startswith("RTX 3060"))
        assert ref3060["parsed"]["tables"][0]["rows"][0] == {"key": "ViT 224²", "cells": {"ms": 31.5}}
        new = c.post("/api/references", json={"name": "ckpt-6000", "server": "b300", "path": dial[1]["path"]}).json()
        got = next(r for r in c.get("/api/references").json()["references"] if r["id"] == new["id"])
        assert got["editable"] and got["parsed"]["tables"][0]["name"] == "tasks"
        assert c.delete("/api/references/yaml:RTX 3060（eager bf16，batch=1）").status_code == 400
        assert c.delete(f"/api/references/{new['id']}").json()["ok"]

        vs = {v["id"]: v for v in c.get("/api/views").json()["views"]}
        assert vs["dial-sim-eval"]["count"] == 2 and not vs["dial-sim-eval"]["editable"]
        assert c.put("/api/views/dial-sim-eval", json={"name": "x"}).status_code == 400
        assert c.post("/api/views", json={"name": "bad", "match": {"path": "("}}).status_code == 422
        vid = c.post("/api/views", json={"name": "我的视图", "match": {"table": "results"}, "table": "results", "column": "median_ms"}).json()["id"]
        assert next(v for v in c.get("/api/views").json()["views"] if v["id"] == vid)["count"] >= 2
        assert c.delete(f"/api/views/{vid}").json()["ok"]

        n = c.post("/api/notes", json={"kind": "run", "server": "b300", "key": "/p", "label": "p", "text": "备注"}).json()
        assert c.get("/api/notes", params={"kind": "run"}).json()[0]["id"] == n["id"]
        assert c.put(f"/api/notes/{n['id']}", json={"text": "改"}).json()["text"] == "改"
        assert c.post("/api/notes", json={"kind": "bad", "text": "x"}).status_code == 422
        assert c.delete(f"/api/notes/{n['id']}").json()["ok"]

        st = c.get("/api/notify").json()
        assert st["desktop"] is False  # off by default in demo mode
        st = c.put("/api/notify", json={"desktop": False, "kinds": ["run_failed", "bogus"]}).json()
        assert st["kinds"] == ["run_failed"]
