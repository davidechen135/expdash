"""expdash-job: put training jobs in expdash's queue from a terminal or an agent.

    expdash-job servers                    which servers accept jobs, their idle GPUs, workdirs and projects
    expdash-job check  FILE.job.yaml       validate a job file without queuing anything
    expdash-job submit FILE.job.yaml       queue the job(s) in the file
    expdash-job list   [--server NAME]     the queue and recently started jobs
    expdash-job show   ID                  one job (status, waiting reason, log, error)
    expdash-job cancel ID                  cancel a job that hasn't started (running jobs are never touched)

Talks to the running expdash backend (EXPDASH_URL, default http://127.0.0.1:8787). Jobs submitted this way wait for
approval on the 排队 page unless that's switched off there. Job file format: see skills/expdash-queue/SKILL.md.
"""
from __future__ import annotations

import argparse
import json
import os
import sys
import urllib.error
import urllib.parse
import urllib.request

import yaml

URL = os.environ.get("EXPDASH_URL", "http://127.0.0.1:8787").rstrip("/")
FIELDS = {"server", "name", "workdir", "command", "gpus", "log", "note"}
REQUIRED = ("server", "name", "workdir", "command")


class CliError(Exception):
    pass


def client() -> str:
    return "agent" if os.environ.get("CLAUDECODE") or os.environ.get("EXPDASH_CLIENT") == "agent" else "cli"


def req(method: str, path: str, body=None, **params):
    q = ("?" + urllib.parse.urlencode(params)) if params else ""
    r = urllib.request.Request(URL + path + q, method=method, data=None if body is None else json.dumps(body).encode(),
                               headers={"X-Expdash-Client": client(), "Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(r, timeout=60) as resp:
            return json.loads(resp.read())
    except urllib.error.HTTPError as e:
        try:
            d = json.loads(e.read()).get("detail")
        except ValueError:
            d = None
        if isinstance(d, list):
            d = "；".join(f"{'.'.join(map(str, x.get('loc', [])[1:]))}: {x.get('msg')}" for x in d)
        raise CliError(f"expdash 拒绝了（{e.code}）：{d or e.reason}")
    except urllib.error.URLError as e:
        raise CliError(f"连不上 expdash（{URL}）：{e.reason}。expdash 要先运行（./start.sh）")


def load_jobs(path: str) -> list[dict]:
    """A job file is one job (a mapping with the job fields) or {defaults: {...}, jobs: [{...}, ...]}."""
    try:
        doc = yaml.safe_load(open(path, encoding="utf-8"))
    except (OSError, yaml.YAMLError) as e:
        raise CliError(f"读不了 {path}：{e}")
    if not isinstance(doc, dict):
        raise CliError("任务文件应该是一个 YAML 映射")
    if "jobs" in doc:
        extra = set(doc) - {"defaults", "jobs"}
        if extra:
            raise CliError(f"有 jobs 列表时，顶层只能有 defaults 和 jobs，多了：{', '.join(sorted(extra))}")
        defaults = doc.get("defaults") or {}
        items = [{**defaults, **(j or {})} for j in doc["jobs"] or []]
    else:
        items = [doc]
    if not items:
        raise CliError("文件里没有任务")
    names = set()
    for i, j in enumerate(items, 1):
        where = f"第 {i} 个任务" if len(items) > 1 else "任务"
        unknown = set(j) - FIELDS
        if unknown:
            raise CliError(f"{where}有不认识的字段：{', '.join(sorted(unknown))}（可用：{', '.join(sorted(FIELDS))}）")
        missing = [k for k in REQUIRED if not j.get(k)]
        if missing:
            raise CliError(f"{where}缺少：{', '.join(missing)}")
        j["gpus"] = int(j.get("gpus", 0))
        j["name"] = str(j["name"])
        if j["name"] in names:
            raise CliError(f"任务名重复：{j['name']}")
        names.add(j["name"])
    return items


def fmt_job(j: dict) -> str:
    bits = [f"{j.get('id', '-'):>7}  {j['status']:<9} {j['server']:<8} {j['name']}",
            f"         {j['gpus']} 张卡 · {j['workdir']}", f"         日志：{j.get('log_abs') or j['log']}"]
    if j.get("waiting"):
        bits.append(f"         等待：{j['waiting']}")
    if j["status"] == "pending":
        bits.append("         等待用户在 expdash「排队」页批准")
    if j.get("run"):
        bits.append(f"         任务状态：{j['run']['status']}")
    if j.get("error"):
        bits.append(f"         错误：{j['error']}")
    return "\n".join(bits)


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(prog="expdash-job", description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)
    sub.add_parser("servers")
    for name in ("check", "submit"):
        sub.add_parser(name).add_argument("file")
    lp = sub.add_parser("list")
    lp.add_argument("--server")
    lp.add_argument("--json", action="store_true")
    for name in ("show", "cancel"):
        sub.add_parser(name).add_argument("id")
    a = ap.parse_args(argv)
    try:
        if a.cmd == "servers":
            info = req("GET", "/api/jobs")
            if not info["servers"]:
                print("没有服务器开启排队启动（config.yaml 里加 launch: true）")
            for name, s in info["servers"].items():
                state = "离线" if not s["online"] else f"{len(s['gpus'])} 张卡，可用（持续空闲 ≥{info['idle_seconds']}s）：{s['idle'] or '无'}"
                print(f"{name}  {s['label']}  {'【队列已暂停】' if s['paused'] else ''}\n  GPU：{state}\n  workdirs：{', '.join(s['workdirs'])}")
                for p in s["projects"]:
                    print(f"  项目：{p['name']}  {p['root']}")
                queued = [j for j in info["jobs"] if j["server"] == name and j["status"] in ("pending", "queued")]
                print(f"  排队中：{len(queued)} 个")
            print("Agent/命令行提交：" + ("直接排队" if info["agent_auto"] else "需要用户在页面上批准"))
        elif a.cmd in ("check", "submit"):
            jobs = load_jobs(a.file)
            checked = [req("POST", "/api/jobs", j, dry_run="true") for j in jobs]  # all-or-nothing: validate every job first
            if a.cmd == "check":
                for c in checked:
                    print(f"OK  {c['server']} {c['name']}：{c['gpus']} 张卡，目录 {c['workdir']}，日志 {c['log']}"
                          + ("（提交后需要用户批准）" if c["would_need_approval"] else ""))
                return 0
            for j in jobs:
                print(fmt_job(req("POST", "/api/jobs", j)))
        elif a.cmd == "list":
            info = req("GET", "/api/jobs")
            jobs = [j for j in info["jobs"] if not a.server or j["server"] == a.server]
            if a.json:
                print(json.dumps(jobs, ensure_ascii=False, indent=1))
            else:
                print("\n".join(fmt_job(j) for j in jobs) or "队列是空的")
        elif a.cmd == "show":
            j = next((x for x in req("GET", "/api/jobs")["jobs"] if x["id"] == a.id), None)
            if j is None:
                raise CliError(f"没有任务 {a.id}")
            print(fmt_job(j))
            print("命令：\n" + "\n".join("  " + ln for ln in j["command"].splitlines()))
            if j.get("output_tail"):
                print("输出：\n" + j["output_tail"])
        elif a.cmd == "cancel":
            print(fmt_job(req("POST", f"/api/jobs/{urllib.parse.quote(a.id)}/cancel")))
    except CliError as e:
        print(f"错误：{e}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
