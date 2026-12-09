# 2026-12-08 V2 背包销毁确认弹窗不可见与 OnOpenDeletePanel 兜底

- 类型：通用排障与实现经验
- 适用范围：启用 `GP_BackpackV2`（OpenAPI 背包 UI）的绿洲起源项目
- 证据状态：官方 API/LuaHelper 核验 + `pet_paradise` 实机/PIE 日志取证 + 12463 MCP 资产回读 + 工程外 Lua AST/桩回归（PIE/实机待验收）
- 来源项目记录：[pet_paradise 背包点击销毁无弹窗修复](../../../pet_paradise/蓝图与UI/2026-12-08_背包点击销毁无弹窗且连点提示操作过快修复.md)

## 一、典型症状与排查顺序

当玩家在 V2 背包点击「销毁」毫无反应且无法销毁、只有连点时弹出「操作过快，请稍后再试」：

1. **区分节流表象与真因**：「操作过快，请稍后再试」来自 `BP_BackpackUIComponentV2` 默认的 `TriggerBtnFuncInterval = 0.3`、`TriggerBtnNotice` 防连点节流，日志特征为 `[BackpackUIComponent:TriggerBtnFunc] throttled, skip`。
2. **核查客户端日志链路**：确认单次点击是否走到 `TriggerBtnFunc(FuncName=DeleteItem)` → `Server_TriggerBtnFunc` → `OpenDeletePanel` → `OpenDeletePanelInternal` → `CreateWidgetAsync` 加载 `UGC_ItemConfirmPopup_Open_UIBP` → `[BackpackUIComponent:OnOpenDeletePanel]`。
3. **核查组件 `BackpackStyle` 与打开传参一致性**：若 `BP_BackpackUIComponentV2_Custom` CDO 的 `BackpackStyle`（如 `1` 半屏）与业务调用 `UGCBackpackSystemV2.OpenBackpackPanelStyle(Style, Mode)`（如 `0` 全屏）不一致，内核按组件样式拼接的 `UI.UISlot.BackpackUISlot.<Half|Full>.DeleteItemSlot` 槽位不存在，可能回退挂载到低层级槽位（如 `MainUISlot_Low`）而被全屏背包遮挡（表现为 `hasParent=true`、`isInViewport=false`、`beforeVis=4` 却仍不可见）。
4. **核查服务端拦截**：检查 `BP_BackpackComponentV2_Custom:CanRemoveItemV2` 与物品 Handle 的 `CanDestoryItemHandleV2` / `CanUpdateItemCountV2` 是否拦截。

## 二、OnOpenDeletePanel(Panel) 安全兜底规范

1. **禁止访问 `SuperClass.OnOpenBattleMainPanel` / `SuperClass.OnOpenDeletePanel`**：官方 `BackpackUIComponent.md` 明确两者仅为留给子类覆写的通知钩子，父类 C++ CDO 无此属性，访问（即使在 `pcall` 内）会触发 `LuaExtend_GetProp` `LuaException`。
2. **严禁对已挂载弹窗调用 `RemoveFromParent()`**：官方 `UGC_ItemConfirmPopup_Open_UIBP:HidePanel()` 依赖复用实例，不调用 `RemoveFromParent()` 以免触发 `Destruct` 清空 `Button_OK` / `Button_Cancel` 回调。
3. **分态兜底挂载、完整祖先链与槽位几何扩展**：
   - 游离态（`not GetParent()` 且 `not IsInViewport()`）：调用 `Panel:AddToViewport(1000)` 挂载到高层级视口，确保盖在背包主界面之上。
   - 已挂载态（`GetParent()` 有效）：沿 `GetParent()` 向上遍历完整祖先链（限深防环），逐层恢复 `Collapsed`/`Hidden` → `SelfHitTestInvisible`、`RenderOpacity <= 0` → `1.0` 及 `RenderScale=(1,1)`；用 `tostring(slot)` 判定 `"CanvasPanelSlot"` 后再调用 `CanvasPanelSlot` 接口，将 `DeleteItemSlot`（默认居中 `361×210`）与 `Panel.Slot` 扩展为全铺锚点 `(0,0)-(1,1)`、`Offsets=(0,0,0,0)`、`ZOrder=100/1000`（`CreateStruct` 不可用时降级 `UGCWidgetUtility.SetWidgetSlotPosition(0,0)` + `SetWidgetSlotSize(ViewportSize)`）。
   - 统一通过 `UGCWidgetUtility.GetSubWidget`（避免废弃告警与直接属性索引异常）恢复 `Panel` 自身与核心容器/文本/按钮（`CanvasPanel_0`、`UGC_Common_UIPopupBG`、`CanvasPanel_2`、`CanvasPanel_1`、`CanvasPanel_CommonItem`、`HorizontalBox_2`、`TextBlock_Title`、`Text_Content`、`Text_ok`、`Text_cancel`、`Button_OK`、`Button_Cancel`、`Button_CloseUI`）的可见性、透明度、缩放与可点击状态。
4. **复用弹窗二次打开时父槽位 `Collapsed(1)` 恢复与回读校验（2026-12-08 补充）**：
   - 官方 `UGC_ItemConfirmPopup_Open_UIBP:HidePanel()` 关闭弹窗后，`DeleteItemSlot`（`CustomizeCanvasPanel_BP_C`）会保持 `vis=1`（`Collapsed`），而 `Panel` 自身可能仍为 `vis=4`；后续复用时官方 `OpenDeletePanelInternal` 会重置 `Panel.Slot`（`ZOrder=1`）。
   - 恢复祖先链可见性时**禁止仅依赖 `beforeVis == ESlateVisibility.Collapsed` 等值条件 + 哑默 `pcall`**（Lua 中 `GetVisibility()` 返回 `number` 与 `ESlateVisibility` 枚举 `userdata` 比较可能恒为 `false`）；应通过 `tonumber(tostring(v))` 解析数值并在非 `Visible(0)` 时直接设置，设置后立刻回读 `afterVis`，若仍处于 `1`/`2` 则依次回退数字枚举 `4` → `UGCWidgetUtility.ShowWidget` / `UGCWidgetManagerSystem.ShowWidget` → `Visible(0)`，并在日志中打印 `vis=before->after` 供核验。
5. **注意 `InnerBtnFuncList` 1–7 硬编码下标契约（2026-12-09 补充）**：官方 `UGC_ItemActionBtns_Open_UIBP` 按 `InnerBtnFuncList` 的 1-based 下标直接映射到物理槽位（1 `存入仓库`、2 `存入背包`、3 `使用`、4 `部分丢`、5 `全丢`、6 `装备`、7 `销毁`）。**严禁在 `InnerBtnFuncList` 头部插入自定义按钮**（否则会导致 1–7 全部后移 +1，例如点击「丢弃」实际传入 `FuncIdx=4` 变成触发「使用」）；所有自定义按钮必须放进 `CustomBtnFuncList`，且应清理条件函数已不存在的残留配置项避免日志刷屏 `Condition:... don't exist!`。
6. **`SetWidgetLayout` `WidgetType=0` 误伤 `DeleteItemSlot`（`ElemType=0`）与 `SubAdvancedCollapsedCount` `uint8` 下溢陷阱（2026-12-09 补充）**：
   - 全屏背包 `UGC_BackpackMain_Full_UIBP` 的 `DeleteItemSlot`（`CustomizeCanvasPanel_BP_C`）默认 `ElemType=0`；若项目布局（如 `NewUGCWidgetLayoutBlueprint` / 商店布局）在 `LayoutDataList[0]` 配置了隐藏左侧开火键（`WidgetType=0, WidgetVisibility=2`），则一旦玩家打开过背包后再触发任意 `SetWidgetLayout` 切换，就会误伤已构造的 `DeleteItemSlot` 并叠加 **强制折叠计数（`AdvancedCollapsedCount > 0`）**。
   - **安全解锁顺序**：当 `AdvancedCollapsedCount > 0` 时，普通 `SetVisibility` 与仅用于 `UUserWidget` 的 `UGCWidgetUtility.ShowWidget` 均失效。**严禁在 `cnt == 0` 或未知时调用 `SubAdvancedCollapsedCount(1)`**（12463 MCP 实测该计数为 `uint8`，`0 - 1` 会下溢成 `255`/`254` 导致永久强制折叠）；应优先调用无下溢风险的 `SetAdvancedCollapsed(false)`，仅在复读 `GetAdvancedCollapsedCount() > 0` 时才按读取到的正数 `cnt` 调用 `SubAdvancedCollapsedCount(cnt)`，再依次执行 `SetVisibility` → `SetLocalVisibilityWithoutPCUIStyle` → `UGCWidgetUtility.SetWidgetVisible(w, true)`，并建议在 `OnOpenBattleMainPanel` 提前清理 `DeleteItemSlot`。

## 三、虚拟物品自动转背包时抑制「使用道具成功」弹窗（2026-12-09 补充）

- **成因**：当商城售卖的虚拟物品配置了 `UGCObjectMapping` 时，玩家购买到账后 `VirtualItemManager` 会自动将其转为背包实体物品并由底层触发 `UseUGCCommodityResultDelegate`，进而在客户端弹出商业化官方提示 `UGC_BuyTips_UIBP`（默认页 `ActiveWidgetIndex=0` 文案「使用道具成功」/ 道具已使用），与项目自定义获得的 `Mail_ItemGet_UIBP` 并发造成误解。
- **客户端精准抑制模式**：
  - 在客户端 `UGCPlayerController:ReceiveBeginPlay` 绑定 `UGCCommoditySystem.BuyUGCCommodityResultDelegate` 与 `UseUGCCommodityResultDelegate`（`ReceiveEndPlay` 解绑并清定时器）。
  - 仅在**本机客户端玩家**且 `UseUGCCommodityResultDelegate` 成功回调匹配近期购买窗口或 `VirtualItemManager:GetMappedItemID(commodityID) ~= nil` 时，通过 `UGCWidgetUtility.GetAllWidgetsOfClass(/Game/BluePrints/ControlInput/Oasis/UGC_BuyTips_UIBP, false)` 查找控件（配 `{0.03, 0.1, 0.25, 0.5}` 秒短窗延迟扫描），**仅对 `WidgetSwitcher_State:GetActiveWidgetIndex() == 0`（且文案不含「失败」）的实例设置 `Collapsed` + `RenderOpacity(0.0)`**；
  - 遇到 `ActiveWidgetIndex == 1`（`购买道具失败`）或购买失败结果时，绝对放行并立即清理定时器、恢复被标记过的实例 `RenderOpacity(1.0)`；**严禁对商业化单例提示控件调用 `RemoveFromParent()` 或 `DestroyWidget()`**。
