# UI 页面切换与 Widget 生命周期

> 来源：`raw/docs/ai/2026-06-24_UI_Switch_Pattern.md`、`raw/docs/ai/2026-06-30_仓库3D预览模型双创建修复.md`  
> 官方依据：`raw/docs/api/class/和平全局接口/UI 界面/UGCWidgetManagerSystem.md`、`raw/docs/wiki/进阶内容/UI系统`

---

## 一、标准切换流程（5 步）

页面间跳转并销毁当前页：

1. 获取本地玩家控制器：`STExtraGameplayStatics.GetFirstPlayerController(self)`，判空。
2. 拼完整资源路径：`UGCGameSystem.GetUGCResourcesFullPath('Asset/Blueprint/Prefabs/.../蓝图名.蓝图名_C')`。
3. 加载类并创建实例：`UE.LoadClass(fullPath)` → `UserWidget.NewWidgetObjectBP(PC, UClass)`，两步都判空。
4. 显示：`AddToViewport(ZOrder)`。
5. 关闭当前页：先 `UGCWidgetManagerSystem.HideWidget(self)`，再 `UGCWidgetManagerSystem.DestroyWidget(self)`。

**销毁顺序不可颠倒**：先隐藏再销毁，否则可能出现视觉残留或报错。

---

## 二、四种切换语义

| 场景 | 处理 |
| --- | --- |
| 页面间跳转 | 创建目标页 → 销毁当前页 |
| 子 UI 叠加弹出 | 只创建子 UI（更高 ZOrder），当前页保留 |
| 关闭当前页 | 销毁并恢复默认布局 `SetWidgetLayout` |
| 点击当前页自身标签 | 忽略跳转，不重复创建 |

主界面布局通过 `UGCWidgetManagerSystem.SetWidgetLayout(LayoutPath)` 切换，关闭时需恢复默认布局。

---

## 三、ZOrder 约定

| ZOrder | 用途 |
| --- | --- |
| 500 | 主页面（同级分页互跳） |
| 501 | 叠加在主页上的弹窗类子 UI |

---

## 四、涉及 API（均为客户端）

| API | 说明 |
| --- | --- |
| `STExtraGameplayStatics.GetFirstPlayerController` | 获取本地控制器 |
| `UGCGameSystem.GetUGCResourcesFullPath` | 资源完整路径 |
| `UE.LoadClass` | 加载蓝图类 |
| `UserWidget.NewWidgetObjectBP` | 创建 Widget 实例 |
| `UUserWidget:AddToViewport(ZOrder)` | 加入视口 |
| `UGCWidgetManagerSystem.HideWidget` / `DestroyWidget` | 隐藏 / 销毁 |
| `UGCWidgetManagerSystem.SetWidgetLayout` | 设置主界面布局 |

---

## 五、`_G` 隔离陷阱

仓库 3D 预览曾出现「一个模型可旋转、一个不可旋转」：

- PIE 是单进程，服务端与客户端**共享 `_G`**，问题不复现。
- 生产环境双进程各自独立 `_G`，服务端创建的模型与客户端创建的模型互不可见。
- 旋转函数直接通过 `_G["_Pet3DDisplayManager"]` 查表，只能在模型所在进程工作。

修复方式：把创建路径统一到客户端 `_G`（经 `ClientUpdateUI3D` → `SetModelName`），并在 `Destruct` 与关闭点分别清理双端模型。

推论：凡是依赖 `_G` 的跨端逻辑，PIE 通过不代表生产正确，见 [PIE 调试与热更新边界](../工具与流程/PIE调试与热更新边界.md)。

---

## 六、UMG 布局注意

打工区实战中，UMG 绝对坐标导致文本偏移，最终改为水平中心锚点 + 文本居中 + AutoSize。UMG 结构改动须通过 UGCAskQ MCP 落盘，见 [蓝图与 MCP 写入流程](../工具与流程/蓝图与MCP写入流程.md)。UI 尺寸与坐标不应硬编码，见 [配置表驱动开发](../配置与数据/配置表驱动开发.md)。

---

## 七、官方挂点（AddToSlot）必须成对摘除

- 用 `UGCWidgetManagerSystem.AddToSlot(Widget, SlotName, ZOrder)` 或 `UGCWidgetUtility.AddToSlot` 挂到 `UI.UISlot.*` 的控件，关闭时**只 `HideWidget` + `DestroyWidget` 不够**，必须在销毁前调用 `RemoveFromSlot(Widget)`。
  - 官方依据：`raw/docs/api/class/和平全局接口/UI 界面/UGCWidgetManagerSystem.md`（`RemoveFromSlot` 从 UI 挂点槽位移除控件；`IsWidgetAddedToSlot` 判断是否已挂载）；`raw/docs/wiki/进阶内容/UI系统/20097_和平控件锚点.md` 定义 `UI.UISlot.MainUISlot_Low` = 和平主界面**低层级**锚点。
- 不摘的后果：挂点上残留已销毁控件；同 `ZOrder` 下新实例与残留控件的排序不确定，新实例可能被压在残留控件之下 → **界面打开了却点不动**（不是报错，是没反应）。
- 正确顺序：`RemoveFromSlot` → 清业务缓存（如 `UIUtils.LoadedUIWidgets[name]`）→ `HideWidget` → `DestroyWidget`。
- `Destruct` 可能因蓝图事件未绑定而**不触发**，清理逻辑不能只写在 `Destruct`，主动关闭路径必须自己清。
- 反向风险（防重复打开）：缓存命中的"复用现有实例"分支必须校验实例是否 `UE.IsValid`；**不能**用"调用某接口不报错"当有效性判定——UGC 侧对已销毁 UObject 常只写一条 `LuaException` 日志、`pcall` 仍返回 true，于是复用失效实例并静默失败。

### 7.1 抬到高层后必须同时处理命中穿透

- 症状：全屏自定义界面盖住和平原生入口（例如 `UGC_GMEntrance_UIBP`）；把入口重挂到 `UI.UISlot.MainUISlot_High` 后入口能显示，但自定义界面按钮全部点不动。
- 根因边界：高层挂点只解决绘制层级，不自动解决 Slate 命中。若入口根控件本身是 `Visible`，其全屏/大面积布局会截获点击。
- 已验证处理顺序：
  1. `RemoveFromSlot(widget)` 摘除原挂点；
  2. `AddToSlot(widget, "UI.UISlot.MainUISlot_High", zOrder)` 抬层；
  3. 对入口**根控件**设置 `SetVisibility(ESlateVisibility.SelfHitTestInvisible)`。
- `SelfHitTestInvisible` 语义：控件自身仍绘制，但不参与自身命中；子按钮保留命中，未被子控件覆盖的区域不会拦截下层界面点击。
- 不要用 `HitTestInvisible` 替代：它会让整棵子树都不参与命中，入口按钮也会失效。不要用 `Collapsed/Hidden`：会直接不显示。
- 证据状态：**项目实测（IslandAuctionKing）**。PIE DebugID `_dkck7pxym2m281` 中，仅抬层不设穿透会出现“入口可见、主界面点击无效”；补齐 `SelfHitTestInvisible` 后入口可用且主界面恢复点击。
- 官方依据：`raw/docs/wiki/进阶内容/UI系统/20097_和平控件锚点.md`（`UI.UISlot.MainUISlot_High` 为和平主界面高层锚点）；`raw/docs/api/class/Others/UGCWidgetUtility.md`（`AddToSlot` / `RemoveFromSlot` / `SetWidgetVisible`）；`ESlateVisibility` 枚举定义。

### 7.2 同一界面防「双窗口」：缓存 + 类扫描 + 就地回收

- 只靠业务缓存（`UIUtils.LoadedUIWidgets[name]`）防重复打开不够：`Construct` 中途异常、`Destruct` 不触发、清缓存与销毁动作脱节，都会让缓存与实际存活实例不一致，连点后仍会叠出第二个窗口。
- 可复用三层写法（均已在本机 UGC 客户端验证可用）：
  1. 缓存快速复用：命中且 `UE.IsValid` 通过时直接 `ShowWidget`；
  2. 类扫描兜底：`UGCWidgetUtility.GetAllWidgetsOfClass(WidgetClass, false)` 枚举全部存活实例，`(WidgetClass, true)` 枚举已挂挂点实例（客户端 API，官方文档 `raw/docs/api/class/Others/UGCWidgetUtility.md` 的 `GetAllWidgetsOfClass`）；扫描失败要能退回纯缓存逻辑，不能因为扫描不可用就失效；
  3. 就地回收：保留一个实例（优先缓存、其次已挂挂点实例），其余统一 `HideWidget → RemoveFromSlot → RemoveFromViewport → DestroyWidget`；没有任何可复用实例时先清孤儿再创建，创建后**先登记缓存**再 `AddToViewport`，入视口失败要清缓存并销毁。
- 两个语义细节：`ShowWidget` 官方要求控件**已挂到挂点槽**（`raw/docs/api/class/Others/UGCWidgetUtility.md`），所以"保留哪一个"优先选已挂挂点实例；枚举返回表的 `#` 可能不稳定，应先用 `ipairs` 收进本地稠密表再计数/判空。
- 项目实测：pet_paradise 2026-10-09 PIE（DebugID `_dkck7q5uqmo8w7`）连续 3 次触发仓库按钮后 `AllCount=1, SlottedCount=1`；预置 3 个仓库 UI 实例后点击一次，`SlottedCount` 回收为 1，且无 `Map.h:586` 断言。记录见 [2026-10-09 iPad11 仓库页双窗口日志复核与修复加固](../../../pet_paradise/开发记录/2026-10-09_iPad11仓库页双窗口日志复核与修复加固.md)。
- 连点动效注意：防重复分支不应再次启动同一控件的点击缩放链——上一段 Tween「刚自然完成、完成回调尚未摘除句柄组」时再 `KillTween` 会触发 `Map.h:586 Pair != nullptr` 断言，详见 [绿洲 UI 动效与 Tween](绿洲UI动效与Tween.md)。

### 7.3 `CreateWidgetAsync + AddToViewport` 控件的回收（GSZW 实测补充，2026-10-13）

- 对「直接 `AddToViewport`（未走官方挂点槽）」的控件，`UGCWidgetUtility.HideWidget` + `DestroyWidget` 实测**不生效**（界面不消失）；需在销毁前调用 `RemoveFromViewport()`（或 `RemoveFromParent()`）。
- 可复用回收序列：`HideWidget → RemoveFromSlot → RemoveFromViewport → RemoveFromParent → DestroyWidget`（每步 pcall + 日志，勿静默）。
- UGC Lua **没有** `widget:GetClass()`（`attempt to call a nil value`）；类扫描回收所需的类需另找途径（本次以多候选+降级处理，未定论）。
- 回调链（CreateWidgetAsync → OnCreatedCallback → OnWidgetCreated）内任何一步抛错会中断整个回调（错误形如 `CallLuaUFunction Failed: UFuncSig=[ClassLoadSuccessDelegate__DelegateSignature]`），**关键步骤（AddToViewport）必须放在可选逻辑之前**，可选逻辑一律 pcall。
- 项目证据：[GSZW 玩家变身怪兽系统记录](../../../GSZW/开发记录/2026-10-13_玩家变身怪兽系统_单只闭环资产与脚本落地.md)。

### 7.4 有效性查询必须是纯查询；复用页面的数据刷新按「绑定一次 + 变化格重绘」（pet_paradise 2026-12-04 离线验证）

- 症状：仓库/页面打开后约 1 秒内消失，日志显示仍挂在 `UI.UISlot.MainUISlot_Low`，但界面被折叠；购买宠物后复用同一实例也看不到新格。
- 根因：`UIUtils:IsWidgetValid` 先用 `UE.IsValid`，随后又用 `SetVisibility(HIDDEN)` 当“调用不报错即有效”的探针；本项目 `VISIBILITY.HIDDEN=1` 实际对应 `Collapsed`。调用方（仓库每秒 Buff 定时器）每秒判定一次，等于每秒把窗口折叠一次；`OpenShop` 复用分支只 `ShowWidget`，下一周期再被折叠。另：页面只在 `Construct` 里按初始 `#WarehouseData` 绘制/绑定，购买新增的宠物不会补格，复用实例也不刷新。
- 可复用写法：
  1. **有效性只查不改**：`UE.IsValid(obj)` 返回布尔；`UE.IsValid` 不可用或抛错时才回退 `UGCObjectUtility.IsObjectValid(obj)`，两者都不可用按无效处理。禁止用 `SetVisibility` / `ShowWidget` / 属性访问是否抛错来判有效；已销毁 UObject 的调用常只写 `LuaException` 日志，`pcall` 仍为 true。
  2. **绑定一次**：固定数量按钮在首次构造时全部绑定，闭包用 `local Index = 循环变量` 固定当次索引，点击时再按索引读取当前数据，不在 `Construct` 捕获旧数据表。
  3. **计数用容器官方接口**：`ULuaArrayHelper:Num()`（`Get` 为 0 起始；本项目该字段的 `[]` 读取按既有 1 起始写法使用），不要用普通表的 `#` 推断。
  4. **按签名增量重绘**：每格保存 `{ PetActor, Name, TexturePath }`（空槽用 `Empty` 标记），每秒回调只重绘签名变化格；新增/移除/同数量替换都能命中，未变化格不重复 `LoadObject` / `SetBrushFromTexture`。空槽占位纹理模块级缓存一次。
  5. **选中失效处理**：记录当前选中索引与签名；索引越界（宠物被移除）时回落到第一只并同步选择 RPC，仓库为空时清空本地 `PetStateUI` 展示；同索引数据被替换只同步本地展示与 Buff，不重复发选择 RPC。
- 证据边界：pet_paradise 2026-12-04 条目 `991355bd39d34cc289e19bb0c25c7bc6` 使用工程外 lupa 2.8 / Lua 5.5 场景加载真实 `UIUtils.lua`、`text1.lua`，仅桩 UE/平台依赖，105 条断言通过；**未 PIE/真机**，窗口可见性、点击命中、真实网络复制时序待用户实测。项目记录见 `pet_paradise/ISSUE_LOG.md` 同日条目。

### 7.5 真机证据修正（2026-12-07）：`GetAllWidgetsOfClass(Class, true)` 与 `ButtonSlot` 能力探测陷阱

1. **禁止传 `bAddedToSlotOnly = true` 调用 `UGCWidgetUtility.GetAllWidgetsOfClass`**：
   - 真机日志实锤（`pet_paradise`，2026-12-07）：当引擎控件池存在已 `DestroyWidget` 但未 GC 的 `Widget_C(invalid)` 时，`GetAllWidgetsOfClass(WidgetClass, true)` 会在官方实现内直接对未过滤的 invalid 对象执行 `IsWidgetAddedToSlot -> GetParent()`，持续抛出 `Call Function GetParent Error, expect UWidget, got ..._C(invalid)`（单次调用最多触发 12 条 `LuaException`）。
   - 正确写法：一律只调 `UGCWidgetUtility.GetAllWidgetsOfClass(WidgetClass, false)`，先用 `UE.IsValid` / `UIUtils:IsWidgetValid` 过滤，**只对有效实例**调用 `UGCWidgetUtility.IsWidgetAddedToSlot(Widget)`。
2. **不要对 `UButtonSlot` / `UWidgetSlot` 调用 `slot:GetClass()` 做能力探测**：
   - `ButtonSlot` 在 Lua 绑定层不导出 `GetClass` 与 `SetSize`，导致 `className` 恒为 `nil`、能力缓存永不命中；27 格每次构造连抛 54 次 `LuaException`，实机日志实测单次打开卡死主线程 **719ms–747ms**，引发触屏连点二次弹窗。
   - 正确写法：用 `tostring(slot)` 提取类型前缀（如 `ButtonSlot` 直接跳过），且失败结果必须落盘进缓存避免重复抛错。
3. **入口重入/防抖与双挂载对称清理**：
   - 使用 `AddToViewport` + `AddToSlot` 的页面，主动关闭路径必须在 `RemoveFromSlot` 后补齐 `RemoveFromViewport()`；入口需加状态重入锁与短时防抖，且复用分支要覆盖“存活但未挂槽”实例并补挂 `AddToSlot`。
- 项目证据：[2026-12-07 pet_paradise 仓库打开显示两个页面修复](../../../pet_paradise/开发记录/2026-12-07_仓库打开显示两个页面修复.md)。

### 7.6 可折叠入口区独立红点与蓝图/脚本兼容绑定规范（2026-12-10 实测）

1. **红点与面板折叠态取交集，且折叠开关须配「应显标志 + 汇总红点」防悬空并实时汇聚**：
   - 主界面折叠入口区内每个按钮旁挂接的独立红点（`Image_*RedDot`）需在收起时设为 `Collapsed`；同时业务红点刷新函数（含外部红点模块如 `DailyTaskRedDot`）必须始终先计算并保存业务应显标志（如 `_renWuRedDotWantShow` / `_petDexRedDotWantShow`），再按 `(wantShow and self.bMenuExpanded ~= false)` 写子红点可见性，最后统一触发 `RefreshCollapseToggleRedDot()`。
   - **折叠开关汇总红点口径**：在折叠开关按钮右下角挂接独立 `Image_ShouQiRedDot`（高 `ZOrder`，默认 `Collapsed`），仅当 `(self.bMenuExpanded == false) and (任一折叠区入口 wantShow == true)` 时设为 `SelfHitTestInvisible`；折叠期间即使后台事件触发任务/图鉴/轮盘/神殿红点变更，子红点保持 `Collapsed` 不悬空而汇总红点实时点亮或熄灭；展开时熄灭汇总红点并重刷全部子红点。
   - **初次展开不得误清既有红点**：`BindCollapseToggle()` 默认调 `SetMenuExpanded(true)` 时，只有当之前折叠保存过 `_SavedRedDotVisibility ~= nil` 时才回写红点，或直接触发业务 `Refresh()`。
2. **局部辅助函数须位于折叠/初始化方法之前**：
   - Lua 词法作用域内，`local function IsValidWidget(...)` 若定义在文件后半段，位于文件前半段的 `SetMenuExpanded` 调用会抛出 `attempt to call a nil value`；公共校验/查找辅助函数统一置顶。
3. **入口点击绑定兼容 `UImage` 与 `UButton`**：
   - 主界面新版图元入口常见由 `UImage` 代替 `UButton` 实现；代码绑定时应通过 `OnClicked`（`UButton`）与 `OnMouseButtonDownEvent`（`UImage`）双分支判别绑定并维护防重复绑定标记，且对旧版已删控件（如历史 `Button_23`）保持判空跳过。

---

## 八、相关页面

- [3D UI 挂载方案](../程序与网络/3DUI挂载方案.md)
- [MCP UI 编辑与高保真还原知识库](MCP-UI编辑与高保真还原知识库.md)
- [模型渲染与缩放问题](模型渲染与缩放问题.md)
- [配置表驱动开发](../配置与数据/配置表驱动开发.md)
- 来源：[2026-08-26 raw 资料入库总结](../来源记录/2026-08-26_raw资料入库总结.md)
