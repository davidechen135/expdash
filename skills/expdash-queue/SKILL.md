---
name: expdash-queue
description: 实验平台（expdash）使用规则 and job queue. Use before doing ANY experiment work (training, evaluation, benchmarks, preprocessing, sweeps) on the user's servers or projects managed by expdash: read the platform rules (`expdash-job rules`), put files where the platform expects them, and queue jobs so they start when enough GPUs are idle — instead of starting them yourself over SSH. Also to check, list or cancel queued jobs. Triggers: "排队", "跑实验", "等卡空了再跑", "queue this training", "submit to expdash", "跑一组 sweep", "run this on b300/thor when free", "结果放哪".
---

# Queue jobs with expdash

expdash is a dashboard running on the user's own computer that watches their servers. On a server, this skill talks
to it through an SSH tunnel (a socket set up by expdash; the `endpoint` file next to `expdash-job` says where). Its **排队 (queue)** page
starts jobs on a server when enough GPUs have been idle for 2 minutes, strictly in order per server. You put jobs in that
queue with the `expdash-job` command. **Do not start long jobs on these servers yourself** (no `ssh host 'nohup …'`,
no picking GPUs by hand): the queue checks GPUs are really free, never touches other people's processes, and records
everything so the user can see it.

## 实验平台使用规则 come first

Every experiment on these machines goes through the platform. **Before any experiment work, run `expdash-job rules`**
(on a server it defaults to that server; locally pass the name, e.g. `expdash-job rules local`) and follow it: the
workflow (登记 → 试跑 → 排队 → 结果 → 汇报), naming, where every kind of file goes in each project, what is read-only,
and this machine's limits. On servers the same rules are also in the project's CLAUDE.md (expdash block). If a rule
doesn't fit the situation, ask the user — don't improvise a new layout or work around the platform.

The queue enforces part of it: the log must be inside the project's log directory (not in a read-only one), and jobs
submitted by an agent must have a `note` (purpose, what it's compared with, what changed).

## Queue rules

1. **Only through `expdash-job`.** Never SSH to a server to start, stop, kill or renice anything. expdash never stops
   running jobs either; if one must be stopped, tell the user.
2. **Run `expdash-job rules` and `expdash-job servers` first.** It lists the servers that accept jobs, their GPUs (which are idle now),
   the `workdirs` you may use and the projects. Only those servers and directories work.
3. **Write a job file, `check` it, then `submit` it.** Show the user the file (or summarise it) before submitting.
4. **What happens after submitting depends on the user's Settings** (`expdash-job servers` prints it as "Agent 权限"):
   - 提交后要批准 — jobs wait for approval on the 排队 page. Tell the user, with the job ids; don't work around it.
   - 提交后直接排队 — jobs go straight into the queue.
   - 空闲时直接启动 — you may also start jobs right away when enough GPUs are idle: `expdash-job run FILE`
     (`--check` first). It refuses if GPUs aren't idle or the user's own queue has jobs waiting — then `submit`.
     `expdash-job rules` says what else is allowed in this mode; whatever you start, everything must be stored the
     platform's way (names, job file, log, results, checkpoints).
   Only the user can change this, on the expdash Settings page.
5. **Never invent results.** After submitting, the job hasn't run. Report status from `expdash-job show/list`, and
   read results later from the log / result files (the job shows up in expdash's 任务 page under its log).
6. **Cancel only what you queued, and only if the user wants it** (`expdash-job cancel ID`, works only before it starts).

## Job file format (`*.job.yaml`)

One job:

```yaml
server: b300                    # a server from `expdash-job servers`
name: stage1_lr3e-4             # unique, letters/digits/中文/_ . -  (≤80); also the log file name
workdir: /data/alice/dial       # absolute or ~/…, must be inside the server's workdirs; the command runs here
gpus: 2                         # idle GPUs needed (0 = no GPU: starts as soon as it's first in line)
command: |                      # run with `bash -lc` in workdir; activate the environment yourself
  source .venv/bin/activate
  python scripts/train.py --config configs/stage1.yaml --lr 3e-4 \
      --output_dir checkpoints/stage1_lr3e-4
log: /data/alice/dial/logs/stage1_lr3e-4.log   # optional; default <project root>/<log dir>/<name>.log
note: 对照 lr 1e-4 的那组，看收敛速度          # why this job exists; required when an agent submits
```

Several jobs sharing settings (queued in file order):

```yaml
defaults:
  server: b300
  workdir: /data/alice/dial
  gpus: 1
jobs:
  - name: sweep_lr1e-4
    command: python train.py --lr 1e-4 --output_dir checkpoints/sweep_lr1e-4
  - name: sweep_lr3e-4
    command: python train.py --lr 3e-4 --output_dir checkpoints/sweep_lr3e-4
```

Fields: `server`, `name`, `workdir`, `command` are required; `gpus` (default 0), `log` optional; `note` optional for people, required for agents; anything else
is an error. `CUDA_VISIBLE_DEVICES` is set for you to the GPUs it gets — don't set it in the command, and use
`--nproc_per_node` / device counts that match `gpus`. Output (stdout + stderr) is appended to the log; the log must
not exist yet. Give every job its own output directory so jobs can't overwrite each other.

## Commands

```bash
expdash-job rules [SERVER]          # 实验平台使用规则 for this server (layout, naming, limits)
expdash-job servers                 # what you can use, idle GPUs, queue length
expdash-job check  jobs/x.job.yaml  # validate only (server-side checks too); queues nothing
expdash-job submit jobs/x.job.yaml  # queue; prints ids, status (pending = waiting for approval)
expdash-job run [--check] jobs/x.job.yaml  # start now on idle GPUs, no queue — only if the user allowed it
expdash-job list [--server b300] [--json]
expdash-job show db:42              # status, why it's waiting, log path, error/output if it failed to start
expdash-job cancel db:42            # only before it starts
```

`expdash-job` is in this skill's directory (Python 3 standard library only). If it isn't on PATH, run it as
`python3 <this skill's base directory>/expdash-job …`. If you get "连不上 expdash", expdash isn't running on the user's
computer or the tunnel is down: tell the user and stop — don't start the job some other way.

## Statuses

`pending` waiting for the user's approval · `queued` in line (`waiting` says why: position, or GPUs needed vs idle) ·
`launching` · `launched` started (PID, GPUs, log; `run.status` follows the log: running/completed/failed/stalled) ·
`failed` didn't start or exited within 3 s (error and output shown) · `cancelled` · `unknown` expdash couldn't confirm
the launch — ask the user to check on the server, don't re-submit blindly.

## Good practice

- Before queueing a long run, queue (or ask to run) a short smoke test with the same command (`--max_steps 10`).
- Keep names meaningful and consistent (`<stage>_<what varies>`), they become log and task names.
- Put the job files in the project (e.g. `jobs/`) so the user can see and reuse them.
