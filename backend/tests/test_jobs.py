import asyncio
import os
import subprocess
import time
from pathlib import Path
from types import SimpleNamespace as NS

os.environ["EXPDASH_MOCK"] = "1"

from fastapi.testclient import TestClient

from app.jobs import IDLE_SECONDS, JobQueue, build_launch_script, parse_launch


def run_script(s: str) -> str:
    return subprocess.run(["bash", "-c", s], capture_output=True, text=True, timeout=30).stdout


def job(tmp, **kw):
    return {"id": "db:1", "name": "t", "workdir": str(tmp / "work"), "log": str(tmp / "work/logs/t.log"),
            "command": "echo GPUS=$CUDA_VISIBLE_DEVICES; sleep 4", **kw}


def test_launch_script_runs_inside_workdirs_only(tmp_path):
    (tmp_path / "work").mkdir()
    (tmp_path / "outside").mkdir()
    roots = [str(tmp_path / "work")]
    r = parse_launch(run_script(build_launch_script(roots, job(tmp_path), [2, 3])))
    assert r["ok"] and r["pid"] > 0 and r["log_abs"] == str(tmp_path / "work/logs/t.log")
    time.sleep(0.5)
    text = (tmp_path / "work/logs/t.log").read_text()
    assert "# expdash 排队任务 t" in text and "GPUS=2,3" in text
    # the same log again: refused, never overwritten
    assert parse_launch(run_script(build_launch_script(roots, job(tmp_path), [])))["error"].startswith("日志文件已经存在")
    # workdir / log outside workdirs, also through a symlink
    assert "工作目录不在" in parse_launch(run_script(build_launch_script(roots, job(tmp_path, workdir=str(tmp_path / "outside")), [])))["error"]
    assert "日志路径不在" in parse_launch(run_script(build_launch_script(roots, job(tmp_path, log=str(tmp_path / "outside/x.log")), [])))["error"]
    (tmp_path / "work/link").symlink_to(tmp_path / "outside")
    assert "工作目录不在" in parse_launch(run_script(build_launch_script(roots, job(tmp_path, workdir=str(tmp_path / "work/link")), [])))["error"]
    assert "日志路径不在" in parse_launch(run_script(build_launch_script(roots, job(tmp_path, log=str(tmp_path / "work/link/new/x.log")), [])))["error"]
    assert not (tmp_path / "outside/new").exists()
    # a command that dies at once is reported with its output
    r = parse_launch(run_script(build_launch_script(roots, job(tmp_path, log=str(tmp_path / "work/logs/bad.log"), command="echo boom; exit 3"), [])))
    assert not r["ok"] and "boom" in r["tail"]


class FakeStore:
    def __init__(self, jobs):
        self.d = {f"db:{i}": {**j, "created": i} for i, j in enumerate(jobs, 1)}
        self.kv, self.events = {}, []

    def docs(self, kind):
        return [{**v, "id": k, "updated": 0, "editable": True} for k, v in self.d.items()]

    def update_doc(self, kind, jid, data):
        self.d[jid] = {**data, "created": self.d[jid]["created"]}

    def get_kv(self, k):
        return self.kv.get(k)

    def set_kv(self, k, v):
        self.kv[k] = v

    def add_event(self, *a):
        self.events.append(a)


def test_scheduler_waits_for_idle_gpus_in_strict_order():
    gpus = [{"index": i, "util": 0, "mem_used": 300} for i in range(4)]
    gpus[3].update(util=90, mem_used=40000)
    state = {"status": "online", "stale": False, "last_ok": 0, "data": {"gpus": gpus, "gpu_procs": [{"gpu_index": 2}]}}
    launched = []

    async def exec_(s, script, timeout=60):
        launched.append(script)
        return f"@@LOG /x/{len(launched)}.log\n@@PID {100 + len(launched)}\n@@ALIVE\n"

    poller = NS(state={"g": state}, exec=exec_, refresh_runs=lambda n: None)
    server = NS(name="g", enabled=True, launch=True, workdirs=["/x"])
    cfg = NS(servers=[server], poll_interval_sec=10)
    base = {"server": "g", "workdir": "/x", "command": "true", "log": "/x/a.log", "status": "queued"}
    store = FakeStore([{**base, "name": "big", "gpus": 3, "order": 1}, {**base, "name": "small", "gpus": 1, "order": 2},
                       {**base, "name": "cpu", "gpus": 0, "order": 3}])
    q = JobQueue(poller, store, cfg)

    def tick(t):
        state["last_ok"] = t
        asyncio.run(q.tick(now=t))

    tick(1000)
    tick(1000 + IDLE_SECONDS + 1)
    assert launched == []  # only GPUs 0,1 idle (2 has a process, 3 busy): "big" needs 3, so nobody starts
    assert q.gpu_state("g", 1000 + IDLE_SECONDS + 1)["idle"] == [0, 1]
    store.update_doc("job", "db:1", {**store.d["db:1"], "gpus": 2})
    tick(1000 + IDLE_SECONDS + 2)
    st = {j["name"]: j for j in q.jobs()}
    assert st["big"]["status"] == "launched" and st["big"]["gpu_ids"] == [0, 1] and st["big"]["pid"] == 101
    assert "CUDA_VISIBLE_DEVICES=0,1 " in launched[0]
    assert st["small"]["status"] == "queued"  # no idle GPU left, and "cpu" waits behind it
    assert st["cpu"]["status"] == "queued"
    q.set_paused("g", True)
    store.d["db:2"]["status"] = "cancelled"
    tick(1000 + IDLE_SECONDS + 3)
    assert len(launched) == 1  # paused
    q.set_paused("g", False)
    tick(1000 + IDLE_SECONDS + 4)
    assert {j["name"]: j["status"] for j in q.jobs()}["cpu"] == "launched" and "CUDA_VISIBLE_DEVICES" not in launched[1]
    assert [e[2] for e in store.events] == ["job_started", "job_started"]


def test_job_api(tmp_path, monkeypatch):
    monkeypatch.setenv("EXPDASH_DATA", str(tmp_path))
    import importlib

    import app.config
    import app.main

    importlib.reload(app.config)
    importlib.reload(app.main)
    web, agent = {"X-Expdash-Client": "web"}, {"X-Expdash-Client": "agent"}
    body = {"server": "b300", "name": "train_a", "workdir": "/data/alice/dial", "command": "python train.py", "gpus": 2}
    with TestClient(app.main.app) as c:
        assert c.get("/api/jobs").status_code == 403  # no client header
        assert c.post("/api/jobs", json=body).status_code == 403
        assert c.get("/api/jobs", headers={**web, "Host": "evil.example"}).status_code == 403
        r = c.post("/api/jobs", json=body, headers=web)
        assert r.status_code == 200, r.text
        j = r.json()
        assert j["status"] == "queued" and j["log"] == "/data/alice/dial/logs/train_a.log" and j["position"] == 1
        assert c.post("/api/jobs", json=body, headers=web).status_code == 409  # same name
        for bad in ({"workdir": "/data/bob/x"}, {"workdir": "/data/alice/../bob"}, {"workdir": "data/alice"},
                    {"name": "a b"}, {"server": "orin"}, {"log": "/tmp/x.log"}, {"gpus": 99}):
            assert c.post("/api/jobs", json={**body, "name": "x", **bad}, headers=web).status_code in (400, 403, 404, 422), bad
        a = c.post("/api/jobs", json={**body, "name": "agent_job", "note": "t"}, headers=agent).json()
        assert a["status"] == "pending" and a["source"] == "agent"
        assert c.post(f"/api/jobs/{a['id']}/approve", headers=agent).status_code == 403
        assert c.post(f"/api/jobs/{a['id']}/approve", headers=web).json()["status"] == "queued"
        assert c.post("/api/jobs/reorder", json={"server": "b300", "ids": [a["id"], j["id"]]}, headers=web).status_code == 200
        ids = [x["id"] for x in c.get("/api/jobs", headers=web).json()["jobs"] if x["status"] == "queued"]
        assert ids == [a["id"], j["id"]]
        assert c.post(f"/api/jobs/{j['id']}/cancel", headers=web).json()["status"] == "cancelled"
        assert c.post(f"/api/jobs/{j['id']}/cancel", headers=web).status_code == 409
        assert c.delete(f"/api/jobs/{j['id']}", headers=web).status_code == 200
        info = c.get("/api/jobs", headers=web).json()
        assert set(info["servers"]) == {"b300", "thor", "local"} and info["agent_auto"] is False
        # thor's GPU is idle in the demo: a CPU-only job starts on the next tick (demo mode runs nothing)
        t = c.post("/api/jobs", json={"server": "thor", "name": "bench", "workdir": "~/alice/dial", "command": "python bench.py"}, headers=web).json()
        asyncio.run(app.main.app.state.jobs.tick())
        t = next(x for x in c.get("/api/jobs", headers=web).json()["jobs"] if x["id"] == t["id"])
        assert t["status"] == "launched" and t["pid"] and t["log"] == "~/alice/dial/logs/bench.log"


def test_job_file_format_and_cli(tmp_path, monkeypatch, capsys):
    import importlib.machinery
    import importlib.util

    import pytest

    from app.jobfile import JobFileError, parse_job_text

    jobs = parse_job_text("defaults: {server: b300, workdir: /data/alice/dial, gpus: 1}\njobs:\n"
                          "  - {name: a, command: python t.py}\n  - {name: b, command: python t.py, gpus: 2, note: x}\n")
    assert [(j["name"], j["gpus"], j["server"], j.get("note")) for j in jobs] == [("a", 1, "b300", None), ("b", 2, "b300", "x")]
    for bad, msg in (("server: b300\nname: a\nworkdir: /x\n", "缺少：command"),
                     ("server: b300\nname: a\nworkdir: /x\ncommand: y\nfoo: 1\n", "不认识的字段"),
                     ("jobs: [{name: a, server: s, workdir: /x, command: y}, {name: a, server: s, workdir: /x, command: y}]\n", "重复"),
                     ("defaults: {}\njobs: []\nextra: 1\n", "顶层"), ("- a\n- b\n", "映射"), ("server: [\n", "YAML")):
        with pytest.raises(JobFileError, match=msg):
            parse_job_text(bad)

    # the CLI shipped with the skill: stdlib only, finds expdash via the endpoint file
    path = str(Path(__file__).resolve().parents[2] / "skills/expdash-queue/expdash-job")
    loader = importlib.machinery.SourceFileLoader("expdash_job_cli", path)
    cli = importlib.util.module_from_spec(importlib.util.spec_from_loader("expdash_job_cli", loader))
    loader.exec_module(cli)
    src = open(path).read()
    assert "import yaml" not in src and "requests" not in src
    monkeypatch.delenv("EXPDASH_URL", raising=False)
    monkeypatch.setattr(cli, "HERE", str(tmp_path))
    assert cli.endpoint() == "http://127.0.0.1:8787"
    (tmp_path / "endpoint").write_text("unix:/home/x/.expdash/expdash.sock\n")
    assert cli.endpoint() == "unix:/home/x/.expdash/expdash.sock"
    monkeypatch.setenv("CLAUDECODE", "1")
    assert cli.client() == "agent"


def test_agent_gateway_only_exposes_the_queue(tmp_path, monkeypatch):
    monkeypatch.setenv("EXPDASH_DATA", str(tmp_path))
    import importlib

    import app.config
    import app.main
    from app.gateway import build_gateway

    importlib.reload(app.config)
    importlib.reload(app.main)
    web = {"X-Expdash-Client": "web"}
    good = "server: b300\nname: gw_a\nworkdir: /data/alice/dial\ngpus: 1\ncommand: python t.py\nnote: test\n"
    with TestClient(app.main.app) as c, TestClient(build_gateway(app.main.app)) as g:
        # no header needed on the gateway, but everything is "agent"
        r = g.post("/api/jobs/file", json={"text": good, "dry_run": True}).json()
        assert r["jobs"][0]["would_need_approval"] and r["jobs"][0]["log"] == "/data/alice/dial/logs/gw_a.log"
        assert g.get("/api/jobs").json()["jobs"] == []  # dry run queued nothing
        a = g.post("/api/jobs/file", json={"text": good}).json()["jobs"][0]
        assert a["status"] == "pending" and a["source"] == "agent"
        # all-or-nothing: second job invalid -> nothing from the file is queued
        two = "defaults: {server: b300, workdir: /data/alice/dial, note: t}\njobs:\n  - {name: ok1, command: x}\n  - {name: bad, command: y, workdir: /etc}\n"
        r = g.post("/api/jobs/file", json={"text": two})
        assert r.status_code == 400 and "bad" in r.json()["detail"]
        assert [j["name"] for j in g.get("/api/jobs").json()["jobs"]] == ["gw_a"]
        # what the gateway can't do
        w = c.post("/api/jobs", json={"server": "b300", "name": "mine", "workdir": "/data/alice/dial", "command": "x"}, headers=web).json()
        assert g.post(f"/api/jobs/{w['id']}/cancel").status_code == 403  # not an agent job
        for method, path in (("POST", f"/api/jobs/{a['id']}/approve"), ("PUT", "/api/jobs/settings"), ("POST", "/api/jobs/pause"),
                             ("POST", "/api/jobs/reorder"), ("DELETE", f"/api/jobs/{a['id']}"), ("GET", "/api/servers"),
                             ("GET", "/api/fs/raw?server=b300&path=/data/alice/dial/README.md"), ("POST", "/api/assistant/chat"),
                             ("GET", "/api/notes"), ("GET", "/docs")):
            assert g.request(method, path).status_code in (404, 405), path
        assert g.post(f"/api/jobs/{a['id']}/cancel").json()["status"] == "cancelled"


def test_prepare_script_sets_up_socket_dir_and_skill(tmp_path, monkeypatch):
    from app.tunnels import build_prepare_script, skill_payload

    monkeypatch.setenv("HOME", str(tmp_path))
    (tmp_path / ".expdash").mkdir()
    stale = tmp_path / ".expdash/expdash.sock"
    import socket as _s

    srv = _s.socket(_s.AF_UNIX)
    srv.bind(str(stale))
    srv.close()
    script = build_prepare_script("~/.expdash", ["~/.claude/skills", "~/proj/.claude/skills"], lambda: skill_payload("unix:@@SOCK@@"))
    out = subprocess.run(["bash", "-c", script], capture_output=True, text=True, env={"HOME": str(tmp_path), "PATH": os.environ["PATH"]}).stdout
    sock = str(tmp_path.resolve() / ".expdash/expdash.sock")
    assert f"@@SOCK {sock}" in out and not stale.exists()  # stale socket removed so ssh -R can bind again
    assert oct((tmp_path / ".expdash").stat().st_mode & 0o777) == "0o700"
    for d in (".claude/skills", "proj/.claude/skills"):
        k = tmp_path / d / "expdash-queue"
        assert (k / "SKILL.md").read_text().startswith("---\nname: expdash-queue")
        assert (k / "endpoint").read_text().strip() == f"unix:{sock}"
        assert os.access(k / "expdash-job", os.X_OK)
        r = subprocess.run([str(k / "expdash-job"), "list"], capture_output=True, text=True, env={"PATH": os.environ["PATH"]})
        assert r.returncode == 1 and "连不上 expdash" in r.stderr and "不要自己 SSH" in r.stderr


def test_platform_rules_render_merge_and_enforce(tmp_path, monkeypatch):
    import importlib

    from app.config import load_config
    from app.platform_rules import BEGIN, END, managed_block, merge_block, render_rules

    cfg = load_config(Path(__file__).resolve().parents[2] / "examples/demo/config.yaml")
    md = render_rules(cfg, cfg.servers[0])
    assert md.startswith("# 实验平台（expdash）使用规则") and "## 8. 平台范围" in md and "| 路径 | 放什么 |" in md
    # the CLAUDE.md block replaces itself and leaves the user's own text alone
    mine = "# 我的笔记\n别动这里\n"
    once = merge_block(mine, managed_block("v1"))
    twice = merge_block(once + "后面也是我的\n", managed_block("v2"))
    assert twice.count(BEGIN) == 1 and "v1" not in twice and "v2" in twice
    assert twice.startswith(mine) and twice.endswith("后面也是我的\n")
    # same merge, as run on the server (python3 one-liner from the prepare script)
    from app.tunnels import build_prepare_script, skill_payload

    monkeypatch.setenv("HOME", str(tmp_path))
    mem = tmp_path / "proj/CLAUDE.md"
    mem.parent.mkdir()
    mem.write_text(mine)
    for v in ("v1", "v2"):
        script = build_prepare_script("~/.expdash", ["~/proj/.claude/skills"], lambda: {**skill_payload("unix:@@SOCK@@"), "RULES.md": b"r"},
                                      server="gpu1", memory=[("~/proj/CLAUDE.md", managed_block(v))])
        out = subprocess.run(["bash", "-c", script], capture_output=True, text=True, env={"HOME": str(tmp_path), "PATH": os.environ["PATH"]}).stdout
        assert "@@ERR" not in out and "@@MEM" in out
    text = mem.read_text()
    assert text.startswith(mine) and text.count(BEGIN) == 1 and text.count(END) == 1 and "v2" in text and "v1" not in text
    k = tmp_path / "proj/.claude/skills/expdash-queue"
    assert (k / "server").read_text().strip() == "gpu1" and (k / "RULES.md").read_text() == "r"

    # enforcement: log inside the project's log dir, not read-only; agent jobs need a note
    monkeypatch.setenv("EXPDASH_DATA", str(tmp_path / "data"))
    import app.config
    import app.main
    from app.gateway import build_gateway

    importlib.reload(app.config)
    importlib.reload(app.main)
    with TestClient(app.main.app) as c, TestClient(build_gateway(app.main.app)) as g:
        base = {"server": "b300", "name": "r1", "workdir": "/data/alice/dial", "command": "x", "note": "对照"}
        r = c.post("/api/jobs?dry_run=true", json={**base, "log": "/data/alice/dial/elsewhere/r1.log"}, headers={"X-Expdash-Client": "web"})
        assert r.status_code == 400 and "日志目录" in r.json()["detail"]
        r = g.post("/api/jobs?dry_run=true", json={**base, "note": ""})
        assert r.status_code == 400 and "note" in r.json()["detail"]
        assert g.post("/api/jobs?dry_run=true", json=base).status_code == 200
        rules = g.get("/api/rules", params={"server": "b300"}).json()["markdown"]
        assert "实验平台（expdash）使用规则" in rules and g.get("/api/rules", params={"server": "nope"}).status_code == 404


def test_run_now_uses_idle_gpus_and_never_jumps_the_queue():
    from app.jobs import JobError

    gpus = [{"index": i, "util": 0, "mem_used": 300} for i in range(3)]
    gpus[2].update(util=90)
    state = {"status": "online", "stale": False, "last_ok": time.time(), "data": {"gpus": gpus, "gpu_procs": []}}
    launched = []

    async def exec_(s, script, timeout=60):
        launched.append(script)
        return "@@LOG /x/r.log\n@@PID 7\n@@ALIVE\n"

    server = NS(name="g", enabled=True, launch=True, workdirs=["/x"])
    store = FakeStore([])

    def add(name, gpus):
        def create():
            jid = f"db:{len(store.d) + 1}"
            store.d[jid] = {"server": "g", "name": name, "workdir": "/x", "command": "true", "log": f"/x/{name}.log",
                            "gpus": gpus, "status": "launching", "created": len(store.d) + 1}
            return [next(j for j in q.jobs() if j["id"] == jid)]
        return create

    q = JobQueue(NS(state={"g": state}, exec=exec_, refresh_runs=lambda n: None), store, NS(servers=[server], poll_interval_sec=10))
    # idle right now (no 2-minute wait): GPUs 0 and 1
    out = asyncio.run(q.run_now(server, 2, add("r1", 2)))
    assert out[0]["status"] == "launched" and out[0]["gpu_ids"] == [0, 1] and "CUDA_VISIBLE_DEVICES=0,1 " in launched[0]
    # those two are now reserved -> not enough for another
    try:
        asyncio.run(q.run_now(server, 1, add("r2", 1)))
        raise AssertionError("should refuse")
    except JobError as e:
        assert "空闲的 GPU 只有 0 张" in str(e)
    assert [j["name"] for j in q.jobs()] == ["r1"]  # nothing stored when refused
    # a queued job of the user's own is waiting -> direct start would jump it
    store.d["db:9"] = {"server": "g", "name": "waiting", "workdir": "/x", "command": "true", "log": "/x/w.log", "gpus": 0,
                       "status": "queued", "created": 9}
    try:
        asyncio.run(q.run_now(server, 0, add("r3", 0)))
        raise AssertionError("should refuse")
    except JobError as e:
        assert "插队" in str(e)


def test_settings_page_controls_agents(tmp_path, monkeypatch):
    monkeypatch.setenv("EXPDASH_DATA", str(tmp_path))
    import importlib

    import app.config
    import app.main
    from app.gateway import build_gateway

    importlib.reload(app.config)
    importlib.reload(app.main)
    web, agent = {"X-Expdash-Client": "web"}, {"X-Expdash-Client": "agent"}
    job = "server: b300\nname: d1\nworkdir: /data/alice/dial\ncommand: x\nnote: t\n"
    with TestClient(app.main.app) as c, TestClient(build_gateway(app.main.app)) as g:
        info = c.get("/api/platform", headers=web).json()
        assert info["agent_mode"] == "approve" and "实验平台（expdash）使用规则" in info["servers"]["b300"]["rules_md"]
        # only the web page can read or change any of it
        for method, path, body in (("GET", "/api/platform", None), ("PUT", "/api/platform/agent_mode", {"mode": "direct"}),
                                   ("PUT", "/api/platform/servers/b300/boundary", {"workdirs": ["/"], "launch": True}),
                                   ("PUT", "/api/platform/servers/b300/rules", {"markdown": "x"})):
            assert c.request(method, path, json=body, headers=agent).status_code == 403
            assert g.request(method, path, json=body).status_code in (404, 405)
        # agents can't start directly until the user allows it
        assert g.post("/api/jobs/run", json={"text": job, "dry_run": True}).status_code == 403
        assert "提交后等用户批准" in g.get("/api/rules", params={"server": "b300"}).json()["markdown"]
        assert c.put("/api/platform/agent_mode", json={"mode": "direct"}, headers=web).json()["agent_mode"] == "direct"
        r = g.post("/api/jobs/run", json={"text": job, "dry_run": True})
        assert r.status_code == 200 and "idle_now" in r.json()
        assert "`expdash-job run`" in g.get("/api/rules", params={"server": "b300"}).json()["markdown"]
        assert g.post("/api/jobs/file", json={"text": job}).json()["jobs"][0]["status"] == "queued"  # no approval in auto/direct
        # boundary: edits apply immediately and are validated
        assert c.put("/api/platform/servers/b300/boundary", json={"workdirs": ["/"], "launch": True}, headers=web).status_code == 400
        b = c.put("/api/platform/servers/b300/boundary", headers=web,
                  json={"workdirs": ["/data/alice/other"], "launch": True, "scope": ["只用 other"], "readonly": {"DIAL 复现": ["DIAL/"]}}).json()
        assert b["overridden"] and b["workdirs"] == ["/data/alice/other"] and "只用 other" in b["rules_md"]
        r = g.post("/api/jobs/file", json={"text": job.replace("d1", "d2"), "dry_run": True})
        assert r.status_code == 400 and "/data/alice/other" in r.json()["detail"]  # old workdir is now outside
        assert c.delete("/api/platform/servers/b300/boundary", headers=web).json()["workdirs"] == ["/data/alice/"]
        # hand-edited rules replace the generated ones (also through the gateway), and can be reset
        c.put("/api/platform/servers/b300/rules", json={"markdown": "# 我的规则"}, headers=web)
        assert g.get("/api/rules", params={"server": "b300"}).json()["markdown"] == "# 我的规则"
        assert c.put("/api/platform/servers/b300/rules", json={"markdown": "<!-- expdash:rules begin -->"}, headers=web).status_code == 400
        assert not c.put("/api/platform/servers/b300/rules", json={"markdown": None}, headers=web).json()["rules_custom"]
        # CLAUDE.md editing is limited to the configured memory files
        assert c.get("/api/platform/servers/b300/memory", params={"path": "/etc/passwd"}, headers=web).status_code == 403
        assert c.put("/api/platform/servers/b300/memory", json={"path": "~/.bashrc", "content": "x"}, headers=web).status_code == 403


def test_memory_file_scripts_roundtrip(tmp_path):
    from app.platform_settings import _read_script, _write_script, split_block
    from app.platform_rules import managed_block

    env = {"HOME": str(tmp_path), "PATH": os.environ["PATH"]}
    sh = lambda s: subprocess.run(["sh", "-s"], input=s, capture_output=True, text=True, env=env).stdout  # noqa: E731  (like poller.exec: script on stdin)
    assert "@@NONE" in sh(_read_script("~/p/CLAUDE.md"))
    big = "# 我的\n" + "x" * 150_000 + "\n" + managed_block("规则 v2")  # bigger than one argv string allows
    assert "@@WROTE" in sh(_write_script("~/p/CLAUDE.md", big))
    import base64

    out = sh(_read_script("~/p/CLAUDE.md"))
    got = base64.b64decode(out.split("@@FILE", 1)[1].strip()).decode()
    assert got == big and split_block(got) == "规则 v2"
