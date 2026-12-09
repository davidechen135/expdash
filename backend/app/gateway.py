"""Agent gateway: a second, tiny HTTP listener that the SSH reverse tunnels point at.

Agents on the servers reach expdash only through this. It exposes the job queue and the platform rules and nothing else — list, validate,
submit (always as source "agent", so it waits for approval unless the user turned that off), start right away on idle
GPUs (only if the user allowed it in Settings) and cancel agent jobs.
No approving, no settings, no file reading, no assistant, no notes or boards. Listens on 127.0.0.1 only.
"""
from __future__ import annotations

import asyncio
import logging
import os

from fastapi import FastAPI, Request

from . import api_jobs

log = logging.getLogger("expdash.gateway")
KIND = "agent"


def gateway_port() -> int:
    return int(os.environ.get("EXPDASH_GATEWAY_PORT") or int(os.environ.get("EXPDASH_PORT", "8787")) + 10)


def build_gateway(main_app) -> FastAPI:
    gw = FastAPI(title="expdash agent gateway", docs_url=None, redoc_url=None, openapi_url=None)
    gw.state = main_app.state  # share cfg / store / poller / jobs with the main app

    @gw.get("/api/jobs")
    def list_jobs(request: Request):
        return api_jobs.list_jobs(request, KIND)

    @gw.post("/api/jobs")
    def add_job(request: Request, body: api_jobs.JobIn, dry_run: bool = False):
        return api_jobs.add_job_as(request, body, KIND, dry_run)

    @gw.post("/api/jobs/file")
    def add_file(request: Request, body: api_jobs.JobFileIn):
        return api_jobs.add_file_as(request, body, KIND)

    @gw.post("/api/jobs/run")
    async def run_file(request: Request, body: api_jobs.JobFileIn):
        return await api_jobs.run_file_as(request, body, KIND)  # refused unless the user allowed direct starts

    @gw.get("/api/rules")
    def rules(request: Request, server: str):
        return api_jobs.rules_for(request, server)

    @gw.post("/api/jobs/{jid}/cancel")
    def cancel(request: Request, jid: str):
        return api_jobs.cancel_as(request, jid, KIND)

    return gw


async def serve_gateway(main_app, port: int) -> None:
    import uvicorn

    config = uvicorn.Config(build_gateway(main_app), host="127.0.0.1", port=port, log_level="warning", lifespan="off")
    server = uvicorn.Server(config)
    server.install_signal_handlers = lambda: None  # the main server owns signals
    try:
        await server.serve()
    except (OSError, SystemExit) as e:
        log.error("agent gateway on port %s failed: %s", port, e)
    except asyncio.CancelledError:
        server.should_exit = True
        raise
