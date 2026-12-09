"""Notes and desktop notification settings."""
from __future__ import annotations

from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel, Field

from .notify import KINDS

router = APIRouter()
# ------------------------------------------------------------------ notes
class NoteIn(BaseModel):
    kind: str = Field(pattern="^(run|model|project|server|free|experiment|result)$")
    server: str = ""
    key: str = ""
    label: str = ""
    text: str = Field(min_length=1, max_length=100_000)


class NoteEdit(BaseModel):
    text: str = Field(min_length=1, max_length=100_000)


@router.get("/api/notes")
def list_notes(request: Request, kind: str | None = None, server: str | None = None, key: str | None = None, q: str | None = None):
    return request.app.state.store.notes(kind, server, key, q)


@router.get("/api/notes/counts")
def note_counts(request: Request):
    return request.app.state.store.note_counts()


@router.post("/api/notes")
def add_note(request: Request, n: NoteIn):
    return request.app.state.store.add_note(n.kind, n.server, n.key, n.label, n.text.strip())


@router.put("/api/notes/{note_id}")
def edit_note(request: Request, note_id: int, n: NoteEdit):
    r = request.app.state.store.update_note(note_id, n.text.strip())
    if r is None:
        raise HTTPException(404, "笔记不存在")
    return r


@router.delete("/api/notes/{note_id}")
def delete_note(request: Request, note_id: int):
    if not request.app.state.store.delete_note(note_id):
        raise HTTPException(404, "笔记不存在")
    return {"ok": True}


# ------------------------------------------------------------------ notifications
class NotifyIn(BaseModel):
    desktop: bool
    kinds: list[str]


@router.get("/api/notify")
def get_notify(request: Request):
    n = request.app.state.notifier
    return {**n.settings(), "available": n.available, "binary": n.binary, "last_error": n.last_error,
            "all_kinds": [{"kind": k, "label": v} for k, v in KINDS.items()]}


@router.put("/api/notify")
def put_notify(request: Request, body: NotifyIn):
    request.app.state.notifier.save(body.desktop, body.kinds)
    return get_notify(request)


@router.post("/api/notify/test")
def test_notify(request: Request):
    n = request.app.state.notifier
    ok = n.send("expdash · 测试通知", "桌面通知工作正常。任务失败、卡住、完成等事件会这样提醒你。", "normal")
    return {"ok": ok, "error": n.last_error}
