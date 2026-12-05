# 状态条离底边偏高（Windows）

## 现象

Windows 上状态条底部到窗口底边的距离明显大于上方到输入框的距离。Mac 上同样
版本正常。

## 定位结果

`applySlotMargin` 按 `slot.host` 一层的 `padding-bottom` 算差值：

```js
var absorb = Math.max(0, slot.padBottom - BAR_GAP_BELOW);
```

这个公式假设「状态条下方除 host 一层之外的留白恒为 0」。该假设只在 Mac
3.19.1 的形态下近似成立（`#content pb-1` 4px）。宿主的滚动容器与 slot.host
之间只要多出一层，或壳层底部 padding 与 Mac 版不同，那些留白就落在 host 之上，
公式看不见，整段留在条下方。

`resolveSlot` 取 `clip.parentElement` 作 host，因此任何插入在滚动容器与
timeline 之间的额外层级都会整段漏掉。

实测（`scripts/check-statusbar-composer-dock.mjs` 用例 H，1280×738 视口）：

```text
壳层 pb=4   上 8 / 下 8    margin -8px     ← Mac 形态
壳层 pb=16  上 8 / 下 8    margin -8px     （下方 8px 之外还有 8px 位于面板外，不计入）
中间层 pb=8 上 8 / 下 28   margin null     ← 缺陷形态
中间层 pb=16 上 8 / 下 24  margin -8px     ← 缺陷形态
```

注意中间层 pb=8 那行 `margin` 是 `null`：公式算出 `8 − 8 = 0`，且
`absorb > 0` 为假，于是连负 margin 都不写，全部留白留在条下方。

## 修复

改为实测收敛，不再假设层级。清空自身 margin 后读条到面板 `padding-box` 底的
自然留白，减去与上方相等的目标余量，差值就是补偿量：

- 以 `[data-session-id]` 面板的 `padding-box` 底为唯一基准，`#content` 等外层
  padding 自动包含在实测值里。
- 测量前显式写 `marginBottom:'0px'` 而不是清空。清空会让 CSS 规则的
  `margin-bottom:4px` 回弹，把测量结果带偏 4px（探针实测位移 12px 而非 8px）。
- 用 `box.height / offsetHeight` 换算 zoom 下的 CSS px。
- 测不出（无几何 API、面板不在条祖先内、缩放比异常）时清掉内联值，退回 CSS
  的 4px 余量。写死 0 会让条贴边。

`slot` 同步携带 `pane` 引用，`padBottom` 字段删除。

## 验证

```sh
npm run test:composer-dock   # 含用例 H：六个外层留白变体下方间距必须恒等
npm run test:scroll-stability
npm run test:layout          # 78 场景
npm run test:interaction
npm run test:inject-chain
npm test                     # 142
python3 core/sync_plugin.py --check
```

覆盖形态与结果（全部收敛到上 8 / 下 8）：

```text
baseline / shell16 / shell32 / mid8 / mid16 / panePb12 / timeline0 / timeline32
zoom125 / zoom125+mid8 / zoom15+shell16
```

真机验收：读取 `~/.zcode/zcode-statusbar/diag-<n>.json` 的 `gap` 字段，
`{ above, below }` 两个数应相等（±1px 取整）。

## 0.2.5 修复（issue #16：上面这段修复没有执行）

0.2.4 的实测收敛没有失效，是根本没有执行。真机 diag 为 `slot:"inner"`、`gap:null`，
说明 `measureSlotAbsorb` 那条路径从未进入：`resolveSlot` 只在挂载那一刻解析一次，
而冷启动时时间线尚无可滚内容（`scrollHeight > clientHeight` 为假），状态条落进
inner 回退挂载后再也不会重新判定。回退路径只回收滚动容器以内的留白，容器下方约
27px 留在条下方。

同一个判据还影响所有消息不满一屏的短会话：可滚性恒假，`resolveSlot` 永远返回 null，
这些会话在 Mac 与 Windows 上都会永久停在回退挂载。issue 原案的「最多 1 秒延迟」
只覆盖「历史加载完即可滚」的场景。

修复（ADR 0002）：槽位判定不再问「能不能滚」，改问「宿主 dock 层是不是 sticky」。
宿主 `ConversationTimeline.tsx` 里两种形态的真实差异就是 dock 的定位：正常会话
`sticky bottom-0`，侧栏浮窗 `absolute inset-x-0 bottom-0`。

- `dockPosition()`：`[data-v4-composer-dock]` 属性优先，缺属性时向上找第一个
  `sticky` 或 `absolute` 祖先兜底；结果 `sticky` / `absolute` / `unknown`。
  兜底必须认 absolute：浮窗 dock 就是 absolute，只认 sticky 会让 sticky → absolute
  切换卡在 outer。
- `resolveSlot`：`sticky` 才返回槽位；删除可滚判据；保留 `overflow-y: auto|scroll`
  与 `pane.contains(host)` 健全性检查。
- `attemptMount`：已挂载时每轮对账，但判据是「能不能真正产出槽位」：inner 时只有
  resolveSlot 成功才升级 outer，outer 只在形态明确为 absolute 时降级，槽位换层跟着搬。
  只看形态会在「sticky 但不可外挂」时每秒卸载重建，弹层被反复关闭。
- `unknown` 时保持现状不迁移（不是「一律保持 inner」）。
- 浮窗形态保持 inner：宿主用 dock 实测高度裁剪收起态，状态条撑高约 30px 是代价。
- 回退路径算法不动：将来识别落空时 27px 会重现，改它之前必须先复现并排除偏差 25
  的振荡。

### 已知限制

浮窗形态下状态条撑高 dock 约 30px，宿主按 dock 实测高度裁剪收起态。若输入区接近
视口高，条可能被推出浮窗可视区——夹具无法可靠复现（取决于宿主对浮窗 dock 的裁剪
方式），须在真机上确认。真机验收第 4 条专门检查这一项。

### 验收

diag 新增 `dock` 字段（`sticky` / `absolute` / `unknown`），真机验收时与 `slot`、
`gap` 一起读：`slot === "outer"`、`dock === "sticky"`、`gap` 两个数相等（±1）。
短会话（消息不满一屏）应给出同样结论；切到浮窗形态后 `slot === "inner"` 且条不消失。
