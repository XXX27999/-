# WidgetLayout 请求不等于生效：MainUIClass 覆盖与布局根实例核验

> 类型:通用机制与项目实测
> 主题:`UGCWidgetUtility.SetWidgetLayout` 返回成功只代表请求已提交；引擎侧 `PlayerController.MainUIClass` 会在 InGameUI 初始化时再次应用布局，覆盖先前请求，必须以布局根实例实测核验，不能只信 `LastLayout` 这类本地请求记录
> 适用范围:所有绿洲 UGC 项目（凡通过 `SetWidgetLayout` + `UGCWidgetLayoutBlueprint` 控制原生 UI 的工程）；证据来自 GSZW（怪兽之王）
> 证据状态:项目实测（PIE 客户端日志 + 控件实例/可见性回读；真机未验）；验收口径：2026-11-25 用户指定以 PIE 验证为准（GSZW 条目 done），真机触屏仍未实测
> 来源:GSZW 2026-11-25 二次反馈修复（工程 `Script/Function/NativeMainUIService.lua`，仅改此文件）；客户端日志 `2026.11.25-01.35.32_client__dkefuyssyf735b_p10001.log`、旁证 `2026.11.25-01.21.04_client__dkefuyssyf6zas_p10001.log`
> 更新时间:2026-11-25
> 关联主题:[对局原生UI改布局驱动（NativeBattleUI）](../../../GSZW/蓝图与UI/2026-11-24_对局原生UI改布局驱动.md)、[UI页面切换与Widget生命周期](./UI页面切换与Widget生命周期.md)、[界面初始化早于配置表装载与惰性应用](./界面初始化早于配置表装载与惰性应用.md)
> 排除范围:不覆盖登录/平台账号侧 UI；不覆盖真实触屏 HUD 的可见性结论（pchd 无法证明）；不含布局资产内部的映射表设计与控件命名规范
> 官方依据:`raw/docs/api/class/Others/UGCWidgetUtility.md`（`SetWidgetLayout` 为异步 void，只代表请求已提交，旧布局随后自动卸载）；`raw/docs/wiki/进阶内容/UI系统/20019_和平主界面控件布局.md`（切换流程为先卸载旧布局、再加载新布局）

## 一、结论

1. **请求成功 ≠ 引擎已应用**：`UGCWidgetUtility.SetWidgetLayout` 是异步 void，`pcall` 返回 true 只说明请求已提交。判断是否真的切换，必须按布局根实例（`NativeBattleUI_C_0` / `NativeMainUI_C_0`）实测，而不是看 `LastLayout` 之类的本地请求记录。
2. **`PlayerController.MainUIClass` 会二次应用**：客户端 InGameUI 初始化按 `MainUIClass=NativeMainUI_C` 重新应用大厅精简布局，时机在对局开始（MatchStarted）请求之后；后发的布局请求被覆盖，对局布局从未真正落地。
3. **`LastLayout` 短路会漏掉这种覆盖**：`ClientBeginPlay` 看到本地记录已是 `battle` 就直接跳过加载，于是战斗布局永远没有应用，表现为「基础操作控件全隐」。
4. **切换后两套布局根可能共存**：卸载与加载是异步序列，两套根实例与其同名控件会同时存在一段时间；按「全树第一个同名控件」取样会取到另一套布局的副本。
5. **pchd 不能作为触屏 HUD 证据**：pchd 只切 PC 模式 UI 与输入，移动端主 UI 层根 `IsInViewport=false`、子树 `IsVisible=0`；布局根 `GetVisibility` 为 4（非 `Collapsed`/`Hidden`）却实测不可见，说明可见性枚举值本身不足以判断是否真的显示。

## 二、证据

### 2.1 请求记录与实例不一致（GSZW PIE）

- 客户端日志 `2026.11.25-01.35.32_client__dkefuyssyf735b_p10001.log`
  - L51154 `OnLayoutApplied=NativeBattleUI_C`：引擎确实上报了对局布局的应用回调，可与请求记录交叉验证。
  - L62326–62330 `Verify 战斗实例=1`、`出口已生效`：核验链按布局根实例判定通过，而不是按 `LastLayout` 判定。
- 旁证（另一 1002 会话）：`2026.11.25-01.21.04_client__dkefuyssyf6zas_p10001.log` L49955 / L60742，同一判据复现。

### 2.2 修复前的失败链（同一工程，二次反馈现象）

1. `MatchStarted` 阶段提交 `SetWidgetLayout(NativeBattleUI)` 并记录 `LastLayout="battle"`。
2. 客户端 InGameUI 初始化按 `MainUIClass=NativeMainUI_C` 重新应用大厅精简布局（摇杆/开火/跳跃/蹲/趴/环视/罗盘 `Collapsed`）。
3. `ClientBeginPlay` 命中 `LastLayout=="battle"` 短路，不再加载对局布局。
4. 结果：`NativeBattleUI` 从未实际应用，真机基础操作控件全隐。

### 2.3 核验读数（pchd PIE）

| 指标 | 读数 | 含义 |
| --- | --- | --- |
| `layout.battle` | `1/4/0`（根实例数/根 `GetVisibility`/根 `IsVisible`） | 战斗布局根存在，`GetVisibility=4`（非 Collapsed/Hidden）但实测不可见 |
| 移动端主 UI 层根 `IsInViewport` | `false` | 该层在 pchd 下不参与视口布局 |
| 子树 `IsVisible` | `0` | 子树实际不可见；`GetVisibility` 仍为 4（非 Collapsed/Hidden），两者结论不一致 |

## 三、正确做法

1. **以布局根实例为判据**：`SetWidgetLayout` 之后延时探测布局类实例（`GetAllWidgetsOfClass` 取 `NativeBattleUI_C` / `NativeMainUI_C`），实例数 > 0 才算生效；只记录请求结果不算。
2. **先探测再短路**：进入对局时同时满足「本地记录是对局布局」且「实例数 > 0」才跳过加载；记录为对局布局但实例为 0 时，继续加载并核验。
3. **有界重试 + Default 兜底**：每次请求后 1 秒核验，未挂载则重新提交并继续核验，总尝试次数上限 4（含首次）；达到上限仍无实例，提交 `SetWidgetLayout("Default")` 并同步确认摇杆可见，优先保证基础操作可用，而不是留在错误布局。
4. **用阶段令牌作废旧核验链**：每次进入新阶段（大厅/新对局，或显式隐藏/恢复）自增令牌，旧链在回调里发现令牌不匹配即退出，避免上一阶段的延时核验回写当前阶段。
5. **进入对局前清理大厅层**：把大厅阶段追加的折叠层与强制可见层还原，避免残留层压住摇杆/开火/跳跃；清层本身也要在布局核验前完成。
6. **探针按实例归属分组**：解析 `tostring(widget)` 的完整对象路径，取布局根实例名（`.battle` / `.lobby`）归属到对应布局，再分别统计可见性；不要用 `GetName`（本环境返回 `?`），也不要取全树首个同名控件。
7. **日志留可判定字段**：请求路径、请求返回、核验次数、实例数（战斗/大厅分别）、归属统计、最终是否回落 `Default`，全部落日志，便于单条 grep 判断走的是哪条分支。

## 四、pchd 边界

- pchd 只切 PC 模式 UI 与输入，不保证切换渲染 feature level；日志仍为 `PCD3D_ES31`，不构成失败。
- pchd 下移动端主 UI 层根 `IsInViewport=false`、子树 `IsVisible=0`，触屏 HUD（摇杆/左右开火/跳跃/蹲/趴/环视/罗盘）不渲染；因此 pchd 截图/读数**不能**作为触屏可见性证据。
- 本轮结论边界：布局核验链、日志回调与实例读数在 pchd 下成立；真机触屏可见性未验。

## 五、反例

- 把 `SetWidgetLayout` 的 pcall 返回 true 当「已切换」；官方是异步 void，返回值只代表请求已提交。
- 只用 `LastLayout` / `Hidden` 这类本地状态短路重复调用，不探测实例：一旦引擎侧被 `MainUIClass` 覆盖，短路就把错误状态固化了。
- 假设「后一次请求一定覆盖前一次」：`MainUIClass` 的应用发生在 InGameUI 初始化，可能晚于业务侧请求。
- 切换后按「全树第一个同名控件」取样：两套布局根共存时，取到的是另一套的副本，可见性判断整个翻转。
- 用 `GetWidgetFromName` / `GetName` 做归属判断：重名控件在两套布局里都存在，`GetName` 在部分环境还返回 `?`。
- 无上限无限重试或直接放弃：前者在失败态抖动，后者把真机变成不可操作。
- 用 pchd 截图证明「触屏控件已显示」。

## 六、验收

1. 单条日志可判定：请求路径、请求返回、`Verify 战斗实例=1`、`出口已生效`、`OnLayoutApplied=NativeBattleUI_C` 同时出现；重试路径应出现 `重新提交布局请求` 与下一次核验；兜底路径应出现 `已回落Default` 且 `fallbackOK=true`。
2. 实例计数分布局：`战斗布局实例数` / `大厅布局实例数` 分开打印，探针归属统计出现 `vis.<控件>.battle=` / `vis.<控件>.lobby=`。
3. 两套根共存期间，按 `.battle` 路径取样的可见性与资产映射表一致（对局布局的操作控件为 `Visible`）。
4. 真机（触屏）复验是独立验收项：pchd 通过不代表触屏控件可见，必须实机确认摇杆/开火/跳跃可操作。

## 七、边界

- 仅覆盖经 `SetWidgetLayout` 加载 `UGCWidgetLayoutBlueprint` 的原生 UI；未映射进布局的原生面板不受布局控制，仍需脚本或专用接口。
- `Default` 兜底只保证基础操作控件可用，不保证与项目期望的对照表一致；兜底发生后应作为缺陷记录，而不是正常态。
- 布局实例探测依赖类查询（`GetAllWidgetsOfClass`）；查询异常本身不等于布局缺失，应继续走有界重试并以兜底收尾。
- 官方依据仅为 API 语义与 wiki 切换流程；`MainUIClass` 二次应用的时机属于项目实测归纳，跨工程复用前需按本项目引擎版本复验。

## 八、教程终态交接：百科接管与 MainWidget 恢复（2026-12-04，逻辑证据）

> 证据来自 pet_paradise 条目 `733f66c4a4f547cdb90f765cee84987b` 的真实模块离线断言（lupa 2.8 / Lua 5.5）与只读 MCP CDO 核准；**未 PIE/未实机**，不能作为按钮可见性或输入命中的证据。

### 8.1 先核准返回目标

- 只读 `UGCPlayerController_C` 的 CDO，确认 `MainUIClass = MainWidget_C`；`MainWidget_C` 父类为 `UserWidgetLayout`，类路径 `/pet_paradise/Asset/Blueprint/MainWidget.MainWidget_C`。
- `NewUGCWidgetLayoutBlueprint` 是项目默认布局资产，不等于 `MainUIClass`；未核准前不要全局替换，也不要用 `"Default"` 卸载冒充“回到 MainUIClass”。
- 本页 §三 的实例核验仍适用：`SetWidgetLayout` 返回成功只代表请求已提交。

### 8.2 终态交接规则

1. complete/skip 等教程终态不得「先恢复默认布局 → 打开百科 → 再恢复 → 延迟强制恢复」；只隐藏引导面板，布局交给百科或失败出口。
2. 百科 `Construct` 已切到 ShanDian 后，教程不再写布局；打开前必须确认实例 `IsInViewport`，仅“对象有效/缓存存在”不算已显示。
3. 有效缓存不在视口时销毁重建；重建后仍不在视口按打开失败处理。
4. 百科加载/创建/视口失败，才单次恢复到 `MainUIClass` 对应布局；普通百科入口的关闭行为保持项目原 `RestoreDefault`。
5. 关闭/销毁按实例归属共用一次性恢复：同一实例只恢复一次，只清指向本实例的 controller 引用；新百科已在视口时旧实例不得覆盖布局。
6. 布局失败重试必须带教程本地 epoch/所有权令牌；百科接管或新的教程布局动作后，旧 0.5s 重试直接失效，不做全局 helper 重构、不加延迟轮询。

### 8.3 反例

- 把“隐藏面板”和“恢复默认布局”绑在一起，终态隐藏顺带发起 Default 恢复。
- 百科成功后仍按固定 0.3s 再强制恢复，用“兜底”掩盖异步请求乱序。
- 缓存对象有效就直接当已打开，不检查 `IsInViewport`。
- 关闭百科时无条件 `RestoreDefault`，或旧实例 Destruct 清掉新实例的 controller 引用。
- 用 `NewUGCWidgetLayoutBlueprint` 代替 `MainUIClass`，或用 `"Default"` 卸载当作恢复。
- 离线断言通过后写“按钮已恢复/功能正常”。

### 8.4 验收

- 离线断言至少覆盖：终态百科显示后布局写入 0 次且无延迟定时器；缓存不在视口重建；加载/创建/视口失败各恢复 1 次；关闭+Destruct 合计 1 次、单独 Destruct 1 次；旧实例不覆盖新百科；非终态隐藏仍恢复默认；失败重试在百科接管后失效。
- 真实按钮可见性、输入命中、异步布局完成顺序与关闭百科后的主界面仍需用户实测；PIE/真机是独立验收项。

---

## 九、并发孵化动画竞态与终态布局基线核对（2026-12-07 补充经验）

> 来源：`pet_paradise` 条目 `733f66c4a4f547cdb90f765cee84987b` 二次反馈修复（`2026.12.04-20.17.09` 客户端日志实锤 + `ue_py` 三布局蓝图 WidgetTree 只读比对 + `lupa` 离线 7 场景通过；未 PIE/未实机）。

1. **中间终态阶段名 ≠ 已完成终态交接**：
   - 当奖励回执先将教程阶段标记为 `stage="complete"`，再展示需要玩家点击【继续】才能触发交接（打开百科/恢复游玩布局）的最后一块提示面板时，`stage="complete"` 仍处于「等待玩家操作」状态，**不是**「已收尾」。
   - 若此时恰好与全屏孵化动画并发（`BeginHatchSequence` 延迟消息进 `PendingShow`，或动画后到压住已展示的提示面板），`EndHatchSequence` 用 `stage=="complete"` 判定为“已收尾并丢弃挂起面板”，会直接吞掉最后一次交接入口，导致界面永久滞留在隐藏原生操作键的 `WidgetLayout`。
   - **正确做法**：用独立的 `handoffDone`（真正执行完交接出口才置位）区分「等待玩家点击完成面板」和「已收尾」；用「当前确实在展示且未主动隐藏/收尾的活跃提示（`ActivePrompt`）」精确控制开蛋前的挂起与恢复，并在完成面板创建失败降级为无按钮 `Tips` 时直接兜底执行终态交接。
2. **不能只凭 `PlayerController.MainUIClass` 决定布局恢复路径**：
   - `MainUIClass` 是引擎初始主 UI 宿主类（如全显示吃鸡按钮与武器槽的 `MainWidget_C`），许多项目在开局 `OBTimer` 与所有功能界面关闭时实际切到的是隐藏了多余战斗控件的项目日常 `UserWidgetLayout`（如 `NewUGCWidgetLayoutBlueprint_C`）。
   - 修改布局恢复目标前，必须同时只读核对候选 `WidgetLayout` 蓝图的 `WidgetTree` 可见性差异，并与工程内 `OBTimer`/商店/任务等已有功能统一恢复路径对齐，避免恢复出多余的开火键或武器栏。
3. **复用视口 UI 实例必须重置一次性释放标记**：
   - 带 `_LayoutReleased` 一次性防护的 UI 实例若允许被缓存复用并重新显示，复用时必须重置 `_LayoutReleased = false` 并确保可见性与布局同步，否则再次关闭时会被一次性标记短路跳过布局恢复。
