"""实验平台使用规则：what every agent (and person) must follow when running experiments through expdash.

The generic rules live here (public). The user's own additions and each project's directory layout come from
config.yaml (`rules:` at the top level, per server and per project; `layout:` / `readonly:` per project).
`render_rules(cfg, server)` turns them into one markdown document; it's served at /api/rules, printed by
`expdash-job rules`, and written into the CLAUDE.md files listed under a server's `agent.memory_files`.
"""
from __future__ import annotations

import time

BEGIN = "<!-- expdash:rules begin -->"
END = "<!-- expdash:rules end -->"

# section key -> (title, generic rules). The user's config can add rules to any section by key.
SECTIONS: list[tuple[str, str, list[str]]] = [
    ("general", "总则", [
        "实验必须在平台上进行、能被平台看到：通过平台启动，日志、结果、checkpoint 放在平台约定的位置。平台看不到的实验，等于没做过。",
        "平台是实验的唯一记录。汇报、对比、复查都以平台（任务页、结果页、日志文件）为准，不以记忆或口头描述为准。",
        "不确定某件事在平台上该怎么做（放哪、叫什么、能不能做），先问用户，不要自己发明新做法。",
    ]),
    ("lifecycle", "实验流程", [
        "开始前：先运行 `expdash-job rules` 和 `expdash-job servers`，确认能用的服务器、目录、空闲 GPU 和本文规则。",
        "立项：每个实验写一个任务文件 `jobs/<实验名>.job.yaml`，`note` 写清楚目的、和哪组对照、改了什么。任务文件就是实验的登记表，不要删。",
        "试跑：长任务之前，先用同样的命令跑几步（例如 `--max_steps 10`）确认能跑通；试跑也走平台、也有自己的名字（如 `<实验名>_smoke`）。",
        "启动：只通过平台排队启动（expdash-queue skill / `expdash-job submit`），等用户在「排队」页批准。不要自己 nohup / tmux / screen 启动长任务，不要手动挑 GPU、不要设 CUDA_VISIBLE_DEVICES。",
        "运行中：用 `expdash-job show/list` 和日志查看进度。平台不会停止任何进程，你也不要停、不要 kill、不要 renice；需要停的告诉用户。",
        "结束后：结果文件放到约定的结果目录、和日志同名；失败的实验保留日志，并说明失败原因，不要删掉重跑来掩盖。",
        "清理：删除、移动、覆盖任何已有的日志、结果、checkpoint、数据之前，先列清单（路径、大小）问用户。",
    ]),
    ("naming", "命名", [
        "实验名格式：`<阶段>_<变化的东西>[_<MMDD>][_run<N>]`，例如 `stage1_lr3e-4`、`ablation_1208_fp8x2_run1`。只用字母、数字、下划线、点、短横线。",
        "一个名字只用一次。实验名同时是任务文件、日志、结果文件、checkpoint 目录的名字，四者一致，平台靠它把它们关联起来。",
        "重复实验加 `_run<N>`，不要覆盖旧的；对照组和实验组的名字只在变化的部分不同。",
    ]),
    ("files", "文件放置", [
        "只在平台的可写目录（下面「平台范围」）里创建和修改文件，其余位置只读。",
        "日志写到项目的日志目录：`<日志目录>/[<阶段>/]<实验名>.log`（排队时不写 log 就是默认位置）。日志不在这里，平台就发现不了这个实验。",
        "结果写到项目的结果目录，文件名与日志同名：`<结果目录>/<实验名>.json`（或 .csv），平台会把它关联到实验。",
        "checkpoint 写到 `<checkpoint 目录>/<实验名>/`，一个实验一个目录，绝不复用或覆盖别的实验的目录。",
        "标为只读的目录（上游代码、原始数据等）不修改；需要改上游代码时，改动放在自己的目录里并在 note 里说明。",
        "要放一种新类型的文件、或者现有目录不合适时，先问用户放哪，再更新平台配置，不要自己在项目根目录新建杂乱的目录。",
    ]),
    ("reproduce", "可复现", [
        "所有超参数写在命令行或配置文件里，随机种子固定并写进命令；不要依赖临时改动、交互输入或只存在于终端里的环境变量。",
        "环境用项目自己的（venv / conda / env.sh），在命令里显式激活；不装系统软件包、不用 sudo、不改 ~/.bashrc 等全局配置。",
        "代码有改动时，在 note 里写清楚改了什么（文件和原因）。",
    ]),
    ("report", "记录与汇报", [
        "汇报的每个数字都来自平台上的文件，并给出文件路径；没跑完的实验不下结论，不编造、不估算、不“大概”。",
        "说明实验状态时以 `expdash-job show` / 任务页为准（排队中、运行中、已完成、失败、疑似卡住）。",
        "不打印、不保存、不上传 token、密码、密钥。",
    ]),
    ("resources", "资源", [
        "GPU 是共享的：GPU 分配交给平台的排队（它会等卡真正空闲），不占用、不抢、不动别人的进程。",
        "写大文件之前看一下磁盘剩余空间（`df -h`），空间紧张时先告诉用户。",
    ]),
]
SECTION_KEYS = [k for k, _, _ in SECTIONS]


def _extra(cfg_rules, key: str) -> list[str]:
    if isinstance(cfg_rules, dict):
        v = cfg_rules.get(key) or []
        return [str(x) for x in (v if isinstance(v, list) else [v])]
    return []


def default_layout(p) -> dict[str, str]:
    """When a project has no `layout:` in config, describe the directories the platform already knows about."""
    out = {"jobs/": "任务文件 `<实验名>.job.yaml`（实验登记）"}
    for d in p.log_dirs:
        out[f"{d.strip('/')}/"] = "日志 `[<阶段>/]<实验名>.log`（平台据此发现实验）"
    for d in p.result_dirs:
        out[f"{d.strip('/')}/"] = "结果 `<实验名>.json`（与日志同名，关联到实验）"
    for d in p.checkpoint_dirs:
        out.setdefault(f"{d.strip('/')}/", "checkpoint `<实验名>/`（一个实验一个目录）")
    return out


# how jobs get started depends on what the user allowed agents to do (Settings → Agent 权限)
START_RULE = {
    "approve": "启动：只通过平台排队启动（expdash-queue skill / `expdash-job submit`），等用户在「排队」页批准。不要自己 nohup / tmux / screen "
               "启动长任务，不要手动挑 GPU、不要设 CUDA_VISIBLE_DEVICES。",
    "auto": "启动：只通过平台排队启动（`expdash-job submit`），提交后直接进入队列（用户已设置不需要批准），GPU 空闲时自动启动。"
            "不要自己 nohup / tmux / screen 启动长任务，不要手动挑 GPU、不要设 CUDA_VISIBLE_DEVICES。",
    "direct": "启动：GPU 空闲时可以直接启动，不用排队、不用批准——首选 `expdash-job run <任务文件>`（平台立刻在空闲 GPU 上启动并记录）；"
              "卡不够时用 `expdash-job submit` 排队。也可以自己启动（例如交互调试），但必须做到：实验名按平台命名；任务文件登记在 jobs/；"
              "日志写到平台的日志目录，结果和 checkpoint 放到约定位置；只用当时空闲的 GPU（先用 nvidia-smi 确认），不碰别人的进程。"
              "所有数据和实验都必须能在平台上看到。",
}
GPU_RULE = {
    "approve": "GPU 是共享的：GPU 分配交给平台的排队（它会等卡真正空闲），不占用、不抢、不动别人的进程。",
    "auto": "GPU 是共享的：GPU 分配交给平台的排队（它会等卡真正空闲），不占用、不抢、不动别人的进程。",
    "direct": "GPU 是共享的：只用空闲的 GPU（`expdash-job run` 会替你检查），不抢正在用的卡，不动别人的进程；队列里有自己的任务在等卡时，先排队。",
}


def render_rules(cfg, s, mode: str = "approve") -> str:
    """The rules document for one server, as markdown (no markers). `mode` = what agents may do (approve/auto/direct)."""
    g = getattr(cfg, "rules", None) or {}
    lines = [f"# 实验平台（expdash）使用规则 · {s.label}（{s.name}）", "",
             f"> 由 expdash 根据用户的平台配置生成（{time.strftime('%Y-%m-%d')}）。在这台机器上做实验必须遵守。"
             "不要手改这一段，下次同步会覆盖；规则不合适请告诉用户。", ""]
    for n, (key, title, generic) in enumerate(SECTIONS, 1):
        generic = [START_RULE.get(mode, START_RULE["approve"]) if r.startswith("启动：") else
                   GPU_RULE.get(mode, GPU_RULE["approve"]) if r.startswith("GPU 是共享的") else r for r in generic]
        rules = generic + _extra(g, key) + _extra(s.rules, key)
        if key == "files":
            rules = rules + [f"项目 {p.name}：{r}" for p in s.projects for r in _extra(p.rules, key)]
        lines += [f"## {n}. {title}", ""] + [f"- {r}" for r in rules] + [""]

    n = len(SECTIONS) + 1
    lines += [f"## {n}. 平台范围（{s.name}）", ""]
    if s.role:
        lines.append(f"- 这台机器的用途：{s.role}")
    lines.append(f"- 可写目录：{'、'.join(f'`{w}`' for w in s.workdirs) or '无（只读）'}；其他位置只读。")
    lines.append(("- 能通过平台启动实验：GPU 空闲时可直接启动（`expdash-job run`），否则排队。" if mode == "direct" else
                  "- 能通过平台排队启动实验" + ("（提交后直接排队）。" if mode == "auto" else "（提交后等用户批准）。"))
                 if s.launch else "- 这台机器不能通过平台启动实验，只能查看。")
    lines += [f"- {r}" for r in _extra(s.rules, "scope")]
    lines.append("")
    for p in s.projects:
        lines += [f"### 项目：{p.name}　`{p.root}`", "", "| 路径 | 放什么 |", "|---|---|"]
        for path, what in (p.layout or default_layout(p)).items():
            lines.append(f"| `{path}` | {what} |")
        lines.append("")
        if p.readonly:
            lines.append(f"- 只读：{'、'.join(f'`{r}`' for r in p.readonly)}")
        lines += [f"- {r}" for k in SECTION_KEYS + ["scope"] if k != "files" for r in _extra(p.rules, k)]
        lines.append("")
    lines += [f"## {n + 1}. 怎么用平台", "",
              "- `expdash-job rules`：本文；`expdash-job servers`：能用的服务器、空闲 GPU、目录。",
              "- 启动：按 expdash-queue skill 写 `jobs/<实验名>.job.yaml`，`expdash-job check` 再 `expdash-job submit` 排队"
              + ("，等用户批准。" if mode == "approve" else "。") + ("GPU 空闲时也可以 `expdash-job run` 直接启动。" if mode == "direct" else ""),
              "- 查看：`expdash-job list` / `show <ID>`；用户在 expdash 网页的「任务」「结果」「曲线」页看同样的数据。",
              "- 连不上平台（「连不上 expdash」）：告诉用户，不要绕过平台自己启动。", ""]
    return "\n".join(lines)


def managed_block(md: str) -> str:
    return f"{BEGIN}\n{md.rstrip()}\n{END}\n"


def merge_block(existing: str, block: str) -> str:
    """Replace our block in a CLAUDE.md (or append it), leaving everything else untouched."""
    if BEGIN in existing and END in existing:
        a = existing.index(BEGIN)
        b = existing.index(END, a) + len(END)
        rest = existing[b:]
        return existing[:a] + block.rstrip("\n") + ("\n" + rest.lstrip("\n") if rest.strip() else "\n")
    sep = "" if not existing else ("\n" if existing.endswith("\n") else "\n\n")
    return existing + sep + block
