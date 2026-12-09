"""Fake data for developing the UI without touching real servers (EXPDASH_MOCK=1)."""
from __future__ import annotations

import json
import math
import random
import re
import shlex
import struct
import time
import zlib

from .config import ServerConfig
from .store import Store

GiB = 1024**3

PROFILES = {
    "b300": dict(name="NVIDIA B300 SXM6 AC", n=8, mem=275040, plimit=1100, nproc=224, ram=2016 * GiB, arch="x86_64", host="gpu-node1"),
    "thor": dict(name="NVIDIA Thor", n=1, mem=None, plimit=None, nproc=14, ram=123 * GiB, arch="aarch64", host="thor"),
    "local": dict(name="NVIDIA GeForce RTX 3060", n=1, mem=12288, plimit=170, nproc=16, ram=62 * GiB, arch="x86_64", host="devbox"),
}


def _wave(t: float, period: float, phase: float = 0) -> float:
    return 0.5 + 0.5 * math.sin(2 * math.pi * t / period + phase)


def mock_snapshot(s: ServerConfig, t: float | None = None) -> dict:
    t = t or time.time()
    prof = PROFILES.get(s.name, PROFILES["local"])
    rnd = random.Random(int(t / 10) ^ hash(s.name))
    gpus, procs = [], []
    me = s.mine.user or "me"
    for i in range(prof["n"]):
        busy_mine = s.name == "b300" and i < 4
        busy_other = s.name == "b300" and i >= 4
        util = (85 + 15 * _wave(t, 900, i)) if busy_mine else (30 * _wave(t, 3600, i) if busy_other else 5 * rnd.random())
        mem_total = prof["mem"]
        mem_used = None if mem_total is None else (0.78 * mem_total if (busy_mine or busy_other) else 600)
        pids = []
        if busy_mine or busy_other:
            pid = 300000 + i
            pids.append(pid)
            cmd = (
                f"python scripts/dual_system_train.py --stage decoupled --bridge_type golden --rank {i}"
                if busy_mine
                else "ray::WorkerDict.actor_update_actor"
            )
            user = me if busy_mine else "bob"
            procs.append(
                dict(pid=pid, gpu_index=i, mem_mb=mem_used, user=user, etime=int(t) % 86400 + 3600, cmd=cmd,
                     cwd="/data/alice/dial" if busy_mine else "/home/bob", mine=busy_mine)
            )
        gpus.append(
            dict(index=i, uuid=f"GPU-mock-{s.name}-{i}", name=prof["name"], util=round(util), mem_used=mem_used,
                 mem_total=mem_total, temp=round(35 + util * 0.35), power=None if prof["plimit"] is None else round(prof["plimit"] * (0.2 + 0.75 * util / 100), 1),
                 power_limit=prof["plimit"], procs=pids)
        )
    disks = {
        "b300": [("/data", 22.3e12, 0.89 + 0.01 * _wave(t, 86400)), ("/home", 7.4e12, 0.75)],
        "thor": [("/", 1.0e12, 0.94)],
    }.get(s.name, [("/home", 1.8e12, 0.62)])
    ram = prof["ram"]
    cpu = round(20 + 40 * _wave(t, 1800) + 5 * rnd.random(), 1)
    return {
        "host": dict(hostname=prof["host"], arch=prof["arch"], uptime_sec=86400 * 12 + t % 86400, nproc=prof["nproc"],
                     load=[round(prof["nproc"] * cpu / 100, 2)] * 3, cpu_pct=cpu, mem_total=ram,
                     mem_used=int(ram * (0.3 + 0.2 * _wave(t, 7200))), swap_total=0, swap_used=0,
                     power_mode="MAXN" if s.name == "thor" else None),
        "disks": [dict(path=p, fs="mock", mount=p, total=int(tot), used=int(tot * f), avail=int(tot * (1 - f)), pct=round(100 * f, 1)) for p, tot, f in disks],
        "gpus": gpus,
        "gpu_procs": procs,
        "top_procs": [dict(pid=p["pid"], user=p["user"], cpu=99.0, rss=8 * GiB, etime=p["etime"], cmd=p["cmd"], mine=p["mine"]) for p in procs][:10],
    }


def backfill(store: Store, servers: list[ServerConfig], hours: int = 24, step: int = 60) -> None:
    from .probe import summarize

    now = time.time()
    for s in servers:
        if not s.enabled:
            continue
        if store.history(s.name, now - 3600)["points"]:
            continue  # already have data
        for ts in range(int(now - hours * 3600), int(now), step):
            snap = mock_snapshot(s, ts)
            snap["summary"] = summarize(snap)
            store.add_sample(s.name, snap, ts=ts)
        store.add_event(s.name, "info", "online", "（演示数据）已连接", ts=now - hours * 3600)


# ----------------------------------------------------------------- runs (M2)
_T0 = time.time()
MOCK_ROOTS = {"b300": "/data/alice/dial", "thor": "/home/nvidia/alice/dial", "local": "/home/alice/workspace/sim"}


def _mock_files(server: str, now: float) -> list[tuple[str, float, str, list[int]]]:
    """(rel path, mtime, status hint, pids)"""
    if server == "b300":
        return [
            ("logs/train/dial_stage1_decoupled.log", now - 3, "running", [300000, 300001, 300002, 300003]),
            ("logs/eval/id_24tasks.log", now - 45 * 60, "stalled", [300010]),
            ("logs/step1/PnPCanToDrawerClose.log", now - 86400, "completed", []),
            ("logs/step2/PnPCupToDrawerClose.log", now - 80000, "failed", []),
            ("logs/step2/_watch.log", now - 70000, "completed", []),
            ("checkpoints/dial_stage1_decoupled/evaluation_sim_id_50eps/client.log", now - 7200, "completed", []),
        ]
    if server == "thor":
        return [
            ("logs/ablation_1208_run1.log", now - 20 * 3600, "completed", []),
            ("logs/tegrastats_ablation_1208_run1.log", now - 20 * 3600, "plain", []),
            ("logs/realframe_1208.log", now - 19 * 3600, "completed", []),
        ]
    if server == "local":
        return [("runs/PPO_1/events.out.tfevents.1796636929.devbox.1.0", now - 2 * 86400, "tb", [])]
    return []


def mock_text(path: str, now: float | None = None) -> str:
    now = now or time.time()
    name = path.rsplit("/", 1)[-1]
    if "/results/" in path and s_fixture(path) is not None:
        return s_fixture(path)
    if path.endswith(".json") and "/results/" in path:
        return '{\n  "config": "L3-fp8",\n  "median_ms": 58.7,\n  "p90_ms": 58.8,\n  "speedup": 2.5\n}\n'
    if "dial_stage1" in name:
        n = int((now - _T0) / 2) + 1200
        lines = ["MODE=decoupled GPUS=0,1,2,3(n=4) per-gpu BS=32 ACCUM=2 global batch=256 STEPS=30000",
                 "\x1b[32mINFO\x1b[0m Loading Qwen2.5-VL-3B-Instruct from /data/alice/hf_home"]
        for i in range(1, n + 1):
            loss = 1.8 * math.exp(-i / 4000) + 0.12 + 0.03 * math.sin(i / 7)
            lines.append(f"{{'loss': {loss:.4f}, 'grad_norm': {0.8 + 0.2 * math.sin(i):.3f}, 'learning_rate': {1e-4 * min(1, i / 500):.2e}, 'epoch': {i / 3000:.2f}, 'step': {i * 10}}}")
            if i % 300 == 0:
                lines.append(f"Saving model checkpoint to /data/alice/dial/checkpoints/dial_stage1_decoupled/checkpoint-{i * 10}")
            if i % 450 == 0:
                lines.append("UserWarning: torch.utils.checkpoint: the use_reentrant parameter should be passed explicitly.")
        return "\n".join(lines) + "\n"
    if path.endswith("evaluation_sim_id_50eps/client.log"):
        return "".join(f"Evaluating: gr1_unified/{t}_GR1ArmsAndWaistFourierHands_Env\nResults for gr1_unified/{t}_GR1ArmsAndWaistFourierHands_Env:\nSuccess rate: {r:.2f}\n" + "=" * 50 + "\n"
                       for t, r in MOCK_TASKS.items())
    if path.endswith("trainer_state.json"):
        hist = [{"epoch": i / 3000, "grad_norm": 0.3 * math.exp(-i / 3000) + 0.1, "learning_rate": 1e-4 * min(1, i / 50) * (1 - i / 1300),
                 "loss": 0.9 * math.exp(-i / 250) + 0.25 + 0.01 * math.sin(i), "step": i * 10} for i in range(1, 1201)]
        return json.dumps({"global_step": 12000, "max_steps": 30000, "epoch": 0.4, "logging_steps": 10, "save_steps": 3000, "log_history": hist})
    if path.endswith("results.json"):
        early = "checkpoint-6000" in path  # an earlier checkpoint: lower rates
        tasks = {k: round(max(0.0, v - (0.12 + 0.05 * (i % 3)) if early else v), 2) for i, (k, v) in enumerate(MOCK_TASKS.items())}
        avg = sum(tasks.values()) / len(tasks)
        close = [v for k, v in tasks.items() if k.endswith("Close")]
        only = [v for k, v in tasks.items() if not k.endswith("Close")]
        return json.dumps({"tasks": {f"gr1_unified/{k}_GR1ArmsAndWaistFourierHands_Env": v for k, v in tasks.items()},
                           "average_success_rate": {"overall": avg, "PnPClose": sum(close) / len(close), "PnPOnly": sum(only) / len(only)}})
    if path.endswith("launch_cmd.txt"):
        return "torchrun --nproc_per_node 4 scripts/dual_system_train.py --mode decoupled --bridge_type golden --output_dir /data/alice/dial/checkpoints/dial_stage1_decoupled\n"
    if "id_24tasks" in name:
        return "".join(f"[eval] task {t}/24 PnPTask{t}: success 0.{(t * 37) % 100:02d}\n" for t in range(1, 12)) + \
            "Evaluating:  40%|████      | 20/50 [03:10<04:45,  9.5s/it]\rEvaluating:  42%|████▏     | 21/50 [03:20<04:35,  9.5s/it]"
    if "step2/PnPCup" in path:
        return "Processing PnPCupToDrawerClose...\n" * 20 + (
            "Traceback (most recent call last):\n  File \"/data/alice/dial/DIAL/preprocessing/augment.py\", line 88, in <module>\n"
            "    main()\n  File \"/data/alice/dial/DIAL/preprocessing/augment.py\", line 61, in main\n    df = pd.read_parquet(p)\n"
            "FileNotFoundError: [Errno 2] No such file or directory: 'demo_0417.parquet'\n")
    if "_watch" in name:
        return "".join(f"--- 2026-12-08 1{h}:00:00\n    done {min(24, h * 3)}/24\n" for h in range(8)) + "=== 2026-12-08 13:51:07 all 24 augmented\n"
    if "PnPCanToDrawerClose" in name:
        return "".join(f"Saved data to .../parquet/demo_{i}.parquet\nSaved video to .../videos/demo_{i}.mp4\n" for i in range(1000)) + "All tasks complete!\n"
    if "tegrastats" in name:
        return "".join(f"12-08-2026 13:{m:02d}:00 RAM 7012/125819MB GR3D_FREQ {(m * 13) % 100}% cpu@45C gpu@44C VDD_GPU 4100mW\n" for m in range(30))
    if "ablation" in name or "realframe" in name:
        return ("配置              中位数     P90      加速比\n"
                "C0-eager          146.3ms   147.0ms  1.00x\n"
                "L3-fp8             58.7ms    58.8ms  2.50x\n"
                "L3-fp8-1步         46.5ms    46.7ms  3.16x\n\n"
                f"结果已写入 results/{name.rsplit('.', 1)[0]}.json\n")
    return "log line\n" * 10


def mock_scan(s: ServerConfig, now: float | None = None):
    from .runs import ScanResult

    now = now or time.time()
    root = MOCK_ROOTS.get(s.name, "/mock")
    r = ScanResult(roots={0: root})
    tails = {}
    for rel, mtime, _hint, pids in _mock_files(s.name, now):
        path = f"{root}/{rel}"
        text = mock_text(path, now)
        r.files.append({"project": 0, "size": len(text.encode()), "mtime": mtime, "path": path})
        tails[path] = text[-4096:]
        for pid in pids:
            r.open.setdefault(path, set()).add(pid)
            cmd = ("python scripts/eval_policy_dial.py --tasks id" if "eval" in rel
                   else f"python scripts/dual_system_train.py --stage decoupled --bridge_type golden --rank {pid - 300000}")
            r.procs[pid] = {"pid": pid, "ppid": 1, "etime": int(now - _T0) + 2400, "cmd": cmd}
    if s.name == "b300":
        base = f"{root}/checkpoints/dial_stage1_decoupled"
        for sub, age in (("evaluation_sim_id_50eps", 7200), ("checkpoint-6000/evaluation_sim_id_50eps", 30000)):
            r.results.append({"project": 0, "size": 2000, "mtime": now - age, "path": f"{base}/{sub}/results.json", "origin": "checkpoint"})
    if s.name == "thor":
        for i, name in enumerate(("ablation_1208_run1.json", "ablation_1208_fp8x1_run1.json", "bench_1208.txt", "realframe_1208.json")):
            r.results.append({"project": 0, "size": 8000, "mtime": now - 19 * 3600 + i * 600, "path": f"{root}/results/{name}"})
    return r, tails


def mock_read(path: str, offset: int, max_bytes: int) -> bytes:
    data = mock_text(path).encode()
    size = len(data)
    off = size + offset if offset < 0 else offset
    off = max(0, min(off, size))
    return f"@@SIZE {size}\n@@OFF {off}\n@@DATA\n".encode() + data[off : off + max_bytes]


def mock_grep(path: str, q: str) -> list[dict]:
    out, off = [], 0
    for i, line in enumerate(mock_text(path).split("\n"), 1):
        if q.lower() in line.lower():
            out.append({"line": i, "offset": off, "text": line[:500]})
            if len(out) >= 500:
                break
        off += len(line.encode()) + 1
    return out


MOCK_TASKS = {t: round(0.35 + 0.6 * ((i * 37) % 100) / 100, 2) for i, t in enumerate(
    ["PnPCupToDrawerClose", "PnPPotatoToMicrowaveClose", "PnPMilkToMicrowaveClose", "PnPBottleToCabinetClose",
     "PnPWineToCabinetClose", "PnPCanToDrawerClose"] +
    [f"PosttrainPnPNovelFrom{a}To{b}SplitA" for a, b in [("Cuttingboard", "Basket"), ("Cuttingboard", "Pot"), ("Placemat", "Bowl"),
                                                         ("Plate", "Pan"), ("Tray", "Pot"), ("Tray", "Tieredshelf")]])}


def mock_models(s: ServerConfig) -> list[dict]:
    now = time.time()
    if s.name == "b300":
        base = "/data/alice/dial/checkpoints/dial_stage1_decoupled"
        cks = [{"path": f"{base}/checkpoint-{k}", "name": f"checkpoint-{k}", "step": k, "mtime": now - (12000 - k) * 2,
                "trainer_state": f"{base}/checkpoint-{k}/trainer_state.json", "weights_bytes": 7_200_000_000} for k in (3000, 6000, 9000, 12000)]
        return [{"path": base, "name": "dial_stage1_decoupled", "project": "DIAL 复现", "root": "/data/alice/dial", "checkpoints": cks,
                 "evals": [{"path": f"{base}/evaluation_sim_id_50eps", "name": "evaluation_sim_id_50eps", "checkpoint": None,
                            "results": f"{base}/evaluation_sim_id_50eps/results.json", "mtime": now - 7200},
                           {"path": f"{base}/checkpoint-6000/evaluation_sim_id_50eps", "name": "evaluation_sim_id_50eps", "checkpoint": "checkpoint-6000",
                            "results": f"{base}/checkpoint-6000/evaluation_sim_id_50eps/results.json", "mtime": now - 30000}],
                 "weights_bytes": 0, "has_weights": False, "trainer_state": cks[-1]["trainer_state"],
                 "launch_cmd": f"{base}/launch_cmd.txt", "mtime": now - 60, "latest_step": 12000}]
    if s.name == "thor":
        base = "/home/nvidia/alice/dial/checkpoints/DIAL_checkpoints/DIAL-3B-fulldata"
        return [{"path": base, "name": "DIAL_checkpoints/DIAL-3B-fulldata", "project": "DIAL 推理延迟", "root": "/home/nvidia/alice/dial",
                 "checkpoints": [], "evals": [], "weights_bytes": 22_075_479_352, "has_weights": True,
                 "trainer_state": f"{base}/trainer_state.json", "launch_cmd": None, "mtime": now - 86400, "latest_step": None}]
    return []


def mock_discover(s: ServerConfig) -> list[dict]:
    now = time.time()
    if s.name == "b300":
        return [{"root": "/data/alice/pi0_finetune", "markers": ["checkpoints", "logs", "wandb"], "mtime": now - 1800},
                {"root": "/data/alice/scratch/sweep_lr", "markers": ["outputs"], "mtime": now - 86400 * 3}]
    if s.name == "thor":
        return [{"root": "/home/nvidia/alice/trt_export", "markers": ["logs", "results"], "mtime": now - 7200}]
    return []


def mock_du(s: ServerConfig) -> dict:
    sizes = {"b300": [("data", 812e9), ("checkpoints", 29e9), ("env", 14e9), ("src", 3.1e9), ("logs", 0.4e9), ("DIAL", 0.2e9)],
             "thor": [("checkpoints", 22e9), ("venv", 9e9), ("data", 1.2e9), ("logs", 0.01e9)],
             "local": [("runs", 1e3), (".venv", 2.1e9)]}.get(s.name, [])
    return {0: {"total": int(sum(b for _, b in sizes)), "dirs": [{"name": n, "bytes": int(b)} for n, b in sizes]}}


def _png(w: int, h: int, seed: int) -> bytes:
    rows = b"".join(b"\x00" + bytes(v for x in range(w) for v in ((x * 255 // w + seed * 40) % 256, (y * 255 // h) % 256, (seed * 70) % 256))
                    for y in range(h))
    def chunk(t, d):
        return struct.pack(">I", len(d)) + t + d + struct.pack(">I", zlib.crc32(t + d) & 0xFFFFFFFF)
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0)) + chunk(b"IDAT", zlib.compress(rows)) + chunk(b"IEND", b"")


def _mock_file_bytes(path: str) -> bytes:
    if path.endswith(".png"):
        return _png(160, 120, sum(map(ord, path)) % 7)
    if "tfevents" in path:
        from pathlib import Path
        fx = Path(__file__).resolve().parents[1] / "tests" / "fixtures" / "ppo.tfevents"
        return fx.read_bytes() if fx.exists() else b""
    return mock_text(path).encode()


def _script_path(script: str) -> str:
    for line in script.splitlines():
        if line.startswith("f="):
            return shlex.split(line[2:])[0]
    return ""


def mock_exec(script: str, raw: bool):
    """Answer the backend's shell scripts from mock data (only used with EXPDASH_MOCK=1)."""
    if script.startswith(": '@@LAUNCH "):  # job queue: pretend the job started (nothing is run)
        import json as _json
        import random as _random
        req = _json.loads(shlex.split(script.splitlines()[0])[1][len("@@LAUNCH "):])
        logp = req["log"].replace("~/", "/home/nvidia/", 1)
        out = f"@@LOG {logp}\n@@PID {_random.randint(20000, 99999)}\n@@ALIVE\n"
        return out.encode() if raw else out
    if script.startswith(": '@@FS "):  # board file browsing / preview
        out = mock_fs_exec(script)
        return out if raw else out.decode(errors="replace")
    if "awk -v N=" in script:  # log metric extraction
        from .metrics import AWK_PATTERN
        import re as _re
        path = _script_path(script)
        off = int(_re.search(r"^off=(\d+)", script, _re.M).group(1))
        data = mock_text(path).encode()
        chunk = data[off:]
        complete = chunk[: max(chunk.rfind(b"\n"), chunk.rfind(b"\r")) + 1]
        pat = _re.compile(AWK_PATTERN)
        lines = [l for l in _re.split(r"[\r\n]", complete.decode()) if l and pat.search(l)]
        out = f"@@SIZE {len(data)}\n@@OFF {off}\n" + "".join(f"L\t{l}\n" for l in lines) + f"@@USED\t{len(complete)}\n"
        return out.encode() if raw else out
    if "@@F\\t" in script or "printf '\\n@@F" in script:  # cat files
        paths = [shlex.split(l.split("head -c ", 1)[1].split(" ", 1)[1])[0] for l in script.splitlines() if "head -c " in l]
        out = "".join(f"\n@@F\t{i}\n{mock_text(p)}" for i, p in enumerate(paths)) + "\n@@END\n"
        return out
    if "@@DATA" in script and "tail -c +" in script:  # byte range
        import re as _re
        path = _script_path(script)
        start = int(_re.search(r"tail -c \+(\d+)", script).group(1)) - 1
        length = int(_re.search(r"head -c (\d+)", script).group(1))
        data = _mock_file_bytes(path)
        return f"@@SIZE {len(data)}\n@@DATA\n".encode() + data[start : start + length]
    if "find " in script and "iname" in script:  # media listing
        import re as _re
        dirs = [shlex.split(m)[0] for m in _re.findall(r"\[ -d ('[^']*'|\S+) \]", script)]
        out = []
        for d in dirs:
            if "evaluation_" in d and (d.endswith("/videos") or d.endswith("/plots")):
                for i in range(12):
                    out.append(f"{20000 + i * 300}\t{time.time() - 3600}\t{d}/frame_{i}.png")
        return "\n".join(out) + "\n@@END\n"
    raise ValueError("mock: unsupported script")


def s_fixture(path: str) -> str | None:
    """Real Thor result files saved under tests/fixtures/thor_<name>."""
    from pathlib import Path

    fx = Path(__file__).resolve().parents[1] / "tests" / "fixtures" / f"thor_{path.rsplit('/', 1)[-1]}"
    return fx.read_text() if fx.exists() else None


# ------------------------------------------------------------------ demo files for boards (拼版)
def _docx(paragraphs: list[str]) -> bytes:
    import io
    import zipfile
    from xml.sax.saxutils import escape

    body = "".join(
        f'<w:p>{"<w:pPr><w:pStyle w:val=\"Heading1\"/></w:pPr>" if i == 0 else ""}<w:r>{"<w:rPr><w:b/><w:sz w:val=\"32\"/></w:rPr>" if i == 0 else ""}<w:t xml:space="preserve">{escape(t)}</w:t></w:r></w:p>'
        for i, t in enumerate(paragraphs))
    files = {
        "[Content_Types].xml": '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
        "_rels/.rels": '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
        "word/document.xml": f'<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>{body}</w:body></w:document>',
    }
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as z:
        for k, v in files.items():
            z.writestr(k, v)
    return buf.getvalue()


def _pdf(lines: list[str]) -> bytes:
    text = " ".join(f"({l}) Tj 0 -18 Td" for l in lines)
    stream = f"BT /F1 14 Tf 60 760 Td {text} ET".encode()
    objs = [b"<< /Type /Catalog /Pages 2 0 R >>", b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
            b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
            b"<< /Length %d >>\nstream\n" % len(stream) + stream + b"\nendstream",
            b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"]
    out, offs = bytearray(b"%PDF-1.4\n"), []
    for i, o in enumerate(objs, 1):
        offs.append(len(out))
        out += b"%d 0 obj\n" % i + o + b"\nendobj\n"
    x = len(out)
    out += b"xref\n0 %d\n0000000000 65535 f \n" % (len(objs) + 1) + b"".join(b"%010d 00000 n \n" % o for o in offs)
    out += b"trailer\n<< /Size %d /Root 1 0 R >>\nstartxref\n%d\n%%%%EOF\n" % (len(objs) + 1, x)
    return bytes(out)


_FS: dict[str, bytes] | None = None


def mock_fs() -> dict[str, bytes]:
    global _FS
    if _FS is None:
        d = "/data/alice/dial/docs"
        _FS = {
            f"{d}/README.md": (
                "# DIAL 复现记录\n\n> 演示文件：拼版里的 Markdown 预览。\n\n## 进度\n\n- [x] 数据预处理\n- [x] Stage 1 训练\n- [ ] 仿真评测（24 个任务）\n\n"
                "| 阶段 | 步数 | 用时 |\n|---|---:|---:|\n| stage1 | 6000 | 9.5 h |\n| stage2 | 3000 | 4.1 h |\n\n![曲线](figs/loss.png)\n\n```bash\npython scripts/eval.py --ckpt checkpoint-6000\n```\n"
            ).encode(),
            f"{d}/figs/loss.png": _png(320, 200, 3),
            f"{d}/周报_1208.docx": _docx(["DIAL 周报 12/08", "本周完成 stage1 训练，loss 收敛到 0.21。",
                                          "下周：在 b300 上跑完 24 个仿真任务，并在 Thor 上测 FP8 延迟。"]),
            f"{d}/plan.pdf": _pdf(["DIAL reproduction plan", "1. stage1 pretrain", "2. stage2 finetune", "3. sim eval x24"]),
            f"{d}/notes.txt": "2026-12-08 stage1 done\n2026-12-09 eval queued\n".encode(),
            f"{d}/eval_summary.json": json.dumps({"tasks": {"PnPCupToDrawerClose": {"success_rate": 0.72}, "PnPPotatoToMicrowaveClose": {"success_rate": 0.66}},
                                                  "average_success_rate": 0.69}).encode(),
            f"{d}/old_report.doc": b"\xd0\xcf\x11\xe0legacy",
            "~/alice/dial/results/README.md": b"# Thor latency notes\n\nFP8 x1 median **41.2 ms**.\n",
        }
    return _FS


def mock_fs_exec(script: str) -> bytes:
    req = json.loads(shlex.split(script.splitlines()[0][2:])[0][5:])
    path = req["path"].rstrip("/") or "/"
    fs = mock_fs()
    allowed = ("/data/alice", "~/alice", "/home/nvidia/alice")
    if not any(path == a or path.startswith(a + "/") for a in allowed):
        return b"@@ERR denied\n"
    if req["op"] == "ls":
        if path in fs:
            return b"@@ERR notdir\n"
        kids: dict[str, tuple[bool, int]] = {}
        for k, v in fs.items():
            if k.startswith(path + "/"):
                rest = k[len(path) + 1:]
                name, _, more = rest.partition("/")
                kids[name] = (bool(more), 4096 if more else len(v))
        if not kids and path not in allowed:
            return b"@@ERR notfound\n"
        lines = [f"@@DIR {path}"] + [f"{'d' if isdir else 'f'}\t{size}\t{time.time() - 7200}\t{n}" for n, (isdir, size) in kids.items()]
        return ("\n".join(lines) + "\n@@END\n").encode()
    data = fs.get(path)
    if data is None and any(x in path for x in ("/results/", "/logs/", "/checkpoints/")):
        data = _mock_file_bytes(path)  # result / log files of the demo projects
    if data is None:
        return b"@@ERR notfound\n"
    m = re.search(r'-gt (\d+) \]', script)
    if m and len(data) > int(m.group(1)):
        return f"@@SIZE {len(data)}\n@@ERR toolarge\n".encode()
    return f"@@SIZE {len(data)}\n@@DATA\n".encode() + data[req["start"]: req["start"] + req["length"]]
