# 全屏 UI 隐藏和平精英原生 UI 强制规范

> 类型：通用知识与工程规范（UI 制作强制门禁）  
> 主题：制作全屏独立 UI 时，必须完整隐藏全部和平精英原生 UI（设置/语音/聊天/开火/跳跃/蹲/趴/开镜/摇杆/背包等）并在退出时安全恢复；同时防呆 `bIsVariable=True` 与零默认灰按钮残留  
> 适用范围：绿洲起源知识库覆盖的全部项目；所有全屏模态界面、商店、抽卡/轮盘、图鉴、全屏自选/结算面板的新增与改造  
> 证据状态：用户明确要求 + 工程规范 + 项目实测与 PIE 日志取证（`pet_paradise` 2026-12-10 PIE 实测 `media_1796874340833_22607f76.jpg`）  
> 关联主题：[UI 样式修改走蓝图设计态规范](./UI样式修改走蓝图设计态规范.md)、[UI 页面切换与 Widget 生命周期](./UI页面切换与Widget生命周期.md)、[2026-09-15 UMG 控件 Lua 取名可达性与配置表读取类型判定](./2026-09-15_UMG控件Lua取名可达性与配置表读取类型判定.md)、[2026-11-24 UMG 按钮默认白底与控件事件探测](./2026-11-24_UMG按钮默认白底与控件事件探测.md)、[2026-11-25 WidgetLayout 请求不等于生效_MainUIClass 覆盖与布局根核验](./2026-11-25_WidgetLayout请求不等于生效_MainUIClass覆盖与布局根核验.md)  
> 更新时间：2026-12-10

---

## 一、强制要求：制作全屏 UI 时必须全部隐藏和平精英原生 UI

1. **所有全屏 UI 打开时，画面上不得残留任何和平精英原生 HUD 控件**：
   - 右上角：设置（`MainUI_Setting_Btn_C_0`）、语音/麦克风（`MainUI_Voice_Btn_C_0`、`MainUI_Microphone_Btn_C_0`）、聊天（`MainUI_Chat_15_C_0`）、小地图等；
   - 右下角与左侧：左右开火（`MainUI_FireLeft_C_0`、`MainUI_FireRight_C_0`）、跳跃（`MainUI_Jump_C_0`）、蹲（`MainUI_Crouch_C_0`）、趴（`MainUI_Crawl_C_0`）、开镜/瞄准（`MainUI_Scope_29_C_0`、`MainUI_AimMode_16_C_0`）、摇杆（`MainUI_Joystick_C_0`）、背包、道具栏等。
2. **仅靠 `AddToViewport(1000)` 不能隐藏原生 HUD**：
   - 和平精英主界面原生控件由 `WidgetLayout`（如 `NewUGCWidgetLayoutBlueprint`）独立管理层级；即使全屏 UI 使用 `AddToViewport(1000)` 盖住，原生按钮仍会浮在全屏 UI 上方或拦截点击。
3. **仅切换 `ShanDianZhuUI` 而不做控件折叠兜底也可能残留**：
   - `WidgetLayout` 切换为异步操作，且原生战斗/武器状态机可能在切布局前后将部分 `MainUI_*` 重新改回可见。

---

## 二、标准实现模板（三件套协同）

以 `pet_paradise` 落地验证通过的方案为标准模板：

1. **统一入口守卫（带引用计数，防嵌套全屏 UI 提前恢复）**：`FullScreenHudGuard.Enter(tag)` / `FullScreenHudGuard.Exit(tag)`（示例实现：`Script/Common/UI/FullScreenHudGuard.lua`）
   - **进入（`Construct`）**：
     1. 维护活跃标签表 `_activeTags[tag] = true`；仅首个全屏界面进入时执行切换；
     2. 调用 `WidgetLayoutHelper.ForceSetLayout(<全隐藏布局路径>, "FullScreenEnter_" .. tag)`（即 `ShanDianZhuUI.ShanDianZhuUI_C`）；
     3. 对当前已知主界面布局实例（`_G._UGCWidgetLayout`）立即遍历 49 个 `MainUI_*` 控件调用 `NativeHudHider.Collapse(child)`；
     4. 若底层存在大厅悬浮入口界面（如 `_G._OpenShopWidget`），暂设 `ESlateVisibility.Collapsed`，退出时再恢复，防止悬浮入口透出。
   - **退出与销毁（`OnCloseClicked` + `Destruct` 幂等调用 `Exit(tag)`）**：
     1. 清除 `_activeTags[tag] = nil`；
     2. 仅当 `next(_activeTags) == nil`（最外层全屏 UI 也关闭）时，调用 `WidgetLayoutHelper.ForceSetLayout(<默认游玩布局路径>)` 恢复默认主界面布局，并恢复底层入口面板 `SelfHitTestInvisible`。
   - **缓存实例复用边界（2026-12-10 `WBP_PetDex` & `WBP_PetTempleMain` 实测补齐）**：
     - 入口脚本（如 `OpenShop`）若复用 `UIUtils.LoadedUIWidgets[name]` 缓存实例（仅 `SetVisibility(Visible)` + `RefreshAll()`），不会再次触发 `Construct()`；全屏 UI 应暴露 `EnsureHudHidden()`（内部调用 `FullScreenHudGuard.Enter(tag)`），供 `Construct()` 与入口复用分支共用，避免首次关闭后二次重开漏隐藏原生 HUD。
2. **全隐藏布局自带 49 控件周期强折叠兜底**：
   - `ShanDianZhuUI.lua` 在 `Construct()` 时立即使用 `NativeHudHider.Collapse`（`AddAdvancedCollapsedCount(w, 1)` + `SetAdvancedCollapsed(true)` + `SetVisibility(Collapsed)` + `HideWidget`）收起全部 49 个 `MainUI_*` 原生控件，并启 `0.5s` 定时兜底（在 `Destruct` 中 `ClearTimer` 清理）。
   - **严禁直接让普通业务 UI 脚本绕过 `WidgetLayoutHelper` 散落调用 `SetWidgetLayout`**，全部通过 `FullScreenHudGuard` + `WidgetLayoutHelper` 统一管理。

---

## 三、全屏 UI 配套双硬门禁（2026-12-10 PIE 实测踩坑增补）

> 来源：`pet_paradise` `WBP_PetWheel` 与 `WBP_PetTempleMain` / `text1` 首次 PIE 实机暴露「控件全显示设计态占位字且点击无反应、部分按钮显示 UE 默认灰色材质」。

1. **门禁 1：`ue.widget_add` / Python 工厂新建控件默认 `bIsVariable=False`，批建结束必须全设 `True` 并加 `GetWidgetFromName` 双保险**
   - 经 `ue.widget_add` 或 `UGCWidgetBlueprintFactory` 创建的 `TextBlock`、`CanvasPanel`（切页签面板、卡片、结果弹窗等）默认 `bIsVariable=False`，编译蓝图不会将其暴露给 Lua 实例，导致运行时 `self.SlotTitle_1`、`self.Text_CoinBalance`、`self.Panel_StarUpOverlay` 全为 `nil`，界面看似正常渲染却点击/刷新全失灵。
   - **强制动作**：MCP 写入脚本末尾必须从 `bp.WidgetTree.RootWidget` 递归遍历（`AllWidgets` 在某些加载时机可能为空），将所有需 Lua 读写的文本、面板与容器批量设 `bIsVariable=True`、`ue.compile_blueprint(bp)` 后回读确认 0 缺失；同时将按钮内装饰性子文案与非交互底图 `Visibility` 设为 `HitTestInvisible(3)` 防止拦截按钮点击；Lua 侧同时配 `ResolveWidget(self, name)`（缓存 → `self[name]` 优先 → `self:GetWidgetFromName(name)` 兜底）。
2. **门禁 2：全屏 UI 内严禁残留 UE 默认灰按钮材质（`Button.png` / `ResourceObject=None`）**
   - 任何 `UButton`（含页签按钮、复选开关按钮、二级兑换/取消按钮）的 `WidgetStyle` 四态（`Normal`/`Hovered`/`Pressed`/`Disabled`）必须全部通过 `ObjectToolset.SetProperties` 直贴定制 `Texture2D`，并显式设 `ResourceName="None"`、`DrawAs="Image"`、`Margin=0`、`TintColor=(1,1,1,1)`。
   - 上线/交测前用只读脚本硬审计：**全部 `UButton` 4 态 `ResourceObject` 缺口 = 0，`Button.png` 残留 = 0**。

3. **门禁 3：`CanvasPanel` 内文本严格上下居中用 `bAutoSize=True + Alignment=(0.5, 0.5)`**
   - 位于固定高度容器背景（顶部货币栏、标题横幅、角标）上的 `UTextBlock` 若用固定宽高槽位 + 顶对齐，UE `TextBlock` 会按文字框顶部对齐，实机出现整体偏上未垂直居中。
   - **做法**：在 `CanvasPanelSlot` 下开启 `bAutoSize=True`、`Alignment=(0.5, 0.5)`，并把 `Offsets.Left/Top` 设在背景有效区域正中心即可自动水平+垂直双居中；在 `UButton` 内部则需通过 `ButtonSlot` 同时设 `HorizontalAlignment=HAlign_Center`、`VerticalAlignment=VAlign_Center` 与 `Padding.Top/Bottom=0`。
4. **门禁 4：长文本与多商品卡片列表必配 `UScrollBox` + `Clipping=ClipToBounds`**
   - 固定尺寸面板内若放置超过 3 行富文本（如概率公示）或 4 张以上含多行说明的商店卡片，不得硬塞在无裁剪 `CanvasPanel` 内溢出底框；应挂载 `UScrollBox`（开 `ClipToBounds`），内部长列表嵌套 `SizeBox(固定内容高度) -> CanvasPanel`，卡片内左侧图标 `X` 与中部文字 `X` 必须保留清晰间隔（`titleLeft > iconRight`），且短文本开 `ClipToBounds` 防止压框重叠。

---

## 四、验收检查清单

- [ ] 打开全屏 UI 时，`FullScreenHudGuard.Enter` 被调用，游戏画面四周无任何原生设置/语音/聊天/开火/跳跃/蹲/趴/开镜/摇杆图标露出。
- [ ] 全屏 UI 内嵌套打开子全屏弹窗（如自选箱 `WBP_PetSelectBox`）再关闭子弹窗时，原生 HUD 仍保持隐藏；全部全屏 UI 关闭后，原生主界面与大厅入口完整恢复。
- [ ] 全屏 UI 的 `OnCloseClicked` 与 `Destruct` 均幂等调用 `FullScreenHudGuard.Exit`，异常销毁时不会永久锁死原生 HUD。
- [ ] 目标蓝图所有需 Lua 读写的 `TextBlock`/`CanvasPanel`/`Image`/`Button`/`ProgressBar` 均满足 `bIsVariable=True` 且 CDO 可达；全部 `UButton` 四态无 `None` 和 `Button.png` 残留。
- [ ] 单实例UI若存在回收重复旧窗口逻辑（如 `RetireOtherWarehouseInstances`），被回收旧窗口须打标 `_retiredBySingleGuard = true`，在 `Destruct` 中仅当未打标时才调用 `FullScreenHudGuard.Exit`，避免旧窗口延迟析构误退新窗口的原生 HUD 隐藏状态。
- [ ] 在 UE Python 中对通过 `ue.widget_add` 新建的 `TextBlock`、`CanvasPanel`、`ScrollBox`、`SizeBox`、`Overlay` 开启变量暴露时，**不得仅依赖** `ue.widget_set_property(bp, name, 'bIsVariable', 'true')` 或 `ObjectToolset.SetProperties`，应直接设置 `w.bIsVariable = True` 后执行 `ue.compile_blueprint(bp)`，再验证 `cdo.get_property(name)` 不抛异常。
