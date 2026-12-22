# zcode-statusbar

ZCode 客户端插件：在输入框下方渲染会话状态条（速度、用量、上下文、子代理），并负责它在宿主 DOM 中的落点与间距。

## Language

**挂载槽位（slot）**:
状态条在宿主 DOM 中的落点。`outer` 是滚动容器之外的槽位，`inner` 是输入框容器之后、滚动容器之内的回退落点。
_Avoid_: 挂载点、mount point（未区分两种落点语义时）

**槽位判定（slot resolution）**:
判定状态条应落在哪个槽位的决策。第一判据是宿主 dock 层的定位形态，与内容多少无关。

**回退挂载（fallback mount）**:
宿主结构无法识别时状态条采用的保守落点，即 `inner`。宁可有死区，不丢条。
_Avoid_: legacy 挂载、旧挂载

**dock 层**:
宿主承载输入区的容器。正常形态随滚动视口 sticky 贴底；浮窗形态为绝对定位，不被滚动容器裁剪。

**浮窗形态（floating presentation）**:
宿主侧边窗格完整视图的形态：输入区绝对定位贴在时间线底部，滚动容器止于输入区上方。此形态下状态条保持 `inner`。
_Avoid_: 浮动 dock、floating dock（指输入区时）

**死区（dead zone）**:
状态条与可视底边之间、任何滚动都无法填入的空白。
_Avoid_: 留白偏高、离底边偏高（那是症状，不是概念）

**间距收敛（gap convergence）**:
状态条上下间距恒为 8px 的控制方式：基准态实测自然间距后由 margin-top /
margin-bottom 分别吸收宿主留白，每轮渲染偏离才重算。不假设宿主任何一层的
padding 为常量。
_Avoid_: 间距补偿（只指下方负 margin 时不精确）
