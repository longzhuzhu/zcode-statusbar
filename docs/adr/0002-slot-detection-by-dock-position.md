# 槽位判定以 dock 定位形态为准，不以可滚性为准

## 状态

accepted

## 背景

状态条要挂到滚动容器之外（偏差 26），否则「贴底」与「完整可见」在裁剪边界上零和。
原判据是「滚动容器内容可滚」（`scrollHeight > clientHeight`）。这个判据在两种场景下
恒为假：冷启动时时间线尚未渲染出可滚内容；任何消息不满一屏的短会话。而 `resolveSlot`
只在挂载那一刻解析一次，落进 inner 回退后永不重判——Windows 上 27px 下边距因此常驻
（issue #16）。

## 决策

槽位判定改用宿主 dock 层的定位形态：

- `position: sticky` → 可外挂，条落在滚动容器之父节点（outer）。
- `position: absolute`（侧栏浮窗形态）→ 保持 inner。
- 识别不到（unknown）→ 保持现状，每轮轮询重试，不迁移。

识别顺序：`[data-v4-composer-dock]` 属性优先；缺属性时向上找第一个 `sticky` 或
`absolute` 祖先兜底。absolute 必须认——浮窗形态的 dock 就是 absolute，不认它的话
sticky → absolute 切换会卡在 outer。

已挂载状态每轮对账，但判据是「实际能不能产出槽位」而不是「形态是什么」：inner 时
只有 `resolveSlot` 真能给出槽位才升级，outer 只在形态明确为 absolute 时降级，
槽位换层跟着搬。否则「sticky 但不可外挂」（缺滚动容器、被 overflow:hidden 外壳
包住）会算出 want=outer、have=inner，每个轮询周期卸载重建一次。

## 被否方案

- **只加 re-resolve，保留可滚判据**（issue 原案）：短会话里可滚性恒假，永远转不出去，
  只修一半场景。
- **只认「最近可滚祖先」**：浮窗形态下滚动容器照样可滚，会误挂 outer，把输入区顶坏。

## 后果

- 回退路径（`dockBottomMargin` / `balanceDockGap`）的算法保持不变，它只回收裁剪容器
  以内的留白。将来宿主再次改变结构、识别落到 unknown 时，27px 会重新出现。届时若要改
  回退路径，必须先在真机上复现并排除偏差 25 的振荡（见 docs/scroll-bottom-oscillation.md）。
  0.2.6 只放宽识别（属性 static 外壳继续找祖先、滚动容器跳过 overflow:hidden 壳），
  不动回退算法；diag 的 `gap` 在 inner 时也报实测值，识别落空时能直接读到死区大小。
- 浮窗形态下状态条撑高 dock 约 30px（宿主据此裁剪收起态），这是为「浮窗里也有状态条」
  付出的代价。
- 迁移走卸载重建，会关闭当时打开的弹层；迁移只发生在启动后一轮轮询内或用户切换浮窗时。
