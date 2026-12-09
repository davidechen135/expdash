from __future__ import annotations

import os
from dataclasses import dataclass, field
from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parents[2]
DEFAULT_CONFIG = ROOT / "config.yaml"
DEMO_DIR = ROOT / "examples" / "demo"  # demo mode (EXPDASH_MOCK=1): config, references and views of the fake lab


def is_mock() -> bool:
    return os.environ.get("EXPDASH_MOCK", "") not in ("", "0", "false")


def config_file(name: str) -> Path:
    """config.yaml / references.yaml / views.yaml: the demo copies in demo mode, else the ones in the repo root."""
    return (DEMO_DIR if is_mock() else ROOT) / name
DATA_DIR = Path(os.environ.get("EXPDASH_DATA", Path.home() / ".cache" / "expdash"))


@dataclass
class MineRule:
    user: str | None = None
    path_contains: list[str] = field(default_factory=list)

    def matches(self, user: str | None, cmd: str = "", cwd: str = "") -> bool:
        if not self.user or user != self.user:
            return False
        if not self.path_contains:
            return True
        return any(p in cmd or p in cwd for p in self.path_contains)


@dataclass
class Project:
    name: str
    root: str                                   # absolute or ~/...
    log_dirs: list[str] = field(default_factory=lambda: ["logs"])
    result_dirs: list[str] = field(default_factory=list)
    depth: int = 3                              # how deep to search under each log dir
    patterns: list[str] = field(default_factory=lambda: ["*.log", "*.out"])
    checkpoint_dirs: list[str] = field(default_factory=list)
    media: list[str] = field(default_factory=lambda: ["{dir}/videos"])
    disk_usage: bool = True
    doc_id: str | None = None                   # added from the web page (stored in SQLite), not config.yaml


@dataclass
class ServerConfig:
    name: str
    label: str
    role: str = ""
    ssh_hosts: list[str] = field(default_factory=list)
    local: bool = False
    enabled: bool = True
    disks: list[str] = field(default_factory=lambda: ["/"])
    workdirs: list[str] = field(default_factory=list)
    mine: MineRule = field(default_factory=MineRule)
    projects: list[Project] = field(default_factory=list)
    agent: dict | None = None  # {socket_dir, skill_dirs}: let AI agents on this server queue jobs (see tunnels.py)
    disk_warn_pct: float | None = 90  # per-server override of the global threshold; None (config: false) = no disk warnings
    launch: bool = False  # allow expdash's job queue to start jobs here (the only thing it ever writes to a server)


@dataclass
class AppConfig:
    servers: list[ServerConfig]
    poll_interval_sec: float = 10
    history_retention_days: int = 7
    disk_warn_pct: float = 90
    ignore_gpu_procs: list[str] = field(default_factory=list)
    runs_interval_sec: float = 30
    du_interval_min: float = 30
    stall_minutes: float = 30
    companion_prefixes: list[str] = field(default_factory=list)
    path: str = ""

    def server(self, name: str) -> ServerConfig | None:
        return next((s for s in self.servers if s.name == name), None)


def load_config(path: str | os.PathLike | None = None) -> AppConfig:
    p = Path(path or os.environ.get("EXPDASH_CONFIG") or config_file("config.yaml"))
    if not p.exists():
        raise SystemExit(f"找不到配置文件 {p}。先运行 cp config.example.yaml config.yaml 再按注释修改，"
                         "或者用 ./start.sh --mock 看演示数据。")
    raw = yaml.safe_load(p.read_text()) or {}
    global_warn = float(raw.get("disk_warn_pct", 90))
    servers = []
    for s in raw.get("servers", []):
        w = s.get("disk_warn_pct", global_warn)
        mine = s.get("mine") or {}
        servers.append(
            ServerConfig(
                name=s["name"],
                label=s.get("label", s["name"]),
                role=s.get("role", ""),
                ssh_hosts=list(s.get("ssh_hosts") or []),
                local=bool(s.get("local", False)),
                enabled=bool(s.get("enabled", True)),
                disks=list(s.get("disks") or ["/"]),
                workdirs=list(s.get("workdirs") or []),
                agent=dict(s["agent"]) if isinstance(s.get("agent"), dict) else None,
                disk_warn_pct=None if w is False or w is None else float(w),
                launch=bool(s.get("launch", False)) and not s.get("enabled", True) is False,
                mine=MineRule(user=mine.get("user"), path_contains=list(mine.get("path_contains") or [])),
                projects=[
                    Project(
                        name=pr["name"],
                        root=pr["root"],
                        log_dirs=list(pr.get("log_dirs") or ["logs"]),
                        result_dirs=list(pr.get("result_dirs") or []),
                        depth=int(pr.get("depth", 3)),
                        patterns=list(pr.get("patterns") or ["*.log", "*.out"]),
                        checkpoint_dirs=list(pr.get("checkpoint_dirs") or []),
                        media=list(pr.get("media") or ["{dir}/videos"]),
                        disk_usage=bool(pr.get("disk_usage", True)),
                    )
                    for pr in (s.get("projects") or [])
                ],
            )
        )
    names = [s.name for s in servers]
    if len(names) != len(set(names)):
        raise ValueError(f"duplicate server names in {p}")
    return AppConfig(
        servers=servers,
        poll_interval_sec=float(raw.get("poll_interval_sec", 10)),
        history_retention_days=int(raw.get("history_retention_days", 7)),
        disk_warn_pct=global_warn,
        ignore_gpu_procs=list(raw.get("ignore_gpu_procs") or []),
        runs_interval_sec=float(raw.get("runs_interval_sec", 30)),
        du_interval_min=float(raw.get("du_interval_min", 30)),
        stall_minutes=float(raw.get("stall_minutes", 30)),
        companion_prefixes=list(raw.get("companion_prefixes") or []),
        path=str(p),
    )
