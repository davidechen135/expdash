"""In-memory caches shared by the API and the background indexer."""
from __future__ import annotations


class Caches:
    def __init__(self):
        self.logs: dict = {}    # (server, log path) -> LogMetrics
        self.tb: dict = {}      # (server, event file) -> {offset, series}
        self.state: dict = {}   # (server, trainer_state path) -> (mtime, series, meta)
        self.media: dict[str, set[str]] = {}  # server -> allowed media paths
        self.files: dict = {}   # (server, path) -> (mtime, size, text)
