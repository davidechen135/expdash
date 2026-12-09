"""Run discovery: find log files under configured project roots, tell which are
still being written by a live process, and classify the rest from their tails.

Everything here is read-only. File paths come from config.yaml (shell-quoted);
log paths requested by the browser are only accepted if discovery found them.
"""
from __future__ import annotations

import re
import shlex
import time
from dataclasses import dataclass, field

from .config import Project, ServerConfig


def _q(p: str) -> str:
    if p == "~":
        return '"$HOME"'
    if p.startswith("~/"):
        return '"$HOME"/' + shlex.quote(p[2:])
    return shlex.quote(p)


# --------------------------------------------------------------------------- scan
MAX_RESULT_KB = 4096
RESULT_NAMES = " -o ".join(f"-iname '*.{e}'" for e in ("json", "jsonl", "yaml", "yml", "csv", "tsv", "md", "txt"))
JUNK_NAMES = " -o ".join(f"-name {shlex.quote(n)}" for n in (
    "requirements*.txt", "*tokenizer*", "vocab*", "merges.txt", "special_tokens_map.json", "added_tokens.json",
    "*.index.json", "trainer_state.json", "package*.json", "tsconfig*.json", "CMakeLists.txt", "LICENSE*"))
PRUNE = "\\( -name .git -o -name node_modules -o -name __pycache__ -o -name site-packages -o -name '.venv' -o -name venv \\) -prune -o"


def build_scan_script(projects: list[Project]) -> str:
    lines = ["export LC_ALL=C", "fdroots=''", "NL='\n'"]
    for i, pr in enumerate(projects):
        names = " -o ".join(f"-name {shlex.quote(pat)}" for pat in pr.patterns) or "-name '*.log'"
        lines.append(f"if R=$(cd {_q(pr.root)} 2>/dev/null && pwd -P); then")
        lines.append(f"  printf '@@ROOT\\t{i}\\t%s\\n' \"$R\"")
        lines.append('  fdroots="$fdroots$R$NL"')
        for d in pr.log_dirs:
            lines.append(
                f'  [ -d "$R"/{shlex.quote(d)} ] && find "$R"/{shlex.quote(d)} -maxdepth {int(pr.depth)} -type f \\( {names} \\) '
                f"-printf 'F\\t{i}\\t%s\\t%T@\\t%p\\n' 2>/dev/null | head -n 2000"
            )
        for d in pr.result_dirs:
            lines.append(
                f'  [ -d "$R"/{shlex.quote(d)} ] && find "$R"/{shlex.quote(d)} -maxdepth 3 {PRUNE} -type f -size -{MAX_RESULT_KB}k '
                f"-printf 'R\\t{i}\\t%s\\t%T@\\t%p\\n' 2>/dev/null | head -n 2000"
            )
        # result-like files next to the logs (metrics.json, eval.csv, summary.md, wandb-summary.json …)
        for d in [x for x in pr.log_dirs if x not in pr.checkpoint_dirs]:
            lines.append(
                f'  [ -d "$R"/{shlex.quote(d)} ] && find "$R"/{shlex.quote(d)} -maxdepth {int(pr.depth) + 2} {PRUNE} -type f '
                f"-size -{MAX_RESULT_KB}k \\( {RESULT_NAMES} \\) ! \\( {JUNK_NAMES} \\) "
                f"-printf 'N\\t{i}\\t%s\\t%T@\\t%p\\n' 2>/dev/null | head -n 2000"
            )
        # inside checkpoint dirs only evaluation outputs (model dirs are full of config/tokenizer JSON)
        for d in pr.checkpoint_dirs:
            lines.append(
                f'  [ -d "$R"/{shlex.quote(d)} ] && find "$R"/{shlex.quote(d)} -maxdepth 5 {PRUNE} -type f -size -{MAX_RESULT_KB}k '
                f"\\( {RESULT_NAMES} \\) \\( -path '*/eval*/*' -o -iname '*result*' -o -iname '*metric*' -o -iname '*eval*' -o -iname '*summary*' \\) "
                f"! -name trainer_state.json -printf 'C\\t{i}\\t%s\\t%T@\\t%p\\n' 2>/dev/null | head -n 2000"
            )
        lines.append(f"else printf '@@NOROOT\\t{i}\\n'; fi")
    # Which of our processes have a file under a project root open? (Only own
    # processes' /proc/<pid>/fd are readable, which is exactly what we want.)
    lines += [
        # newline-separated roots so paths with spaces survive
        "open=$(printf '%s' \"$fdroots\" | while IFS= read -r R; do [ -n \"$R\" ] && "
        "find /proc/[0-9]*/fd -maxdepth 1 -type l -lname \"$R/*\" -printf '%h\\t%l\\n' 2>/dev/null; done | sort -u)",
        "echo '@@OPEN'",
        'printf \'%s\\n\' "$open"',
        "pids=$(printf '%s\\n' \"$open\" | cut -f1 | cut -d/ -f3 | grep -E '^[0-9]+$' | sort -u | paste -sd, -)",
        "echo '@@PS'",
        '[ -n "$pids" ] && ps -o pid=,ppid=,etimes=,args= -p "$pids" 2>/dev/null | cut -c1-600',
        "echo '@@END'",
    ]
    return "\n".join(lines) + "\n"


@dataclass
class ScanResult:
    roots: dict[int, str] = field(default_factory=dict)
    missing_roots: list[int] = field(default_factory=list)
    files: list[dict] = field(default_factory=list)     # log files
    results: list[dict] = field(default_factory=list)   # result files
    open: dict[str, set[int]] = field(default_factory=dict)  # path -> pids
    procs: dict[int, dict] = field(default_factory=dict)


def parse_scan(text: str) -> ScanResult:
    if "@@END" not in text:
        raise ValueError("scan output truncated")
    r = ScanResult()
    section = "files"
    seen_results: set[str] = set()
    for line in text.splitlines():
        if not line.strip():
            continue
        if line.startswith("@@ROOT\t"):
            _, i, path = line.split("\t", 2)
            r.roots[int(i)] = path
        elif line.startswith("@@NOROOT\t"):
            r.missing_roots.append(int(line.split("\t")[1]))
        elif line == "@@OPEN":
            section = "open"
        elif line == "@@PS":
            section = "ps"
        elif line == "@@END":
            break
        elif section == "files" and line[:2] in ("F\t", "R\t", "N\t", "C\t"):
            kind, i, size, mtime, path = line.split("\t", 4)
            rec = {"project": int(i), "size": int(size), "mtime": float(mtime), "path": path}
            if kind == "F":
                r.files.append(rec)
            elif path not in seen_results:  # a result dir inside a log dir is listed twice
                seen_results.add(path)
                r.results.append({**rec, "origin": {"R": "result_dir", "N": "near_log", "C": "checkpoint"}[kind]})
        elif section == "open":
            fd_dir, _, target = line.partition("\t")
            parts = fd_dir.split("/")
            if len(parts) >= 3 and parts[2].isdigit():
                target = target.removesuffix(" (deleted)")
                r.open.setdefault(target, set()).add(int(parts[2]))
        elif section == "ps":
            p = line.split(None, 3)
            if len(p) >= 3 and p[0].isdigit():
                r.procs[int(p[0])] = {
                    "pid": int(p[0]),
                    "ppid": int(p[1]) if p[1].isdigit() else None,
                    "etime": int(p[2]) if p[2].isdigit() else None,
                    "cmd": p[3] if len(p) > 3 else "",
                }
    return r


# --------------------------------------------------------------------------- tails
TAIL_BYTES = 4096


def build_tail_script(paths: list[str], nbytes: int = TAIL_BYTES) -> str:
    out = ["export LC_ALL=C"]
    for i, p in enumerate(paths):
        out.append(f"printf '\\n@@T\\t{i}\\n'; tail -c {int(nbytes)} {shlex.quote(p)} 2>/dev/null")
    out.append("printf '\\n@@END\\n'")
    return "\n".join(out) + "\n"


def parse_tails(text: str, paths: list[str]) -> dict[str, str]:
    out: dict[str, str] = {}
    chunks = re.split(r"\n@@T\t(\d+)\n", "\n" + text)
    # chunks = [prefix, idx, body, idx, body, ...]
    for j in range(1, len(chunks) - 1, 2):
        idx = int(chunks[j])
        body = chunks[j + 1]
        body = body.split("\n@@END\n")[0]
        if idx < len(paths):
            out[paths[idx]] = body
    return out


ANSI = re.compile(r"\x1b\[[0-9;?]*[A-Za-z]")
ERROR_PATTERNS = [  # specific (labelled) patterns first, generic ones last
    (re.compile(r"CUDA out of memory|OutOfMemoryError"), "显存不足"),
    (re.compile(r"Segmentation fault|core dumped"), "段错误"),
    (re.compile(r"^Killed\b|\bKilled$|signal 9|SIGKILL"), "进程被杀"),
    (re.compile(r"NCCL (?:error|WARN .*failed)", re.I), "NCCL 错误"),
    (re.compile(r"^\s*(?:[\w.]+)?(?:Error|Exception|Interrupt)(?::|$)"), None),
    (re.compile(r"Traceback \(most recent call last\)"), "Python 异常"),
    (re.compile(r"(?<![0-9] )\b(?:failed|fatal)\b", re.I), None),
]
SUCCESS_PATTERNS = [
    re.compile(r"\b(?:all (?:tasks )?(?:complete|done)|finished|completed|success(?:fully)?)\b", re.I),
    re.compile(r"^(?:OK|DONE)\b"),
    re.compile(r"\bdone\b", re.I),
    re.compile(r"结果已写入|完成|已保存"),
]


def clean_lines(text: str) -> list[str]:
    """Strip ANSI codes and resolve carriage-return progress bars to their final state."""
    out = []
    for raw in ANSI.sub("", text).split("\n"):
        out.append(raw.rsplit("\r", 1)[-1] if "\r" in raw else raw)
    return out


def classify_tail(text: str, window: int = 25) -> tuple[str, str]:
    """For a log no process is writing to: ('failed'|'completed'|'ended', reason)."""
    lines = [l for l in clean_lines(text) if l.strip()]
    if not lines:
        return "ended", "日志为空"
    tail = lines[-window:]
    for pat, label in ERROR_PATTERNS:
        for line in reversed(tail):
            if pat.search(line):
                return "failed", (label + "：" if label else "") + line.strip()[:200]
    for line in reversed(tail[-8:]):
        for pat in SUCCESS_PATTERNS:
            if pat.search(line):
                return "completed", line.strip()[:200]
    return "ended", last_line("\n".join(lines))[:200]


SEPARATOR = re.compile(r"^[\s\-=_*#~.+|]*$")


def last_line(text: str) -> str:
    """Last meaningful line (skips blank and ----- / ===== separator lines)."""
    lines = [l for l in clean_lines(text) if not SEPARATOR.match(l)]
    return lines[-1].strip()[:300] if lines else ""


# --------------------------------------------------------------------------- tracker
TB_PREFIX = "events.out.tfevents."


def _split(rel_to_logdir: str) -> tuple[str, str]:
    """'step1/Foo.log' -> ('step1', 'Foo');  'Foo.log' -> ('', 'Foo')."""
    parts = rel_to_logdir.split("/")
    fname = parts[-1]
    stem = fname.rsplit(".", 1)[0] if "." in fname else fname
    return "/".join(parts[:-1]), stem


class RunTracker:
    """Holds discovered runs for one server and turns scans into run records + events."""

    def __init__(self, server: ServerConfig, stall_minutes: float, companion_prefixes: list[str]):
        self.server = server
        self.stall_sec = stall_minutes * 60
        self.companion_prefixes = companion_prefixes
        self.runs: dict[str, dict] = {}            # run id (abs path) -> record
        self.tails: dict[str, tuple[int, float, str]] = {}  # path -> (size, mtime, tail)
        self.allowed: set[str] = set()             # abs paths the browser may read
        self.roots: dict[int, str] = {}
        self.last_scan: float | None = None
        self.error: str | None = None
        self.result_files: list[dict] = []        # every file under result_dirs
        self.models: list[dict] = []              # from the checkpoint scan
        self.models_scanned = False
        self.du: dict[int, dict] = {}             # project index -> disk usage
        self.du_at: float | None = None

    def needs_tail(self, scan: ScanResult) -> list[str]:
        want = []
        for f in scan.files:
            if f["path"].split("/")[-1].startswith(TB_PREFIX):
                continue
            cached = self.tails.get(f["path"])
            if cached is None or cached[0] != f["size"] or cached[1] != f["mtime"]:
                want.append(f["path"])
        return want

    def update(self, scan: ScanResult, new_tails: dict[str, str], persisted: dict[str, dict], now: float | None = None) -> tuple[list[dict], list[tuple[str, str, str]]]:
        """Apply a scan. Returns (changed records to persist, events as (level, kind, message))."""
        now = now or time.time()
        for f in scan.files:
            if f["path"] in new_tails:
                self.tails[f["path"]] = (f["size"], f["mtime"], new_tails[f["path"]])
        self.roots = scan.roots

        # Group TensorBoard event files by directory: the directory is the run.
        files: dict[str, dict] = {}
        for f in scan.files:
            name = f["path"].rsplit("/", 1)[-1]
            if name.startswith(TB_PREFIX):
                d = f["path"].rsplit("/", 1)[0]
                cur = files.get(d)
                if cur is None:
                    files[d] = {**f, "path": d, "kind": "tensorboard", "event_files": [f["path"]]}
                else:
                    cur["size"] += f["size"]
                    cur["mtime"] = max(cur["mtime"], f["mtime"])
                    cur["event_files"].append(f["path"])
            else:
                files[f["path"]] = {**f, "kind": "log"}

        projects = self.server.projects
        results_by_stem: dict[tuple[int, str], list[str]] = {}
        for r in scan.results:
            stem = r["path"].rsplit("/", 1)[-1].rsplit(".", 1)[0]
            results_by_stem.setdefault((r["project"], stem), []).append(r["path"])

        new: dict[str, dict] = {}
        for path, f in files.items():
            pi = f["project"]
            pr = projects[pi] if pi < len(projects) else None
            root = scan.roots.get(pi, "")
            rel = path[len(root) + 1:] if root and path.startswith(root + "/") else path
            # stage = sub-directory below the log dir; name = file stem / dir name
            log_dir = next((d for d in (pr.log_dirs if pr else []) if rel.startswith(d.rstrip("/") + "/")), "")
            inner = rel[len(log_dir.rstrip("/")) + 1:] if log_dir else rel
            if f["kind"] == "tensorboard":
                parts = inner.split("/")
                stage, name = "/".join(parts[:-1]), parts[-1]
            else:
                stage, name = _split(inner)

            pids = set()
            if f["kind"] == "log":
                pids = scan.open.get(path, set())
            else:
                for ef in f["event_files"]:
                    pids |= scan.open.get(ef, set())
            procs = sorted((scan.procs[p] for p in pids if p in scan.procs), key=lambda p: -(p["etime"] or 0))

            prev = self.runs.get(path) or persisted.get(path) or {}
            tail = self.tails.get(path, (0, 0, ""))[2]
            if procs:
                idle = now - f["mtime"]
                status = "stalled" if idle > self.stall_sec else "running"
                reason = f"{int(idle // 60)} 分钟没有新日志" if status == "stalled" else ""
            elif f["kind"] == "tensorboard":
                status, reason = "ended", ""
            else:
                status, reason = classify_tail(tail)

            started = prev.get("started_at")
            if procs and procs[0]["etime"] is not None:
                proc_start = now - procs[0]["etime"]
                # a new process on an old log (e.g. a resumed job): take the newer start
                if started is None or prev.get("status") not in ("running", "stalled") or proc_start > (started + 60):
                    started = proc_start
            ended = prev.get("ended_at")
            if procs:
                ended = None
            elif prev.get("status") in ("running", "stalled"):
                ended = f["mtime"]
            cmd = procs[0]["cmd"] if procs else prev.get("cmd")

            results = results_by_stem.get((pi, name), [])
            new[path] = {
                "id": path,
                "server": self.server.name,
                "project": pr.name if pr else "",
                "root": root,
                "path": path,
                "rel": rel,
                "stage": stage,
                "name": name,
                "kind": f["kind"],
                "size": f["size"],
                "mtime": f["mtime"],
                "status": status,
                "reason": reason,
                "last_line": last_line(tail) if f["kind"] == "log" else "",
                "procs": [{"pid": p["pid"], "etime": p["etime"], "cmd": p["cmd"]} for p in procs[:50]],
                "proc_count": len(procs),
                "cmd": cmd,
                "started_at": started,
                "ended_at": ended,
                "first_seen": prev.get("first_seen") or now,
                "results": results,
                "companions": [],
                "companion_of": None,
                "event_files": sorted(f.get("event_files", [])),
            }

        # Attach monitor logs (e.g. tegrastats_<name>.log) to the run they belong to.
        by_key = {(r["project"], r["stage"], r["name"]): r for r in new.values()}
        for r in new.values():
            for pre in self.companion_prefixes:
                if r["name"].startswith(pre):
                    host = by_key.get((r["project"], r["stage"], r["name"][len(pre):]))
                    if host:
                        host["companions"].append(r["path"])
                        r["companion_of"] = host["path"]

        events, changed = [], []
        for path, r in new.items():
            old = self.runs.get(path) or persisted.get(path)
            label = f"{r['stage'] + '/' if r['stage'] else ''}{r['name']}"
            if old is None:
                if r["status"] in ("running", "stalled") and self.last_scan is not None:
                    events.append(("info", "run_start", f"任务开始 · {label}"))
            elif old.get("status") != r["status"]:
                was_live = old.get("status") in ("running", "stalled")
                if r["status"] == "running" and not was_live:
                    events.append(("info", "run_start", f"任务开始 · {label}"))
                elif r["status"] == "stalled":
                    events.append(("warn", "run_stalled", f"任务疑似卡住 · {label} · {r['reason']}"))
                elif r["status"] == "failed" and was_live:
                    events.append(("error", "run_failed", f"任务失败 · {label} · {r['reason'][:120]}"))
                elif r["status"] == "completed" and was_live:
                    events.append(("info", "run_done", f"任务完成 · {label}"))
                elif r["status"] == "ended" and was_live:
                    events.append(("warn", "run_ended", f"任务结束（未识别到成功标志）· {label}"))
            if old is None or any(old.get(k) != r[k] for k in ("status", "started_at", "ended_at", "cmd")):
                changed.append(r)

        self.runs = new
        self.result_files = scan.results
        self.allowed = set(new) | {r["path"] for r in scan.results}
        for r in new.values():
            if r["kind"] == "tensorboard":
                self.allowed.discard(r["path"])  # directories aren't readable as text
        self.allowed |= self.model_files()
        for p in list(self.tails):
            if p not in new:
                del self.tails[p]
        self.last_scan = now
        self.error = None
        return changed, events


    def model_files(self) -> set[str]:
        out = set()
        for m in self.models:
            for k in ("trainer_state", "launch_cmd"):
                if m.get(k):
                    out.add(m[k])
            for c in m["checkpoints"]:
                if c.get("trainer_state"):
                    out.add(c["trainer_state"])
            for e in m["evals"]:
                if e.get("results"):
                    out.add(e["results"])
        return out

    def set_models(self, models: list[dict]) -> None:
        self.models = models
        self.allowed |= self.model_files()


# --------------------------------------------------------------------------- reading
def build_read_script(path: str, offset: int, max_bytes: int) -> str:
    """offset >= 0: read from that byte. offset < 0: read the last |offset| bytes."""
    p = shlex.quote(path)
    return f"""export LC_ALL=C
f={p}
[ -f "$f" ] || {{ echo '@@ERR notfound'; exit 0; }}
size=$(stat -c %s "$f")
off={int(offset)}
if [ "$off" -lt 0 ]; then off=$((size + off)); [ "$off" -lt 0 ] && off=0; fi
[ "$off" -gt "$size" ] && off=$size
echo "@@SIZE $size"
echo "@@OFF $off"
echo '@@DATA'
tail -c +$((off + 1)) "$f" | head -c {int(max_bytes)}
"""


def parse_read(raw: bytes, aligned_start: bool) -> dict:
    head, sep, data = raw.partition(b"@@DATA\n")
    if not sep:
        if b"@@ERR notfound" in raw:
            raise FileNotFoundError
        raise ValueError("read output truncated")
    meta = dict(line.split(" ", 1) for line in head.decode().split("\n") if line.startswith("@@") and " " in line)
    size, start = int(meta["@@SIZE"]), int(meta["@@OFF"])
    # Don't start in the middle of a line (tail mode) or a UTF-8 sequence.
    if aligned_start and start > 0:
        nl = data.find(b"\n")
        if 0 <= nl < len(data) - 1:
            data, start = data[nl + 1:], start + nl + 1
    i = 0
    while i < len(data) and i < 4 and (data[i] & 0xC0) == 0x80:
        i += 1
    data, start = data[i:], start + i
    # Drop an incomplete trailing UTF-8 sequence; the next read picks it up.
    j = len(data)
    k = j - 1
    while k >= 0 and j - k <= 4 and (data[k] & 0xC0) == 0x80:
        k -= 1
    if k >= 0 and data[k] >= 0xC0:
        need = 2 if data[k] < 0xE0 else 3 if data[k] < 0xF0 else 4
        if j - k < need:
            data = data[:k]
    end = start + len(data)
    return {"size": size, "start": start, "end": end, "text": data.decode("utf-8", errors="replace")}


def build_grep_script(path: str, query: str, limit: int = 500) -> str:
    return (
        "export LC_ALL=C.UTF-8\n"
        f"grep -n -b -i -F -m {int(limit)} -e {shlex.quote(query)} -- {shlex.quote(path)} 2>/dev/null | cut -c1-600\n"
        "echo '@@END'\n"
    )


def parse_grep(text: str) -> list[dict]:
    out = []
    for line in text.splitlines():
        if line == "@@END":
            break
        p = line.split(":", 2)
        if len(p) == 3 and p[0].isdigit() and p[1].isdigit():
            out.append({"line": int(p[0]), "offset": int(p[1]), "text": clean_lines(p[2])[-1][:500]})
    return out
