"""Run the probe script locally or over the system `ssh` client.

Using the system client (instead of a Python SSH library) means everything in
~/.ssh/config — IdentityFile, ProxyJump, agents — works unchanged. A
ControlMaster socket keeps one connection per host open between polls.
"""
from __future__ import annotations

import asyncio
import time

from .config import DATA_DIR, ServerConfig


class ProbeError(Exception):
    pass


def _ssh_cmd(host: str) -> list[str]:
    cm_dir = DATA_DIR / "ssh"
    cm_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
    return [
        "ssh",
        "-T",
        "-o", "BatchMode=yes",            # never prompt for passwords
        "-o", "ConnectTimeout=8",
        "-o", "ServerAliveInterval=15",
        "-o", "ControlMaster=auto",
        "-o", f"ControlPath={cm_dir}/%C",
        "-o", "ControlPersist=10m",
        host,
        "sh", "-s",
    ]


async def _run(argv: list[str], script: str, timeout: float, raw: bool = False) -> str | bytes:
    proc = await asyncio.create_subprocess_exec(
        *argv,
        stdin=asyncio.subprocess.PIPE,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    try:
        out, err = await asyncio.wait_for(proc.communicate(script.encode()), timeout)
    except asyncio.TimeoutError:
        proc.kill()
        await proc.wait()
        raise ProbeError(f"超时（{timeout:.0f}s）")
    if proc.returncode == 255:  # ssh's own failure code
        msg = err.decode(errors="replace").strip().splitlines()
        raise ProbeError(msg[-1] if msg else "ssh 连接失败")
    return out if raw else out.decode(errors="replace")


async def run_probe(server: ServerConfig, script: str, timeout: float = 25, raw: bool = False) -> tuple:
    """Returns (output, via, latency_ms). Tries each ssh host alias in order."""
    if server.local:
        t0 = time.monotonic()
        out = await _run(["sh", "-s"], script, timeout, raw)
        return out, "local", (time.monotonic() - t0) * 1000
    errors = []
    for host in server.ssh_hosts:
        t0 = time.monotonic()
        try:
            out = await _run(_ssh_cmd(host), script, timeout, raw)
            return out, host, (time.monotonic() - t0) * 1000
        except ProbeError as e:
            errors.append(f"{host}: {e}")
    raise ProbeError("; ".join(errors) or "未配置 ssh_hosts")
