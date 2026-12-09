"""Local SQLite store: metric history + event feed."""
from __future__ import annotations

import json
import sqlite3
import threading
import time
from pathlib import Path

SCHEMA = """
CREATE TABLE IF NOT EXISTS samples (
  server TEXT NOT NULL,
  ts REAL NOT NULL,
  cpu_pct REAL, mem_pct REAL, gpu_util REAL, gpu_mem_pct REAL,
  gpus TEXT,   -- json: [[index, util, mem_pct], ...]
  disks TEXT   -- json: {path: pct}
);
CREATE INDEX IF NOT EXISTS samples_server_ts ON samples(server, ts);
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts REAL NOT NULL,
  server TEXT NOT NULL,
  level TEXT NOT NULL,   -- info | warn | error
  kind TEXT NOT NULL,
  message TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS events_ts ON events(ts);
CREATE TABLE IF NOT EXISTS notes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  created REAL NOT NULL,
  updated REAL NOT NULL,
  kind TEXT NOT NULL,      -- run | model | project | server | free
  server TEXT NOT NULL DEFAULT '',
  key TEXT NOT NULL DEFAULT '',   -- run/model path, project name, ...
  label TEXT NOT NULL DEFAULT '', -- human readable target name at the time of writing
  text TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS notes_target ON notes(kind, server, key);
CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS docs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL,      -- reference | view | experiment | project
  created REAL NOT NULL,
  updated REAL NOT NULL,
  data TEXT NOT NULL       -- json
);
CREATE INDEX IF NOT EXISTS docs_kind ON docs(kind);
CREATE TABLE IF NOT EXISTS runs (
  server TEXT NOT NULL,
  path TEXT NOT NULL,
  status TEXT,
  started_at REAL,
  ended_at REAL,
  first_seen REAL,
  cmd TEXT,
  PRIMARY KEY (server, path)
);
"""


def _pct(a, b):
    return round(100.0 * a / b, 1) if a is not None and b else None


class Store:
    def __init__(self, path: Path):
        self.listeners: list = []  # fn(ts, server, level, kind, message), called after each event
        path.parent.mkdir(parents=True, exist_ok=True)
        self._db = sqlite3.connect(path, check_same_thread=False)
        self._db.row_factory = sqlite3.Row
        self._lock = threading.Lock()
        with self._lock:
            self._db.executescript(SCHEMA)
            self._db.execute("PRAGMA journal_mode=WAL")

    def add_sample(self, server: str, snap: dict, ts: float | None = None) -> None:
        h, summ = snap["host"], snap["summary"]
        gpus = [[g["index"], g["util"], _pct(g["mem_used"], g["mem_total"])] for g in snap["gpus"]]
        disks = {d["path"]: d["pct"] for d in snap["disks"] if d.get("pct") is not None}
        with self._lock:
            self._db.execute(
                "INSERT INTO samples VALUES (?,?,?,?,?,?,?,?)",
                (
                    server,
                    ts or time.time(),
                    h.get("cpu_pct"),
                    _pct(h.get("mem_used"), h.get("mem_total")),
                    summ.get("gpu_util_avg"),
                    _pct(summ.get("gpu_mem_used"), summ.get("gpu_mem_total")),
                    json.dumps(gpus),
                    json.dumps(disks),
                ),
            )
            self._db.commit()

    def history(self, server: str, since: float, buckets: int = 240) -> dict:
        now = time.time()
        width = max((now - since) / buckets, 1.0)
        with self._lock:
            rows = self._db.execute(
                "SELECT ts, cpu_pct, mem_pct, gpu_util, gpu_mem_pct, gpus FROM samples "
                "WHERE server=? AND ts>=? ORDER BY ts",
                (server, since),
            ).fetchall()
        # Average into fixed-width buckets in Python (keeps per-GPU series simple).
        agg: dict[int, dict] = {}
        for r in rows:
            b = int((r["ts"] - since) // width)
            a = agg.setdefault(b, {"n": 0, "cpu": [], "mem": [], "gu": [], "gm": [], "per": {}})
            a["n"] += 1
            for key, col in (("cpu", "cpu_pct"), ("mem", "mem_pct"), ("gu", "gpu_util"), ("gm", "gpu_mem_pct")):
                if r[col] is not None:
                    a[key].append(r[col])
            for idx, util, _m in json.loads(r["gpus"] or "[]"):
                if util is not None:
                    a["per"].setdefault(idx, []).append(util)

        def avg(xs):
            return round(sum(xs) / len(xs), 1) if xs else None

        points = []
        gpu_ids = sorted({i for a in agg.values() for i in a["per"]})
        for b in sorted(agg):
            a = agg[b]
            points.append(
                {
                    "ts": round(since + (b + 0.5) * width, 1),
                    "cpu": avg(a["cpu"]),
                    "mem": avg(a["mem"]),
                    "gpu_util": avg(a["gu"]),
                    "gpu_mem": avg(a["gm"]),
                    "per_gpu": [avg(a["per"].get(i, [])) for i in gpu_ids],
                }
            )
        return {"since": since, "bucket_sec": width, "gpu_ids": gpu_ids, "points": points}

    def add_event(self, server: str, level: str, kind: str, message: str, ts: float | None = None) -> None:
        ts = ts or time.time()
        with self._lock:
            self._db.execute(
                "INSERT INTO events (ts, server, level, kind, message) VALUES (?,?,?,?,?)",
                (ts, server, level, kind, message),
            )
            self._db.commit()
        for fn in self.listeners:
            try:
                fn(ts, server, level, kind, message)
            except Exception:  # a broken listener must never break collection
                pass

    # ------------------------------------------------------------ notes
    def notes(self, kind: str | None = None, server: str | None = None, key: str | None = None, q: str | None = None) -> list[dict]:
        sql, args = "SELECT * FROM notes WHERE 1=1", []
        for col, val in (("kind", kind), ("server", server), ("key", key)):
            if val is not None:
                sql += f" AND {col}=?"
                args.append(val)
        if q:
            sql += " AND (text LIKE ? OR label LIKE ?)"
            args += [f"%{q}%", f"%{q}%"]
        sql += " ORDER BY updated DESC LIMIT 1000"
        with self._lock:
            return [dict(r) for r in self._db.execute(sql, args).fetchall()]

    def add_note(self, kind: str, server: str, key: str, label: str, text: str) -> dict:
        now = time.time()
        with self._lock:
            cur = self._db.execute(
                "INSERT INTO notes (created, updated, kind, server, key, label, text) VALUES (?,?,?,?,?,?,?)",
                (now, now, kind, server, key, label, text),
            )
            self._db.commit()
            return dict(self._db.execute("SELECT * FROM notes WHERE id=?", (cur.lastrowid,)).fetchone())

    def update_note(self, note_id: int, text: str) -> dict | None:
        with self._lock:
            self._db.execute("UPDATE notes SET text=?, updated=? WHERE id=?", (text, time.time(), note_id))
            self._db.commit()
            r = self._db.execute("SELECT * FROM notes WHERE id=?", (note_id,)).fetchone()
            return dict(r) if r else None

    def delete_note(self, note_id: int) -> bool:
        with self._lock:
            cur = self._db.execute("DELETE FROM notes WHERE id=?", (note_id,))
            self._db.commit()
            return cur.rowcount > 0

    def note_counts(self) -> dict[str, int]:
        """'kind|server|key' -> number of notes (for badges)."""
        with self._lock:
            rows = self._db.execute("SELECT kind, server, key, COUNT(*) n FROM notes GROUP BY kind, server, key").fetchall()
        return {f"{r['kind']}|{r['server']}|{r['key']}": r["n"] for r in rows}

    # ------------------------------------------------------------ documents (references, views, experiments, local projects)
    def docs(self, kind: str) -> list[dict]:
        with self._lock:
            rows = self._db.execute("SELECT * FROM docs WHERE kind=? ORDER BY created", (kind,)).fetchall()
        return [{**json.loads(r["data"]), "id": f"db:{r['id']}", "created": r["created"], "updated": r["updated"], "editable": True} for r in rows]

    def add_doc(self, kind: str, data: dict) -> str:
        now = time.time()
        with self._lock:
            cur = self._db.execute("INSERT INTO docs (kind, created, updated, data) VALUES (?,?,?,?)", (kind, now, now, json.dumps(data, ensure_ascii=False)))
            self._db.commit()
            return f"db:{cur.lastrowid}"

    def update_doc(self, kind: str, doc_id: str, data: dict) -> bool:
        with self._lock:
            cur = self._db.execute("UPDATE docs SET data=?, updated=? WHERE id=? AND kind=?",
                                   (json.dumps(data, ensure_ascii=False), time.time(), _doc_num(doc_id), kind))
            self._db.commit()
            return cur.rowcount > 0

    def delete_doc(self, kind: str, doc_id: str) -> bool:
        with self._lock:
            cur = self._db.execute("DELETE FROM docs WHERE id=? AND kind=?", (_doc_num(doc_id), kind))
            self._db.commit()
            return cur.rowcount > 0

    # ------------------------------------------------------------ settings
    def get_kv(self, k: str) -> str | None:
        with self._lock:
            r = self._db.execute("SELECT v FROM kv WHERE k=?", (k,)).fetchone()
        return r["v"] if r else None

    def set_kv(self, k: str, v: str) -> None:
        with self._lock:
            self._db.execute("INSERT INTO kv (k, v) VALUES (?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v", (k, v))
            self._db.commit()

    def events(self, limit: int = 50, server: str | None = None) -> list[dict]:
        q = "SELECT * FROM events"
        args: list = []
        if server:
            q += " WHERE server=?"
            args.append(server)
        q += " ORDER BY ts DESC LIMIT ?"
        args.append(limit)
        with self._lock:
            return [dict(r) for r in self._db.execute(q, args).fetchall()]

    def load_runs(self, server: str) -> dict[str, dict]:
        with self._lock:
            rows = self._db.execute("SELECT * FROM runs WHERE server=?", (server,)).fetchall()
        return {r["path"]: dict(r) for r in rows}

    def save_runs(self, records: list[dict]) -> None:
        if not records:
            return
        with self._lock:
            self._db.executemany(
                "INSERT INTO runs (server, path, status, started_at, ended_at, first_seen, cmd) VALUES (?,?,?,?,?,?,?) "
                "ON CONFLICT(server, path) DO UPDATE SET status=excluded.status, started_at=excluded.started_at, "
                "ended_at=excluded.ended_at, cmd=excluded.cmd",
                [(r["server"], r["path"], r["status"], r["started_at"], r["ended_at"], r["first_seen"], r["cmd"]) for r in records],
            )
            self._db.commit()

    def prune(self, retention_days: int) -> None:
        cutoff = time.time() - retention_days * 86400
        with self._lock:
            self._db.execute("DELETE FROM samples WHERE ts<?", (cutoff,))
            self._db.execute("DELETE FROM events WHERE ts<?", (cutoff - 23 * 86400,))  # keep events 30d
            self._db.commit()


def _doc_num(doc_id: str) -> int:
    try:
        return int(str(doc_id).removeprefix("db:"))
    except ValueError:
        return -1
