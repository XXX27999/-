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
5. **注意 `InnerBtnFuncList` 下标敏感性**：官方 `UGC_ItemActionBtns_Open_UIBP` 按 `InnerBtnFuncList` 的 1-based 下标映射部分按钮槽位，在列表头部插入自定义按钮可能导致详情面板按钮下标错位；排查按钮显隐/文案异常时应对比父类 `BP_BackpackUIComponentV2` 的 `InnerBtnFuncList` 默认顺序。
