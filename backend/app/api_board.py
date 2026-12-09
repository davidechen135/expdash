"""Boards (拼版), read-only remote file browsing/preview, and local uploads.

Boards and uploads are stored only on this machine. Remote files are read with
`readlink`/`find`/`stat`/`tail`/`head` and only inside a server's `workdirs` and project roots.
"""
from __future__ import annotations

import json
import mimetypes
import re
import shlex
import time
import uuid
from pathlib import Path

from fastapi import APIRouter, HTTPException, Query, Request
from fastapi.responses import FileResponse, Response
from pydantic import BaseModel, Field

from .config import DATA_DIR
from .results import extract
from .runner import ProbeError
from .runs import _q

router = APIRouter()

CHUNK = 4 * 1024 * 1024          # one Range request = one SSH round trip of at most this much
WHOLE_MAX = 64 * 1024 * 1024     # documents (docx, pdf, md…) are fetched whole, up to this size
PARSE_MAX = 4 * 1024 * 1024
UPLOAD_MAX = 2 * 1024 * 1024 * 1024
UPLOAD_DIR = DATA_DIR / "uploads"

EXTRA_MIME = {
    "md": "text/markdown", "markdown": "text/markdown", "log": "text/plain", "txt": "text/plain", "out": "text/plain",
    "py": "text/plain", "sh": "text/plain", "yaml": "text/plain", "yml": "text/plain", "toml": "text/plain",
    "jsonl": "text/plain", "csv": "text/csv", "tsv": "text/plain", "json": "application/json",
    "mp4": "video/mp4", "webm": "video/webm", "mov": "video/quicktime", "mkv": "video/x-matroska", "m4v": "video/mp4",
    "mp3": "audio/mpeg", "wav": "audio/wav", "ogg": "audio/ogg", "flac": "audio/flac",
    "pdf": "application/pdf", "png": "image/png", "jpg": "image/jpeg", "jpeg": "image/jpeg", "gif": "image/gif",
    "webp": "image/webp", "svg": "image/svg+xml", "bmp": "image/bmp",
    "docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "html": "text/html", "htm": "text/html",
}
# Never let a previewed file run script on our origin: everything except media and PDF is served sandboxed.
_NO_SANDBOX = ("image/", "video/", "audio/", "application/pdf")


def mime_for(name: str) -> str:
    ext = name.rsplit(".", 1)[-1].lower() if "." in name else ""
    return EXTRA_MIME.get(ext) or mimetypes.guess_type(name)[0] or "application/octet-stream"


def _safe_headers(mime: str) -> dict:
    h = {"X-Content-Type-Options": "nosniff", "Cache-Control": "private, max-age=60"}
    if not mime.startswith(_NO_SANDBOX) or mime == "image/svg+xml":
        h["Content-Security-Policy"] = "sandbox"
    return h


# ====================================================================== boards
class BoardIn(BaseModel):
    name: str = Field(min_length=1, max_length=120)
    rows: list[dict] = Field(default_factory=list, max_length=200)


def _store(request: Request):
    return request.app.state.store


def _check_size(b: BoardIn):
    if len(json.dumps(b.rows, ensure_ascii=False)) > 2_000_000:
        raise HTTPException(413, "拼版内容太大")


@router.get("/api/boards")
def boards(request: Request):
    out = _store(request).docs("board")
    return [{"id": b["id"], "name": b["name"], "updated": b["updated"], "created": b["created"],
             "panels": sum(len(r.get("cols") or []) for r in b.get("rows") or [])} for b in out]


@router.get("/api/boards/{bid}")
def board(request: Request, bid: str):
    b = next((x for x in _store(request).docs("board") if x["id"] == bid), None)
    if b is None:
        raise HTTPException(404, "拼版不存在")
    return b


@router.post("/api/boards")
def add_board(request: Request, b: BoardIn):
    _check_size(b)
    return {"id": _store(request).add_doc("board", b.model_dump())}


@router.put("/api/boards/{bid}")
def edit_board(request: Request, bid: str, b: BoardIn):
    _check_size(b)
    if not _store(request).update_doc("board", bid, b.model_dump()):
        raise HTTPException(404, "拼版不存在")
    return {"ok": True}


@router.delete("/api/boards/{bid}")
def delete_board(request: Request, bid: str):
    if not _store(request).delete_doc("board", bid):
        raise HTTPException(404, "拼版不存在")
    return {"ok": True}


# ====================================================================== remote files (read-only)
def fs_roots(cfg) -> list[str]:
    roots = [*cfg.workdirs, *(p.root for p in cfg.projects)]
    return list(dict.fromkeys(r.rstrip("/") or "/" for r in roots if r))


def _server(request: Request, server: str):
    try:
        cfg = request.app.state.cfg.server(server)
    except Exception:
        raise HTTPException(404, f"没有服务器 {server}")
    if not cfg.enabled:
        raise HTTPException(403, f"{server} 已停用，不读取它的文件")
    if not fs_roots(cfg):
        raise HTTPException(403, f"{server} 没有配置 workdirs 或项目目录，不能浏览文件")
    return cfg


def _check_path(path: str) -> str:
    if not path or "\x00" in path or "\n" in path or len(path) > 4096:
        raise HTTPException(400, "路径不合法")
    if any(part == ".." for part in path.split("/")):
        raise HTTPException(400, "路径里不能有 ..")
    if not (path.startswith("/") or path == "~" or path.startswith("~/")):
        raise HTTPException(400, "需要绝对路径（或 ~/ 开头）")
    return path


def build_guard(roots: list[str], path: str, op: dict) -> str:
    """Shell prelude: $p is the path as given, $f its resolved form; exit unless either lies inside a root.

    The first line is a no-op carrying the request as JSON (used by the demo-data mode)."""
    lines = [": " + shlex.quote("@@FS " + json.dumps({**op, "path": path})), "export LC_ALL=C",
             f"p={_q(path)}", 'f=$(readlink -f -- "$p" 2>/dev/null) || f=""', "ok=0"]
    for r in roots:
        q = _q(r)
        lines.append(f'L=$(cd {q} 2>/dev/null && pwd -L) && case "$p/" in "$L"/*) ok=1;; esac')
        lines.append(f'R=$(cd {q} 2>/dev/null && pwd -P) && case "$f/" in "$R"/*) ok=1;; esac')
    lines.append('[ "$ok" = 1 ] || { echo "@@ERR denied"; exit 0; }')
    lines.append('[ -e "$p" ] || { echo "@@ERR notfound"; exit 0; }')
    return "\n".join(lines) + "\n"


def build_ls_script(roots: list[str], path: str, limit: int = 3000) -> str:
    return build_guard(roots, path, {"op": "ls"}) + (
        '[ -d "$p" ] || { echo "@@ERR notdir"; exit 0; }\n'
        'echo "@@DIR $(cd "$p" && pwd -L)"\n'
        f'find "$p"/ -mindepth 1 -maxdepth 1 -printf \'%Y\\t%s\\t%T@\\t%f\\n\' 2>/dev/null | head -n {int(limit)}\n'
        "echo '@@END'\n"
    )


def parse_ls(text: str) -> dict:
    _raise_err(text)
    if "@@END" not in text:
        raise HTTPException(502, "目录列表不完整")
    d, items = "", []
    for line in text.splitlines():
        if line.startswith("@@DIR "):
            d = line[6:]
            continue
        p = line.split("\t", 3)
        if len(p) == 4 and p[0] in ("d", "f", "l", "N", "L"):
            try:
                items.append({"name": p[3], "dir": p[0] == "d", "size": int(p[1]), "mtime": float(p[2])})
            except ValueError:
                continue
    items.sort(key=lambda x: (not x["dir"], x["name"].lower()))
    return {"path": d, "items": items}


def build_read_script(roots: list[str], path: str, start: int, length: int, whole_max: int | None = None) -> str:
    cap = f'[ "$s" -gt {int(whole_max)} ] && {{ echo "@@SIZE $s"; echo "@@ERR toolarge"; exit 0; }}\n' if whole_max else ""
    return build_guard(roots, path, {"op": "read", "start": start, "length": length}) + (
        '[ -f "$p" ] || { echo "@@ERR notfile"; exit 0; }\n'
        's=$(stat -L -c %s "$p")\n' + cap +
        'echo "@@SIZE $s"\n'
        "echo '@@DATA'\n"
        f'tail -c +{int(start) + 1} "$p" | head -c {int(length)}\n'
    )


_ERRS = {"denied": (403, "只能读取 workdirs 和项目目录里的文件"), "notfound": (404, "文件不存在"),
         "notdir": (400, "不是目录"), "notfile": (400, "不是普通文件"), "toolarge": (413, f"文件超过 {WHOLE_MAX >> 20} MB，不能整体预览")}


def _raise_err(head: str | bytes):
    if isinstance(head, bytes):
        head = head[:4096].decode(errors="replace")
    m = re.search(r"^@@ERR (\w+)", head, re.M)
    if m:
        code, msg = _ERRS.get(m.group(1), (502, m.group(1)))
        raise HTTPException(code, msg)


def parse_read(raw: bytes) -> tuple[int, bytes]:
    head, sep, data = raw.partition(b"@@DATA\n")
    if not sep:
        _raise_err(raw)
        raise HTTPException(502, "读取不完整")
    _raise_err(head)
    size = int(head.decode().split("@@SIZE ", 1)[1].split("\n", 1)[0])
    return size, data


async def _exec(request: Request, cfg, script: str, raw: bool = False, timeout: float = 60):
    try:
        return await request.app.state.poller.exec(cfg, script, timeout=timeout, raw=raw)
    except ProbeError as e:
        raise HTTPException(502, str(e))


@router.get("/api/fs/roots")
def roots(request: Request):
    out = []
    for s in request.app.state.cfg.servers:
        if s.enabled and fs_roots(s):
            out.append({"server": s.name, "label": s.label, "roots": fs_roots(s)})
    return out


@router.get("/api/fs/ls")
async def ls(request: Request, server: str, path: str):
    cfg = _server(request, server)
    out = await _exec(request, cfg, build_ls_script(fs_roots(cfg), _check_path(path)))
    return parse_ls(out)


_RANGE = re.compile(r"bytes=(\d*)-(\d*)")


@router.get("/api/fs/raw")
async def raw(request: Request, server: str, path: str):
    """Stream a remote file. Range requests (video seeking) read one chunk per request; otherwise the whole file."""
    cfg = _server(request, server)
    path = _check_path(path)
    mime = mime_for(path)
    headers = {"Accept-Ranges": "bytes", **_safe_headers(mime)}
    rng = request.headers.get("range")
    m = _RANGE.match(rng.strip()) if rng else None
    if m and (m.group(1) or m.group(2)):
        if m.group(1):
            start = int(m.group(1))
            end = int(m.group(2)) if m.group(2) else None
        else:  # suffix range: last N bytes — needs the size first
            size, _d = parse_read(await _exec(request, cfg, build_read_script(fs_roots(cfg), path, 0, 0), raw=True))
            start, end = max(0, size - int(m.group(2))), size - 1
        length = CHUNK if end is None else max(0, min(end - start + 1, CHUNK))
        size, data = parse_read(await _exec(request, cfg, build_read_script(fs_roots(cfg), path, start, length), raw=True))
        if start >= size and size > 0:
            return Response(status_code=416, headers={"Content-Range": f"bytes */{size}"})
        headers["Content-Range"] = f"bytes {start}-{start + len(data) - 1}/{size}"
        return Response(data, status_code=206, media_type=mime, headers=headers)
    size, data = parse_read(await _exec(request, cfg, build_read_script(fs_roots(cfg), path, 0, WHOLE_MAX, WHOLE_MAX), raw=True, timeout=180))
    return Response(data, media_type=mime, headers=headers)


@router.get("/api/fs/parse")
async def parse(request: Request, server: str, path: str):
    """Structured view (tables, numbers) of a json/yaml/csv/md/txt file, same parser as the results page."""
    cfg = _server(request, server)
    path = _check_path(path)
    size, data = parse_read(await _exec(request, cfg, build_read_script(fs_roots(cfg), path, 0, PARSE_MAX), raw=True))
    return {"size": size, "truncated": size > len(data), "parsed": extract(path, data.decode(errors="replace"))}


# ====================================================================== local uploads
_SAFE = re.compile(r"[^\w.\-一-鿿 ()+@]+")


def _uploads(request: Request) -> list[dict]:
    return _store(request).docs("upload")


def _upload(request: Request, uid: str) -> dict:
    u = next((x for x in _uploads(request) if x["id"] == uid), None)
    if u is None:
        raise HTTPException(404, "上传的文件不存在")
    return u


@router.get("/api/uploads")
def uploads(request: Request):
    return [{k: u[k] for k in ("id", "name", "size", "mime", "created")} for u in reversed(_uploads(request))]


@router.post("/api/uploads")
async def upload(request: Request, name: str = Query(..., min_length=1, max_length=255)):
    """Raw request body = file content (no multipart). Saved under ~/.cache/expdash/uploads/."""
    safe = _SAFE.sub("_", name.replace("/", "_")).strip(" .") or "file"
    d = UPLOAD_DIR / uuid.uuid4().hex
    d.mkdir(parents=True, exist_ok=True)
    dest = d / safe
    size = 0
    try:
        with dest.open("wb") as fh:
            async for chunk in request.stream():
                size += len(chunk)
                if size > UPLOAD_MAX:
                    raise HTTPException(413, f"文件超过 {UPLOAD_MAX >> 30} GB")
                fh.write(chunk)
    except BaseException:
        dest.unlink(missing_ok=True)
        d.rmdir()
        raise
    uid = _store(request).add_doc("upload", {"name": safe, "size": size, "mime": mime_for(safe),
                                             "file": str(dest.relative_to(UPLOAD_DIR)), "uploaded": time.time()})
    return {"id": uid, "name": safe, "size": size}


@router.get("/api/uploads/{uid}/raw")
def upload_raw(request: Request, uid: str):
    u = _upload(request, uid)
    p = (UPLOAD_DIR / u["file"]).resolve()
    if UPLOAD_DIR.resolve() not in p.parents or not p.is_file():
        raise HTTPException(404, "文件已不在本机")
    return FileResponse(p, media_type=u["mime"], headers=_safe_headers(u["mime"]),
                        content_disposition_type="inline", filename=u["name"])


@router.get("/api/uploads/{uid}/parse")
def upload_parse(request: Request, uid: str):
    u = _upload(request, uid)
    p = UPLOAD_DIR / u["file"]
    data = p.read_bytes()[:PARSE_MAX]
    return {"size": u["size"], "truncated": u["size"] > len(data), "parsed": extract(u["name"], data.decode(errors="replace"))}


@router.delete("/api/uploads/{uid}")
def delete_upload(request: Request, uid: str):
    u = _upload(request, uid)
    p = (UPLOAD_DIR / u["file"]).resolve()
    if UPLOAD_DIR.resolve() in p.parents:
        p.unlink(missing_ok=True)
        try:
            p.parent.rmdir()
        except OSError:
            pass
    _store(request).delete_doc("upload", uid)
    return {"ok": True}
