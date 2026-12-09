"""The job file format (*.job.yaml) shared by the web API, the CLI and agents.

One job: a mapping with the job fields. Several: {defaults: {...}, jobs: [{...}, ...]} (queued in file order).
Required: server, name, workdir, command. Optional: gpus (default 0), log, note. Anything else is an error.
"""
from __future__ import annotations

import yaml

FIELDS = {"server", "name", "workdir", "command", "gpus", "log", "note"}
REQUIRED = ("server", "name", "workdir", "command")
MAX_JOBS = 100


class JobFileError(ValueError):
    pass


def parse_job_text(text: str) -> list[dict]:
    try:
        doc = yaml.safe_load(text)
    except yaml.YAMLError as e:
        raise JobFileError(f"YAML 格式错误：{e}")
    if not isinstance(doc, dict):
        raise JobFileError("任务文件应该是一个 YAML 映射")
    if "jobs" in doc:
        extra = set(doc) - {"defaults", "jobs"}
        if extra:
            raise JobFileError(f"有 jobs 列表时，顶层只能有 defaults 和 jobs，多了：{', '.join(sorted(map(str, extra)))}")
        defaults = doc.get("defaults") or {}
        if not isinstance(defaults, dict) or not isinstance(doc["jobs"] or [], list):
            raise JobFileError("defaults 应该是映射，jobs 应该是列表")
        items = [{**defaults, **(j or {})} if isinstance(j or {}, dict) else None for j in doc["jobs"] or []]
        if None in items:
            raise JobFileError("jobs 里每一项都应该是映射")
    else:
        items = [doc]
    if not items:
        raise JobFileError("文件里没有任务")
    if len(items) > MAX_JOBS:
        raise JobFileError(f"一个文件最多 {MAX_JOBS} 个任务")
    names = set()
    out = []
    for i, j in enumerate(items, 1):
        where = f"第 {i} 个任务" if len(items) > 1 else "任务"
        unknown = set(map(str, j)) - FIELDS
        if unknown:
            raise JobFileError(f"{where}有不认识的字段：{', '.join(sorted(unknown))}（可用：{', '.join(sorted(FIELDS))}）")
        missing = [k for k in REQUIRED if not j.get(k)]
        if missing:
            raise JobFileError(f"{where}缺少：{', '.join(missing)}")
        try:
            gpus = int(j.get("gpus") or 0)
        except (TypeError, ValueError):
            raise JobFileError(f"{where}的 gpus 应该是整数")
        job = {k: str(j[k]) for k in ("server", "name", "workdir", "command")}
        job["gpus"] = gpus
        for k in ("log", "note"):
            if j.get(k) is not None:
                job[k] = str(j[k])
        if job["name"] in names:
            raise JobFileError(f"任务名重复：{job['name']}")
        names.add(job["name"])
        out.append(job)
    return out
