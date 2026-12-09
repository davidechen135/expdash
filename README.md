# expdash · 实验管理平台

一个在本机运行的网页，用来管理分布在多台 Linux 服务器（GPU 训练机、Jetson 等边缘设备、本机）上的机器学习实验。它通过你已有的 SSH 连接采集信息，不需要在服务器上安装任何东西。除了你明确开启的「排队启动」，它对服务器只读：

- **服务器**：GPU 占用（区分自己和别人的进程）、CPU / 内存 / 磁盘、历史曲线、上下线和磁盘告警
- **任务**：从日志目录自动发现任务，判断运行中 / 卡住 / 失败 / 完成，实时看日志、全文搜索
- **曲线**：从训练日志、TensorBoard、`trainer_state.json`、tegrastats 里画曲线，多个任务叠加对比
- **结果**：任意 JSON / YAML / CSV / Markdown / 文本结果文件自动解析成表格和数值，跨文件对齐对比、和参照值（论文数字、别的机器）比
- **模型、评测、视频**：检查点、评测成功率、评测视频（按需流式传输）
- **实验、笔记、拼版**：把不同服务器上的东西归成一个实验，写笔记，把结果、曲线、文档（md / docx / pdf / 视频）拼成一页周报
- **实验秘书**：内置的 Claude 助手（通过本机的 Claude Code），只读、只引用读到的数据，帮你查找、对比、总结
- **排队**：卡被占着时先排队（可以排多个），GPU 空闲时按顺序自动启动你的任务；Agent 也能通过 `expdash-job` 排队
- **桌面通知**：任务失败 / 卡住 / 完成、评测出结果、排队任务启动时提醒

界面是中文的。

## 快速开始

需要 Linux（macOS 上没测过），Python ≥ 3.10，Node ≥ 20。首次运行会自动创建 `backend/.venv` 并执行 `npm install`。

**先看演示**（假数据，不连任何服务器）：

```bash
git clone https://github.com/davidechen135/expdash.git
cd expdash
./start.sh --mock --prod     # 打开 http://localhost:8787
```

**接入自己的服务器**：

1. 确保 `ssh <主机别名>` 能免密登录（expdash 用 `BatchMode=yes`，不会提示输入密码）。
2. 复制配置模板，按注释改成你的服务器、工作目录和项目：
   ```bash
   cp config.example.yaml config.yaml
   ```
3. 启动：
   ```bash
   ./start.sh            # 开发模式，打开 http://localhost:5173
   ./start.sh --prod     # 单进程模式，打开 http://localhost:8787
   ```

`config.yaml`、`references.yaml`、`views.yaml` 都是你自己的，不进 git。参照值和视图是可选的，写法可以参考 `examples/demo/` 里的例子，也可以在页面上直接保存。

## 目录

| 路径 | 说明 |
|---|---|
| `config.example.yaml` | 配置模板：服务器列表、磁盘、"我的进程"规则、项目目录、采集间隔。复制成 `config.yaml` 使用，改完重启生效 |
| `references.yaml` / `views.yaml` | （可选，自己建）参照值和视图，改完不用重启 |
| `examples/demo/` | 演示模式（`--mock`）用的配置、参照值和视图，也是完整的写法示例 |
| `start.sh` | 启动脚本 |
| `backend/app/probe.py` | 在服务器上执行的只读采集脚本及其解析 |
| `backend/app/runner.py` | 通过系统 `ssh`（复用连接）或本机 shell 执行采集 |
| `backend/app/poller.py` | 每台服务器两个后台循环：状态采集（10s）和任务扫描（30s），生成事件 |
| `backend/app/runs.py` | 任务发现、状态判断、日志读取 / 搜索脚本 |
| `backend/app/store.py` | 本地 SQLite：指标历史（默认保留 7 天）、事件、笔记、实验等 |
| `backend/app/metrics.py` | 从日志里增量提取指标（awk 过滤后在本地解析）、trainer_state.json、降采样 |
| `backend/app/tfevents.py` | 纯 Python 的 TensorBoard 事件文件读取（只取标量，不依赖 tensorflow） |
| `backend/app/artifacts.py` | 模型 / 检查点 / 评测目录扫描、视频图片列表、按字节范围读文件、目录占用（du） |
| `backend/app/results.py` | 通用结果解析：任何 JSON / YAML / JSONL / CSV / TSV / Markdown / 文本 → 数值 + 表格 |
| `backend/app/index.py` | 后台结果索引：每次任务扫描后读新增或改过的结果文件、解析、关联到任务和模型 |
| `backend/app/jobs.py` | 排队：空闲 GPU 判断、按顺序调度、启动脚本（唯一会改动服务器的代码） |
| `backend/app/jobfile.py` | 任务文件（`*.job.yaml`）格式解析 |
| `backend/app/gateway.py`、`tunnels.py` | 给服务器上 agent 用的只管排队的网关，以及 SSH 反向隧道和 skill 同步 |
| `bin/expdash-job` | 排队命令行工具（指向 skill 里的 `expdash-job`） |
| `skills/expdash-queue/` | 给 agent 的 skill：规则、任务文件格式、命令行工具 |
| `backend/app/api_*.py` | 各页面的接口 |
| `backend/app/assistant*.py`、`mcp_expdash.py` | 实验秘书 |
| `backend/app/mock.py` | 演示数据 |
| `backend/tests/` | 测试；`fixtures/` 是真实服务器输出（已匿名化） |
| `frontend/src/` | React 前端 |
| `~/.cache/expdash/` | 运行时数据（SQLite、SSH 复用连接的 socket、上传和存档的文件） |

## 任务是怎么发现和判断的

在 `config.yaml` 里每台服务器的 `projects` 下配置 `root` 和 `log_dirs`。平台在这些目录里找 `*.log` / `*.out`（深度 3），每个文件是一个任务：

- **阶段**取日志所在的子目录名，例如 `logs/step1/Foo.log` → 阶段 `step1`、任务 `Foo`。
- **运行中**：有你的进程正在打开这个日志（通过 `/proc/<pid>/fd` 判断，`nohup … >> log` 和 `tee -a log` 都能识别）。超过 `stall_minutes` 没有新内容 → **疑似卡住**。
- 没有进程在写时，看日志最后 25 行：有 Traceback / `XxxError:` / CUDA OOM / Killed / failed → **失败**；有 done / complete / OK / 结果已写入 → **完成**；都没有 → **已结束**。
- `result_dirs` 里与日志同名的文件（如 `results/<名称>.json`）会挂到任务的"结果文件"页。
- `companion_prefixes` 前缀的日志（如 `tegrastats_<名称>.log`）作为附属日志挂到同名任务下。
- TensorBoard 事件文件所在的目录算一个任务。
- 开始 / 结束时间和启动命令保存在本地 SQLite，所以任务结束后仍能看到。平台启动前就已结束的任务没有开始时间。

## 曲线、评测、视频、模型

- **曲线**：日志里像 `{'loss': 0.27, 'grad_norm': …}` 或 `{"step": 10, …}` 的行会被当作指标记录（HF Trainer 的标准输出没有 step，就用记录序号做横轴）。第一次打开要扫完整个日志（服务器上用 awk 过滤，26 MB 约 0.3 秒），之后只读新增部分。另外两种日志也能画曲线：Jetson 的 `tegrastats` 输出（内存、CPU、温度、功耗，横轴为秒），以及 tqdm 进度条的处理速度（横轴为已处理条数；每个 demo 一条的进度条、不到 50 条的小进度条会被忽略）。TensorBoard 目录直接读事件文件的标量。日志里没有指标、但关联了模型目录时，用模型的 `trainer_state.json`。每个指标单独一张小图（各自的纵轴），十字线联动，可调平滑（与 TensorBoard 相同的去偏 EMA）和对数纵轴。
- **评测**：日志里的 `Results for <任务>:` + `Success rate: 0.62` 会汇总成成功率条形图；模型目录下 `evaluation_*/results.json`（`{tasks: {…}, average_success_rate: {…}}`）同样显示。
- **模型**：项目的 `checkpoint_dirs` 下，含 `checkpoint-*`、`trainer_state.json`、`launch_cmd.txt`、`*.safetensors` 或 `evaluation_*` 的目录算一个模型。`logs/train/<名称>.log` 与 `checkpoints/<名称>` 自动关联；评测日志在模型目录里时也关联。新模型目录、新评测结果会产生事件。
- **视频 / 图片**：按项目的 `media` 模板查找（`{dir}` = 日志所在目录，`{name}` = 任务名，`{stage}` = 阶段，相对路径以项目根目录为准）。视频只有点开时才通过 SSH 按字节范围传输（HTTP 206，可以拖动进度条）。
- **结果文件**：JSON 自动渲染为表格（如 `results: {id: {median_ms, …}}`）或成功率图，Markdown 渲染（经过 DOMPurify 清理），CSV 显示为表格，都可切回原始内容。
- **目录占用**：每 `du_interval_min`（默认 30 分钟）在项目根目录跑一次 `timeout 600 nice -n 19 du --max-depth=1`。

## 结果、实验

平台不预设结果长什么样：任何实验的结果文件都按同一套方式解析、展示、对比。

- **收集**：每个项目的 `result_dirs`、日志目录旁边（`log_dirs` 里的 json / yaml / csv / tsv / md / txt，排除 `nvidia-smi_*` 这类伴随监控文件）、checkpoint 目录里名字带 eval / result / metric / summary 的文件，以及打印逐任务 `Success rate:` 的评测日志（进行中的也算）。单个文件最大 4 MB。
- **解析**（`results.py`）：每个文件变成"数值（按路径，如 `average_success_rate.overall`）+ 表格 + 文字信息"。JSON / YAML 里"字典的字典""字典的列表""一串名字→数字"自动成表；CSV / TSV 整个是一张表；Markdown 的表格按标题命名；文本里的 `key: value`、`名称  12.3 ms` 行、`Results for X:` 分段都能识别；有 step / epoch 列的表直接画成曲线。
- **结果页 · 浏览**：按服务器、项目、时间、视图、关键字筛选，打开任意结果看表格（可排序，一键切成图）、全部数值和文字信息；可以"存为参照值""加入实验"、写笔记。
- **结果页 · 对比**：任选最多 8 个结果和参照值，按同名表、同名行自动对齐（行名去空格、可用正则去掉前后缀），选列、选基准，算差值（比例显示为百分点，其他显示相对 %，越小越好时悬停可看倍数），超阈值的标出来；可以按行名正则或某一列分组求平均。只有分组平均的来源（比如论文）用视图里 `groups[].scalar` 指定的数参与分组行。一键复制 Markdown。
- **参照值**：`references.yaml` 里写固定数字（结构和结果一样：`scalars` + `tables`）；页面上也可以把任何结果存成参照值快照。
- **视图**：`views.yaml` 里规定某类结果（按路径正则 / 有某张表 / 有某个数值匹配）默认怎么对比：表、列、行名处理、分组、单位、方向、阈值、默认参照值。对比时调好的设置可以"保存为视图"。`examples/demo/views.yaml` 里有四个例子：仿真成功率对论文（差 5pp 标出）、各环节耗时对另一台机器、消融延迟按 group 列分组、动作偏差。
- **训练曲线**：左侧默认只列出有曲线的任务（没有曲线的，比如下载、数据回放、延迟基准，可以点「显示」展开）。任选最多 8 个任务或模型，同名指标画在同一张图里（颜色跟着任务走，移除一个不会让其他任务换色）。链接里带着选择，可以收藏或发给自己。
- **桌面通知**：后端用本机的 `notify-send`（Linux 桌面）弹通知，浏览器页面关着也会提醒。默认提醒任务失败 / 卡住 / 完成、评测结果生成、服务器断开、磁盘超阈值；在设置页可改，每分钟最多 6 条。
- **笔记**：任务、模型、实验、结果、项目页都可以写 Markdown 笔记，"笔记"页汇总和搜索。保存在本机 SQLite（`~/.cache/expdash/expdash.sqlite` 的 `notes` 表）。
- **实验**：把不同服务器上的任务、模型、结果归成一个实验（比如训练服务器上训练 + Jetson 上测延迟）。归入方式是路径规则（"包含这段文字"，或 `re:` 正则），也可以在任务页 / 结果页手动"加入实验"。各服务器上同名的项目目录会被建议成一个实验。实验页有跨服务器时间线、任务、结果（一键对比）、模型、笔记。
- **发现新目录**：项目页"发现新的实验目录"会在每台服务器的 `workdirs` 下（深度 4，跳过 venv / .git / hf_home 等）找含 logs / checkpoints / results / wandb / outputs 等子目录、但还不属于任何项目的文件夹，一键加成项目。只能加 `workdirs` 里面的目录；加的项目存在本机 SQLite，不改 `config.yaml`，可以在项目页移除。
- 实验、视图、页面保存的参照值和项目都存在本机 SQLite 的 `docs` 表里。

## 拼版

侧栏「拼版」：一页上自由分栏，把各种内容拼在一起（例如周报、实验汇报）。
- 每一行可以分 1–6 栏，拖动栏之间的竖线调宽度，拖动行底部调高度（或设为自动高度）；行、栏都能移动、删除。
- 每一格可以放：文字（Markdown）、结果文件、结果对比、训练曲线、任务列表、服务器状态、服务器文件、本机上传的文件、网页。
- 文件预览：Markdown（相对路径的图片也能显示）、Word（.docx）、PDF、视频 / 音频（可拖动进度条）、图片、json / yaml / csv（表格或原文）、日志和代码。.doc / .ppt / .xlsx 暂不支持在线预览，可以下载。
- 结果页的结果详情、对比、训练曲线都有「加到拼版」按钮。
- 服务器文件只读，只能浏览 `workdirs` 和项目目录（用 readlink / find / stat / head / tail）。预览出来的 HTML / SVG 会放进沙箱，里面的脚本不会运行。
- 拼版只存在本机 SQLite 里，上传的文件只存在 `~/.cache/expdash/uploads/`。

## 排队

侧栏「排队」：卡被别人或自己的任务占着时，先把任务排进队列，GPU 空出来后自动启动。

- **开启**：只对 `config.yaml` 里写了 `launch: true` 的服务器生效（模板里默认注释掉）。`enabled: false` 的服务器永远不会启动任何东西。
- **什么时候启动**：每个任务写需要几张卡。一张卡同时满足以下条件，并且持续 2 分钟，才算空闲：利用率低于 5%，显存低于 2 GB，没有任何进程（不管是谁的）。同一台服务器上严格按顺序：排在前面的没启动，后面的不会插队。顺序可以拖动或用箭头调整，每台服务器的队列可以暂停。不占 GPU 的任务（`gpus: 0`）轮到就启动。
- **怎么启动**：用你的 SSH 账号，在工作目录里 `setsid nohup bash -lc '<命令>'`，自动设置 `CUDA_VISIBLE_DEVICES`。输出追加到一个新日志（默认 `<项目>/<日志目录>/<任务名>.log`，开头会记录命令和时间），所以任务会出现在「任务」页。工作目录和日志都必须在 `workdirs` 里（在服务器上按真实路径再检查一遍）；日志已经存在就不启动，不会覆盖。启动 3 秒内进程就退出，会标成启动失败并显示输出。
- **不会做的事**：不停止、不 kill、不调整任何进程（包括它自己启动的），不用 sudo。已经启动的任务请自己到服务器上处理；只能取消还没启动的。
- **需要 expdash 一直开着**：队列存在本机 SQLite 里，由 expdash 后端调度。expdash 关着时不会启动任何东西。
- **防止别的网页乱提交**：排队接口要求请求头 `X-Expdash-Client`，并且只接受 localhost 的 Host。别的网站没法跨站提交任务。

### 让 Agent 排队

`skills/expdash-queue/` 是给 Claude Code 等 agent 的 skill，里面有：
- `SKILL.md`：规则、任务文件格式、命令；
- `expdash-job`：命令行工具，只依赖 Python 3 标准库。

**本机**：

```bash
ln -s "$PWD/bin/expdash-job" ~/.local/bin/expdash-job              # 放进 PATH
ln -s "$PWD/skills/expdash-queue" ~/.claude/skills/expdash-queue   # 给 Claude Code 装上这个 skill
```

**服务器上的 agent**：在 `config.yaml` 里给服务器加 `agent:`（需要同时有 `launch: true`）：

```yaml
    agent:
      socket_dir: ~/.expdash                            # 隧道 socket 放这里
      skill_dirs: [~/.claude/skills, /data/me/proj/.claude/skills]   # skill 同步到这些目录
```

expdash 启动时会做几件事：
- 把 skill 同步到 `skill_dirs`，并写一个 `endpoint` 文件，告诉 CLI socket 在哪；
- 开一条 `ssh -N -R <socket>:127.0.0.1:<端口+10>` 反向隧道，断了会自动重连；
- socket 所在目录设为 `700`，socket 本身是 `600`，只有你的账号能连。

隧道连到的是一个**只管排队的网关**，只能列出任务、校验、提交、取消 agent 自己提交的任务。批准、设置、读文件、实验秘书等接口都不经过它。通过网关提交的任务一律算 Agent 提交。「排队」页每台服务器旁边会显示 Agent 通道是否连着。注意：在多人共用的账号上（比如 Jetson 的 `nvidia`），用同一账号的人都能连这个 socket，所以要保持「Agent 提交需要批准」。

任务文件（`*.job.yaml`）：

```yaml
server: gpu1
name: stage1_lr3e-4
workdir: /data/yourname/myproject
gpus: 2
command: |
  source .venv/bin/activate
  python train.py --lr 3e-4 --output_dir checkpoints/stage1_lr3e-4
note: 对照组
```

也可以写 `defaults:` 加 `jobs:` 列表，一次排多个任务。之后依次运行 `expdash-job servers`、`expdash-job check x.job.yaml`、`expdash-job submit x.job.yaml`。一个文件里的任务全部校验通过才会提交。Agent 或命令行提交的任务默认是「待批准」，要你在页面上点「批准」才会进入队列。这个设置可以在「排队」页关掉。

### 设置页：Agent 权限、安全边界、平台规则

「设置」页可以改：
- **Agent 权限**：提交后要批准 / 提交后直接排队 / 空闲时直接启动（`expdash-job run` 立刻在空闲 GPU 上启动，不排队；规则也允许 Agent 自己启动，前提是所有数据和实验都按平台方式存储）。
- **安全边界**（每台服务器）：可写目录、是否允许启动、禁区和约定、项目里的只读目录。保存后立即生效，覆盖 `config.yaml`，可以一键恢复。
- **实验平台使用规则 · CLAUDE.md**：编辑规则、推送到服务器；也可以直接编辑服务器上的整个 CLAUDE.md 再写回去。

这些设置只能在网页上改（本机、`X-Expdash-Client: web`），服务器上的 Agent 通道改不了。

## 实验秘书（Claude）

侧栏「实验秘书」，以及每个页面右下角的按钮：用自然语言查找、对比、总结实验数据，按要求把服务器上的结果存到本机。

- **运行方式（默认）**：通过本机的 Claude Code（`claude -p`）运行，用你已经登录的 Claude Code 账号，不需要另配凭据。每次对话启动的 Claude Code 是锁死的：
  - `--tools ""`：没有 shell、读写文件、网页等内置工具；
  - `--strict-mcp-config --setting-sources ""`：不加载你的设置、hooks、插件和其他 MCP；
  - 唯一的工具是 `app/mcp_expdash.py`。它把调用转发给 expdash 后端的 `/api/assistant/tool`，这个接口要用每次启动随机生成的内部 token，外部无法调用。
  - 模型默认用 Claude Code 的默认模型，可以用 `EXPDASH_ASSISTANT_MODEL` 指定。
- **备选：直接调 Claude API**：`EXPDASH_ASSISTANT_ENGINE=api ./start.sh`。凭据用 `ant auth login`（Claude Console 账号，单独计费），或者设置 `ANTHROPIC_API_KEY`。
- **能做什么**：只能调用 expdash 自己的接口，而且全部经过和网页相同的权限检查。
  - 只读：服务器状态、任务、日志、结果、模型、实验、参照值、笔记、workdirs 里的文件。
  - 只新增：把服务器文件复制到本机存档（`~/.cache/expdash/archive/`，内容没变就不重复存）、新建一条笔记、新建一张拼版。
  - 它没有修改或删除文件和记录的工具，也不能在服务器上执行命令。
- **不瞎编**：系统提示要求每个数字都来自工具读到的数据，标出 `server:path` 来源，推断要单独标明。推算出来的数先用 `calculate` / `compare_results` 计算。回答结束后，后端会把回答里的数字和本次读取到的数据逐个比对，没有出处的数字会标黄提醒。
- **隐私**：提问和它读取到的数据会发给 Claude（走你的 Claude Code 账号）。对话记录只存在本机 SQLite 里。

## 安全边界

- 后端只监听 `127.0.0.1`。
- SSH 用 `BatchMode=yes`，只用你已有的密钥，不保存、不提示输入密码。
- 除了「排队」（见上，需要 `launch: true`）和 Agent 通道（需要 `agent:`，会写 socket 目录和 skill 文件），服务器上只执行固定的只读命令：`nvidia-smi`、`ps`、`df`、`find`、`head`/`tail`/`awk`/`grep`、低优先级的 `du`、读 `/proc`、`nvpmodel -q`。不安装任何东西，不启动或终止任何进程，不写任何文件。页面上的"新建实验""存为参照值""加为项目"等操作只写本机 SQLite。
- 浏览器只能读取配置里 `workdirs` 和项目目录下的文件（任务日志、结果文件、模型目录、媒体、拼版里浏览的文件都在这个范围内），路径里不允许 `..`，符号链接按真实位置检查，其他路径一律返回 403。
- 配置里 `enabled: false` 的服务器不会连接。
- "我的进程"判断：按用户名；多人共用一个账号时（比如 Jetson 上的 `nvidia`），可以用 `path_contains` 额外要求命令行或工作目录包含某段路径。

## API（供调试）

| 路径 | 说明 |
|---|---|
| `GET /api/servers` | 所有服务器的最新快照 |
| `GET /api/servers/{name}` | 单台服务器快照 |
| `GET /api/servers/{name}/history?range=1h\|6h\|24h\|7d` | 历史曲线（分桶平均） |
| `POST /api/servers/{name}/refresh` | 立即采集一次 |
| `GET /api/events?limit=&server=` | 事件流（上下线、磁盘超阈值、GPU 进程和任务的开始/结束/失败/卡住） |
| `GET /api/runs` | 所有任务 |
| `GET /api/runs/detail?server=&path=` | 单个任务，含附属日志 |
| `GET /api/runs/log?server=&path=&offset=&max=` | 读日志：`offset<0` 读末尾 N 字节，`offset≥0` 从该字节往后读 |
| `GET /api/runs/grep?server=&path=&q=` | 全文搜索（最多 500 处，带行号和字节偏移） |
| `POST /api/runs/refresh` | 立即扫描任务 |
| `GET /api/runs/metrics?server=&path=` | 任务的指标曲线（日志 / TensorBoard / trainer_state）和日志里的评测成功率 |
| `GET /api/runs/media?server=&path=` | 任务相关的视频和图片列表 |
| `GET /api/media?server=&path=` | 读取一个媒体文件，支持 `Range` |
| `GET /api/models` | 所有模型目录 |
| `GET /api/models/detail?server=&path=` | 模型详情：检查点、评测结果（已解析）、启动命令 |
| `GET /api/models/metrics?server=&path=` | 模型的 trainer_state.json 曲线 |
| `GET /api/projects` | 项目汇总：阶段 × 状态、目录占用、模型、结果文件、时间线 |
| `GET /api/results` | 所有结果文件（摘要、适用的视图） |
| `GET /api/results/detail?server=&path=` | 一个结果的完整解析内容 |
| `GET/POST /api/references`、`PUT/DELETE /api/references/{id}` | 参照值（POST 把一个结果存成快照） |
| `GET/POST /api/views`、`PUT/DELETE /api/views/{id}` | 视图 |
| `GET/POST /api/experiments`、`GET/PUT/DELETE /api/experiments/{id}` | 实验 |
| `POST/DELETE /api/experiments/{id}/members` | 手动加入 / 移出 |
| `GET /api/experiments/suggest` | 建议的实验（各服务器同名项目目录） |
| `GET /api/discover` | 在 workdirs 下发现还不是项目的实验目录（只读 `find`） |
| `POST /api/projects/local`、`DELETE /api/projects/local/{id}` | 页面添加 / 移除项目 |
| `GET/POST /api/notes`、`PUT/DELETE /api/notes/{id}` | 笔记 |
| `GET/PUT /api/notify`、`POST /api/notify/test` | 桌面通知设置 / 测试 |
| `GET /api/meta` | 配置概要 |

## 测试

```bash
cd backend && .venv/bin/python -m pytest -q
cd frontend && npx tsc -b
```

## 计划

- 停止自己启动的任务（目前不做：expdash 不发任何信号）

## 许可证

[MIT](LICENSE)
