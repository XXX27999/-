# 绿洲 UMG 序列帧动画 DX_Funnel_Aoto 复用与抽奖 UI 落地规范

> 类型：通用经验（UI 与交互）  
> 适用范围：所有使用引擎内置序列帧材质 `/Game/UMG/UI_Effect/Materials/DX_Funnel_Aoto` 播放抽奖机、开蛋、特效循环等 UMG 帧动画的绿洲起源项目  
> 证据状态：工程落盘 + MCP 材质参数与 UMG 控件树回读 + Lua 运行时代码引用验证（未 PIE 实机渲染截图）  
> 来源：
> - [宠物抽奖轮盘与星砂商店落地](../../../pet_paradise/开发记录/2026-12-09_宠物抽奖轮盘与星砂商店落地.md)
> - `pet_paradise` 孵化参考实现：`Script/Blueprint/Prefabs/UI/ShanDian/QueRen/ChongWuChouQu.lua` 与 `/pet_paradise/TuPian/ShanDian/CWFH/FH`
> - 关联页面：[MCP-UI编辑与高保真还原知识库](./MCP-UI编辑与高保真还原知识库.md)、[绿洲商业化抽卡与永久养成系统独立落地架构](../程序与网络/2026-12-09_绿洲商业化抽卡与永久养成系统独立落地架构.md)  
> 创建时间：2026-12-10

---

## 一、`DX_Funnel_Aoto` 序列帧母材质参数契约

通过 `ue_py` 只读回读项目既有开蛋动画材质 `/pet_paradise/TuPian/ShanDian/CWFH/FH` 及其父材质 `/Game/UMG/UI_Effect/Materials/DX_Funnel_Aoto.DX_Funnel_Aoto`（`MaterialDomain=5(UI)`，`BlendMode=2(Translucent)`），确认其核心可调参数为：

| 参数名 | 类型 | 含义 | 示例值（4×4 / 1.25s） |
|---|---|---|---|
| `Texture` | Texture2D | 等分网格序列帧精灵大图（推荐透明 RGBA，关闭 Mipmaps，`LODGroup=16 (TEXTUREGROUP_UI)`，`CompressionSettings=0`） | `T_PetWheel_GachaAnimSheet` (`2240×2400`) |
| `X` | Scalar | 精灵表列数（水平格数） | `4.0` |
| `Y` | Scalar | 精灵表行数（垂直格数） | `4.0` |
| `AotoSpeed` | Scalar | 自动播放频率（周期频率，约 `1 / 秒数`；项目 `FH` `4×3` 为 `0.6`，轮盘 `4×4` 设为 `0.8` 即约 `1.25s` 一轮） | `0.8` |

---

## 二、安全创建工程内 `MaterialInstanceConstant`（避开 `/Game/` 保存弹窗）

1. **已知陷阱**：
   - `ue.create_material_instance(parent, dest_path)` 默认会将新实例建在母材质所在包路径（如 `/Game/UMG/UI_Effect/Materials/DX_Funnel_Aoto_inst`），调用 `save_package()` 时会触发编辑器阻塞弹窗「只能保存游戏项目中的文件」。
   - `ue.duplicate_asset` 若源资产位于旧目录无 `/Asset/` 前缀（如 `/pet_paradise/TuPian/...`），会触发沙盒路径校验拒绝。
2. **标准安全做法**：
   - 从工程 `/<Project>/Asset/` 下复制任意已有的 `MaterialInstanceConstant` 占位资产（如 `/pet_paradise/Asset/Effect/NewMaterialInstanceConstant`）到目标路径 `/<Project>/Asset/.../MI_<Name>`；
   - 清空继承参数表（`ScalarParameterValues = []`, `VectorParameterValues = []`, `TextureParameterValues = []`）；
   - 调用 `mi.set_material_parent(parent)` 绑到 `/Game/UMG/UI_Effect/Materials/DX_Funnel_Aoto.DX_Funnel_Aoto`；
   - 依次调用 `mi.set_material_texture_parameter('Texture', tex)` 与 `mi.set_material_scalar_parameter(...)` 写入 `X`/`Y`/`AotoSpeed`，随后 `post_edit_change_property` 并 `save_package()`。

---

## 三、零抖动精灵表制作与静/动画帧像素级重合

1. **避免 AI 直出多格精灵图的帧间漂移**：直接用文生图生成 4×4 网格常出现各格机身微偏、拉杆消失或网格线对齐误差。针对「固定机身 + 局部部件运动 + 局部特效叠加」的 UI 动画（如扭蛋机拉杆、宝箱开启），推荐**静止高清原图分层 + 局部旋转/形变/粒子素材程序化合成**，保证核心主体帧间零漂移。
2. **扩展画布法防动作裁切与零位移切换**：
   - 当活动部件（例如向外顺时针压平的扭蛋机拉杆）超出静止原图矩形宽度时，将动画单帧画布保持相同高度与原图左上对齐，仅向活动侧扩展透明宽度（例：原图 `1752×2336` → 动画单格比例 `2180×2336`，`4×4` 输出 `2240×2400` 保持 `560/600 ≈ 2180/2336`）；
   - 在 UMG 中放置两个 `UImage` 共享左上角 `Pos(X, Y)` 与相同高度 `H`：`Image_Idle` 宽取 `W_idle`，`Image_Anim` 宽取 `W_idle * (W_ext / W_idle)`；
   - Lua 播放时调用 `Image_Anim:SetBrushFromMaterial(mat)` 并切换两层 `Visibility`，播完 `GACHA_ANIM_DURATION_SEC` 切回 `Idle`（同步设 `Collapsed` 解耦交互遮挡），可实现 0 像素跳变的丝滑静/动态切换。

---

## 四、Web 预览图去白底抠图细节

从网页预览截图提取居中纯白背景图标时，若先用较大外圈涂白框抹除右上悬浮工具条，容易误切圆弧气泡顶部边缘（如圆形泡泡按钮）。应先量测纯白卡片精确内缩矩形，将涂白掩码严格限制在按钮自身局部小像素范围，再用四边 BFS Flood-Fill 去白底 + 边缘反白去溢出处理，并在输出后调用 `read_file` 目视抽检轮廓完整性。
