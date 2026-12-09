import json
import struct
import subprocess
import time
import zlib
from pathlib import Path

from app.artifacts import (
    build_ckpt_script, build_du_script, build_media_script, build_range_script, media_dirs,
    parse_ckpt_scan, parse_du, parse_media, parse_range,
)
from app.config import Project
from app.metrics import LogMetrics, build_log_extract_script, downsample, pack, parse_log_extract, trainer_state_series
from app.tfevents import parse_scalars

FIX = Path(__file__).parent / "fixtures"


def sh(script: str) -> bytes:
    return subprocess.run(["sh", "-s"], input=script.encode(), capture_output=True, check=True).stdout


# ---------------------------------------------------------------- tfevents
def _varint(n):
    out = b""
    while True:
        b = n & 0x7F
        n >>= 7
        out += bytes([b | (0x80 if n else 0)])
        if not n:
            return out


def _field(num, wt, payload):
    key = _varint(num << 3 | wt)
    if wt == 2:
        return key + _varint(len(payload)) + payload
    return key + payload


def _event(step, tag, value, tensor=False):
    if tensor:  # TF2 style: TensorProto{dtype=DT_FLOAT, tensor_content=<4 bytes>}
        tp = _field(1, 0, _varint(1)) + _field(4, 2, struct.pack("<f", value))
        val = _field(1, 2, tag.encode()) + _field(8, 2, tp)
    else:
        val = _field(1, 2, tag.encode()) + _field(2, 5, struct.pack("<f", value))
    summary = _field(1, 2, val)
    ev = _field(1, 1, struct.pack("<d", 1.7e9 + step)) + _field(2, 0, _varint(step)) + _field(5, 2, summary)
    return struct.pack("<Q", len(ev)) + b"\0" * 4 + ev + b"\0" * 4


def test_tfevents_real_fixture_matches_tensorboard():
    # reference values were produced with tensorboard's EventAccumulator on the same file
    series, used = parse_scalars((FIX / "ppo.tfevents").read_bytes())
    assert used == (FIX / "ppo.tfevents").stat().st_size
    assert [s for s, _v, _w in series["rollout/ep_rew_mean"]] == [16384, 32768]
    assert abs(series["rollout/ep_rew_mean"][0][1] - (-352.399567)) < 1e-4
    assert len(series) == 13


def test_tfevents_simple_and_tensor_values_and_partial_tail():
    buf = b"".join(_event(i, "loss", 1.0 / (i + 1)) for i in range(5)) + _event(5, "acc", 0.5, tensor=True)
    partial = _event(6, "loss", 9.0)[:-7]
    series, used = parse_scalars(buf + partial)
    assert used == len(buf)  # half-written record left for next time
    assert [round(v, 4) for _s, v, _w in series["loss"]] == [1.0, 0.5, 0.3333, 0.25, 0.2]
    assert series["acc"][0][:2] == (5, 0.5)


# ---------------------------------------------------------------- log metrics
def test_log_metrics_hf_lines_without_step():
    lm = LogMetrics()
    lm.feed([
        "{'loss': 0.2673, 'grad_norm': 0.27, 'learning_rate': 2.25e-07, 'epoch': 0.0}",
        "  {'loss': 0.2688, 'grad_norm': nan, 'learning_rate': 4.75e-07, 'epoch': 0.0}",
        "{'train_runtime': 12.5, 'train_loss': 0.25}",
        "{'not': 'numbers'}",
    ])
    assert not lm.x_is_step
    assert [p[1] for p in lm.series["loss"]] == [0.2673, 0.2688]
    assert len(lm.series["grad_norm"]) == 1  # nan dropped
    assert lm.series["train_runtime"] == [(3.0, 12.5)]


def test_log_metrics_json_with_step_and_dial_success():
    lm = LogMetrics()
    lm.feed([
        '{"step": 10, "loss": 1.5}',
        '{"step": 20, "loss": 1.2, "lr": 0.001}',
        "Results for gr1_unified/PnPCupToDrawerClose_GR1ArmsAndWaistFourierHands_Env:",
        "Success rate: 0.62",
        "Results for gr1_unified/PnPCanToDrawerClose_GR1ArmsAndWaistFourierHands_Env:",
        "Success rate: 0.80",
    ])
    assert lm.x_is_step and lm.series["loss"] == [(10.0, 1.5), (20.0, 1.2)]
    assert lm.success == {
        "gr1_unified/PnPCupToDrawerClose_GR1ArmsAndWaistFourierHands_Env": 0.62,
        "gr1_unified/PnPCanToDrawerClose_GR1ArmsAndWaistFourierHands_Env": 0.80,
    }


def test_extract_script_incremental_with_partial_line(tmp_path):
    f = tmp_path / "train.log"
    f.write_text("INFO start\n{'loss': 1.0, 'step': 1}\nnoise\n{'loss': 0.9, 'st")  # last line half-written
    size, start, used, lines = parse_log_extract(sh(build_log_extract_script(str(f), 0)).decode())
    assert lines == ["{'loss': 1.0, 'step': 1}"]
    assert used == len("INFO start\n{'loss': 1.0, 'step': 1}\nnoise\n".encode())
    with f.open("a") as fh:
        fh.write("ep': 2}\nResults for T:\nSuccess rate: 0.50\n")
    lm = LogMetrics()
    lm.feed(lines)
    _, start2, used2, lines2 = parse_log_extract(sh(build_log_extract_script(str(f), start + used)).decode())
    lm.feed(lines2)
    assert lm.series["loss"] == [(1.0, 1.0), (2.0, 0.9)]
    assert lm.success == {"T": 0.5}
    assert start2 + used2 == f.stat().st_size


def test_trainer_state_and_pack():
    hist = [{"step": i * 10, "loss": 1 / (i + 1), "learning_rate": 1e-4, "epoch": i / 100} for i in range(5000)]
    hist.append({"step": 50000, "train_runtime": 99.0, "total_flos": 1e18})
    series, meta = trainer_state_series(json.dumps({"global_step": 50000, "max_steps": 80000, "log_history": hist}))
    assert meta["max_steps"] == 80000 and len(series["loss"]) == 5000
    packed = pack(series, target=500)
    assert packed[0]["key"] == "loss"  # loss first
    loss = packed[0]
    assert loss["count"] == 5000 and len(loss["points"]) <= 502
    assert loss["max"] == 1.0 and loss["points"][0] == (0.0, 1.0)  # spike at the start survives downsampling


def test_downsample_keeps_extremes():
    pts = [(float(i), 0.0) for i in range(10000)]
    pts[5000] = (5000.0, 99.0)
    ds = downsample(pts, 200)
    assert (5000.0, 99.0) in ds and len(ds) <= 202


# ---------------------------------------------------------------- checkpoints
def test_ckpt_scan_real_thor_fixture():
    pr = Project(name="DIAL 推理延迟", root="~/alice/dial", checkpoint_dirs=["checkpoints"])
    (m,) = parse_ckpt_scan((FIX / "ckpt_thor.txt").read_text(), {0: "/home/nvidia/alice/dial"}, [pr])
    assert m["name"] == "DIAL_checkpoints/DIAL-3B-fulldata"
    assert m["has_weights"] and m["weights_bytes"] > 20e9
    assert m["trainer_state"].endswith("DIAL-3B-fulldata/trainer_state.json")


def test_ckpt_scan_training_layout(tmp_path):
    root = tmp_path / "dial"
    run = root / "checkpoints" / "stage1"
    for step in (3000, 6000, 12000):
        (run / f"checkpoint-{step}").mkdir(parents=True)
        (run / f"checkpoint-{step}" / "trainer_state.json").write_text("{}")
        (run / f"checkpoint-{step}" / "model-00001-of-00002.safetensors").write_bytes(b"x" * 100)
    (run / "launch_cmd.txt").write_text("torchrun ...")
    ev = run / "evaluation_sim_id_50eps"
    (ev / "videos" / "task").mkdir(parents=True)
    (ev / "results.json").write_text('{"tasks": {"a": 0.5}}')
    pr = Project(name="P", root=str(root), checkpoint_dirs=["checkpoints"])
    (m,) = parse_ckpt_scan(sh(build_ckpt_script([pr])).decode(), {0: str(root)}, [pr])
    assert m["name"] == "stage1"
    assert [c["step"] for c in m["checkpoints"]] == [3000, 6000, 12000]  # numeric, not lexical
    assert m["checkpoints"][0]["weights_bytes"] == 100
    assert m["trainer_state"].endswith("checkpoint-12000/trainer_state.json")  # newest
    assert m["launch_cmd"].endswith("launch_cmd.txt")
    assert m["evals"][0]["results"].endswith("evaluation_sim_id_50eps/results.json")
    assert m["latest_step"] == 12000


# ---------------------------------------------------------------- media / range / du
def test_media_listing_and_templates(tmp_path):
    vids = tmp_path / "data" / "TaskA" / "videos"
    vids.mkdir(parents=True)
    for i in (10, 2, 1):
        (vids / f"demo_{i}.mp4").write_bytes(b"\0" * 10)
    (vids / "notes.txt").write_text("x")
    pr = Project(name="P", root=str(tmp_path), media=["{dir}/videos", "data/{name}/videos"])
    run = {"path": f"{tmp_path}/logs/step1/TaskA.log", "kind": "log", "name": "TaskA", "stage": "step1", "root": str(tmp_path)}
    dirs = media_dirs(pr, run)
    assert dirs == [f"{tmp_path}/logs/step1/videos", f"{tmp_path}/data/TaskA/videos"]
    items = parse_media(sh(build_media_script(dirs)).decode())
    assert [i["path"].rsplit("/", 1)[-1] for i in items] == ["demo_1.mp4", "demo_2.mp4", "demo_10.mp4"]  # natural sort
    assert all(i["kind"] == "video" for i in items)


def test_range_script(tmp_path):
    f = tmp_path / "v.mp4"
    f.write_bytes(bytes(range(256)) * 4)
    size, data = parse_range(sh(build_range_script(str(f), 100, 50)))
    assert size == 1024 and data == (bytes(range(256)) * 4)[100:150]


def test_du(tmp_path):
    (tmp_path / "big").mkdir()
    (tmp_path / "big" / "f").write_bytes(b"\0" * 200_000)
    (tmp_path / "small").mkdir()
    pr = Project(name="P", root=str(tmp_path))
    d = parse_du(sh(build_du_script([pr])).decode(), {0: str(tmp_path)})[0]
    assert d["dirs"][0]["name"] == "big" and d["total"] >= d["dirs"][0]["bytes"] > 100_000


# ---------------------------------------------------------------- API (mock mode)
def test_api_m3_mock(tmp_path, monkeypatch):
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
        runs = {r["name"]: r for r in c.get("/api/runs").json()["runs"]}
        train = runs["dial_stage1_decoupled"]
        assert train["model"].endswith("checkpoints/dial_stage1_decoupled")
        m = c.get("/api/runs/metrics", params={"server": "b300", "path": train["path"]}).json()
        assert m["source"] == "log" and m["series"][0]["key"] == "loss" and m["series"][0]["count"] > 100
        ev = c.get("/api/runs/metrics", params={"server": "b300", "path": runs["client"]["path"]}).json()
        assert len(ev["success"]) == 12
        tb = c.get("/api/runs/metrics", params={"server": "local", "path": runs["PPO_1"]["path"]}).json()
        assert tb["source"] == "tensorboard" and any(s["key"] == "rollout/ep_rew_mean" for s in tb["series"])

        models = c.get("/api/models").json()
        b = next(x for x in models if x["server"] == "b300")
        assert b["train_runs"] == [train["path"]]
        det = c.get("/api/models/detail", params={"server": "b300", "path": b["path"]}).json()
        assert det["evals"][0]["parsed"]["tasks"] and "torchrun" in det["launch_cmd_text"]
        mm = c.get("/api/models/metrics", params={"server": "b300", "path": b["path"]}).json()
        assert mm["series"][0]["key"] == "loss" and mm["meta"]["max_steps"] == 30000

        media = c.get("/api/runs/media", params={"server": "b300", "path": runs["client"]["path"]}).json()
        assert media["total"] == 24  # {dir}/videos + {dir}/plots
        p = media["items"][0]["path"]
        img = c.get("/api/media", params={"server": "b300", "path": p})
        assert img.status_code == 200 and img.content[:4] == b"\x89PNG"
        part = c.get("/api/media", params={"server": "b300", "path": p}, headers={"Range": "bytes=0-9"})
        assert part.status_code == 206 and len(part.content) == 10 and part.headers["content-range"].startswith("bytes 0-9/")
        assert c.get("/api/media", params={"server": "b300", "path": "/etc/passwd"}).status_code == 403

        projects = c.get("/api/projects").json()
        dial = next(p for p in projects if p["name"] == "DIAL 复现")
        assert dial["run_count"] >= 5 and dial["models"] and "train" in dial["stages"]


def test_tegrastats_and_tqdm_curves(tmp_path):
    f = tmp_path / "x.log"
    bars = "".join(f"\r{i * 10}%|██ | {i * 10}/100 [00:0{i}<00:10, {20 + i}.5it/s]" for i in range(1, 8))
    f.write_text("start\n" + bars + "\nLoading checkpoint shards: 100%|███| 5/5 [00:02<00:00,  2.48it/s]\n")
    _, _, _, lines = parse_log_extract(sh(build_log_extract_script(str(f), 0)).decode())
    lm = LogMetrics()
    lm.feed(lines)
    assert lm.x_label == "进度（条数）" and list(lm.curves()) == ["progress 速度(it/s)"]
    assert lm.curves()["progress 速度(it/s)"][0] == (10.0, 21.5)
    t = tmp_path / "tegra.log"
    t.write_text("".join(f"12-08-2026 12:45:{s:02d} RAM {40000 + s}/125809MB SWAP 569/2048MB CPU [10%@2601,off,30%@2601] gpu@32.5C/32.6C VDD_GPU 7502mW/4936mW/7502mW\n" for s in (0, 4, 8)))
    _, _, _, lines = parse_log_extract(sh(build_log_extract_script(str(t), 0)).decode())
    lm = LogMetrics()
    lm.feed(lines)
    assert lm.x_label == "时间（秒）"
    assert lm.series["ram_used_MB"] == [(0.0, 40000.0), (4.0, 40004.0), (8.0, 40008.0)]
    assert lm.series["cpu_avg_%"][0] == (0.0, 20.0) and lm.series["power/VDD_GPU_mW"][0][1] == 7502.0
    # a training log with a tqdm bar keeps only the training records
    lm = LogMetrics()
    lm.feed(["  5%|▌ | 50/1000 [00:05<01:30, 10.5it/s]", "{'loss': 0.5, 'step': 50}"])
    assert list(lm.series) == ["loss"] and lm.x_label == "step"
