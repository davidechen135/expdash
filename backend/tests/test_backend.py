import os
import time
from pathlib import Path

import pytest

from app.config import MineRule, load_config
from app.probe import build_probe, parse_probe, summarize
from app.store import Store

FIX = Path(__file__).parent / "fixtures"


def _load(name, mine, disks):
    d = parse_probe((FIX / f"{name}.txt").read_text(), mine, disks)
    d["summary"] = summarize(d)
    return d


def test_parse_b300():
    d = _load("b300", MineRule(user="alice"), ["/data", "/home"])
    assert d["host"]["nproc"] == 224
    assert len(d["gpus"]) == 8
    assert {x["path"] for x in d["disks"]} == {"/data", "/home"}
    assert all(0 <= x["pct"] <= 100 for x in d["disks"])
    # every GPU process is attributed to a GPU index
    assert all(p["gpu_index"] is not None for p in d["gpu_procs"])
    # nobody but alice counts as "mine"
    assert all(p["mine"] == (p["user"] == "alice") for p in d["gpu_procs"])


def test_parse_thor_unified_memory():
    d = _load("thor", MineRule(user="nvidia", path_contains=["/alice/"]), ["/"])
    g = d["gpus"][0]
    assert g["name"] == "NVIDIA Thor"
    assert g["mem_total"] is None  # [N/A] on Jetson
    assert d["host"]["power_mode"]
    # shared nvidia account: plain nvidia processes are not mine
    assert not any(p["mine"] for p in d["top_procs"] if "/alice/" not in p["cmd"])


def test_parse_local_and_top_excludes_probe():
    d = _load("local", MineRule(user="alice"), ["/home"])
    assert d["gpus"]
    assert not any(p["cmd"].startswith(("ps -eo", "[")) for p in d["top_procs"])


def test_mine_rule():
    r = MineRule(user="nvidia", path_contains=["/alice/"])
    assert r.matches("nvidia", "python /home/nvidia/alice/dial/bench/bench.py")
    assert r.matches("nvidia", "python bench.py", cwd="/home/nvidia/alice/dial")
    assert not r.matches("nvidia", "python /home/nvidia/other-proj/run.py")
    assert not r.matches("root", "/home/nvidia/alice/x")


def test_truncated_output_rejected():
    with pytest.raises(ValueError):
        parse_probe("@@HOST\nx\n", MineRule(), ["/"])


def test_probe_quotes_paths():
    script = build_probe(["~/alice", "/data/a b", "/x;rm -rf /"])
    assert '"$HOME"/alice' in script
    assert "'/data/a b'" in script
    assert "'/x;rm -rf /'" in script


def test_missing_disk_path():
    out = (FIX / "local.txt").read_text().replace("@@GPU", "/nope\t\n@@GPU", 1)
    d = parse_probe(out, MineRule(), ["/home", "/nope"])
    assert {"path": "/nope", "error": "not found"} in d["disks"]


def test_store_history(tmp_path):
    st = Store(tmp_path / "t.sqlite")
    d = _load("b300", MineRule(user="alice"), ["/data", "/home"])
    now = time.time()
    for i in range(30):
        st.add_sample("b300", d, ts=now - 3600 + i * 100)
    h = st.history("b300", now - 3600, buckets=10)
    assert h["gpu_ids"] == list(range(8))
    assert 5 <= len(h["points"]) <= 11
    assert all(len(p["per_gpu"]) == 8 for p in h["points"])
    st.add_event("b300", "warn", "disk", "x")
    assert st.events()[0]["kind"] == "disk"


def test_config_loads(monkeypatch):
    monkeypatch.setenv("EXPDASH_MOCK", "1")  # the demo config in examples/demo
    cfg = load_config()
    names = [s.name for s in cfg.servers]
    assert "b300" in names
    assert not cfg.server("orin").enabled
    example = load_config(Path(__file__).resolve().parents[2] / "config.example.yaml")
    assert [s.name for s in example.servers] == ["gpu1", "jetson", "local"]


def test_api_mock(tmp_path, monkeypatch):
    monkeypatch.setenv("EXPDASH_MOCK", "1")
    monkeypatch.setenv("EXPDASH_DATA", str(tmp_path))
    import importlib

    import app.config
    import app.main

    importlib.reload(app.config)
    importlib.reload(app.main)
    from fastapi.testclient import TestClient

    with TestClient(app.main.app) as c:
        time.sleep(0.3)
        servers = c.get("/api/servers").json()
        by = {s["name"]: s for s in servers}
        assert by["orin"]["status"] == "disabled"
        assert by["b300"]["status"] == "online"
        assert by["b300"]["data"]["summary"]["gpu_count"] == 8
        h = c.get("/api/servers/b300/history?range=24h").json()
        assert len(h["points"]) > 100
        assert c.get("/api/servers/nope").status_code == 404
        assert c.get("/api/servers/b300/history?range=bad").status_code == 422
        assert c.get("/api/meta").json()["mock"] is True
        assert isinstance(c.get("/api/events").json(), list)


def test_ignore_desktop_gpu_procs():
    out = (FIX / "local.txt").read_text()
    all_ = parse_probe(out, MineRule(user="alice"), ["/home"])
    kept = parse_probe(out, MineRule(user="alice"), ["/home"], ["gnome-remote-desktop"])
    assert len(kept["gpu_procs"]) == len([p for p in all_["gpu_procs"] if "gnome-remote-desktop" not in p["cmd"]])
    assert all(p["pid"] in [q["pid"] for q in kept["gpu_procs"]] for g in kept["gpus"] for p in [{"pid": x} for x in g["procs"]])


def test_api_runs_mock(tmp_path, monkeypatch):
    monkeypatch.setenv("EXPDASH_MOCK", "1")
    monkeypatch.setenv("EXPDASH_DATA", str(tmp_path))
    import importlib

    import app.config
    import app.main

    importlib.reload(app.config)
    importlib.reload(app.main)
    from fastapi.testclient import TestClient

    with TestClient(app.main.app) as c:
        time.sleep(0.5)
        body = c.get("/api/runs").json()
        runs = {r["name"]: r for r in body["runs"]}
        assert runs["dial_stage1_decoupled"]["status"] == "running"
        assert runs["dial_stage1_decoupled"]["gpus"] == [0, 1, 2, 3]
        assert runs["id_24tasks"]["status"] == "stalled"
        assert runs["PnPCupToDrawerClose"]["status"] == "failed"
        assert runs["ablation_1208_run1"]["results"]
        assert runs["tegrastats_ablation_1208_run1"]["companion_of"]
        p = runs["dial_stage1_decoupled"]["path"]
        d = c.get("/api/runs/detail", params={"server": "b300", "path": p}).json()
        assert d["proc_count"] == 4
        log = c.get("/api/runs/log", params={"server": "b300", "path": p, "offset": -2000}).json()
        assert log["end"] == log["size"] and log["text"]
        g = c.get("/api/runs/grep", params={"server": "b300", "path": p, "q": "Saving model"}).json()
        assert g["matches"]
        # only discovered files may be read
        assert c.get("/api/runs/log", params={"server": "b300", "path": "/etc/passwd"}).status_code == 403
        res = runs["ablation_1208_run1"]["results"][0]
        assert c.get("/api/runs/log", params={"server": "thor", "path": res, "offset": 0}).status_code == 200
