"""Background polling: one asyncio task per enabled server."""
from __future__ import annotations

import asyncio
import logging
import time

from .config import AppConfig, ServerConfig
from .probe import build_probe, parse_probe, summarize
from .runner import ProbeError, run_probe
from .artifacts import build_ckpt_script, build_du_script, parse_ckpt_scan, parse_du
from .runs import RunTracker, build_scan_script, build_tail_script, parse_scan, parse_tails
from .store import Store

log = logging.getLogger("expdash.poller")


def _short(cmd: str, n: int = 80) -> str:
    return cmd if len(cmd) <= n else cmd[: n - 1] + "…"


class Poller:
    def __init__(self, cfg: AppConfig, store: Store, mock: bool = False):
        self.cfg = cfg
        self.store = store
        self.mock = mock
        from .cache import Caches

        self.m3 = Caches()
        self.state: dict[str, dict] = {}
        self._wake: dict[str, asyncio.Event] = {}
        self._tasks: list[asyncio.Task] = []
        for s in cfg.servers:
            self.state[s.name] = self._base(s)
        self.trackers: dict[str, RunTracker] = {
            s.name: RunTracker(s, cfg.stall_minutes, cfg.companion_prefixes)
            for s in cfg.servers
            if s.enabled and s.projects
        }
        self._runs_wake: dict[str, asyncio.Event] = {}

    def _base(self, s: ServerConfig) -> dict:
        return {
            "name": s.name,
            "label": s.label,
            "role": s.role,
            "enabled": s.enabled,
            "local": s.local,
            "ssh_hosts": s.ssh_hosts,
            "status": "unknown" if s.enabled else "disabled",
            "via": None,
            "latency_ms": None,
            "last_ok": None,
            "last_try": None,
            "error": None,
            "stale": False,
            "disk_warn_pct": s.disk_warn_pct,  # None = no disk warnings for this server
            "data": None,
        }

    # -- lifecycle -------------------------------------------------------
    def start(self) -> None:
        for s in self.cfg.servers:
            if s.enabled:
                self._wake[s.name] = asyncio.Event()
                self._tasks.append(asyncio.create_task(self._loop(s), name=f"poll-{s.name}"))
            if s.name in self.trackers:
                self._runs_wake[s.name] = asyncio.Event()
                self._tasks.append(asyncio.create_task(self._runs_loop(s), name=f"runs-{s.name}"))
                if any(p.disk_usage for p in s.projects):
                    self._tasks.append(asyncio.create_task(self._du_loop(s), name=f"du-{s.name}"))
        self._tasks.append(asyncio.create_task(self._prune_loop(), name="prune"))

    async def stop(self) -> None:
        for t in self._tasks:
            t.cancel()
        await asyncio.gather(*self._tasks, return_exceptions=True)

    def refresh(self, name: str) -> bool:
        ev = self._wake.get(name)
        if ev:
            ev.set()
        return ev is not None

    def add_project(self, s: ServerConfig, project) -> None:
        """A project added from the web page: start scanning it without a restart."""
        s.projects.append(project)
        if s.name not in self.trackers:
            self.trackers[s.name] = RunTracker(s, self.cfg.stall_minutes, self.cfg.companion_prefixes)
            self._runs_wake[s.name] = asyncio.Event()
            self._tasks.append(asyncio.create_task(self._runs_loop(s), name=f"runs-{s.name}"))
        self.refresh_runs(s.name)

    def remove_project(self, s: ServerConfig, doc_id: str) -> None:
        s.projects[:] = [p for p in s.projects if p.doc_id != doc_id]
        # project indices shift: start the tracker afresh (finished runs come back from SQLite)
        self.trackers[s.name] = RunTracker(s, self.cfg.stall_minutes, self.cfg.companion_prefixes)
        self.refresh_runs(s.name)

    def refresh_runs(self, name: str | None = None) -> None:
        for n, ev in self._runs_wake.items():
            if name is None or n == name:
                ev.set()

    # -- run discovery ---------------------------------------------------
    async def _runs_loop(self, s: ServerConfig) -> None:
        while True:
            try:
                await self.scan_runs(s)
            except Exception:
                log.exception("run scan %s failed", s.name)
            ev = self._runs_wake[s.name]
            try:
                await asyncio.wait_for(ev.wait(), self.cfg.runs_interval_sec)
            except asyncio.TimeoutError:
                pass
            ev.clear()

    async def scan_runs(self, s: ServerConfig) -> None:
        tr = self.trackers[s.name]
        try:
            if self.mock:
                from .mock import mock_scan

                scan, tails = mock_scan(s)
            else:
                out, _, _ = await run_probe(s, build_scan_script(s.projects), timeout=60)
                scan = parse_scan(out)
                want = tr.needs_tail(scan)
                tails: dict[str, str] = {}
                for i in range(0, len(want), 100):
                    chunk = want[i : i + 100]
                    out2, _, _ = await run_probe(s, build_tail_script(chunk), timeout=60)
                    tails.update(parse_tails(out2, chunk))
        except (ProbeError, ValueError) as e:
            tr.error = str(e)
            return
        persisted = self.store.load_runs(s.name) if tr.last_scan is None else {}
        changed, events = tr.update(scan, tails, persisted)
        self.store.save_runs(changed)
        for level, kind, msg in events:
            self.store.add_event(s.name, level, kind, msg)
        await self.scan_checkpoints(s)
        try:
            from .index import index_results

            await index_results(self, s)
        except Exception as e:  # indexing must never stop run scanning
            log.warning("result index %s: %s", s.name, e)

    async def exec(self, s: ServerConfig, script: str, timeout: float = 60, raw: bool = False):
        """Run a read-only script on a server (or answer it from demo data)."""
        if self.mock:
            from .mock import mock_exec

            return mock_exec(script, raw)
        out, _, _ = await run_probe(s, script, timeout=timeout, raw=raw)
        return out

    async def scan_checkpoints(self, s: ServerConfig) -> None:
        tr = self.trackers[s.name]
        if not any(p.checkpoint_dirs for p in s.projects):
            return
        try:
            if self.mock:
                from .mock import mock_models

                models = mock_models(s)
            else:
                out, _, _ = await run_probe(s, build_ckpt_script(s.projects), timeout=60)
                models = parse_ckpt_scan(out, tr.roots, s.projects)
        except (ProbeError, ValueError) as e:
            log.warning("checkpoint scan %s: %s", s.name, e)
            return
        if tr.models_scanned:  # no events for what already existed at start-up
            known = {m["path"] for m in tr.models}
            had_results = {e["path"] for m in tr.models for e in m["evals"] if e.get("results")}
            for m in models:
                if m["path"] not in known:
                    self.store.add_event(s.name, "info", "model_new", f"新的模型目录 · {m['name']}")
                for e in m["evals"]:
                    if e.get("results") and e["path"] not in had_results:
                        self.store.add_event(s.name, "info", "eval_done", f"评测结果已生成 · {m['name']}/{e['name']}")
        tr.models_scanned = True
        tr.set_models(models)

    async def _du_loop(self, s: ServerConfig) -> None:
        await asyncio.sleep(5)  # let the first status/run scans go first
        while True:
            tr = self.trackers[s.name]
            if tr.roots:
                try:
                    if self.mock:
                        from .mock import mock_du

                        tr.du = mock_du(s)
                    else:
                        out, _, _ = await run_probe(s, build_du_script(s.projects), timeout=700)
                        tr.du = parse_du(out, tr.roots)
                    tr.du_at = time.time()
                except (ProbeError, ValueError) as e:
                    log.warning("du %s: %s", s.name, e)
                await asyncio.sleep(self.cfg.du_interval_min * 60)
            else:
                await asyncio.sleep(10)

    # -- polling ---------------------------------------------------------
    async def _loop(self, s: ServerConfig) -> None:
        script = build_probe(s.disks)
        while True:
            try:
                await self.poll_once(s, script)
            except Exception:  # never let one bad parse kill the loop
                log.exception("poll %s failed", s.name)
            ev = self._wake[s.name]
            try:
                await asyncio.wait_for(ev.wait(), self.cfg.poll_interval_sec)
            except asyncio.TimeoutError:
                pass
            ev.clear()

    async def poll_once(self, s: ServerConfig, script: str | None = None) -> None:
        st = self.state[s.name]
        st["last_try"] = time.time()
        prev_status = st["status"]
        try:
            if self.mock:
                from .mock import mock_snapshot

                data, via, latency = mock_snapshot(s), "mock", 12.0
            else:
                out, via, latency = await run_probe(s, script or build_probe(s.disks))
                data = parse_probe(out, s.mine, s.disks, self.cfg.ignore_gpu_procs)
        except (ProbeError, ValueError) as e:
            st.update(status="offline", error=str(e), stale=st["data"] is not None)
            if prev_status != "offline":
                self.store.add_event(s.name, "error", "offline", f"无法连接：{e}")
            return

        data["summary"] = summarize(data)
        prev = st["data"]
        st.update(status="online", via=via, latency_ms=round(latency), last_ok=time.time(), error=None, stale=False, data=data)
        if prev_status == "offline":
            self.store.add_event(s.name, "info", "online", f"已恢复连接（经 {via}）")
        if prev_status == "unknown":
            self.store.add_event(s.name, "info", "online", f"已连接（经 {via}）")
        self._diff_events(s, prev, data)
        self.store.add_sample(s.name, data)

    def _diff_events(self, s: ServerConfig, prev: dict | None, cur: dict) -> None:
        warn = s.disk_warn_pct
        prev_disks = {d["path"]: d.get("pct") for d in (prev or {}).get("disks", [])}
        for d in cur["disks"]:
            pct = d.get("pct")
            if pct is None or warn is None:
                continue
            before = prev_disks.get(d["path"])
            if pct >= warn and (before is None or before < warn):
                self.store.add_event(s.name, "warn", "disk", f"磁盘 {d['path']} 使用率 {pct:.0f}%（阈值 {warn:.0f}%）")
            elif before is not None and before >= warn and pct < warn:
                self.store.add_event(s.name, "info", "disk", f"磁盘 {d['path']} 已降到 {pct:.0f}%")

        if prev is None:
            return
        old = {p["pid"]: p for p in prev["gpu_procs"] if p["mine"]}
        new = {p["pid"]: p for p in cur["gpu_procs"] if p["mine"]}
        for pid in new.keys() - old.keys():
            p = new[pid]
            self.store.add_event(s.name, "info", "proc_start", f"我的 GPU 进程启动 · GPU {p['gpu_index']} · {_short(p['cmd'])}")
        for pid in old.keys() - new.keys():
            p = old[pid]
            self.store.add_event(s.name, "warn", "proc_end", f"我的 GPU 进程结束 · GPU {p['gpu_index']} · {_short(p['cmd'])}")

    async def _prune_loop(self) -> None:
        while True:
            self.store.prune(self.cfg.history_retention_days)
            await asyncio.sleep(3600)
