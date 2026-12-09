"""Checkpoints, evaluation results, media files and disk usage (all read-only)."""
from __future__ import annotations

import re
import shlex

from .config import Project
from .runs import _q

# ------------------------------------------------------------------ checkpoints
CKPT_FILES = ("trainer_state.json", "launch_cmd.txt", "results.json", "model.safetensors.index.json")


def build_ckpt_script(projects: list[Project]) -> str:
    lines = ["export LC_ALL=C"]
    names = " -o ".join(f"-name {shlex.quote(n)}" for n in CKPT_FILES) + " -o -name 'model*.safetensors'"
    for i, pr in enumerate(projects):
        if not pr.checkpoint_dirs:
            continue
        lines.append(f"if R=$(cd {_q(pr.root)} 2>/dev/null && pwd -P); then")
        for d in pr.checkpoint_dirs:
            lines.append(
                f'  [ -d "$R"/{shlex.quote(d)} ] && find "$R"/{shlex.quote(d)} -maxdepth 4 '
                f"\\( -type d \\( -name 'checkpoint-*' -o -name 'evaluation_*' \\) -o -type f \\( {names} \\) \\) "
                f"-printf '{i}\\t%y\\t%s\\t%T@\\t%p\\n' 2>/dev/null | head -n 5000"
            )
        lines.append("fi")
    lines.append("echo '@@END'")
    return "\n".join(lines) + "\n"


_STEP = re.compile(r"checkpoint-(\d+)$")


def parse_ckpt_scan(text: str, roots: dict[int, str], projects: list[Project]) -> list[dict]:
    if "@@END" not in text:
        raise ValueError("checkpoint scan truncated")
    entries = []
    for line in text.splitlines():
        p = line.split("\t", 4)
        if len(p) == 5 and p[0].isdigit():
            entries.append({"project": int(p[0]), "type": p[1], "size": int(p[2]), "mtime": float(p[3]), "path": p[4]})

    models: dict[str, dict] = {}

    def model(path: str, pi: int) -> dict:
        m = models.get(path)
        if m is None:
            pr = projects[pi]
            root = roots.get(pi, "")
            base = next((f"{root}/{d.rstrip('/')}" for d in pr.checkpoint_dirs if path.startswith(f"{root}/{d.rstrip('/')}/")), root)
            m = models[path] = {
                "path": path,
                "name": path[len(base) + 1:] if path.startswith(base + "/") else path.rsplit("/", 1)[-1],
                "project": pr.name,
                "root": root,
                "checkpoints": {},
                "evals": {},
                "weights_bytes": 0,
                "has_weights": False,
                "trainer_state": None,
                "launch_cmd": None,
                "mtime": 0.0,
            }
        return m

    def split(path: str) -> tuple[str, str]:
        d, _, n = path.rpartition("/")
        return d, n

    for e in entries:
        path, pi = e["path"], e["project"]
        parent, name = split(path)
        gp, pname = split(parent)
        if e["type"] == "d":
            if name.startswith("checkpoint-"):
                m = model(parent, pi)
                ck = m["checkpoints"].setdefault(path, {"path": path, "name": name, "step": None, "mtime": e["mtime"], "trainer_state": None, "weights_bytes": 0})
                sm = _STEP.search(name)
                ck["step"] = int(sm.group(1)) if sm else None
                ck["mtime"] = max(ck["mtime"], e["mtime"])
            elif name.startswith("evaluation_"):
                owner = gp if pname.startswith("checkpoint-") else parent
                m = model(owner, pi)
                m["evals"].setdefault(path, {"path": path, "name": name, "checkpoint": pname if owner == gp else None,
                                             "results": None, "mtime": e["mtime"]})
            continue
        # files
        if pname.startswith("evaluation_") and name == "results.json":
            owner_dir = split(gp)
            owner = owner_dir[0] if owner_dir[1].startswith("checkpoint-") else gp
            m = model(owner, pi)
            ev = m["evals"].setdefault(parent, {"path": parent, "name": pname, "checkpoint": None, "results": None, "mtime": e["mtime"]})
            ev["results"] = path
            ev["mtime"] = max(ev["mtime"], e["mtime"])
            continue
        if pname.startswith("checkpoint-"):
            m = model(gp, pi)
            ck = m["checkpoints"].setdefault(parent, {"path": parent, "name": pname, "step": None, "mtime": e["mtime"], "trainer_state": None, "weights_bytes": 0})
            sm = _STEP.search(pname)
            ck["step"] = int(sm.group(1)) if sm else None
            if name == "trainer_state.json":
                ck["trainer_state"] = path
            elif name.endswith(".safetensors"):
                ck["weights_bytes"] += e["size"]
            ck["mtime"] = max(ck["mtime"], e["mtime"])
            continue
        if name in ("trainer_state.json", "launch_cmd.txt") or name.endswith(".safetensors") or name == "model.safetensors.index.json":
            m = model(parent, pi)
            if name == "trainer_state.json":
                m["trainer_state"] = path
            elif name == "launch_cmd.txt":
                m["launch_cmd"] = path
            elif name.endswith(".safetensors"):
                m["has_weights"] = True
                m["weights_bytes"] += e["size"]
            m["mtime"] = max(m["mtime"], e["mtime"])

    out = []
    for m in models.values():
        cks = sorted(m["checkpoints"].values(), key=lambda c: (c["step"] is None, c["step"] or 0))
        evs = sorted(m["evals"].values(), key=lambda v: v["name"])
        # trainer_state: the model's own, else the newest checkpoint's
        state = m["trainer_state"] or next((c["trainer_state"] for c in reversed(cks) if c["trainer_state"]), None)
        mtime = max([m["mtime"]] + [c["mtime"] for c in cks] + [v["mtime"] for v in evs])
        out.append({**m, "checkpoints": cks, "evals": evs, "trainer_state": state, "mtime": mtime,
                    "latest_step": next((c["step"] for c in reversed(cks) if c["step"] is not None), None)})
    out.sort(key=lambda m: -m["mtime"])
    return out


def build_cat_script(paths: list[str], max_bytes: int = 8 * 1024 * 1024) -> str:
    out = ["export LC_ALL=C"]
    for i, p in enumerate(paths):
        out.append(f"printf '\\n@@F\\t{i}\\n'; head -c {int(max_bytes)} {shlex.quote(p)} 2>/dev/null")
    out.append("printf '\\n@@END\\n'")
    return "\n".join(out) + "\n"


def parse_cat(text: str, paths: list[str]) -> dict[str, str]:
    out = {}
    parts = re.split(r"\n@@F\t(\d+)\n", "\n" + text)
    for j in range(1, len(parts) - 1, 2):
        i = int(parts[j])
        if i < len(paths):
            out[paths[i]] = parts[j + 1].split("\n@@END\n")[0]
    return out


# ------------------------------------------------------------------ media
MEDIA_EXT = ("mp4", "webm", "mov", "png", "jpg", "jpeg", "gif", "webp")
MIME = {"mp4": "video/mp4", "webm": "video/webm", "mov": "video/quicktime", "png": "image/png", "jpg": "image/jpeg",
        "jpeg": "image/jpeg", "gif": "image/gif", "webp": "image/webp"}


def build_media_script(dirs: list[str], limit: int = 5000) -> str:
    names = " -o ".join(f"-iname '*.{e}'" for e in MEDIA_EXT)
    out = ["export LC_ALL=C"]
    for d in dirs:
        out.append(
            f"[ -d {shlex.quote(d)} ] && find {shlex.quote(d)} -maxdepth 3 -type f \\( {names} \\) "
            f"-printf '%s\\t%T@\\t%p\\n' 2>/dev/null | head -n {int(limit)}"
        )
    out.append("echo '@@END'")
    return "\n".join(out) + "\n"


def _natural(s: str):
    return [int(t) if t.isdigit() else t.lower() for t in re.split(r"(\d+)", s)]


def parse_media(text: str) -> list[dict]:
    if "@@END" not in text:
        raise ValueError("media listing truncated")
    seen, out = set(), []
    for line in text.splitlines():
        p = line.split("\t", 2)
        if len(p) == 3 and p[0].isdigit() and p[2] not in seen:
            seen.add(p[2])
            ext = p[2].rsplit(".", 1)[-1].lower()
            out.append({"path": p[2], "size": int(p[0]), "mtime": float(p[1]),
                        "kind": "video" if MIME.get(ext, "").startswith("video") else "image"})
    out.sort(key=lambda m: _natural(m["path"]))
    return out


def media_dirs(project: Project, run: dict) -> list[str]:
    """Expand the project's media templates for a run.
    {dir}: the run log's directory; {name}/{stage}: run name / stage; relative paths are under root."""
    log_dir = run["path"] if run["kind"] == "tensorboard" else run["path"].rsplit("/", 1)[0]
    out = []
    for t in project.media:
        p = t.replace("{dir}", log_dir).replace("{name}", run["name"]).replace("{stage}", run["stage"])
        if not p.startswith("/"):
            p = f"{run['root']}/{p}"
        if p not in out:
            out.append(p)
    return out


def build_range_script(path: str, start: int, length: int) -> str:
    p = shlex.quote(path)
    return f"""export LC_ALL=C
f={p}
[ -f "$f" ] || {{ echo '@@ERR notfound'; exit 0; }}
echo "@@SIZE $(stat -c %s "$f")"
echo '@@DATA'
tail -c +{int(start) + 1} "$f" | head -c {int(length)}
"""


def parse_range(raw: bytes) -> tuple[int, bytes]:
    head, sep, data = raw.partition(b"@@DATA\n")
    if not sep:
        if b"@@ERR notfound" in raw:
            raise FileNotFoundError
        raise ValueError("range read truncated")
    size = int(head.decode().split("@@SIZE ", 1)[1].split("\n", 1)[0])
    return size, data


# ------------------------------------------------------------------ disk usage
def build_du_script(projects: list[Project]) -> str:
    lines = ["export LC_ALL=C"]
    for i, pr in enumerate(projects):
        lines.append(f"if R=$(cd {_q(pr.root)} 2>/dev/null && pwd -P); then")
        # low priority, bounded time: this can be slow on large data dirs
        lines.append(f"  timeout 600 nice -n 19 du -k --max-depth=1 \"$R\" 2>/dev/null | sed 's/^/{i}\\t/'")
        lines.append("fi")
    lines.append("echo '@@END'")
    return "\n".join(lines) + "\n"


def parse_du(text: str, roots: dict[int, str]) -> dict[int, dict]:
    out: dict[int, dict] = {}
    for line in text.splitlines():
        p = line.split("\t", 2)
        if len(p) != 3 or not p[0].isdigit() or not p[1].isdigit():
            continue
        i, kb, path = int(p[0]), int(p[1]), p[2]
        root = roots.get(i)
        d = out.setdefault(i, {"total": None, "dirs": []})
        if path == root:
            d["total"] = kb * 1024
        else:
            d["dirs"].append({"name": path.rsplit("/", 1)[-1], "bytes": kb * 1024})
    for d in out.values():
        d["dirs"].sort(key=lambda x: -x["bytes"])
    return out
