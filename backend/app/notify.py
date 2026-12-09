"""Desktop notifications on this machine via `notify-send` (never on the servers)."""
from __future__ import annotations

import json
import logging
import os
import shutil
import subprocess
import time
from collections import deque

log = logging.getLogger("expdash.notify")

KINDS = {
    "run_failed": "任务失败",
    "run_stalled": "任务疑似卡住",
    "run_done": "任务完成",
    "run_ended": "任务结束（未识别到成功标志）",
    "run_start": "任务开始",
    "eval_done": "评测结果生成",
    "model_new": "新的模型目录",
    "offline": "服务器断开",
    "online": "服务器恢复连接",
    "disk": "磁盘超过阈值",
    "proc_end": "我的 GPU 进程结束",
    "proc_start": "我的 GPU 进程启动",
    "job_started": "排队的任务已启动",
    "job_failed": "排队的任务启动失败",
}
DEFAULT_KINDS = ["run_failed", "run_stalled", "run_done", "eval_done", "offline", "disk", "job_started", "job_failed"]
RATE = 6           # at most this many notifications ...
RATE_WINDOW = 60   # ... per minute; the rest are summarised in one notification
MAX_AGE = 120      # ignore back-dated events (e.g. demo backfill)


class Notifier:
    def __init__(self, store, mock: bool = False):
        self.store = store
        self.mock = mock
        self.binary = shutil.which("notify-send")
        self.sent: deque[float] = deque()
        self.suppressed = 0
        self.last_error: str | None = None
        store.listeners.append(self.on_event)

    @property
    def available(self) -> bool:
        has_session = any(os.environ.get(k) for k in ("DISPLAY", "WAYLAND_DISPLAY", "DBUS_SESSION_BUS_ADDRESS"))
        return bool(self.binary) and has_session

    def settings(self) -> dict:
        raw = self.store.get_kv("notify")
        s = json.loads(raw) if raw else {}
        return {
            "desktop": bool(s.get("desktop", self.available and not self.mock)),
            "kinds": [k for k in s.get("kinds", DEFAULT_KINDS) if k in KINDS],
        }

    def save(self, desktop: bool, kinds: list[str]) -> dict:
        self.store.set_kv("notify", json.dumps({"desktop": bool(desktop), "kinds": [k for k in kinds if k in KINDS]}))
        return self.settings()

    def on_event(self, ts: float, server: str, level: str, kind: str, message: str) -> None:
        if time.time() - ts > MAX_AGE:
            return
        s = self.settings()
        if not s["desktop"] or kind not in s["kinds"]:
            return
        now = time.time()
        while self.sent and now - self.sent[0] > RATE_WINDOW:
            self.sent.popleft()
        if len(self.sent) >= RATE:
            self.suppressed += 1
            return
        if self.suppressed:
            self.send("expdash", f"另有 {self.suppressed} 条通知被合并，请在总览页查看事件", "normal")
            self.suppressed = 0
        urgency = {"error": "critical", "warn": "normal"}.get(level, "low")
        self.send(f"expdash · {server} · {KINDS.get(kind, kind)}", message, urgency)

    def send(self, title: str, body: str, urgency: str = "normal") -> bool:
        if not self.available:
            self.last_error = "没有找到 notify-send 或桌面会话"
            return False
        self.sent.append(time.time())
        try:
            # argument list, no shell: titles/messages come from log contents
            subprocess.Popen(
                [self.binary, "-a", "expdash", "-u", urgency, "--", title[:200], body[:500]],
                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True,
            )
            self.last_error = None
            return True
        except OSError as e:
            self.last_error = str(e)
            log.warning("notify-send failed: %s", e)
            return False
