"""Generic result-file parsing.

Any result file becomes the same structure, so files from different experiments can be shown and
compared without format-specific code:

    {"format": "json" | "yaml" | "jsonl" | "csv" | "tsv" | "markdown" | "text",
     "scalars": {"a.b.c": 1.5},          # every number, by dotted path
     "units":   {"a.b.c": "ms"},
     "strings": {"meta.device": "NVIDIA Thor"},   # short text leaves (metadata)
     "tables":  [{"name", "columns", "numeric", "rows": [{"key", "cells": {col: value}}], "x": step column or None}],
     "arrays":  {"path": [numbers]},     # lists of numbers (curves without a step column)
     "error": None}
"""
from __future__ import annotations

import csv
import io
import json
import math
import re

import yaml

MAX_SCALARS = 3000
MAX_STRINGS = 300
MAX_TABLES = 40
MAX_ROWS = 2000
MAX_ARRAYS = 20
MAX_TEXT = 2 * 1024 * 1024
ID_FIELDS = ("name", "id", "key", "task", "config", "model", "method", "label", "env", "exp", "experiment", "run")
STEP_FIELDS = ("step", "_step", "global_step", "steps", "iter", "iteration", "epoch", "timestep", "timesteps")

_NUM = re.compile(r"^\s*[×x]?\s*([+-]?(?:\d+(?:[.,]\d+)*(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)\s*([A-Za-zµ%×²/]{0,6})\s*$")


def parse_number(s) -> tuple[float, str] | None:
    """'146.5 ms' -> (146.5, 'ms'); '70.2%' -> (70.2, '%'); '1,234' -> (1234, ''); anything else -> None."""
    if isinstance(s, bool) or s is None:
        return None
    if isinstance(s, (int, float)):
        return (float(s), "") if math.isfinite(s) else None
    t = str(s).strip().strip("*`").strip()
    if not t or len(t) > 40:
        return None
    m = _NUM.match(t)
    if not m:
        return None
    raw = m.group(1)
    if "," in raw and "." not in raw and not re.fullmatch(r"\d{1,3}(,\d{3})+", raw):
        return None  # "1,2" is ambiguous
    try:
        v = float(raw.replace(",", ""))
    except ValueError:
        return None
    return (v, m.group(2)) if math.isfinite(v) else None


class _Out:
    def __init__(self, fmt: str):
        self.d = {"format": fmt, "scalars": {}, "units": {}, "strings": {}, "tables": [], "arrays": {}, "error": None}

    def scalar(self, path: str, v: float, unit: str = ""):
        sc = self.d["scalars"]
        if len(sc) < MAX_SCALARS and path:
            sc[path] = v
            if unit:
                self.d["units"][path] = unit

    def string(self, path: str, s: str):
        st = self.d["strings"]
        if len(st) < MAX_STRINGS and path and len(s) <= 200:
            st[path] = s

    def table(self, name: str, rows: list[dict], columns: list[str] | None = None):
        if len(self.d["tables"]) >= MAX_TABLES or len(rows) < 2:
            return
        cols = columns or []
        if not columns:
            for r in rows:
                for c in r["cells"]:
                    if c not in cols:
                        cols.append(c)
        numeric = [c for c in cols if any(isinstance(r["cells"].get(c), (int, float)) for r in rows)]
        if not numeric:
            return
        x = next((c for c in cols if c.lower() in STEP_FIELDS and c in numeric), None)
        self.d["tables"].append({"name": name or "表", "columns": cols, "numeric": numeric, "x": x if len(rows) >= 5 else None,
                                 "rows": rows[:MAX_ROWS], "total_rows": len(rows)})


def _cell(v):
    if isinstance(v, bool):
        return "true" if v else "false"
    if isinstance(v, (int, float)):
        return float(v) if math.isfinite(v) else None
    if isinstance(v, str):
        n = parse_number(v)
        return n[0] if n else v[:200]
    return None


def _flat_cells(d: dict) -> dict:
    """One row of a table: scalar leaves, one nesting level flattened as 'a.b'."""
    out = {}
    for k, v in d.items():
        if isinstance(v, dict):
            for k2, v2 in v.items():
                if not isinstance(v2, (dict, list)):
                    c = _cell(v2)
                    if c is not None:
                        out[f"{k}.{k2}"] = c
        elif not isinstance(v, list):
            c = _cell(v)
            if c is not None:
                out[str(k)] = c
    return out


def _is_num(v) -> bool:
    return isinstance(v, (int, float)) and not isinstance(v, bool)


def _row_key(d: dict, i: int) -> str:
    for f in ID_FIELDS:
        v = d.get(f)
        if isinstance(v, (str, int)) and not isinstance(v, bool):
            return str(v)
    return str(i + 1)


def _homogeneous(rows: list[dict]) -> bool:
    """Rows look like records of one kind: some numeric column is present in most rows."""
    counts: dict[str, int] = {}
    for r in rows:
        for c, v in r["cells"].items():
            if isinstance(v, float):
                counts[c] = counts.get(c, 0) + 1
    return any(n >= max(2, 0.6 * len(rows)) for n in counts.values())


def _walk(o, path: str, out: _Out, depth: int = 0, in_table: bool = False):
    if depth > 12:
        return
    if isinstance(o, bool):
        out.string(path, "true" if o else "false")
    elif _is_num(o):
        if math.isfinite(o):
            out.scalar(path, float(o))
    elif isinstance(o, str):
        n = parse_number(o)
        if n:
            out.scalar(path, n[0], n[1])
        else:
            out.string(path, o)
    elif isinstance(o, dict):
        vals = list(o.values())
        made = False
        if not in_table and len(vals) >= 2 and all(isinstance(v, dict) for v in vals):
            rows = [{"key": str(k), "cells": _flat_cells(v)} for k, v in o.items()]
            if _homogeneous(rows):
                out.table(path, rows)
                made = True
        elif not in_table and len(vals) >= 3 and all(_is_num(v) for v in vals):
            out.table(path, [{"key": str(k), "cells": {"value": float(v)}} for k, v in o.items()], ["value"])
        for k, v in o.items():
            # rows of a table: still collect their numbers as scalars, but no sub-tables per row
            _walk(v, f"{path}.{k}" if path else str(k), out, depth + 1, in_table=made or (in_table and isinstance(v, dict)))
    elif isinstance(o, list):
        if len(o) >= 2 and all(isinstance(v, dict) for v in o):
            if not in_table:
                out.table(path or "rows", [{"key": _row_key(v, i), "cells": _flat_cells(v)} for i, v in enumerate(o)])
        elif len(o) >= 2 and all(_is_num(v) for v in o):
            if len(out.d["arrays"]) < MAX_ARRAYS:
                out.d["arrays"][path or "values"] = [float(v) for v in o[:MAX_ROWS] if math.isfinite(v)]
        elif len(o) <= 20:  # short mixed lists: walk elements by index
            for i, v in enumerate(o):
                _walk(v, f"{path}.{i}", out, depth + 1)


# ------------------------------------------------------------------ text formats
def _parse_delimited(text: str, fmt: str, out: _Out, name: str = "rows"):
    sample = text[:4096]
    delim = "\t" if fmt == "tsv" or ("\t" in sample and sample.count("\t") >= sample.count(",")) else ","
    rows = list(csv.reader(io.StringIO(text), delimiter=delim))
    rows = [r for r in rows if any(c.strip() for c in r)]
    if len(rows) < 2:
        return
    header = [h.strip() or f"col{i + 1}" for i, h in enumerate(rows[0])]
    data = rows[1 : MAX_ROWS + 1]
    numeric_col = [all(parse_number(r[i]) is not None for r in data if i < len(r) and r[i].strip()) for i in range(len(header))]
    key_col = next((i for i, h in enumerate(header) if h.lower() in ID_FIELDS), None)
    if key_col is None:
        key_col = next((i for i, n in enumerate(numeric_col) if not n), None)
    trows = []
    for j, r in enumerate(data):
        cells = {}
        for i, h in enumerate(header):
            if i == key_col or i >= len(r):
                continue
            c = _cell(r[i].strip())
            if c is not None and c != "":
                cells[h] = c
        trows.append({"key": r[key_col].strip() if key_col is not None and key_col < len(r) else str(j + 1), "cells": cells})
    out.table(name, trows, [h for i, h in enumerate(header) if i != key_col])
    if len(data) == 1:
        for c, v in trows[0]["cells"].items():
            if isinstance(v, float):
                out.scalar(c, v)
    out.d["tables"] and out.d["tables"][-1].update(total_rows=len(rows) - 1)


_MD_SEP = re.compile(r"^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$")
_HEADING = re.compile(r"^\s{0,3}#{1,6}\s+(.*?)\s*#*\s*$")
_KV = re.compile(r"^\s*(?:[-*+]\s+)?\**([^:=|]{1,80}?)\**\s*[:=：]\s*(.+?)\s*$")
_SPACED = re.compile(r"^\s*(\S.*?\S)\s{2,}([+-]?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)\s*([A-Za-zµ%]{0,6})\b\s*(.*)$")


def _split_md_row(line: str) -> list[str]:
    s = line.strip()
    if s.startswith("|"):
        s = s[1:]
    if s.endswith("|"):
        s = s[:-1]
    return [c.strip() for c in s.split("|")]


def _parse_lines(text: str, out: _Out):
    """Markdown tables, `key: value` lines, `name  12.3 ms` rows and `Section:` blocks of key: value."""
    lines = text.splitlines()
    heading = ""
    n_tables = 0
    spaced: list[dict] = []
    spaced_unit = ""
    sections: list[dict] = []
    section: dict | None = None
    i = 0
    while i < len(lines):
        line = lines[i]
        h = _HEADING.match(line)
        if h:
            heading = h.group(1).strip().strip("*")
            i += 1
            continue
        # markdown table
        if "|" in line and i + 1 < len(lines) and _MD_SEP.match(lines[i + 1]):
            header = [c.strip("*` ") for c in _split_md_row(line)]
            j = i + 2
            rows = []
            while j < len(lines) and "|" in lines[j] and lines[j].strip():
                cells = _split_md_row(lines[j])
                key = cells[0].strip("*` ") if cells else str(len(rows) + 1)
                rows.append({"key": key, "cells": {header[k] or f"col{k + 1}": c for k, c in
                                                   ((k, _cell(cells[k].strip())) for k in range(1, min(len(header), len(cells))))
                                                   if c is not None and c != ""}})
                j += 1
            n_tables += 1
            out.table(heading or f"表格 {n_tables}", rows, [h or f"col{k + 1}" for k, h in enumerate(header[1:], start=1)])
            i = j
            continue
        stripped = line.strip()
        if not stripped or re.fullmatch(r"[=\-*_#~]{3,}", stripped):
            section = None  # blank line or separator ends a section
            i += 1
            continue
        # "Section header:" followed by key: value lines (e.g. per-task eval output)
        if stripped.endswith((":", "：")) and len(stripped) <= 200 and not parse_number(stripped[:-1].split()[-1] if stripped[:-1].split() else ""):
            section = {"key": stripped[:-1].strip(), "cells": {}}
            sections.append(section)
            i += 1
            continue
        m = _SPACED.match(line) if not stripped.startswith(("|", "+")) else None
        if m and not _KV.match(line):
            unit = m.group(3)
            spaced.append({"key": m.group(1).strip(), "cells": {(unit or "value"): float(m.group(2)), **({"note": m.group(4)[:200]} if m.group(4) else {})}})
            spaced_unit = spaced_unit or unit
            i += 1
            continue
        kv = _KV.match(line)
        if kv:
            key = kv.group(1).strip().strip("*` ")
            n = parse_number(kv.group(2))
            if n and key:
                if section is not None:
                    section["cells"][key] = n[0]
                else:
                    out.scalar(key, n[0], n[1])
            elif section is None and key and not n and len(kv.group(2)) <= 200 and len(key) <= 60:
                out.string(key, kv.group(2).strip("*` "))
        elif stripped and section is not None and not stripped.startswith(("=", "-")):
            section = None if not section["cells"] else section
        i += 1
    if len(spaced) >= 2:
        # one column per unit; rows without that unit still keep their value
        out.table("lines", spaced)
    sec = [s for s in sections if s["cells"]]
    if len(sec) >= 2:
        prefix = _common_prefix([s["key"] for s in sec])
        out.table("sections", [{"key": s["key"][len(prefix):] or s["key"], "cells": s["cells"]} for s in sec])


def _common_prefix(keys: list[str]) -> str:
    if len(keys) < 2:
        return ""
    p = keys[0]
    for k in keys[1:]:
        while not k.startswith(p):
            p = p[:-1]
    # cut back to a word boundary so "Results for " is removed but not half a task name
    m = re.match(r"^(.*[\s/:.])", p)
    return m.group(1) if m else ""


# ------------------------------------------------------------------ entry point
def detect_format(path: str) -> str:
    ext = path.rsplit(".", 1)[-1].lower() if "." in path.rsplit("/", 1)[-1] else ""
    return {"json": "json", "jsonl": "jsonl", "yaml": "yaml", "yml": "yaml", "csv": "csv", "tsv": "tsv", "md": "markdown",
            "markdown": "markdown"}.get(ext, "text")


def extract(path: str, text: str) -> dict:
    fmt = detect_format(path)
    text = text[:MAX_TEXT]
    out = _Out(fmt)
    try:
        if fmt == "json":
            try:
                _walk(json.loads(text), "", out)
            except json.JSONDecodeError:
                # some tools write NaN/Infinity or several JSON objects; fall back to JSON lines, then text
                if not _parse_jsonl(text, out):
                    out.d["format"] = "text"
                    _parse_lines(text, out)
        elif fmt == "jsonl":
            _parse_jsonl(text, out)
        elif fmt == "yaml":
            _walk(yaml.safe_load(text), "", out)
        elif fmt in ("csv", "tsv"):
            _parse_delimited(text, fmt, out)
        else:
            _parse_lines(text, out)
    except Exception as e:  # never let one odd file break the index
        out.d["error"] = f"{type(e).__name__}: {e}"[:300]
    return out.d


def _parse_jsonl(text: str, out: _Out) -> bool:
    rows = []
    for line in text.splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            rows.append(json.loads(line))
        except json.JSONDecodeError:
            return False
    dicts = [r for r in rows if isinstance(r, dict)]
    if len(dicts) >= 2:
        out.table("rows", [{"key": _row_key(d, i), "cells": _flat_cells(d)} for i, d in enumerate(dicts)])
        # the last record's numbers are the "final" values (e.g. wandb history)
        for k, v in _flat_cells(dicts[-1]).items():
            if isinstance(v, float):
                out.scalar(f"last.{k}", v)
        return True
    if len(dicts) == 1:
        _walk(dicts[0], "", out)
        return True
    return False


HEADLINE = ("success", "overall", "acc", "f1", "score", "reward", "return", "median", "mean", "avg", "average", "latency", "fps",
            "loss", "psnr", "bleu", "ms")


def _headline_rank(k: str) -> int:
    low = k.lower()
    return next((i for i, w in enumerate(HEADLINE) if w in low), 99)


def summarize(parsed: dict) -> dict:
    sc = parsed["scalars"]
    head = sorted(sc, key=lambda k: (k.count(".") > 2, _headline_rank(k), k.count("."), len(k)))[:4]
    return {
        "format": parsed["format"],
        "n_scalars": len(sc),
        "tables": [{"name": t["name"], "rows": t["total_rows"], "columns": len(t["columns"]), "curve": bool(t["x"])} for t in parsed["tables"]],
        "headline": [{"key": k, "value": sc[k], "unit": parsed["units"].get(k, "")} for k in head],
        "error": parsed["error"],
    }


def normalize_key(key: str, strip: list[str] | None = None) -> str:
    k = key
    for pat in strip or []:
        try:
            k = re.sub(pat, "", k)
        except re.error:
            pass
    return re.sub(r"\s+", "", k).lower()
