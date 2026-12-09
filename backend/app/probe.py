"""Read-only probe: one fixed shell script per poll, parsed into a snapshot dict.

The script only reads /proc, df, ps and nvidia-smi. Nothing in it comes from
user input except the disk paths in config.yaml, which are shell-quoted.
"""
from __future__ import annotations

import shlex

from .config import MineRule

PROBE_TEMPLATE = r"""
export LC_ALL=C
echo '@@HOST'; hostname; uname -m
echo '@@UPTIME'; cat /proc/uptime
echo '@@LOAD'; cat /proc/loadavg; nproc
echo '@@CPU'; head -1 /proc/stat; sleep 0.5; head -1 /proc/stat
echo '@@MEM'; grep -E '^(MemTotal|MemAvailable|SwapTotal|SwapFree):' /proc/meminfo
echo '@@DF'
for d in __DISKS__; do printf '%s\t%s\n' "$d" "$(df -P -k "$d" 2>/dev/null | tail -n 1)"; done
echo '@@GPU'
command -v nvidia-smi >/dev/null 2>&1 && nvidia-smi --query-gpu=index,uuid,name,utilization.gpu,memory.used,memory.total,temperature.gpu,power.draw,power.limit --format=csv,noheader,nounits 2>/dev/null
echo '@@GPUAPPS'
pids=''
if command -v nvidia-smi >/dev/null 2>&1; then
  nvidia-smi --query-compute-apps=gpu_uuid,pid,used_memory --format=csv,noheader,nounits 2>/dev/null
  pids=$(nvidia-smi --query-compute-apps=pid --format=csv,noheader 2>/dev/null | tr -d ' ' | sort -u | paste -sd, -)
fi
echo '@@PS'
[ -n "$pids" ] && ps -o pid=,user=,etimes=,args= -p "$pids" 2>/dev/null | cut -c1-500
echo '@@CWD'
for p in $(echo "$pids" | tr ',' ' '); do printf '%s %s\n' "$p" "$(readlink /proc/$p/cwd 2>/dev/null)"; done
echo '@@TOP'
ps -eo pid=,ppid=,user=,pcpu=,rss=,etimes=,args= --sort=-pcpu 2>/dev/null \
  | awk -v me=$$ '$1!=me && $2!=me && $7 !~ /^\[/' | head -n 15 | cut -c1-500
echo '@@POWER'
command -v nvpmodel >/dev/null 2>&1 && nvpmodel -q 2>/dev/null | head -1
echo '@@END'
"""


def _quote_path(p: str) -> str:
    if p == "~":
        return '"$HOME"'
    if p.startswith("~/"):
        return '"$HOME"/' + shlex.quote(p[2:])
    return shlex.quote(p)


def build_probe(disks: list[str]) -> str:
    return PROBE_TEMPLATE.replace("__DISKS__", " ".join(_quote_path(d) for d in disks) or "/")


def _sections(text: str) -> dict[str, list[str]]:
    out: dict[str, list[str]] = {}
    cur = None
    for line in text.splitlines():
        if line.startswith("@@"):
            cur = line[2:].strip()
            out[cur] = []
        elif cur is not None and line.strip():
            out[cur].append(line.rstrip())
    return out


def _num(v: str) -> float | None:
    v = v.strip()
    if not v or v.startswith("[") or v.upper() in ("N/A", "NA"):
        return None
    try:
        return float(v)
    except ValueError:
        return None


def _cpu_pct(lines: list[str]) -> float | None:
    if len(lines) < 2:
        return None
    a = [int(x) for x in lines[0].split()[1:]]
    b = [int(x) for x in lines[1].split()[1:]]
    da = [y - x for x, y in zip(a, b)]
    total = sum(da)
    if total <= 0:
        return None
    idle = da[3] + (da[4] if len(da) > 4 else 0)
    return round(100.0 * (total - idle) / total, 1)


def parse_probe(text: str, mine: MineRule, disks: list[str], ignore: list[str] | None = None) -> dict:
    s = _sections(text)
    if "END" not in s:
        raise ValueError("probe output truncated")

    host_lines = s.get("HOST", [])
    load_lines = s.get("LOAD", [])
    load = [float(x) for x in load_lines[0].split()[:3]] if load_lines else None
    nproc = int(load_lines[1]) if len(load_lines) > 1 else None

    mem = {}
    for line in s.get("MEM", []):
        k, v = line.split(":", 1)
        mem[k] = int(v.split()[0]) * 1024
    mem_total = mem.get("MemTotal")
    mem_used = mem_total - mem.get("MemAvailable", 0) if mem_total else None

    seen, disks_out = set(), []
    for line in s.get("DF", []):
        path, _, row = line.partition("\t")
        parts = row.split()
        if len(parts) < 6 or not parts[1].isdigit():
            disks_out.append({"path": path, "error": "not found"})
            continue
        total, used, avail = int(parts[1]) * 1024, int(parts[2]) * 1024, int(parts[3]) * 1024
        mount = parts[5]
        if mount in seen:  # two configured paths on the same filesystem
            continue
        seen.add(mount)
        disks_out.append(
            {
                "path": path,
                "fs": parts[0],
                "mount": mount,
                "total": total,
                "used": used,
                "avail": avail,
                "pct": round(100.0 * used / (used + avail), 1) if used + avail else None,
            }
        )

    gpus = []
    uuid_to_index = {}
    for line in s.get("GPU", []):
        p = [x.strip() for x in line.split(",")]
        if len(p) < 9:
            continue
        idx = int(p[0])
        uuid_to_index[p[1]] = idx
        gpus.append(
            {
                "index": idx,
                "uuid": p[1],
                "name": p[2],
                "util": _num(p[3]),
                "mem_used": _num(p[4]),
                "mem_total": _num(p[5]),
                "temp": _num(p[6]),
                "power": _num(p[7]),
                "power_limit": _num(p[8]),
                "procs": [],
            }
        )

    ps_info = {}
    for line in s.get("PS", []):
        parts = line.split(None, 3)
        if len(parts) >= 3:
            ps_info[parts[0]] = {
                "user": parts[1],
                "etime": int(parts[2]) if parts[2].isdigit() else None,
                "cmd": parts[3] if len(parts) > 3 else "",
            }
    cwds = {}
    for line in s.get("CWD", []):
        parts = line.split(" ", 1)
        cwds[parts[0]] = parts[1] if len(parts) > 1 else ""

    gpu_procs = []
    for line in s.get("GPUAPPS", []):
        p = [x.strip() for x in line.split(",")]
        if len(p) < 3:
            continue
        uuid, pid, mem_mb = p[0], p[1], _num(p[2])
        info = ps_info.get(pid, {})
        cwd = cwds.get(pid, "")
        if ignore and any(pat in info.get("cmd", "") for pat in ignore):
            continue
        proc = {
            "pid": int(pid) if pid.isdigit() else pid,
            "gpu_index": uuid_to_index.get(uuid),
            "mem_mb": mem_mb,
            "user": info.get("user"),
            "etime": info.get("etime"),
            "cmd": info.get("cmd", ""),
            "cwd": cwd,
            "mine": mine.matches(info.get("user"), info.get("cmd", ""), cwd),
        }
        gpu_procs.append(proc)
        for g in gpus:
            if g["uuid"] == uuid:
                g["procs"].append(proc["pid"])

    top = []
    for line in s.get("TOP", []):
        parts = line.split(None, 6)
        if len(parts) < 6:
            continue
        cmd = parts[6] if len(parts) > 6 else ""
        top.append(
            {
                "pid": int(parts[0]),
                "user": parts[2],
                "cpu": _num(parts[3]),  # ps %CPU = average over the process lifetime
                "rss": int(parts[4]) * 1024 if parts[4].isdigit() else None,
                "etime": int(parts[5]) if parts[5].isdigit() else None,
                "cmd": cmd,
                "mine": mine.matches(parts[2], cmd),
            }
        )

    power_lines = s.get("POWER", [])
    power_mode = None
    if power_lines and ":" in power_lines[0]:
        power_mode = power_lines[0].split(":", 1)[1].strip()

    uptime = s.get("UPTIME", [])
    return {
        "host": {
            "hostname": host_lines[0] if host_lines else None,
            "arch": host_lines[1] if len(host_lines) > 1 else None,
            "uptime_sec": float(uptime[0].split()[0]) if uptime else None,
            "nproc": nproc,
            "load": load,
            "cpu_pct": _cpu_pct(s.get("CPU", [])),
            "mem_total": mem_total,
            "mem_used": mem_used,
            "swap_total": mem.get("SwapTotal"),
            "swap_used": (mem.get("SwapTotal", 0) - mem.get("SwapFree", 0)) if "SwapTotal" in mem else None,
            "power_mode": power_mode,
        },
        "disks": disks_out,
        "gpus": gpus,
        "gpu_procs": gpu_procs,
        "top_procs": top,
    }


def summarize(snap: dict) -> dict:
    gpus = snap.get("gpus", [])
    procs = snap.get("gpu_procs", [])
    mine_gpus = {p["gpu_index"] for p in procs if p["mine"]}
    other_gpus = {p["gpu_index"] for p in procs if not p["mine"]}

    def is_free(g):
        # Idle and (almost) no memory held. Ignores tiny display/desktop processes.
        util = g["util"] or 0
        mem = g["mem_used"]
        return util < 5 and (mem is None or mem < 2048)

    utils = [g["util"] for g in gpus if g["util"] is not None]
    mem_used = [g["mem_used"] for g in gpus if g["mem_used"] is not None]
    mem_total = [g["mem_total"] for g in gpus if g["mem_total"] is not None]
    return {
        "gpu_count": len(gpus),
        "gpu_free": sum(1 for g in gpus if is_free(g)),
        "gpu_mine": len(mine_gpus - {None}),
        "gpu_others": len(other_gpus - mine_gpus - {None}),
        "gpu_util_avg": round(sum(utils) / len(utils), 1) if utils else None,
        "gpu_mem_used": sum(mem_used) if mem_used else None,
        "gpu_mem_total": sum(mem_total) if mem_total else None,
        "procs_mine": sum(1 for p in procs if p["mine"]),
        "procs_others": sum(1 for p in procs if not p["mine"]),
    }
