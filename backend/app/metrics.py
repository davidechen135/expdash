"""Metric series for a run, from three kinds of sources:

* log lines that are Python/JSON dicts of numbers, e.g. HF Trainer's
  ``{'loss': 0.27, 'grad_norm': 0.15, 'learning_rate': 4.7e-07, 'epoch': 0.0}``
* ``trainer_state.json`` (HF Trainer ``log_history``) in a checkpoint dir
* TensorBoard event files

Logs are read incrementally: an awk filter on the server returns only
candidate lines plus how many bytes were fully consumed, so the next request
starts where this one stopped (a half-written last line is re-read later).
"""
from __future__ import annotations

import ast
import json
import math
import re
import shlex
from dataclasses import dataclass, field

# Lines worth sending back: dict-ish lines with a number, DIAL eval results,
# Jetson tegrastats samples and tqdm progress bars ("…%|███| 12/100 [00:03<…").
AWK_PATTERN = r"^[ \t]*\{.*[0-9]|^Results for |^Success rate: |^[0-9][0-9]-[0-9][0-9]-[0-9]+ [0-9:]+ RAM [0-9]|%\|.*\| *[0-9]+\/[0-9]+ \["


def build_log_extract_script(path: str, offset: int, max_bytes: int = 64 * 1024 * 1024) -> str:
    p = shlex.quote(path)
    return f"""export LC_ALL=C
f={p}
[ -f "$f" ] || {{ echo '@@ERR notfound'; exit 0; }}
size=$(stat -c %s "$f")
off={int(offset)}
[ "$off" -gt "$size" ] && off=0
n=$((size - off)); [ "$n" -gt {int(max_bytes)} ] && n={int(max_bytes)}
echo "@@SIZE $size"
echo "@@OFF $off"
tail -c +$((off + 1)) "$f" | head -c "$n" | awk -v N="$n" 'BEGIN {{ RS = "[\\r\\n]" }}
{{ len = length($0) + 1
   if (pend != "") {{ print pend; pend = "" }}
   if ($0 ~ /{AWK_PATTERN}/) pend = "L\\t" substr($0, 1, 4000)
   lastlen = len; pos += len }}
END {{ if (pos > N) {{ pos -= lastlen; pend = "" }}
       if (pend != "") print pend
       print "@@USED\\t" pos }}'
"""


def parse_log_extract(text: str) -> tuple[int, int, int, list[str]]:
    """-> (file size, start offset, bytes consumed, candidate lines)"""
    if "@@ERR notfound" in text:
        raise FileNotFoundError
    size = start = used = None
    lines = []
    for line in text.split("\n"):
        if line.startswith("@@SIZE "):
            size = int(line[7:])
        elif line.startswith("@@OFF "):
            start = int(line[6:])
        elif line.startswith("@@USED\t"):
            used = int(line[7:])
        elif line.startswith("L\t"):
            lines.append(line[2:])
    if size is None or start is None or used is None:
        raise ValueError("metric extract output truncated")
    return size, start, used, lines


_DICT = re.compile(r"\{[^{}]{2,3000}\}")
_NAN = re.compile(r"\b(nan|inf|-inf)\b")
STEP_KEYS = ("step", "global_step", "iter", "iteration", "steps")
_TEGRA = re.compile(r"^(\d\d-\d\d-\d{4} \d\d:\d\d:\d\d) RAM (\d+)/(\d+)MB")
_TEGRA_SWAP = re.compile(r"SWAP (\d+)/(\d+)MB")
_TEGRA_CPU = re.compile(r"CPU \[([^\]]*)\]")
_TEGRA_GPU = re.compile(r"GR3D_FREQ (\d+)%")
_TEGRA_TEMP = re.compile(r"\b([A-Za-z][\w]*)@(-?[\d.]+)C\b")
_TEGRA_POWER = re.compile(r"\b((?:VDD|VIN)\w*) (\d+)mW/(\d+)mW")
_TQDM = re.compile(r"(?:^|[\s:])(?:(?P<desc>[^|\r\n]*?):\s*)?(?P<pct>\d+)%\|[^|]*\|\s*(?P<n>\d+)/(?P<tot>\d+)\s*\[[^\],]*,\s*(?P<rate>[\d.]+)\s*(?P<unit>[A-Za-z]*/s|s/[A-Za-z]+)")
_SUCCESS = re.compile(r"^Results for (.+?):?\s*$")
_RATE = re.compile(r"^Success rate: ([0-9.]+)")


def _parse_dict(s: str) -> dict | None:
    s = _NAN.sub("None", s)
    for loader in (json.loads, ast.literal_eval):
        try:
            d = loader(s)
        except (ValueError, SyntaxError, TypeError, MemoryError, RecursionError):
            continue
        if isinstance(d, dict):
            return d
    return None


@dataclass
class LogMetrics:
    """Incremental state for one log file."""
    offset: int = 0
    size: int = 0
    records: int = 0
    series: dict[str, list[tuple[float, float]]] = field(default_factory=dict)
    x_is_step: bool = True
    x_kind: str | None = None  # None: training dicts; "time": tegrastats seconds; "progress": tqdm item count
    _t0: float | None = None
    _bar_total: dict[str, int] = field(default_factory=dict)
    success: dict[str, float] = field(default_factory=dict)  # DIAL eval: task -> rate
    _pending_task: str | None = None

    @property
    def x_label(self) -> str:
        if self.x_kind == "time":
            return "时间（秒）"
        if self.x_kind == "progress":
            return "进度（条数）"
        return "step" if self.x_is_step else "记录序号"

    def curves(self) -> dict[str, list[tuple[float, float]]]:
        """Series worth plotting: short progress bars (e.g. loading 5 checkpoint shards) are dropped."""
        if self.x_kind == "progress":
            return {k: v for k, v in self.series.items() if len(v) >= 5 and self._bar_total.get(k, 0) >= 50}
        return self.series

    def _add(self, key: str, x: float, y: float) -> None:
        if math.isfinite(y):
            self.series.setdefault(key, []).append((x, y))

    def _tegra(self, m: re.Match, line: str) -> None:
        import time as _time
        try:
            t = _time.mktime(_time.strptime(m.group(1), "%m-%d-%Y %H:%M:%S"))
        except ValueError:
            return
        if self._t0 is None:
            self._t0 = t
        x = t - self._t0
        self._add("ram_used_MB", x, float(m.group(2)))
        if (sw := _TEGRA_SWAP.search(line)):
            self._add("swap_used_MB", x, float(sw.group(1)))
        if (cpu := _TEGRA_CPU.search(line)):
            loads = [float(c.split("%")[0]) for c in cpu.group(1).split(",") if "%" in c]
            if loads:
                self._add("cpu_avg_%", x, sum(loads) / len(loads))
                self._add("cpu_max_core_%", x, max(loads))
        if (gpu := _TEGRA_GPU.search(line)):
            self._add("gpu_util_%", x, float(gpu.group(1)))
        for name, v in _TEGRA_TEMP.findall(line):
            self._add(f"temp/{name}_C", x, float(v))
        for name, cur, _avg in _TEGRA_POWER.findall(line):
            self._add(f"power/{name}_mW", x, float(cur))

    def _tqdm(self, m: re.Match) -> None:
        rate = float(m.group("rate"))
        unit = m.group("unit")
        if unit.startswith("s/"):  # slow bars report seconds per item
            rate, unit = (1 / rate if rate else 0.0), unit[2:] + "/s"
        desc = (m.group("desc") or "").strip()[-40:] or "progress"
        if re.search(r"\d", desc):  # one bar per item ("Processing demo_17"): not a curve
            return
        key = f"{desc} 速度({unit})"
        self._bar_total[key] = max(self._bar_total.get(key, 0), int(m.group("tot")))
        self._add(key, float(m.group("n")), rate)

    def feed(self, lines: list[str]) -> None:
        for line in lines:
            if (m := _TEGRA.match(line)):
                if self.x_kind in (None, "progress") and not self.records:
                    if self.x_kind == "progress":
                        self.series.clear()
                    self.x_kind = "time"
                if self.x_kind == "time":
                    self._tegra(m, line)
                continue
            if not self.records and self.x_kind in (None, "progress") and (m := _TQDM.search(line)):
                self.x_kind = "progress"
                self._tqdm(m)
                continue
            m = _SUCCESS.match(line)
            if m:
                self._pending_task = m.group(1).strip()
                continue
            m = _RATE.match(line)
            if m:
                if self._pending_task:
                    self.success[self._pending_task] = float(m.group(1))
                self._pending_task = None
                continue
            for raw in _DICT.findall(line):
                d = _parse_dict(raw)
                if not d:
                    continue
                nums = {
                    str(k): float(v)
                    for k, v in d.items()
                    if isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(float(v))
                }
                if len(nums) < 1:
                    continue
                if self.x_kind == "time":
                    continue
                if self.x_kind == "progress":  # real training records: drop the progress-bar series
                    self.x_kind = None
                    self.series.clear()
                self.records += 1
                step = next((nums.pop(k) for k in STEP_KEYS if k in nums), None)
                if step is None:  # e.g. HF Trainer stdout has no step: use the record index
                    self.x_is_step = False
                    step = float(self.records)
                for k, v in nums.items():
                    self.series.setdefault(k, []).append((step, v))


def trainer_state_series(text: str) -> tuple[dict[str, list[tuple[float, float]]], dict]:
    d = json.loads(text)
    series: dict[str, list[tuple[float, float]]] = {}
    for e in d.get("log_history", []):
        step = e.get("step")
        if step is None:
            continue
        for k, v in e.items():
            if k == "step" or isinstance(v, bool) or not isinstance(v, (int, float)) or not math.isfinite(v):
                continue
            series.setdefault(k, []).append((float(step), float(v)))
    meta = {k: d.get(k) for k in ("global_step", "max_steps", "epoch", "num_train_epochs", "train_batch_size", "logging_steps", "save_steps")}
    return series, meta


def downsample(points: list[tuple[float, float]], target: int = 1500) -> list[tuple[float, float]]:
    """Bucket min/max downsampling: keeps spikes visible, bounded payload."""
    n = len(points)
    if n <= target:
        return points
    per = n / (target / 2)
    out = []
    i = 0.0
    while int(i) < n:
        chunk = points[int(i) : int(i + per)] or points[int(i) : int(i) + 1]
        lo = min(chunk, key=lambda p: p[1])
        hi = max(chunk, key=lambda p: p[1])
        out.extend(sorted({lo, hi}, key=lambda p: p[0]))
        i += per
    if out[-1] != points[-1]:
        out.append(points[-1])
    return out


# Show the metrics people care about first.
PRIORITY = ["loss", "train/loss", "eval_loss", "eval/loss", "grad_norm", "learning_rate", "lr", "epoch"]


def order_keys(keys) -> list[str]:
    keys = list(keys)
    pri = [k for k in PRIORITY if k in keys]
    rest = sorted(k for k in keys if k not in pri)
    # losses next, then everything else
    rest.sort(key=lambda k: (0 if "loss" in k.lower() else 1 if "reward" in k.lower() or "rew" in k.lower() else 2, k))
    return pri + rest


def pack(series: dict[str, list[tuple[float, float]]], target: int = 1500) -> list[dict]:
    out = []
    for k in order_keys(series):
        pts = series[k]
        if not pts:
            continue
        ds = downsample(pts, target)
        out.append({"key": k, "count": len(pts), "last": pts[-1][1], "min": min(p[1] for p in pts),
                    "max": max(p[1] for p in pts), "points": ds})
    return out
