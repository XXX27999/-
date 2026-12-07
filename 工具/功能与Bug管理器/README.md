# 和平精英绿洲起源 · 功能与Bug管理器

本地 Python 标准库工具，无 pip、Node、数据库服务或外部 CDN 依赖。按地图保存工程路径、功能与 Bug、方案/结果/验证历史及文件附件。默认只监听 **http://127.0.0.1:18766**，不会占用已有生图中转站的18765端口；在本机网卡（局域网或 Tailscale）上配置 `data/lan.json` 后，可在同一进程、同一数据库、同一端口额外提供**只读**页面（多个地址各自一个监听），供其他电脑查看。

## 启动与使用

需要 Python 3.12 或更新版本。双击安装目录中的 `start.cmd`，自动打开浏览器；再次运行复用相同端口、相同数据库的实例，不会启动第二份。终端须保持打开，按 `Ctrl+C` 关闭服务。

```powershell
cd 'D:\知识库\和平精英绿洲起源\工具\功能与Bug管理器'
python server.py --open-browser
# 自定义端口（前端使用相对API）
python server.py --port 18767 --open-browser
```

1. 新建地图项目，填写名称与**本机真实工程文件夹**地址，例如 `.../ShadowTrackerExtra/UGCProjects/你的项目`。工程地址仅用于识别与只读日志采集，程序不会编辑工程。
2. 新建功能；功能可挂同项目功能（支持多层），其下可挂同地图的 Bug，也可建立独立 Bug；功能与 Bug 都可设置六类 `category` 或留空。Bug 来源区分“实机”和“PIE”。
3. 按状态、来源、类型、分类筛选，全文搜索标题、描述和历史方案/结果/验证内容。状态包括待处理、进行中、已阻塞、待验证、已完成，优先级包括低、普通、高、紧急。**列表行与详情页都能直接修改当前状态**；改为「已完成」前必须有验证结论；代码已改但尚未 PIE/实机验收时用「待验证」，它仍算未完成。筛选按条目自身匹配：Bug 命中而它挂靠的功能不命中时，单独归入「挂靠功能的 Bug」组，不会因父功能被筛掉而消失；有筛选条件时列表忽略功能行的折叠状态、直接展开命中的子 Bug，清除筛选后恢复原有折叠。
4. 每次处理追加方案、执行结果和验证记录。**没有实际验证不得设为已完成**。采集日志不会自动改变状态，也不代表问题已经解决。
5. 条目验收后再次出问题，用「二次反馈」记录本次现象与复现步骤、期望与影响；默认把状态改回待办，原有方案记录与附件保留，列表行显示反馈次数（`feedback_count`）。
6. 上传任意文件、拖拽文件、粘贴图片或保存文本附件。图片按用途分区：用户问题 / 反馈图进入「问题截图」，只有模型完成修改后的真实 PIE 实测截图才进入「PIE 验收证据」；详见下节。附件可关联具体历史记录，原始文件仍归用户所有。

初次安装不自动导入任何项目、示例条目或当前工程数据。

## 用 OMP 处理未完成条目（v1.3.0）

项目概览与条目详情各有一个 OMP 按钮：

- 项目概览「用 OMP 处理未完成条目」：服务端按该项目真实条目集合检查 `status != done`（功能与 Bug 都算），有目标时在用户**正在运行的唯一 Tern 桌面窗口**里新建一个对话并运行托管 OMP；已完成条目不会被派发，不受网页当前筛选、折叠或列表截断影响。没有未完成条目时不启动，直接提示。
- 条目详情「用 OMP 处理此条目」：只针对该条目 ID，已完成条目也可单独复核，不擅自回退状态，不扩展到其他条目或其他项目。
- 两个入口共用同一个弹窗：只有「任务名称（可空）」输入框与「查看同步策划案（默认关闭）」。**不再另开独立控制台**，也不再提供「以管理员身份启动」——Tern 由普通用户运行，管理器无法在既有窗口内提权；请求体若仍带 `run_as_admin=true`，两个接口都返回 409 并说明原因，不回退旧控制台。

点击任一 OMP 按钮后先弹弹窗（回车或「启动 OMP」确认），再发出启动请求：

- **填写任务名**：请求体为 `{"task_name":"...","run_as_admin":false,"view_plan":true|false}`。任务名由管理器写入子进程环境变量 `OMP_TASK_NAME`（固定启动器在拉起 OMP 时设置/清除），**不改 argv**，供 omp 扩展用于新会话命名、终端窗口标题（`任务名 · 路由N`）与微信回传首行。
- **留空**：任务名为空时清除 `OMP_TASK_NAME`，沿用 omp 自身默认命名。
- 服务端校验：`task_name` 必须是字符串，去首尾空白、最长 80 字符、不得含换行；`run_as_admin` / `view_plan` 必须是 JSON 布尔值（缺省 `false`）；请求体出现这三个字段以外的任何字段一律报错。

**启动链路（v1.9.1 起）**：服务端先用 `tern inspect --json` 只读确认窗口——没有 Tern 或无真实窗口返回 503，多于一个窗口返回 409（不猜用户目标）。确认唯一窗口后，服务端把 OMP 的完整 argv（首项为可执行文件）、cwd 与任务名写成 `data/omp-launch/<run_id>.json`（`run_id` 为 `uuid4().hex`），再执行 `tern new tab --window <key> --json --keep-open --cwd <工程目录> -- <表达式>`；`--` 后只传**一个** PowerShell 调用表达式 `& '<python>' '<desktop_launch.py>' '<载荷>'`，每个参数都是完整单引号 literal、内部单引号写成两个单引号，因此空格、中文、`$`、`&`、反斜杠、引号都不会被登录 shell 重新解析。提示词与任务名**不进入命令行**，只以 JSON 数据形式交给固定启动器；启动器按 `Path(__file__).resolve().parent/data/omp-launch` 精确比对载荷父目录、只认 `run_id` 文件名，校验 `argv` 首项与 `exe` 一致后直接用完整 `argv` 调 `subprocess.Popen`（不再重复拼接可执行文件），全程不经 shell。载荷在拉起进程后删除。

首条消息只包含管理器本机地址（`http://127.0.0.1:当前端口`）和可信的项目/条目 ID，指示 OMP 用管理器 HTTP API 读取条目、历史与附件，只处理授权范围，真实执行并验证后才记录解决，无法推进时说明阻塞原因。服务端只额外接受可选字符串 `task_name` 与可选布尔 `run_as_admin`（显式 `true` 返回 409）与 `view_plan`，不接受命令、参数、提示词或路径输入；首条消息不拼数据库标题/正文/记录 ID，但条目级任务名在缺省时可由该条目标题回填，只写入子进程环境变量 `OMP_TASK_NAME`，不进 argv。**启动**固定在用户唯一 Tern 窗口内新建对话：以工程目录为 cwd、由固定启动器 `desktop_launch.py` 用完整 argv 经 `subprocess.Popen` 直接拉起 OMP，不经 shell、不提权、不另开控制台，审批沿用用户 omp 的全局配置（当前默认 yolo）。OMP 可执行文件按 `%LOCALAPPDATA%\Tern\omp\bin\omp.exe`（再备选 PATH 上的 `omp.exe`、`%LOCALAPPDATA%\omp\omp.exe`）解析为绝对路径；管理员启动已移除。找不到可执行文件、工程目录无效或 Tern 扩展缺失时明确报错。

弹窗内「启动 OMP」按钮点击后禁用直到请求返回，失败在弹窗内报错；同一次请求未确认（unknown）时弹窗保留禁用状态与提示，Enter 与点击都不会重复提交。接口返回 `launch_target=tern-desktop`、`desktop={target:"tern",admin:false,version:1}`、`submitted`、`created`、`tab_id`/`block_id`、`confirmed`、`launch_status`、`run_id` 等字段：`created=true`/`confirmed=true` 只表示 Tern 回包确认标签页与块已创建，**不表示 OMP 已就绪、也不保证问题已被修复**；超时、CLI 非零退出或回包歧义时返回 `created=false`、`launch_status=unknown` 与 `run_id`，管理器保留 run 与载荷、不重放、不另启，需用户在 Tern 中自行确认。前端在发起请求前会核对 `/api/health` 的 `launch_target` 与 `desktop.admin=false`；旧后端没有该字段时直接阻止 POST 并提示重启管理器。这两个接口不写数据库、不改条目状态。

### 二次反馈优先（v1.5.0）

条目详情启动 OMP 时，服务端先读该条目全部记录，统计 `kind=feedback` 的真实条数，把计数写进首条消息（不再依赖条目行上的冗余计数）；项目级启动不带计数。

- 提示词要求先通读全部记录，逐条区分 `kind=solution` 与 `kind=feedback`。
- 有二次反馈时，中心问题是最新一条 feedback（records 接口按 `created_at` 升序返回，最后一条 feedback 即最新）描述的现象与复现步骤；更早的反馈与历史 solution 只作背景，不回头重做已解决/已验收的问题。
- 动手前逐条看历史 solution 的 plan / result / verification，列出已尝试但失败、无效或被否决的做法及原因，并在一条回复里复述最新问题要点、不可重复的做法与本次方案，再开始修改。
- 边界不变：首条消息仍然只拼服务地址、可信 ID 与可信整数计数，不拼入条目标题/正文/记录 ID；启动接口在空对象之外只接受可选字符串 `task_name` 与可选布尔 `run_as_admin`（显式 `true` 返回 409）与 `view_plan`，任务名只注入子进程环境变量 `OMP_TASK_NAME`、不进 argv，不接受任何提示词字段。「管理器不保证已修复」的结论不变。

### 反馈轮次归属、详情分组与筛选（v1.6.0）

本节说明当前版本的三项行为变化；与上文 v1.5.0 及更早的「问题截图 / PIE 验收证据两个总卡」描述冲突时，以本节为准。数据库结构、`purpose` 校验与局域网只读边界不变。

- **二次反馈的图片与文件归属本次反馈**：反馈弹窗的暂存区支持任意文件（`allowFiles`）。图片仍按 `purpose=reference`、非图片文件按 `purpose=attachment` 上传，二者都绑定本次反馈记录的 `record_id`；大小上限沿用 `/api/health` 的 `max_upload_bytes`。非图片在队列里显示文件名、大小与状态；粘贴仍只接收图片；失败重试只补传失败项，不重复创建反馈。`reference` 的图片校验没有放宽，任意文件请走 `attachment`。
- **详情页按每次反馈分组**：records 按升序返回，遇到 `kind=feedback` 开启新一轮，其后的 solution 归入该轮，首个 feedback 之前的 solution 归入「首次反馈前的处理」。最新轮次排在最上面，卡内分「本次反馈问题」（现象与复现步骤 / 期望与影响 + 仅该反馈 `record_id` 的图片与文件）与「本次解决方案回写」（该轮 solution 倒序，每条记录内联展示仅属于它的 PIE 证据图与普通 / 参考文件，并带用途标签）。顶部改为「条目级问题截图（未关联具体反馈）」，只显示 `record_id` 为空的条目级图片；独立的「PIE 验收证据」总卡已移除，PIE 截图改为内联在对应 solution 记录里；「附件」卡只列 `record_id` 为空且非图片的条目级文件。无 feedback 时仍沿用原来的单时间线。删除记录 / 附件与既有按钮行为保持不变。
- **条目名称搜索与多选状态筛选**：左侧筛选栏新增「条目名称」输入框（`id=filter-title`，250ms 防抖），只匹配条目标题，与顶部全局全文搜索 `q` 区分；状态筛选改为 4 个 checkbox 多选，非空时以 `status=todo,in_progress` 形式传参，服务端拆成 `IN` 子句并逐项校验。清除筛选与切换项目会同时清空状态勾选并同步界面。

### 分类、待验证与功能层级（v1.8.0）

1.8.0 把「分类」与「条目类型」拆成两个正交字段，允许功能嵌套，并新增待验证状态；旧库存量条目的分类保持 `NULL`，不自动猜测或改写。

- **category（六类）**：`map_edit` 地图编辑、`ui` UI制作、`gameplay` 玩法实现、`flow` 流程、`monetization` 商业化、`model` 模型。功能与 Bug 都可设置，也可为空（未分类）。`GET /api/items?category=<枚举>` 精确过滤；`category=none` 只返回 `category IS NULL` 的未分类条目。创建/更新时 `category` 接受六类或 `null`，其它值 400。
- **功能父子层级**：`kind=feature` 的 `source` 必须为空，可挂同项目 `feature` 作为父项，支持多层；Bug 仍必须有 `pie|real_device` 来源，父项只能是同项目功能。服务端与数据库触发器共同拒绝自挂、后代成环、跨项目、Bug 作父项；有子项的功能不得改为 Bug。删除父项会级联所有层级子项及其记录/附件，服务端按后序显式删除，避免 SQLite 深级联上限。
- **pending_verification（待验证）**：代码/资产已修改但尚未完成 PIE/实机验收时使用；它计入未完成，项目级 OMP 派发、筛选、统计、导出与 MCP 都按未完成处理。只有真实执行并验证通过才能 `done`；未改完、失败、阻塞应保持 `todo/in_progress/blocked`，不得塞进待验证。历史 `done` 不因升级被批量重判。
- **PIE 测试边界**：PIE/实机运行态测试默认由用户自行执行；未获用户明确授权时，OMP 只做静态与逻辑检查，条目保持待验证并交付测试前置、步骤、预期与失败反馈字段。
- **条目 OMP 任务名**：条目级 `POST /api/items/{id}/open-omp` 省略 `task_name` 时，后端以该条目标题作为默认任务名（单行化、≤80 字符）；显式传 `task_name:""` 表示不加任务名，不触发回填。项目级入口不预填标题，仍按原逻辑：省略或空串都不注入。
- **状态筛选**：左侧状态多选由 4 项变为 5 项（新增待验证）；`status=pending_verification` 可单独或与其他状态逗号组合。v1.6.0 的 4 项描述只作历史记录。

### OMP 查看同步策划案开关（默认关闭）

页面两个 OMP 入口共用同一弹窗，新增「查看同步策划案」复选框；默认关闭，且每次打开都从关闭开始，不记忆上次选择。

- **API**：两个 `open-omp` 接口在 `task_name` / `run_as_admin` 之外接受可选布尔 `view_plan`；缺省 `false`，非布尔值 400。
- **关闭（`false` / 缺省）**：首条提示词不包含策划案地址，也不含「必须先打开并通读」等要求；改为明确「本次未启用查看同步策划案：不要主动查看或同步策划案，不以策划案读取作为任务前置；按条目内容推进」，并说明用户本次会话另行要求时以新指令为准。条目 ID、项目 ID、记录优先级与状态语义等任务信息不变。
- **开启（`true`）**：保留原有策划案链路：有登记地址必须先读；未登记则先向用户索取；核对时间与漂移提示照旧。
- **边界**：该开关只决定启动提示词是否携带策划案查看/同步要求，不改变项目已登记的 `plan_url`、核对时间与管理器其他功能；用户在新的 OMP 会话中明确要求查看策划案时，以该新指令为准。

### 条目进度交接（v1.9.0）

管理器启动的 OMP 会话带一个**管理器专用、显式 `--extension` 加载**的交接扩展；不放进用户级扩展自动发现目录，因此非管理器启动的 OMP 不会加载、也不会写交接。

- **固定文档**：每个条目一份 `raw/FeatureBugManager/开发记录/条目交接/<数据库 project_id>/<稳定 item_id>.md`，只按真实 ID 命名，标题只作显示；现存条目在管理器启动时初始化，新条目在 `Store.create_item()` 后立即初始化（HTTP 与 stdio MCP 共用）。初始内容只能是「此前无 OMP 执行记录」，不从状态或历史 solution 推测进度。
- **append-only 记录块**：每条记录带 `event_id / server_seq / observed_at / received_at / run_id / session_id / agent_id / parent_agent_id / item_id / base_seq / event_kind / confirmation_level`，正文包含已做、改动、验证证据、未验证、未完成、阻塞、玩家/PIE/进程/资源当前观察（未观察写未知＋时间）、下一步。只追加，不 PATCH/DELETE，不改条目状态、反馈计数或 `updated_at`。
- **读取**：OMP 每次新请求的 `before_agent_start` 实际读取最新交接并由 `context` 注入；`manager_handoff` 工具只允许在本次运行授权条目内选择、读最新、按 `before_seq/limit` 分页读历史，不接受路径或代码。读取失败时扩展在 `tool_call` 阻止业务写/执行/派生，保留只读与恢复操作。
- **停止**：`session_stop` 保存模型确认的最终交接；`turn_end`、`agent_end` 的继续/异步等待只记 checkpoint；错误、中断、切换、清空、退出都留下持久证据。本地 `data/omp-handoff/<run_id>/` 保存 binding、outbox 与检查点，管理器启动时重放断线队列。
- **身份与并发**：启动只传固定扩展绝对路径与不透明 `--manager-run=<run_id>`（只走 argv，不依赖环境变量）；能力凭据只从本机运行目录读取。两个窗口各自保留 `base_seq`，旧基线追加标为并发分支，最新接口同时返回未归并来源头，不用最后写入覆盖其他窗口的新事实。
- **API/边界**：`GET /api/items/{id}/handoff`、`GET /api/items/{id}/handoff/history`、`POST /api/items/{id}/handoff`（需运行身份与能力凭据）。交接接口只接受本机回环，不加入 LAN 白名单；LAN 的 `handoff` 路径保持 403。
- **生效边界**：后端无热重载；新扩展与提示词以新开 OMP 为可靠边界。强制结束进程或断电只能恢复到最后一次 fsync 检查点与本地队列，不能保证最后副作用已成功或已回滚；若管理器同时下线，恢复延迟到其下次启动。

### 管理员启动：当前桌面端不支持（v1.9.1）

页面两个 OMP 入口不再提供管理员勾选框。原因不是权限策略变化，而是启动载体变了：

- OMP 现在在用户正在运行的 Tern 窗口里新建对话，Tern 以普通用户身份运行，管理器无法在其既有窗口内提权；另起管理员进程会变成第二个桌面端，不再是「在现有窗口新建对话」。
- 请求体若仍显式传 `run_as_admin=true`，两个 `open-omp` 接口都在注册运行之前返回 409，明确说明当前桌面端不能提权、不会回退旧独立控制台；不会创建 run 目录或载荷。
- 旧版 `ShellExecuteExW`/UAC 启动路径、`elevated_cwds` 白名单与 `--task-name` 传名已随该分支移除；`data/omp.json` 里遗留的 `elevated_cwds` 字段会被忽略，不影响普通启动。

### OMP 启动配置（`data/omp.json`）

普通启动与用户日常打开的 omp 一致：不传 `--approval-mode`，继承 `~/.omp/agent/config.yml` 的 `tools.approvalMode`（当前默认 `yolo`）；会话写入用户 omp 的会话桶 `~/.omp/agent/sessions/-AppData-Local-omp`，在任意 omp 里 `/resume` 可以直接看到。

```json
{"approval_mode": "", "session_dir": "", "cwd": ""}
```

- `approval_mode`：留空=沿用 omp 全局配置；填 `always-ask` / `always-ask-cached` / `write` / `yolo` 可锁定启动的审批档。
- `session_dir`：留空=共享用户 omp 的会话桶；填绝对目录则改为写该目录；两种启动共用。
- `cwd`：留空=项目工程目录；填已存在的绝对目录可覆盖启动工作目录。
- 任务名称不在 `omp.json` 里：每次启动由页面弹窗传入 `task_name`，由固定启动器以环境变量 `OMP_TASK_NAME` 注入 OMP 子进程（不写 argv、不进首条消息）；omp 侧据此命名新会话、终端窗口标题与微信回传。留空则清除该变量，沿用 omp 默认命名。
- 文件缺失、JSON 非法或字段非法都不阻断启动：回退默认，返回的 `config_notes` 写明原因。修改后需重启管理器（18766 进程）生效。


## 跨电脑只读访问（v1.4.0）

同一台电脑上的 loopback 入口保留完整功能；LAN/Tailscale 入口只读。多个监听器在**同一 Python 进程、同一 SQLite 数据库、同一端口**上运行，配置缺失时只读入口自动关闭，不影响本机使用。

```json
{
  "enabled": true,
  "addresses": ["192.168.0.198", "100.101.102.103"],
  "allow_cidrs": ["192.168.0.0/24", "100.64.0.0/10"]
}
```

上面是同时启用局域网与 Tailscale 的示例。本机实际配置为 `addresses: ["192.168.0.198", "100.124.23.13"]`、`allow_cidrs: ["192.168.0.0/24", "100.64.0.0/10"]`，同一 Python 进程（PID 54692，2026-11-19 重启）同时监听三个地址，均已实测。

`data/lan.json`（安装目录下，不存在即关闭）：

- `addresses` 是地址数组，每一项各自在同一端口起一个只读监听；旧写法 `address`（单个字符串）仍兼容，与 `addresses` 合并去重、保持顺序，返回结构里 `address` 保留首个地址。
- 每一项都必须是本机当前网卡上真实存在的**私有 IPv4**（10/8、172.16/12、192.168/16）或 **Tailscale**（100.64.0.0/10）地址；`0.0.0.0`、`::`、公网地址、IPv6、非本机地址任一项非法即整份配置拒绝 LAN，loopback 照常启动，启动输出写明具体地址与原因。
- `allow_cidrs` 使用 Python `ipaddress` 解析，任一非法项拒绝整个 LAN。优先用目标电脑的 `/32`；无法确认目标时用本机所在私有子网（例如 `192.168.0.0/24`），范围更宽。远端 Tailscale 设备用 `100.64.0.0/10` 或具体 `100.x/32`。
- 某个只读监听绑定失败（端口占用、地址失效）只记录该地址错误，其余地址与 loopback 继续服务。

### Tailscale 远程只读访问

Tailscale 给设备分配的 `100.x.y.z` 属于 RFC6598 `100.64.0.0/10`（CGNAT），**不是** RFC1918 私有段，所以代码里单列 `TAILSCALE_V4_NETWORKS`，校验时接受「RFC1918 私有段或 Tailscale CGNAT」。

- 主机与远端设备都要安装 Tailscale 客户端并登录同一 tailnet，远端用 `http://<主机 100.x 地址>:18766/` 打开只读页面。
- 主机侧用 `tailscale ip -4` 取到 100.x 地址后写进 `addresses`，并把 `100.64.0.0/10`（或该设备 `/32`）加进 `allow_cidrs`。
- **不走 subnet router，不启用 Windows IP 转发**：直接对 Tailscale 地址增开只读监听，不做路由转发，也不改网络 profile。
- 防火墙若启用，需要为 100.x 本地地址与 100.64.0.0/10 远端来源补一条入站规则，规则同样限定程序、端口与网段。
- 本机实测（2026-11-19，Tailscale 1.104.7 已登录）：`tailscale ip -4` → `100.124.23.13`；重启后同一 PID 同时监听 `127.0.0.1:18766`、`192.168.0.198:18766`、`100.124.23.13:18766`。两个只读地址 `/api/health` 均 `read_only:true` 且无 `database_path`，`/api/export`、`/api/integration` 与 `POST /api/projects` 均 403；loopback `/api/export` 200；经 100.x 读取真实条目详情与其记录均 200。
- **防火墙缺口**：当前 `Get-NetFirewallProfile` 的 Domain/Private/Public 三个 profile 均为 `Enabled=False`，本机未被拦截。若启用防火墙，除下面的局域网规则外，必须为 Tailscale 地址补一条专用入站规则（`-LocalAddress 100.124.23.13`、`-RemoteAddress 100.64.0.0/10`、`-Protocol TCP -LocalPort 18766`、`-Program "C:\Users\Administrator\AppData\Local\Programs\Python\Python312\python.exe"`、`-Profile Private`、`-EdgeTraversalPolicy Block`），否则 100.x 入口会被拦截。

LAN 侧安全判定按**真实 socket 对端**，不信任 `Host`、`Forwarded` 或 UA：

- 对端地址必须落在 `allow_cidrs`，否则 403。
- `Host` 必须精确等于 `<address>:<port>`；`localhost`、`127.0.0.1`、别名与泛域名一律 403。
- 只允许 `GET`/`HEAD`；`POST`/`PATCH`/`DELETE`/`OPTIONS` 等一律 403。
- 带 `Origin` 时必须精确等于 `http://<address>:<port>`，否则 403；命令行无 Origin 的只读请求不强制带 Origin。

LAN 白名单只包括首页、`app.js`、`styles.css`、`/api/health`、项目/条目/记录/附件及其内容的 GET 读取。`/api/integration`、`/api/export`、`open-omp`、`collect-pie-logs`、`feedback`、附件上传、所有写入方法与未知路径全部 403，且不进入 store。LAN 的 `/api/health` 不含 `database_path`，只返回 `ok/service/version/read_only:true`。

LAN 只读视图返回的项目 `path` 只保留末级目录名（例如 `GSZW`），其余字段原样，不泄露盘符与本机目录层级；本机 loopback 入口仍返回完整工程路径。记录正文、附件与条目字段不做改写。

前端读取 health 的 `read_only` 后显示「只读访问」徽标，隐藏新增、编辑、删除、状态下拉、二次反馈、记录/附件上传、PIE 日志采集、OMP 按钮、策划案「标记已核对」、全量导出与 AI 接入；筛选、搜索、图片预览、文本查看、附件下载与策划案链接保留。**隐藏控件只是体验层，强制边界是后端路径白名单。**

Windows 防火墙需要一条专用入站规则（管理员执行；规则只对本程序、本地址与允许网段放行，且不做边缘穿越）：

```powershell
New-NetFirewallRule -DisplayName "Oasis Feature Bug Manager 18766 LAN ReadOnly" -Direction Inbound -Action Allow -Protocol TCP -LocalPort 18766 -LocalAddress 192.168.0.198 -RemoteAddress 192.168.0.0/24 -Program "C:\Users\Administrator\AppData\Local\Programs\Python\Python312\python.exe" -Profile Private -EdgeTraversalPolicy Block
```

不要把 HTTP 端口映射到公网，不要用 netsh portproxy：端口转发会让服务看到代理地址，丢失真实来源，`allow_cidrs` 与真实对端校验随之失效。

## 策划案一致性

游戏策划案通常是在线文档（需要登录、靠 JS 渲染），管理器**不抓取、不解析、不比对在线文档正文**，也不做任何自动同步。这里说的一致性只由四件事维持：登记策划案地址、启动 OMP 时的强制查阅提示、人工核对时间、以及漂移提示。**“管理器自动同步/自动比对策划案”的说法不成立。**

`projects` 表新增三列（旧库启动时按 `PRAGMA table_info` 检测后自动 `ALTER TABLE` 补列，默认空字符串，不改动已有项目与条目）：

| 列 | 含义 | 校验 |
|---|---|---|
| `plan_url` | 策划案在线文档地址 | 空，或 `http(s)://` 绝对 URL，≤2000 字符；拒绝 `javascript:`、`file:`、`data:`、相对路径、空格与控制字符 |
| `plan_updated_at` | 用户填写的策划案自身更新标记（如 `2026-11-19`、`v3`） | 自由短文本，≤40 字符 |
| `plan_checked_at` | 最近一次人工核对时间（ISO，由系统写） | 只由 `POST /api/projects/{id}/plan-checked` 或 MCP `mark_plan_checked` 写入 |

漂移判定（`GET /api/projects` 与 `GET /api/projects/{id}` 附带）：

- `plan_changed_items`：该项目内 `items.updated_at > plan_checked_at` 的条目数。
- `plan_stale`：`plan_changed_items > 0`。`plan_checked_at` 为空时所有条目都算“实现后未核对”；从未核对且没有任何条目的项目不算漂移。

页面表现：项目弹窗可填地址与更新标记；项目概览底部「策划案」卡片显示链接（`target="_blank" rel="noopener noreferrer"`；未登记时显示未登记）、更新标记、最近核对时间，漂移时显示「策划案待复核（N 条实现后未核对）」，写模式提供「标记已核对」按钮；侧栏项目行对已登记且漂移的项目显示小徽标。只读入口隐藏核对按钮，后端对该 POST 也会返回 403。

启动 OMP 的首条消息在项目段强制加入策划案块：已登记地址时要求“实现前必须先打开并通读该策划案”，完成后在记录中写明与策划案一致或写明差异；未登记时要求先向用户索取地址再实现，不得凭空实现。消息同时带上策划案更新标记与漂移条目数。

注意：在线文档分享链接常带访问令牌或有效期，这里登记的是用户自己的链接；**局域网 / Tailscale 只读入口会原样下发 `plan_url`**，能访问只读页面的人也能看到该链接。不要把只允许自己看的私有链接登记进来，除非接受这个可见范围。

## 证据截图：用户参考图与 PIE 验收证据

先明确语义：**「证据截图」只指模型完成修改后返回的真实 PIE 实测截图**。用户报错时发的图片、二次反馈配图、日志截图与生成图都不是验收证据，只算问题参考图。上一版把全部图片都展示为「证据截图」，此处纠正。

附件新增 `purpose` 分类（`attachments.purpose`）。旧数据迁移后统一为 `attachment`，**不会**自动推断成验收证据：

|purpose|含义|进入详情页哪个区|
|---|---|---|
|`attachment`|通用附件 / 历史默认值；旧库图片都在这里，未分类|问题截图区，标注「历史附件图片 · 未标注用途，不是验收证据」|
|`reference`|用户问题截图、二次反馈参考图（网页新增 / 编辑与反馈弹窗上传）|问题截图区|
|`pie_evidence`|模型完成修改后返回的真实 PIE 实测截图|PIE 验收证据区|

详情页「问题描述」下方是两个独立区，各有唯一锚点：

1. **问题截图**（`#item-user-evidence`）：`reference` 图片与历史 `attachment` 图片，注明历史图片未分类、不是验收证据。
2. **PIE 验收证据**（`#item-pie-evidence`）：只显示 `purpose=pie_evidence` 的图片；空态为「暂无模型完成后上传的PIE实测截图」。用户图片永远不进入此区。

来源标注从附件关联记录的标题与时间渲染，全部文案都做 HTML 转义。记录行上的「截图」按钮按分类分别跳到问题截图区或 PIE 验收证据区。

网页上传入口与语义：

- 新增 / 编辑功能或 Bug 弹窗：「问题截图」暂存区，图片以 `purpose=reference` 上传，页面不提供把用户图片升级成 PIE 证据的入口。
- 「二次反馈」弹窗：「反馈截图」暂存区，`purpose=reference`，保存后关联本次反馈记录。
- 「新增记录」弹窗：「PIE 验收证据」暂存区，`purpose=pie_evidence` + 本条 `record_id`。有待上传图片时必须填写验证结论，否则拒绝保存；纯方案记录不带图仍可保存。先创建记录拿到 ID，再逐张上传；失败重试只重传失败项，绝不重复创建记录。
- 详情页附件区、拖拽与全局粘贴：图片按 `purpose=reference` 记录，普通文件为 `attachment`；历史记录行的「附件」入口同样不会把任意图片当 PIE 证据。
- 图片支持 `PNG / JPEG / GIF / WebP / BMP`，可多张一次添加；暂存队列只存在于弹窗内存，取消、Esc 或关闭弹窗会丢弃并释放缩略图。
- `/api/health` 未声明支持 `purpose=pie_evidence`（旧版后端）时，前端明确报错并拒绝上传 PIE 证据，**不会静默降级成普通附件**。

模型侧上传写法（MCP `upload_attachment`）：

```json
{
  "item_id": "<条目ID>",
  "filename": "pie_result.png",
  "content_base64": "<纯base64，无data URL前缀>",
  "mime_type": "image/png",
  "purpose": "pie_evidence",
  "record_id": "<同一条目下已写入真实验证结论的方案记录ID>"
}
```

HTTP 等价：

```text
POST /api/items/{id}/attachments?filename=pie_result.png&purpose=pie_evidence&record_id={record_id}
```

约束：`pie_evidence` 只允许安全的图片 MIME（png/jpeg/gif/webp/bmp），必须关联同一条目下 `verification` 非空的 `solution` 记录；反馈记录、空验证结论、非图片都会被服务端拒绝。`PATCH /api/attachments/{id}` 同样校验 `purpose` 与关联关系。`add_text_attachment` 以及未声明 `purpose` 的旧调用仍默认 `attachment`。

诚实边界：本工具只按上传方声明的 `purpose` 分类，并校验图片类型、关联记录与验证字段；**截图是否真的来自 PIE 实测，本工具无法从像素或文件本身证明**，也不做图像识别。没有实际实测就不要上传，不要把用户反馈图、日志截图或生成图冒充 PIE 证据。真实 PIE 实测截图的采集与判读不在本工具的自动化测试范围内；本工具的测试只验证分类、校验与页面呈现。

## 数据与危险删除

- 数据库默认 `data/manager.sqlite3`，SQLite 外键始终开启；项目→条目→历史/附件逐级级联。父功能必须是同项目功能，历史附件必须属于同一条目，不能跨项目移动条目。
- 图片、日志与任意文件的**原始字节存入 SQLite BLOB**，无散落附件副本。删除附件/历史/条目/项目后提交事务时，以 `secure_delete=ON` 擦除数据库旧页、`auto_vacuum=FULL` 回收空闲页并收缩可回收文件空间。SQLite可能保留必要的数据库结构页，不承诺每次删除都精确减少原附件字节数；SSD、操作系统缓存和外部备份不属于安全擦盘范围。
- 删除项目会删除其全部条目、历史和附件；删除父功能还会删除其下全部 Bug；删除历史会删除挂在该历史上的附件。**不可撤销，请先备份。**
- 永不删除用户原始工程、原始上传文件或编辑器日志。只有管理器自己数据库里的副本会清理。
- 备份：关闭 HTTP 服务及连接同数据库的 MCP 进程后复制整个 `data` 目录。使用自定义 `--database` 时复制对应数据库。恢复时关闭所有相关进程，用备份替换数据库后重启。
- 升级到 1.2.0 时 `Store` 会自动为旧库补 `attachments.purpose` 列（默认 `attachment`，旧图片不推断成验收证据）；本轮升级同样按 `PRAGMA table_info` 自动为旧库补 `projects.plan_url`、`plan_updated_at`、`plan_checked_at`（默认空字符串，只加列，不改已有项目与条目数据）。迁移前仍应先按上文备份 `data` 目录；本机部署与备份路径以当次验证记录为准。
- **1.8.0 结构升级**：升级必须在停止旧 HTTP（及连接同库的 MCP/采集进程）后由新代码启动；`start.cmd` 检测到同端口同数据库的已运行实例只会复用，不会把 1.7.0 热升级。`Store` 初始化先严格识别「新库 / 已知旧库 / 完整目标库」；未知表、视图、列、索引、触发器或半迁移结构直接失败退出，HTTP/MCP 都不会监听。已知旧库会在按规范化数据库路径命名的 OS 文件锁内，用 SQLite `Connection.backup()` 生成独立备份（包含 WAL 已提交数据），再在单个显式事务中外键关闭、重建 `items`、恢复索引与触发器、执行全库 `foreign_key_check` 与数据/拓扑校验后提交；失败回滚，外键在 `finally` 恢复。重复初始化不会重复备份或刷新数据。备份文件名形如 `manager.sqlite3.bak-YYYYMMDD-HHMMSS-ffffff-schema`，启动输出会打印绝对路径。
- **ForgeTax 67 条业务迁移**：结构升级不会自动识别或改写业务条目。67 条复刻子任务使用独立脚本 `migrate_20261201_feature_categories.py`，默认只预演，`--apply` 才在维护锁与单事务内按精确 ID/项目/父项/标题，把 `kind=bug→feature`、`source→NULL`、按标题前缀写六类 `category`；其他字段（含 `updated_at`）、记录与附件字节保持不变，重复执行零更新。运行前必须停止 HTTP 与连接同一数据库的 MCP/采集进程；脚本会自行备份并拒绝任何非精确原态/目标态。
- HTTP 单次上传上限256 MiB，超限明确拒绝，不截断保存。MCP返回完整附件/全量导出，客户端自身上下文和输出限制由客户端决定。

## 真实 PIE 日志采集

只有来源为 `pie` 的 Bug 提供自动采集；实机 Bug 由用户手动上传文件。配套包装技能：`skills/pie-log-reader/SKILL.md`。

采集器执行真正已安装的 **ugc-log-bug-analyzer**，不是声称调用或生成假日志。默认按顺序查找：

1. `%USERPROFILE%/.workbuddy/skills/ugc-log-bug-analyzer`；
2. `D:/知识库/和平精英绿洲起源/工具/AI配置归档/skills/ugc-log-bug-analyzer`。

目录必须包含 `SKILL.md` 和 `scripts/analyze_ugc_logs.ps1`；可设置 `OASIS_LOG_SKILL_DIR` 指向其他真实安装目录。找不到技能或 PowerShell 将明确报错，不会伪造成功。

工作流程：

- 通过 `http://127.0.0.1:12463/mcp` 与现有 `UGCEditor-PIE` 握手，先只读 `ue_pie action=status`，再只读 `ue_read queries=["status:","ctx:"]`。若返回当前读取操作 pending，仅收集该读取的 wait 结果；从不照做 start/stop 等后续动作。可用 `OASIS_EDITOR_MCP_URL` 更改本地 MCP 地址。
- 核对地图名称及完整工程路径。编辑器当前是其他地图或同名不同工程时，返回冲突错误，不把别的工程日志绑过来。
- 按核验后的 `project.log_dir`、`工程/Saved`、或 `ShadowTrackerExtra/Saved/Logs/{工程文件夹名}` 查找真实日志；显式传 `-Root` 调用技能，避免旧版默认 `UGCRepository` 导致找错目录。
- 编辑器离线/阻塞时可只读目标工程本地日志，但记录必须写明**离线历史来源，未证明是当前复现会话**。编辑器会话与日志文件名称可核验时优先选当前会话，否则保存最近本地历史并标明限制。绝不使用其他地图的通用日志替代。
- 保存完整所选日志的 ZIP 与独立证据 JSON，含真实 skill 命令/退出码/JSON结果、源路径、SHA-256、修改时间、每文件采集字节、空文件及采集期间变化。日志持续增长时最多读取快照开始时的长度，不追着写入进程无限读取。
- skill 有8 MiB尾窗分析策略；**日志 ZIP 不沿用尾窗截断**。若 skill 老版本不认识当前日志命名或分析失败，证据中保留失败结果并明确标注“本地文件取证，不是skill分析成功”。
- 缺目录、缺日志、日志全为0字节会明确失败，不创建成功采集记录；部分文件为空、单端缺失或采集中变化会明确警告。客户端日志可能在 PIE 结束后才刷盘；采集器**不会为了刷盘停止 PIE**，由用户自行决定何时结束调试后重试。没有错误命中不等于“没问题”。

命令行对已存在的 PIE Bug 采集：

```powershell
python pie_logs.py --item-id '条目ID'
# 使用其他数据文件
python pie_logs.py --database 'D:/备份工作/manager.sqlite3' --item-id '条目ID'
```

## AI MCP 接入（完整 stdio）

不必先启动网页服务，MCP直接使用同一个SQLite数据库。网页与MCP可同时使用，SQLite事务及外键负责一致性。AI只能管理此工具的数据；采集通道硬编码为编辑器只读工具，未暴露编辑器任意执行能力。

将以下配置加入 AI 客户端 `mcpServers`。`command` 请改为本机 Python 可执行文件；网页“AI接入”面板及 `GET /api/integration` 会提供本机可复制的绝对路径配置。

```json
{
  "mcpServers": {
    "oasis_feature_bug_manager": {
      "command": "C:/Users/Administrator/AppData/Local/Programs/Python/Python312/python.exe",
      "args": [
        "-u",
        "D:/知识库/和平精英绿洲起源/工具/功能与Bug管理器/mcp_server.py"
      ],
      "env": {
        "PYTHONIOENCODING": "utf-8",
        "PYTHONUNBUFFERED": "1"
      }
    }
  }
}
```

使用自定义数据文件时，在 `args` 追加 `"--database", "D:/实际路径/manager.sqlite3"`。网页改端口时可追加 `"--base-url", "http://127.0.0.1:18767"`，此值仅影响集成信息中的网页链接，数据库仍须指向同一文件。**不要把HTTP端口当作stdio MCP端点。**

可运行命令：

```powershell
python -u mcp_server.py
```

该命令等待客户端从 stdin 发送JSON-RPC，不显示普通交互菜单；stdout专用于协议，诊断仅写stderr。支持标准逐行JSON，也接受 `Content-Length` 帧。提供 `initialize`、初始化通知、`ping`、`tools/list`、`tools/call`。

全部工具：

| 范围 | 工具 |
| --- | --- |
| 项目CRUD | `list_projects`, `get_project`, `create_project`, `update_project`, `delete_project`；项目含 `plan_url/plan_updated_at/plan_checked_at/plan_changed_items/plan_stale`，`mark_plan_checked` 只写人工核对时间 |
| 条目CRUD/全文筛选 | `list_items`, `get_item`, `create_item`, `update_item`, `delete_item` |
| 方案/结果/验证历史CRUD | `list_records`, `get_record`, `create_record`, `update_record`, `delete_record` |
| 二次问题反馈 | `add_feedback`（反馈内容必填，可同时回退条目状态，`feedback_count` 自动累加） |
| 附件完整读写 | `list_attachments`, `get_attachment`, `upload_attachment`, `add_text_attachment`, `update_attachment`, `delete_attachment` |
| 全量数据 | `export_all`（默认含全部附件base64，无分页或截断） |
| 真实日志采集 | `collect_pie_logs` |
| 接入信息 | `get_integration` |

图片上传：`upload_attachment` 参数 `content_base64` 是纯base64（不是data URL）、真实 `mime_type` 如 `image/png`、可选 `purpose`（默认 `attachment`，`reference` 为用户参考图，`pie_evidence` 仅限模型完成后的真实 PIE 实测截图且必须带同条目已验证的 `record_id`）；`update_attachment` 也支持 `purpose` 并做同样校验。图片读取同时提供base64与MCP image内容。`add_text_attachment` 直接收UTF-8字符串，默认 `attachment`。`create_record` 的可选 `status` 与记录写入在同一事务。历史日常应追加，非必要不覆盖旧记录。

配套总技能：`skills/oasis-feature-bug-manager/SKILL.md`，请在AI客户端按其技能安装机制加载；管理器不擅自改写全局AI配置。

## HTTP API

成功直接返回JSON对象/数组；错误返回 `{ "error": "中文说明" }` 并使用4xx/5xx。ID为字符串，时间为ISO8601。写入JSON接口使用 `Content-Type: application/json`，附件上传用原始二进制和真实MIME，不用multipart。

```text
GET,POST                  /api/projects
GET,PATCH,DELETE          /api/projects/{id}
GET,POST                  /api/items
GET,PATCH,DELETE          /api/items/{id}
GET,POST                  /api/items/{id}/records
POST                      /api/items/{id}/feedback
GET,PATCH,DELETE          /api/records/{id}
GET,POST                  /api/items/{id}/attachments
GET,PATCH,DELETE          /api/attachments/{id}
GET                       /api/attachments/{id}/content
POST                      /api/items/{id}/collect-pie-logs
POST                      /api/projects/{id}/open-omp
POST                      /api/projects/{id}/plan-checked
POST                      /api/items/{id}/open-omp
GET                       /api/export
GET                       /api/health
GET                       /api/integration
```

`GET /api/items` 支持 `project_id,title,q,kind,source,status(可逗号多值),category`（`title` 只匹配条目标题、大小写不敏感；`status` 单值调用兼容，多值如 `status=todo,pending_verification` 拆成 `IN` 子句并逐项校验；`category` 接受六类之一或 `none`，`none` 对应 `category IS NULL`，也可逗号多值）；附件POST使用 `?filename=经过URL编码的文件名&purpose=attachment|reference|pie_evidence&record_id=可选历史ID`，`purpose` 缺省为 `attachment`，非法值明确报错。`POST /api/projects/{id}/open-omp` 与 `POST /api/items/{id}/open-omp` 只接受空 JSON 对象 `{}`，或含可选字符串 `task_name`、可选布尔 `run_as_admin` 与 `view_plan` 的对象（如 `{"task_name":"修复登录报错","run_as_admin":true}`）（`Content-Type: application/json`），沿用 Host / Origin / Sec-Fetch-Site 同源写保护；`task_name` 去首尾空白、最长 80 字符、不得含换行；普通启动仅注入环境变量 `OMP_TASK_NAME`（不改变 argv），管理员启动改用 `--task-name=<值>`；条目级接口省略 `task_name` 时后端以该条目标题回填（单行化、≤80），显式 `""`/`null` 表示不回填；项目级仍按省略或空串不注入；`run_as_admin` 缺省 `false`（旧普通分支），必须是 JSON 布尔值。`run_as_admin=true` 时额外要求回环对端与精确 `Origin: http://127.0.0.1:<端口>`，且工程目录必须已在 `data/omp.json` 的 `elevated_cwds` 中登记（否则 403）；不接受命令、参数、提示词或路径字段。`POST /api/projects/{id}/plan-checked` 同样只接受空 JSON 对象，幂等写入 `plan_checked_at=now()` 并返回更新后的项目（含漂移字段），不修改任何条目。项目创建与 `PATCH` 接受 `plan_url`、`plan_updated_at`，校验失败返回 400 且不落库。项目接口按服务端真实条目集合判断未完成范围，单条接口只引用条目 ID。`PATCH /api/attachments/{id}` 可改 `purpose`，并与 POST 使用同一套关联与图片类型校验。`GET /api/health` 通过 `attachment_purposes` 声明附件用途，并用 `statuses`、`categories` 声明 1.8.0 的状态与分类枚举，供前端探测能力。`/content?download=1` 强制下载。`GET /api/export` 返回版本2及所有地图项目/条目/历史/附件元数据（含 `purpose`/`category`），每个附件保留可访问的 `/api/attachments/{id}/content`；HTTP导出不内嵌二进制。需要包含原始附件的可移植全量JSON时使用 MCP `export_all` 默认配置，或者停机备份数据库。

局域网只读监听（每个 `addresses` 条目一个）只开放 `GET/HEAD`：首页、`app.js`、`styles.css`、`/api/health`、`/api/projects`、`/api/projects/{id}`、`/api/items`、`/api/items/{id}`、`/api/items/{id}/records`、`/api/records/{id}`、`/api/items/{id}/attachments`、`/api/attachments/{id}`、`/api/attachments/{id}/content`。其余路径（含 `integration`、`export`、`open-omp`、`collect-pie-logs`、`feedback`、`plan-checked`）与非 GET/HEAD 方法在该监听上统一 403；只读 health 不含数据库路径。只读视图原样返回项目 `plan_url`（见「策划案一致性」的可见范围提示）。

示例：

```powershell
Invoke-RestMethod 'http://127.0.0.1:18766/api/health'
Invoke-RestMethod 'http://127.0.0.1:18766/api/export' | ConvertTo-Json -Depth 100 | Set-Content -Encoding utf8 './全部地图元数据.json'
```

## 安全边界与常见问题

- 默认仅绑定127.0.0.1，不提供公网访问或账号系统。loopback 入口检查 Host 与同源 Origin，拒绝网页跨站写操作；本地CLI/AI可以不带Origin。此工具信任本机进程，不是恶意本机软件隔离沙箱。
- 可选的只读监听（局域网 / Tailscale，可配置多个地址，各自独立监听）是**只读**的：按真实 socket 对端匹配 `allow_cidrs`、Host 精确匹配对应监听地址与端口、只允许 GET/HEAD、执行路径一律 403；不识别 `X-Forwarded-For`/UA，不做端口转发，也不提供公网入口。前端「只读访问」徽标与隐藏控件只是体验层，强制边界是后端白名单。防火墙需管理员按上文单条命令创建专用入站规则（Tailscale 地址另建一条限定 100.x 与 100.64.0.0/10 的规则）。
- OMP 只在本机已安装的 Tern 窗口里新建对话：先 `tern inspect --json` 只读确认唯一窗口，无窗口 503、多窗口 409；再把完整 argv（首项为可执行文件）/cwd/任务名写成 `data/omp-launch/<run_id>.json`，由固定启动器 `desktop_launch.py` 按数据读入后以 `subprocess.Popen(argv)` 直接启动 `%LOCALAPPDATA%\Tern\omp\bin\omp.exe`（再备选 PATH 上的 `omp.exe`、`%LOCALAPPDATA%\omp\omp.exe`），全程不经 shell、不提权、不另开控制台。审批沿用用户 omp 的全局配置（`~/.omp/agent/config.yml` 的 `tools.approvalMode`）。当前桌面端不支持管理员启动，请求会 409 且不回退旧控制台。会话默认写入用户 omp 的会话桶，`/resume` 可见。管理器不把数据库标题/正文拼进命令行。
- 文件名禁止路径分隔符/目录穿越，静态文件只能位于 `web`；HTML/SVG等附件强制下载且使用沙箱CSP，不作为页面执行。
- 若端口被其他程序占用，启动明确报错；不会错误复用生图中转站。另选 `--port` 并同步MCP的 `--base-url` 即可。
- 若浏览器没有打开，手动访问 `http://127.0.0.1:18766`。若Python命令不存在，安装Python并使用绝对路径运行，或双击会查找Python312/py/python的 `start.cmd`。
- **不要直接双击 `web/index.html`**：页面以 `file://` 打开时浏览器会拦截对本机接口的请求，只会显示“无法连接本地服务：Failed to fetch”。此时页面会直接提示并给出正确地址；正常入口始终是 `start.cmd` 或 `http://127.0.0.1:18766`。服务已启动但页面仍报连接失败时，先确认启动终端没有被关闭，再重试。
- 大日志ZIP/全量base64导出可能消耗较多内存和时间；不会悄悄省略文件。按返回manifest核对日志时间是否对应复现。采集失败不会把问题状态改成已完成。

## 文件职责

`store.py` 数据/事务/结构识别与受控迁移/深树删除；`server.py` HTTP与静态页；`mcp_server.py` 完整stdio MCP；`migrate_20261201_feature_categories.py` ForgeTax 67 条业务迁移；`editor_mcp.py` 编辑器只读协议；`pie_logs.py` skill与日志快照；`start.cmd` Windows启动；`desktop_launch.py` Tern 新标签页固定启动器（载荷→argv）；`web/*` 原生前端；`skills/*` AI工作流。
