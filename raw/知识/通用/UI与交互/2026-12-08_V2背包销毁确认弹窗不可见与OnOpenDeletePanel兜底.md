# 2026-12-08 V2 背包销毁确认弹窗不可见与 OnOpenDeletePanel 兜底

- 类型：通用排障与实现经验
- 适用范围：启用 `GP_BackpackV2`（OpenAPI 背包 UI）的绿洲起源项目
- 证据状态：官方 API/LuaHelper 核验 + `pet_paradise` 实机日志取证 + 工程外 Lua 离线桩验证（PIE/实机待验收）
- 来源项目记录：[pet_paradise 背包点击销毁无弹窗修复](../../../pet_paradise/蓝图与UI/2026-12-08_背包点击销毁无弹窗且连点提示操作过快修复.md)

## 一、典型症状与排查顺序

当玩家在 V2 背包点击「销毁」毫无反应且无法销毁、只有连点时弹出「操作过快，请稍后再试」：

1. **区分节流表象与真因**：「操作过快，请稍后再试」来自 `BP_BackpackUIComponentV2` 默认的 `TriggerBtnFuncInterval = 0.3`、`TriggerBtnNotice` 防连点节流，日志特征为 `[BackpackUIComponent:TriggerBtnFunc] throttled, skip`。
2. **核查客户端日志链路**：确认单次点击是否走到 `TriggerBtnFunc(FuncName=DeleteItem)` → `Server_TriggerBtnFunc` → `OpenDeletePanel` → `OpenDeletePanelInternal` → `CreateWidgetAsync` 加载 `UGC_ItemConfirmPopup_Open_UIBP` → `[BackpackUIComponent:OnOpenDeletePanel]`。
3. **核查服务端拦截**：检查 `BP_BackpackComponentV2_Custom:CanRemoveItemV2` 与物品 Handle 的 `CanDestoryItemHandleV2` / `CanUpdateItemCountV2` 是否拦截。若均未拦截，则问题出在客户端确认弹窗 `UGC_ItemConfirmPopup_Open_UIBP` 未可见，导致玩家无法点击 `Button_OK`。

## 二、OnOpenDeletePanel(Panel) 安全兜底规范

1. **先调用父类钩子**：`pcall` 调用 `SuperClass.OnOpenDeletePanel(self, Panel)`（若存在）。
2. **严禁对已挂载弹窗调用 `RemoveFromParent()`**：官方 `UGC_ItemConfirmPopup_Open_UIBP:HidePanel()` 依赖复用实例，不调用 `RemoveFromParent()` 以免触发 `Destruct` 清空 `Button_OK` / `Button_Cancel` 回调。
3. **分态兜底挂载与可见性**：
   - 游离态（`not GetParent()` 且 `not IsInViewport()`）：调用 `Panel:AddToViewport(1000)` 挂载到高层级视口，确保盖在背包主界面之上。
   - 已挂载态（`GetParent()` 有效）：保留原父节点，若父容器处于 `Collapsed`/`Hidden` 或 `RenderOpacity <= 0` 则就地恢复，并适当提升 `Panel.Slot` 的 ZOrder。
   - 统一恢复 `Panel` 自身（`ESlateVisibility.SelfHitTestInvisible`、`RenderOpacity=1.0`、`SetIsEnabled(true)`）、容器（`UGC_Common_UIPopupBG`、`CanvasPanel_2`、`HorizontalBox_2`）及确认/取消按钮（`Button_OK`、`Button_Cancel` 为 `Visible` 且启用）。
4. **注意 `InnerBtnFuncList` 下标敏感性**：官方 `UGC_ItemActionBtns_Open_UIBP` 按 `InnerBtnFuncList` 的 1-based 下标映射部分按钮槽位，在列表头部插入自定义按钮可能导致详情面板按钮下标错位；排查按钮显隐/文案异常时应对比父类 `BP_BackpackUIComponentV2` 的 `InnerBtnFuncList` 默认顺序。
