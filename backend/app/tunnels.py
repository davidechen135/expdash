"""Let the AI agents on a server queue jobs: an SSH reverse tunnel from a private Unix socket on the server to the
agent gateway on this machine, plus the expdash-queue skill (and its CLI) copied to the server.

Per server in config.yaml:

    agent:
      socket_dir: ~/.expdash                   # the socket goes here; dir is chmod 700, socket 0600 (sshd default)
      skill_dirs: [~/.claude/skills]           # expdash-queue/ is (re)written here on every expdash start
      memory_files: [~/proj/CLAUDE.md]         # 实验平台使用规则 kept in a marked block here (rest of the file untouched)

Writes on the server: the socket dir and socket, <skill_dir>/expdash-queue/{SKILL.md, expdash-job, endpoint, server,
RULES.md}, and the expdash block in each memory file.
The tunnel is a plain `ssh -N -R` child process of expdash; it goes away when expdash stops.
"""
from __future__ import annotations

import asyncio
import base64
import logging
import time
from pathlib import Path

from .config import ROOT
from .jobs import norm_path
from .runs import _q

log = logging.getLogger("expdash.tunnels")
SKILL_DIR = ROOT / "skills" / "expdash-queue"
SKILL_FILES = ("SKILL.md", "expdash-job")


def skill_payload(endpoint: str) -> dict[str, bytes]:
    files = {n: (SKILL_DIR / n).read_bytes() for n in SKILL_FILES}
    files["endpoint"] = (endpoint + "\n").encode()
    return files


# merge our block into a CLAUDE.md on the server (python3 is there: expdash-job needs it anyway)
_MERGE_PY = (
    "import base64,os,sys\n"
    "p=os.path.expanduser(sys.argv[1]); blk=base64.b64decode(sys.argv[2]).decode()\n"
    "B,E=%r,%r\n"
    "old=open(p,encoding='utf-8').read() if os.path.exists(p) else ''\n"
    "if B in old and E in old:\n"
    " a=old.index(B); b=old.index(E,a)+len(E); rest=old[b:]\n"
    " new=old[:a]+blk.rstrip('\\n')+('\\n'+rest.lstrip('\\n') if rest.strip() else '\\n')\n"
    "else:\n"
    " new=old+('' if not old else ('\\n' if old.endswith('\\n') else '\\n\\n'))+blk\n"
    "if new!=old:\n"
    " os.makedirs(os.path.dirname(p),exist_ok=True); t=p+'.expdash.tmp'; open(t,'w',encoding='utf-8').write(new); os.replace(t,p)\n"
    "print('@@MEM',p)\n"
)


def build_prepare_script(socket_dir: str, skill_dirs: list[str], files_for, server: str = "",
                         memory: list[tuple[str, str]] | None = None) -> str:
    """mkdir the socket dir (700), drop a stale socket, print its absolute path; then write the skill files.
    `files_for(sock)` gives the files once the socket path is known — so it's done in the shell via a placeholder."""
    lines = [
        f"d={_q(socket_dir)}",
        'mkdir -p -- "$d" && chmod 700 -- "$d" || { echo "@@ERR mkdir"; exit 0; }',
        'd=$(cd "$d" && pwd -P)',
        's="$d/expdash.sock"',
        '[ -S "$s" ] && rm -f -- "$s"',
        'echo "@@SOCK $s"',
    ]
    for sd in skill_dirs:
        lines += [f"k={_q(sd)}/expdash-queue", 'mkdir -p -- "$k" || { echo "@@ERR skilldir $k"; exit 0; }']
        for name, data in files_for().items():
            b64 = base64.b64encode(data).decode()
            lines.append(f"printf %s '{b64}' | base64 -d > \"$k/.{name}.tmp\" && mv -f -- \"$k/.{name}.tmp\" \"$k/{name}\"")
        lines += ['sed -i "s#@@SOCK@@#$s#" "$k/endpoint"', 'chmod 755 "$k/expdash-job"']
        if server:
            lines.append(f"printf '%s\\n' {_q(server)} > \"$k/server\"")
        lines.append('echo "@@SKILL $k"')
    if memory:
        from .platform_rules import BEGIN, END

        py = _MERGE_PY % (BEGIN, END)
        for path, block in memory:
            b64 = base64.b64encode(block.encode()).decode()
            lines.append(f"python3 -c {_q(py)} {_q(path)} '{b64}' || echo \"@@ERR memory {path}\"")
    return "\n".join(lines) + "\n"


def build_rules_script(skill_dirs: list[str], memory_files: list[str], rules_md: str) -> str:
    """Push the rules now (Settings → 推送到服务器): RULES.md in each skill dir, the expdash block in each CLAUDE.md."""
    from .platform_rules import BEGIN, END, managed_block

    lines = []
    b64 = base64.b64encode(rules_md.encode()).decode()
    for sd in skill_dirs:
        lines += [f"k={_q(sd)}/expdash-queue",
                  f"mkdir -p -- \"$k\" && printf %s '{b64}' | base64 -d > \"$k/.RULES.md.tmp\" && mv -f -- \"$k/.RULES.md.tmp\" \"$k/RULES.md\""
                  f" && echo \"@@RULES $k/RULES.md\" || echo \"@@ERR $k\""]
    py = _MERGE_PY % (BEGIN, END)
    blk = base64.b64encode(managed_block(rules_md).encode()).decode()
    for m in memory_files:
        lines.append(f"python3 -c {_q(py)} {_q(m)} '{blk}' || echo \"@@ERR {m}\"")
    return "\n".join(lines) + "\n"


class Tunnels:
    def __init__(self, cfg, poller, port: int, rules_for=None):
        self.cfg, self.poller, self.port = cfg, poller, port
        self.rules_for = rules_for  # server -> rules markdown (Settings may have edited it)
        self.status: dict[str, dict] = {}
        self._tasks: list[asyncio.Task] = []
        self._procs: dict[str, asyncio.subprocess.Process] = {}

    def servers(self):
        return [s for s in self.cfg.servers if s.enabled and s.launch and s.agent and not s.local and s.ssh_hosts]

    def start(self) -> None:
        for s in self.servers():
            self.status[s.name] = {"state": "starting", "socket": None, "skills": [], "error": None, "since": time.time()}
            self._tasks.append(asyncio.create_task(self._run(s), name=f"tunnel-{s.name}"))

    async def stop(self) -> None:
        for p in self._procs.values():
            if p.returncode is None:
                p.terminate()  # our own local ssh client process
        for t in self._tasks:
            t.cancel()
        await asyncio.gather(*self._tasks, return_exceptions=True)

    def _set(self, name: str, **kw) -> None:
        self.status[name].update(kw)

    async def prepare(self, s) -> tuple[str, list[str]]:
        agent = s.agent
        sock_dir = norm_path(agent.get("socket_dir") or "~/.expdash", "socket_dir")
        skill_dirs = [norm_path(d, "skill_dir") for d in agent.get("skill_dirs") or []]
        from .platform_rules import managed_block, render_rules

        rules_md = self.rules_for(s) if self.rules_for else render_rules(self.cfg, s)
        memory = [(norm_path(m, "memory_file"), managed_block(rules_md)) for m in agent.get("memory_files") or []]
        script = build_prepare_script(sock_dir, skill_dirs, lambda: {**skill_payload("unix:@@SOCK@@"), "RULES.md": rules_md.encode()},
                                      server=s.name, memory=memory)
        out = await self.poller.exec(s, script, timeout=60)
        out = out if isinstance(out, str) else out.decode(errors="replace")
        if "@@ERR" in out:
            raise RuntimeError(out.split("@@ERR", 1)[1].splitlines()[0].strip())
        sock = next((ln[7:].strip() for ln in out.splitlines() if ln.startswith("@@SOCK ")), None)
        if not sock:
            raise RuntimeError("没拿到 socket 路径：" + out.strip()[-200:])
        return sock, [ln[8:].strip() for ln in out.splitlines() if ln.startswith("@@SKILL ")]

    async def _run(self, s) -> None:
        backoff = 5
        hosts = list(s.ssh_hosts)
        while True:
            host = hosts[0]
            try:
                sock, skills = await self.prepare(s)
                self._set(s.name, socket=sock, skills=skills, state="connecting", via=host)
                proc = await asyncio.create_subprocess_exec(
                    "ssh", "-N", "-o", "BatchMode=yes", "-o", "ExitOnForwardFailure=yes", "-o", "ConnectTimeout=10",
                    "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=3", "-o", "ControlMaster=no", "-o", "ControlPath=none",
                    "-R", f"{sock}:127.0.0.1:{self.port}", host,
                    stdin=asyncio.subprocess.DEVNULL, stdout=asyncio.subprocess.DEVNULL, stderr=asyncio.subprocess.PIPE)
                self._procs[s.name] = proc
                try:
                    await asyncio.wait_for(proc.wait(), 5)
                except asyncio.TimeoutError:
                    self._set(s.name, state="up", error=None, since=time.time())
                    backoff = 5
                    await proc.wait()
                err = (await proc.stderr.read()).decode(errors="replace").strip()
                self._set(s.name, state="down", error=err.splitlines()[-1] if err else f"ssh 退出（{proc.returncode}）", since=time.time())
            except asyncio.CancelledError:
                raise
            except Exception as e:  # noqa: BLE001
                self._set(s.name, state="down", error=str(e), since=time.time())
                hosts.append(hosts.pop(0))  # try the next ssh alias next time
            log.info("tunnel %s down (%s); retry in %ss", s.name, self.status[s.name]["error"], backoff)
            await asyncio.sleep(backoff)
            backoff = min(backoff * 2, 300)
