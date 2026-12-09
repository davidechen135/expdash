import json
import subprocess
import time
from pathlib import Path

from app.config import Project, ServerConfig
from app.runs import (
    RunTracker, ScanResult, build_grep_script, build_read_script, build_scan_script, build_tail_script,
    classify_tail, clean_lines, parse_grep, parse_read, parse_scan, parse_tails,
)

FIX = Path(__file__).parent / "fixtures"


def sh(script: str) -> bytes:
    return subprocess.run(["sh", "-s"], input=script.encode(), capture_output=True, check=True).stdout


def server(projects, name="t"):
    return ServerConfig(name=name, label=name, local=True, projects=projects)


# ---------------------------------------------------------------- parsing real output
def test_parse_scan_b300_fixture():
    r = parse_scan((FIX / "scan_b300.txt").read_text())
    assert r.roots[0] == "/data/alice/dial"
    assert len(r.files) > 50
    assert all(f["path"].startswith("/data/alice/dial/logs/") for f in r.files)


def test_parse_scan_thor_results():
    r = parse_scan((FIX / "scan_thor.txt").read_text())
    assert r.results and all("/results/" in x["path"] for x in r.results)


def test_classify_real_failure():
    status, reason = classify_tail((FIX / "tail_failed_b300.txt").read_text())
    assert status == "failed"
    assert "429" in reason


def test_classify_real_successes():
    tails = json.loads((FIX / "tails_b300.json").read_text())
    for path, tail in tails.items():
        status, _ = classify_tail(tail)
        if "step1/" in path and "_driver" not in path:
            assert status == "ended", path      # replay logs end with "Saved video ..."
        else:
            assert status == "completed", path


def test_classify_edge_cases():
    assert classify_tail("") == ("ended", "日志为空")
    assert classify_tail("parquet: 1000  errors: 0\n")[0] != "failed"
    assert classify_tail("ran 12 tests, 0 failed\nall done\n")[0] == "completed"
    assert classify_tail("step 5\nRuntimeError: CUDA error\n")[0] == "failed"
    assert classify_tail("step 5\nKeyboardInterrupt\n")[0] == "failed"
    s, r = classify_tail("x\ntorch.OutOfMemoryError: CUDA out of memory. Tried\n")
    assert s == "failed" and "显存不足" in r
    assert classify_tail("step 1\nstep 2\n") == ("ended", "step 2")


def test_last_line_skips_separators():
    from app.runs import last_line

    assert last_line("All tasks complete!\n/data/x\n--------------------\n\n") == "/data/x"
    assert last_line("=====\n") == ""


def test_clean_lines_progress_and_ansi():
    assert clean_lines("\x1b[32mINFO\x1b[0m ok\n 10%|█\r 50%|█████\r100%|██████████") == ["INFO ok", "100%|██████████"]


# ---------------------------------------------------------------- scripts run for real
def test_scan_and_tail_scripts_end_to_end(tmp_path):
    root = tmp_path / "proj dir"  # space on purpose
    (root / "logs" / "train").mkdir(parents=True)
    (root / "results").mkdir()
    (root / "logs" / "train" / "a.log").write_text("step 1\nTraceback (most recent call last):\nValueError: bad\n")
    (root / "logs" / "b.log").write_text("all done\n")
    (root / "logs" / "tegrastats_b.log").write_text("RAM 1/2MB\n")
    (root / "logs" / "skip.txt").write_text("not a log\n")
    (root / "results" / "b.json").write_text("{}")
    proc = subprocess.Popen(["sh", "-c", f"exec sleep 30 >> '{root}/logs/live.log'"])
    try:
        time.sleep(0.3)
        pr = Project(name="P", root=str(root), log_dirs=["logs"], result_dirs=["results"])
        scan = parse_scan(sh(build_scan_script([pr])).decode())
        names = sorted(f["path"].rsplit("/", 1)[-1] for f in scan.files)
        assert names == ["a.log", "b.log", "live.log", "tegrastats_b.log"]
        assert proc.pid in scan.open[str(root / "logs" / "live.log")]

        tr = RunTracker(server([pr]), stall_minutes=30, companion_prefixes=["tegrastats_"])
        want = tr.needs_tail(scan)
        tails = parse_tails(sh(build_tail_script(want)).decode(), want)
        tr.update(scan, tails, {})
        by = {r["name"]: r for r in tr.runs.values()}
        assert by["a"]["status"] == "failed" and by["a"]["stage"] == "train"
        assert by["b"]["status"] == "completed"
        assert by["b"]["results"] == [str(root / "results" / "b.json")]
        assert by["b"]["companions"] == [str(root / "logs" / "tegrastats_b.log")]
        assert by["live"]["status"] == "running"
        assert by["live"]["procs"][0]["pid"] == proc.pid
        assert by["live"]["started_at"] is not None
        # second scan: nothing changed -> no tails requested
        assert tr.needs_tail(parse_scan(sh(build_scan_script([pr])).decode())) == []
    finally:
        proc.kill()
        proc.wait()


def test_missing_root_reported(tmp_path):
    pr = Project(name="P", root=str(tmp_path / "nope"))
    scan = parse_scan(sh(build_scan_script([pr])).decode())
    assert scan.missing_roots == [0] and not scan.files


def test_read_script_offsets_and_utf8(tmp_path):
    f = tmp_path / "x.log"
    f.write_text("第一行 hello\n第二行 world\n第三行\n")
    size = f.stat().st_size
    whole = parse_read(sh(build_read_script(str(f), 0, 10_000)), aligned_start=False)
    assert whole["text"] == f.read_text() and whole["end"] == size
    # tail mode starts on a line boundary
    tail = parse_read(sh(build_read_script(str(f), -12, 10_000)), aligned_start=True)
    assert tail["text"] == "第三行\n" and tail["end"] == size
    # a chunk cut mid-character never returns broken UTF-8, and chunks reassemble exactly
    out, off = b"", 0
    while off < size:
        c = parse_read(sh(build_read_script(str(f), off, 5)), aligned_start=False)
        assert "�" not in c["text"]
        out += c["text"].encode()
        off = c["end"] if c["end"] > off else off + 5
    assert out.decode() == f.read_text()


def test_read_script_quotes_path(tmp_path):
    evil = tmp_path / "a'; touch PWNED; '.log"
    evil.write_text("ok\n")
    r = parse_read(sh(build_read_script(str(evil), 0, 100)), aligned_start=False)
    assert r["text"] == "ok\n"
    assert not (Path.cwd() / "PWNED").exists()


def test_grep_script(tmp_path):
    f = tmp_path / "g.log"
    f.write_text("alpha\nERROR one\nbeta\nerror two\n")
    m = parse_grep(sh(build_grep_script(str(f), "error")).decode())
    assert [x["line"] for x in m] == [2, 4]
    assert m[1]["offset"] == len("alpha\nERROR one\nbeta\n".encode())
    assert parse_grep(sh(build_grep_script(str(f), "'; echo hi; '")).decode()) == []


# ---------------------------------------------------------------- state machine
def _scan(path, size, mtime, pids=()):
    s = ScanResult(roots={0: "/r"})
    s.files.append({"project": 0, "size": size, "mtime": mtime, "path": path})
    for p in pids:
        s.open.setdefault(path, set()).add(p)
        s.procs[p] = {"pid": p, "ppid": 1, "etime": 100, "cmd": "python train.py"}
    return s


def test_transitions_and_events():
    pr = Project(name="P", root="/r")
    tr = RunTracker(server([pr]), stall_minutes=30, companion_prefixes=[])
    now = 1_000_000.0
    p = "/r/logs/train/x.log"
    _, ev = tr.update(_scan(p, 10, now, [42]), {p: "step 1\n"}, {}, now=now)
    assert ev == []  # first scan after start-up: no events
    assert tr.runs[p]["status"] == "running" and tr.runs[p]["started_at"] == now - 100

    _, ev = tr.update(_scan(p, 10, now, [42]), {}, {}, now=now + 31 * 60)
    assert tr.runs[p]["status"] == "stalled" and ev[0][1] == "run_stalled"

    changed, ev = tr.update(_scan(p, 20, now + 32 * 60), {p: "RuntimeError: boom\n"}, {}, now=now + 33 * 60)
    assert tr.runs[p]["status"] == "failed" and ev[0][0] == "error"
    assert tr.runs[p]["ended_at"] == now + 32 * 60
    assert tr.runs[p]["cmd"] == "python train.py"  # remembered after the process is gone
    assert changed

    q = "/r/logs/new.log"
    s = _scan(q, 5, now + 40 * 60, [7])
    _, ev = tr.update(s, {q: "go\n"}, {}, now=now + 40 * 60)
    assert ev and ev[0][1] == "run_start"


def test_persisted_state_survives_restart():
    pr = Project(name="P", root="/r")
    p = "/r/logs/x.log"
    persisted = {p: {"status": "running", "started_at": 5.0, "ended_at": None, "first_seen": 1.0, "cmd": "python a.py"}}
    tr = RunTracker(server([pr]), stall_minutes=30, companion_prefixes=[])
    _, ev = tr.update(_scan(p, 10, 900.0), {p: "all done\n"}, persisted, now=1000.0)
    r = tr.runs[p]
    assert r["status"] == "completed" and r["started_at"] == 5.0 and r["ended_at"] == 900.0
    assert r["first_seen"] == 1.0 and r["cmd"] == "python a.py"
    assert ev and ev[0][1] == "run_done"


def test_tensorboard_dir_is_one_run():
    pr = Project(name="P", root="/r", log_dirs=["runs"], patterns=["events.out.tfevents.*"])
    s = ScanResult(roots={0: "/r"})
    for i in range(3):
        s.files.append({"project": 0, "size": 10, "mtime": 100.0 + i, "path": f"/r/runs/PPO_1/events.out.tfevents.{i}"})
    tr = RunTracker(server([pr]), 30, [])
    assert tr.needs_tail(s) == []
    tr.update(s, {}, {}, now=200.0)
    (r,) = tr.runs.values()
    assert r["kind"] == "tensorboard" and r["name"] == "PPO_1" and r["size"] == 30 and r["mtime"] == 102.0
    assert r["path"] not in tr.allowed
