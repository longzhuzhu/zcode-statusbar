/*!
 * statusbar.js —— ZCode 状态条 UI（renderer 注入，IIFE，无框架）
 *
 * 职责（prd R1/R3/R4/R5/R6/R7/R12）：输入框下方水平居中状态条，五控件（Activity / Usage / 上下文 /
 * 子代理 / 齿轮）、详情弹层、齿轮短菜单、估算态呼吸标识；仅真实会话内渲染，身份不可确认则不渲染。
 * 全部 DOM 自绘、无第三方依赖、无构建步骤；样式经 CSS 变量对齐官方 mono 栈与字号。
 *
 * 依赖的全局（均可缺失并降级，契约见 statusbar/CONTRACT.md）：
 * - window.__ZCODE_STATUSBAR_BRIDGE__   内核静态桥 { getPaneId(), getSessionSnapshot() }；缺失/返回 null → 不渲染（防串数）。
 * - window.__ZCODE_STATUSBAR_RAMP__     色阶 { speedColor, contextColor }（加载器组装自 ramp.js）；缺失 → 数字与圆环退中性灰。
 * - window.__ZCODE_STATUSBAR_TURN__     turn-stats.js 产出（经事件 "zcode-statusbar:turn" 同步）。
 * - window.__ZCODE_STATUSBAR_VERSION__  可选：加载器注入的版本号。
 * - window.__ZCODE_STATUSBAR_I18N__     可选：宿主语言文案覆盖（键见下方 I18N）。
 *
 * 与 design.md §9 契约的偏差（供检查代理核对）：
 * 1. 会话数据来源：design 写"主进程推送事件 zcode-statusbar:session"——本实现按此接收；
 *    内核推送的 detail 为 { ...zusage 快照, aggregate: aggregate() 输出 }（聚合缝包裹，
 *    见 inject-main.cjs handlePayload），本 UI 经 normalizeSession() 取 aggregate 消费
 *    （形状见 CONTRACT.md §4.2）；直接推送 aggregate 形状的路径也兼容。
 * 2. 齿轮"重置会话统计"除派发 "zcode-statusbar:reset-session" 外，本地同步清空显示（用户即时反馈）。
 * 3. 上下文占用由本状态条自带的圆环 pill 承载（R4），官方上下文按钮的 DOM/样式/交互一概不改写；
 *    数据读宿主隐藏锚点 [data-usage-used] / [data-usage-max]（官方同源口径）。
 * 4. 弹层水平位置不再恒居中，改为中心锚定被点击的 pill，越界夹进视口留 8px；打开期间跟随
 *    pill 重排，锚点 pill 被降级阶梯隐藏时自动关闭（CONTRACT §9 偏差 27，实现见 placePop）。
 */

(function () {
  'use strict';
  if (typeof window === 'undefined' || typeof document === 'undefined') return; // 非 renderer 环境静默退出

  var W = window;
  var D = document;

  // 幂等：同一页面只允许一个实例。内核注入路径里 dom-ready 与 did-finish-load
  // 会在同一毫秒各触发一次（真机日志实证），且 hook 可能因重复注册叠加监听；
  // 实例自己接管清理，第二次进入时先让前一个实例完全停手再继续。
  if (typeof W.__ZCODE_STATUSBAR_DISPOSE__ === 'function') {
    try {
      W.__ZCODE_STATUSBAR_DISPOSE__();
    } catch (e) {
      /* 前一个实例清理失败：继续装配，残留由下方孤儿清理兜底 */
    }
  }

  // ================= 配置常量区 =================

  // 加载器注入的版本号。未注入时显式标 unknown：此前回落到硬编码 '0.2.1'，
  // 于是 diag 里永远显示 0.2.1（连 0.2.2 也报 0.2.1），排障时无法判断真机在跑哪版。
  var VERSION = String(W.__ZCODE_STATUSBAR_VERSION__ || 'unknown');

  // 估算态时效：turn 样本 updatedAt 超过此时长即认为本轮生成结束，切回核实态（会话均）
  var TURN_FRESH_MS = 3000;
  // 状态条上下两条间距（px）。视觉对称要求「条到输入框」= 「条到面板底」= 8。
  // 两条都由实测收敛（见 applySlotMargin）：宿主在输入框与滚动容器之间、滚动容器与
  // 面板底之间留多少空白都不可假设，margin-top 写死 8 时上方留白会整段叠上去。
  var BAR_GAP_ABOVE = 8;
  var BAR_GAP_BELOW = 8;
  // 收敛补偿的夹取上限：超出说明测到的不是宿主留白而是结构误判（如输入框被藏起、
  // 锚点命中了别处），宁可留残余间距也不把条推到输入框上或面板外。
  var SLOT_MARGIN_TOP_MIN = -40;
  var SLOT_MARGIN_TOP_MAX = 40;
  var SLOT_MARGIN_BOTTOM_MIN = -80;
  var SLOT_MARGIN_BOTTOM_MAX = 40;
  // 挂载/会话探测周期：SPA 内切换任务不重注入脚本，需常驻低频轮询——
  // 进入会话时挂载、回到 draft 或无会话时卸载。
  var MOUNT_POLL_MS = 1000;

  // 输入框挂载锚点候选，自上而下取第一个命中者。
  // ZCode 宿主 DOM 未公开稳定锚点，候选为启发式，需实机校准。
  // 3.19.1 宿主没有 data-v4-composer 属性，实锚点是 data-testid="v4-composer"
  // （ConversationComposer 根节点，class 为 chat-composer-region）。
  var MOUNT_ANCHORS = [
    '[data-zcode-composer]', // 未来官方/内核预留标记（乐观候选）
    '[data-v4-composer]',
    '[data-testid="v4-composer"]', // 3.19.1 宿主实锚点
    'form[class*="composer" i]',
    '[class*="composer" i]',
    '[class*="prompt-editor" i]',
    '[class*="chat-input" i]',
    '[contenteditable="true"]', // 输入编辑器本身（挂到其父容器之后）
  ];

  // 会话身份锚点（宿主 SessionPane 根节点）：data-session-id 为 "draft" 表示首页/新建任务，
  // 此时没有任何会话数据，不渲染状态条。R10：宁可少显示，不渲染错口径的空壳。
  var SESSION_SELECTOR = '[data-session-id]';
  var DRAFT_SESSION_ID = 'draft';

  // 上下文占用数据源：宿主 V4ComposerToolbar 的隐藏 e2e 锚点（className:hidden 的 span，
  // data-testid="v4-model-config"），与官方面板同源同口径（分母是完整 context window）。
  // 按数据属性本身定位而非 testid：testid 改名时属性仍在。官方升级若整块移除 → 读不到 → pill 不渲染。
  var USAGE_SELECTOR = '[data-usage-used]';

  // 上下文来源分桶：宿主 usage.contextWindow.breakdown 的七个 source 归三桶。
  // 配色对齐 deepseek ContextMeter（中性灰 / 紫 / 蓝），深浅主题值由 applyThemeVars 写入。
  var CTX_BUCKETS = [
    { key: 'system', label: 'ctxSystem', color: 'var(--zsb-ctx-system,#adb2b8)' },
    { key: 'tools', label: 'ctxTools', color: 'var(--zsb-ctx-tools,#a78bfa)' },
    { key: 'messages', label: 'ctxMessages', color: 'var(--zsb-ctx-messages,#4d93f8)' },
  ];
  // source → 桶引用（表驱动：新增 source 只改这里，contextShares 不分支）
  var CTX_BUCKET_OF = {
    system_prompt: CTX_BUCKETS[0],
    meta_user_context: CTX_BUCKETS[0],
    skills: CTX_BUCKETS[0],
    tool_prompt: CTX_BUCKETS[1],
    system_tool_schemas: CTX_BUCKETS[1],
    mcp_tool_schemas: CTX_BUCKETS[1],
    messages: CTX_BUCKETS[2],
  };

  // 事件名（与 CONTRACT.md 严格同步）
  var EV = {
    TURN: 'zcode-statusbar:turn',
    SESSION: 'zcode-statusbar:session',
    REFRESH: 'zcode-statusbar:refresh',
    RESET: 'zcode-statusbar:reset-session',
    CHECK_UPDATE: 'zcode-statusbar:check-update',
    UNINSTALL: 'zcode-statusbar:uninstall',
  };

  // 显示开关持久化键（localStorage，pane 无关；卸载保留）
  var LS_PIILLS = 'zcode-statusbar.pills';

  // 可开关的 pill（顺序即菜单顺序）。齿轮不在其列：它是菜单唯一入口，关掉即无路可回。
  var TOGGLE_PILLS = ['activity', 'usage', 'context', 'subagent'];
  var PILL_LABEL = {
    activity: 'pillActivity',
    usage: 'pillUsage',
    context: 'pillContext',
    subagent: 'pillSubagent',
  };

  // 文案（默认中文）。宿主语言覆盖点：内核注入本文件前设置
  // window.__ZCODE_STATUSBAR_I18N__ = { <key>: '译文', ... } 即可整键覆盖。
  var I18N = {
    estTip: '估算值：按字符增量推得，非精确 tok/s',
    verifiedTip: '最近完成请求：输出 token ÷ 有效生成时长（与曲线末点同源）',
    avgTps: '会话均速',
    usageTip: '累计 token 与缓存命中率（缓存已含在输入）',
    contextTip: '上下文占用：与官方面板同源，分母为完整 context window',
    subRunningTip: '子代理运行中 · 实时速度',
    subIdleTip: '子代理会话累计 token',
    gearTip: '状态条设置',
    noData: '暂无数据',
    activityTitle: '活动',
    usageTitle: '用量',
    contextTitle: '上下文',
    modelTime: '模型用时',
    toolTime: '工具用时',
    ttft: '首字延迟',
    trend: '速度趋势',
    tps: '输出速度（TPS）',
    inputTok: '输入',
    outputTok: '输出',
    cacheRead: '缓存读',
    cacheWrite: '缓存写',
    cacheShare: '缓存占比',
    todayTitle: '今日用量',
    todayTokens: 'token 总用量',
    todayCacheRate: '平均缓存率',
    toolsTitle: '工具调用',
    toolCallsUnit: '次',
    subagents: '子代理明细',
    subRunning: '运行中',
    subDone: '已完成',
    subBack: '返回',
    subUnnamed: '子代理',
    subStatus: '状态',
    subTask: '任务',
    subStarted: '开始时间',
    subDuration: '耗时',
    subRequests: '请求数',
    subInput: '输入',
    subOutput: '输出',
    subCache: '缓存读 / 写',
    subTps: '平均速度',
    subStRunning: '运行中',
    subStDone: '已完成',
    subStError: '失败',
    subStCancelled: '已取消',
    ctxUsed: '已用',
    ctxTotal: '总量',
    ctxPercent: '占比',
    ctxHeadline: '上下文已用',
    ctxSystem: '系统提示词',
    ctxTools: '工具定义',
    ctxMessages: '对话消息',
    menuShow: '显示',
    pillActivity: '活动',
    pillUsage: '用量',
    pillContext: '上下文',
    pillSubagent: '子代理',
    menuRefresh: '立即刷新',
    menuReset: '重置会话统计',
    menuUpdate: '检查更新',
    menuUninstall: '卸载状态条',
    menuVersion: '版本',
  };
  if (W.__ZCODE_STATUSBAR_I18N__ && typeof W.__ZCODE_STATUSBAR_I18N__ === 'object') {
    for (var k in W.__ZCODE_STATUSBAR_I18N__) {
      if (Object.prototype.hasOwnProperty.call(W.__ZCODE_STATUSBAR_I18N__, k)) I18N[k] = W.__ZCODE_STATUSBAR_I18N__[k];
    }
  }

  // 官方 mono 字体栈默认值（research/zcode-official-context.md；宿主变量缺失时兜底）
  var DEFAULT_MONO =
    'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", "Courier New", ' +
    '"Microsoft YaHei UI", "Microsoft YaHei", "PingFang SC", "Noto Sans CJK SC", monospace';
  var DEFAULT_UI = '"Segoe UI", "Microsoft YaHei UI", "Microsoft YaHei", "PingFang SC", "Noto Sans CJK SC", system-ui, sans-serif';

  // ================= 运行时状态 =================

  var state = {
    mounted: false,
    paneId: null,
    turn: null, // { tokPerSec, estimated, updatedAt }
    session: null, // session-stats.cjs aggregate() 输出
    today: null, // 内核帧的 today 块（全库今日 completed 行）；与 session 口径不同，单独存
    context: null, // { used, size } 上下文占用（读宿主隐藏锚点，诊断用）
    breakdown: null, // [{ source, chars }] 上下文来源明细（弹层打开时读一次，见 readContextBreakdown）
    subSeen: false, // 本会话是否出现过子代理：出现过就一直显示 pill，换会话重置（防串数）
    sessionOwner: null, // 当前会话 id（来自内核 detail.mine）：判定"换会话"的唯一依据
    lastError: null,
    // 齿轮不在开关表内：它是菜单的唯一入口，关掉就再也打不开，故常驻不可隐。
    // 旧版本写入的 gear 键读不到即失效（白名单外的键一律忽略），升级后自动恢复常驻。
    visible: { activity: true, usage: true, context: true, subagent: true },
  };

  // 显示开关持久化
  try {
    var saved = JSON.parse(W.localStorage.getItem(LS_PIILLS) || 'null');
    if (saved && typeof saved === 'object') {
      TOGGLE_PILLS.forEach(function (n) {
        if (typeof saved[n] === 'boolean') state.visible[n] = saved[n];
      });
    }
  } catch (e) {
    /* localStorage 不可用：用默认开关 */
  }
  function saveVisible() {
    try {
      W.localStorage.setItem(LS_PIILLS, JSON.stringify(state.visible));
    } catch (e) {
      /* 忽略持久化失败 */
    }
  }

  // ================= 小工具 =================

  function rampApi() {
    var r = W.__ZCODE_STATUSBAR_RAMP__;
    if (!r) r = W.ZCodeStatusbarRamp; // ramp.js 自身的无模块系统兜底全局（见 ramp.js 导出段）
    return r && typeof r.speedColor === 'function' && typeof r.contextColor === 'function' ? r : null;
  }

  function el(tag, cls, text) {
    var n = D.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  }

  // 紧凑 token 数：≥100 的缩放值取整（262K 而非 262.0K，去掉假精度），
  // 小数只在量级小时有意义（11.4K）。与 deepseek ContextMeter 的 formatTokens 同口径。
  function fmtScaled(v) {
    return v >= 100 ? String(Math.round(v)) : (Math.round(v * 10) / 10).toFixed(1);
  }

  function fmtTok(n) {
    if (typeof n !== 'number' || !isFinite(n)) return '--';
    if (n >= 1e9) return fmtScaled(n / 1e9) + 'B';
    if (n >= 1e6) return fmtScaled(n / 1e6) + 'M';
    if (n >= 1000) return fmtScaled(n / 1000) + 'K';
    return String(Math.round(n));
  }

  function fmtPct(rate) {
    if (typeof rate !== 'number' || !isFinite(rate)) return '--';
    return Math.round(rate * 100) + '%';
  }

  // 有限数值读取：非有限值一律视为缺失（null），与 session-stats.cjs 的 num() 同口径
  function finNum(v) {
    return typeof v === 'number' && isFinite(v) ? v : null;
  }

  function fmtMsNum(ms) {
    if (typeof ms !== 'number' || !isFinite(ms)) return '--';
    if (ms >= 1000) return (ms / 1000).toFixed(2) + 's';
    return Math.round(ms) + 'ms';
  }

  // 人类可读时长（对齐 deepseek 弹层口径）：12分4秒 / 5.5秒 / 1时23分 / 480ms
  function fmtDur(ms) {
    if (typeof ms !== 'number' || !isFinite(ms) || ms < 0) return '--';
    if (ms < 1000) return Math.round(ms) + 'ms';
    var s = ms / 1000;
    if (s < 60) return (Math.round(s * 10) / 10) + '秒';
    var m = Math.floor(s / 60);
    var rs = Math.round(s - m * 60);
    if (rs >= 60) { m += 1; rs = 0; }
    if (m < 60) return m + '分' + rs + '秒';
    var h = Math.floor(m / 60);
    return h + '时' + (m - h * 60) + '分';
  }

  // ================= 样式注入 =================

  var CSS = [
    // 基色 fallback：deepseek 静态三级灰（浅 rgb(129,133,140) / 深 rgb(173,178,184)），
    // 经 --zsb-subtle 由 applyThemeVars 按主题提供；宿主变量可用时优先宿主。
    // 单行铁律：bar 与 pill 一律 nowrap 且 pill 不可收缩（flex:none）。容器收窄时不再换行，
    // 改由 fitBar 的降级阶梯（fit=1..7，见下方 data-fit 规则）逐档让位。
    // safe center：极窄时退化为左对齐，读数从头可见，而不是两端各裁一半。
    '.zsb-bar{position:relative;display:flex;justify-content:center;justify-content:safe center;',
    'align-items:center;gap:12px;box-sizing:border-box;',
    // 高度写死而不是只给 min-height：宿主全局 button 规则（如 Windows 侧的
    // min-height:36px 重置）会把 pill 撑高，条高随平台漂移。22 = 行高 20 + pill 上下内边距。
    'height:22px;min-height:22px;margin-top:4px;margin-bottom:4px;',
    'font-family:var(--zcode-font-mono,' + DEFAULT_MONO + ');',
    'font-size:var(--zcode-font-text-sm-size,12px);font-weight:400;line-height:20px;',
    'color:var(--zcode-color-text-secondary,var(--zsb-subtle,#818a8c));',
    'font-variant-numeric:tabular-nums;user-select:none;-webkit-user-select:none;z-index:60;',
    'white-space:nowrap;}',
    // 滚动容器外挂载（data-zsb-slot=outer）时条挂在 timeline 上，而 timeline 是窗格
    // 全宽；宿主输入卡片的宽度基准是 dock-content 的 max-w-6xl（72rem=1152px）居中。
    // 不套同样的约束，条会按窗格全宽居中——真机实测条右沿超出卡片右沿 220px，观感
    // 是「左右间隙不对等」。这里复刻同样的宽度上限、居中与 px-2。
    '.zsb-bar[data-zsb-slot="outer"]{width:100%;max-width:72rem;margin-left:auto;margin-right:auto;',
    'box-sizing:border-box;padding-left:8px;padding-right:8px;}',
    '.zsb-pill{display:inline-flex;align-items:center;gap:6px;padding:1px 8px;border-radius:8px;',
    'box-sizing:border-box;height:22px;min-height:0;',
    'border:0;background:transparent;color:inherit;font:inherit;line-height:inherit;cursor:pointer;',
    'font-variant-numeric:tabular-nums;transition:background-color .15s ease,color .15s ease;',
    'flex:none;white-space:nowrap;}',
    // 窄容器降级阶梯：data-fit 为空格分隔的档位集合（"1 2"=已启用前两档），由 fitBar 按
    // 实测可用宽度逐档抬高（不是媒体查询——状态条容器宽度与窗口宽度无关）。
    // 档位按价值序编号，与 pill 的视觉顺序（Activity → Usage → 子代理 → 上下文 → 齿轮）解耦。
    // 价值序（先让位的是最可牺牲的）：缓存命中（派生指标，长期稳定） < 闲置子代理统计
    // < 轮·步读数 < 用量总量 < 运行中子代理 < 速度单位 < 上下文百分比。
    // 上下文圆环与齿轮任何档位都不隐（R4）；读数在各弹层内始终完整可查。
    // 用量 pill 一旦隐就整只隐（不留孤立图标——脱离了数字的图标读不出语义，只是噪音）。
    '.zsb-bar[data-fit~="1"] .zsb-f1,', // 缓存命中（Usage 弹层内仍有）
    '.zsb-bar[data-fit~="2"]:not([data-sub="run"]) [data-zsb-pill="subagent"],', // 闲置子代理（非运行态）
    '.zsb-bar[data-fit~="3"] .zsb-f3,', // 轮·步读数（Activity 弹层内仍有）
    '.zsb-bar[data-fit~="4"] [data-zsb-pill="usage"],', // 用量 pill 整只（Usage 弹层内仍有）
    '.zsb-bar[data-fit~="5"] [data-zsb-pill="subagent"],', // 运行中子代理
    '.zsb-bar[data-fit~="6"] .zsb-f6,', // 速度单位 tok/s
    '.zsb-bar[data-fit~="7"] .zsb-f7{display:none;}', // 上下文百分比（圆环本身仍显示占比）
    // 进入降级后顺手收紧间距：gap 12px→8px、pill 内边距 8px→6px，约再省 40px
    '.zsb-bar[data-fit~="1"]{gap:8px;}',
    '.zsb-bar[data-fit~="1"] .zsb-pill{padding:1px 6px;}',
    // hover：淡灰背景 + 升为二级文字色（fallback 同样按主题经 --zsb-hover 提供）
    '.zsb-pill:hover{background:color-mix(in srgb,currentColor 10%,transparent);',
    'color:var(--zcode-color-text-secondary-hover,var(--zsb-hover,#565a60));}',
    '.zsb-ico{display:inline-flex;width:14px;height:14px;flex:none;}',
    '.zsb-ico svg{width:14px;height:14px;display:block;}',
    '.zsb-num{font-variant-numeric:tabular-nums;}',
    '.zsb-est{animation:zsb-breathe 2s ease-in-out infinite;}',
    '@keyframes zsb-breathe{0%,100%{opacity:1}50%{opacity:.85}}',
    // 运行中子代理呼吸灯：周期/振幅对齐原插件 zupulse。zsb-est 标记估算值，两者语义不同。
    '.zsb-pulse{animation:zsb-pulse 1.6s ease-in-out infinite;}',
    '@keyframes zsb-pulse{0%,100%{opacity:1}50%{opacity:.2}}',
    '@media (prefers-reduced-motion:reduce){.zsb-est,.zsb-pulse{animation:none;opacity:.8}}',
    // 运行态绿点：只表达"有子代理在跑"，不参与速度语义（速度仍由色阶表达）。
    // 颜色经 --zsb-live 按深浅主题取值（#3ecf8e / #0c8a63，取自原插件 zupulse）。
    '.zsb-livedot{width:6px;height:6px;border-radius:999px;flex:none;background:var(--zsb-live,#3ecf8e);}',
    '.zsb-livedot.zsb-pulse{animation:zsb-pulse 1.6s ease-in-out infinite;}',
    // 子代理面板：分组 + 每行「状态点 类型 任务 →」。省略号统一给中间的任务列，
    // 类型与箭头固定在两端，行宽不随任务文本跳动。
    '.zsb-subgroup{margin-top:12px;padding-top:10px;border-top:1px solid color-mix(in srgb,currentColor 14%,transparent);}',
    '.zsb-subgroup:first-child{margin-top:0;padding-top:0;border-top:0;}',
    '.zsb-subrow{display:flex;align-items:center;gap:6px;line-height:24px;padding:1px 4px;border-radius:6px;',
    'border:0;background:transparent;color:inherit;font:inherit;font-size:inherit;text-align:left;',
    'width:100%;cursor:pointer;font-variant-numeric:tabular-nums;}',
    '.zsb-subrow:hover{background:color-mix(in srgb,currentColor 10%,transparent);}',
    '.zsb-subdot{width:6px;height:6px;border-radius:999px;flex:none;background:currentColor;opacity:.75;}',
    // 面板内运行中行：状态点用同一绿色（静止，呼吸只留在条上，避免多点同闪）
    '.zsb-subdot.zsb-live{background:var(--zsb-live,#3ecf8e);opacity:1;}',
    '.zsb-subrow .nm{flex:none;max-width:38%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}',
    '.zsb-subrow .tk{flex:1;min-width:0;opacity:.7;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}',
    '.zsb-subrow .go{flex:none;opacity:.5;}',
    '.zsb-back{display:inline-flex;align-items:center;gap:4px;border:0;background:transparent;color:inherit;',
    'font:inherit;font-size:inherit;cursor:pointer;padding:0 4px 6px 0;border-radius:6px;opacity:.8;}',
    '.zsb-back:hover{opacity:1;}',
    '.zsb-ring-fill{transition:stroke-dasharray .3s ease,stroke .3s ease;}',
    '.zsb-ctxbar{height:4px;border-radius:999px;margin-top:10px;overflow:hidden;display:flex;gap:1px;',
    'background:color-mix(in srgb,currentColor 16%,transparent);}',
    '.zsb-ctxbar-fill{display:block;height:100%;border-radius:999px;',
    'background:currentColor;transition:width .3s ease;}',
    '.zsb-ctxseg{display:block;height:100%;flex:none;min-width:2px;transition:width .3s ease;}',
    // 头部：读数与总量同时可见，读数为强调色、其余为弱化色（对齐 deepseek header 层级）
    '.zsb-ctx-head{display:flex;align-items:baseline;gap:6px;line-height:22px;}',
    '.zsb-ctx-headline{font-weight:700;}',
    '.zsb-ctx-percent{font-weight:500;}',
    '.zsb-ctx-figures{margin-left:auto;font-weight:500;font-variant-numeric:tabular-nums;white-space:nowrap;}',
    '.zsb-ctxlist{margin-top:8px;}',
    '.zsb-ctxrow{display:flex;align-items:center;gap:6px;line-height:22px;}',
    '.zsb-ctxrow .k{opacity:.85;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}',
    '.zsb-ctxrow .v{margin-left:auto;font-variant-numeric:tabular-nums;}',
    '.zsb-ctxsw{width:8px;height:8px;border-radius:2px;flex:none;}',
    // 宽度对齐 deepseek 弹层：标签与读数之间留足呼吸，趋势图可横向铺开更多采样点。
    '.zsb-pop{position:absolute;bottom:calc(100% + 10px);left:50%;',
    'transform:translateX(-50%);',
    'min-width:280px;max-width:360px;padding:12px 14px;border-radius:12px;',
    'background:var(--zsb-pop-bg,var(--zsb-pop-bg-fallback,#fff));border:1px solid var(--zsb-pop-border,rgba(0,0,0,.12));',
    'box-shadow:0 8px 28px rgba(0,0,0,.18);color:var(--zcode-color-text-primary,var(--zsb-primary,#232629));',
    'font-family:var(--zsb-font-ui,' + DEFAULT_UI + ');font-weight:400;font-synthesis:weight;',
    'font-variant-numeric:tabular-nums;text-align:left;z-index:70;}',
    '.zsb-pop[hidden]{display:none;}',
    '.zsb-pop .zsb-pop-title{font-weight:700;font-size:calc(var(--zcode-font-text-sm-size,12px) + 1px);line-height:22px;margin-bottom:8px;}',
    '.zsb-row{display:flex;justify-content:space-between;gap:16px;line-height:22px;}',
    '.zsb-row .k{opacity:.85;white-space:nowrap;}',
    '.zsb-row .v{white-space:nowrap;}',
    // 工具名行截断：长工具名（如 MCP 全名）不撑破 max-width:360px 的弹层（.k 默认 nowrap 不截断）
    '.zsb-row .zsb-tool-k{min-width:0;max-width:60%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}',
    '.zsb-sec{margin-top:12px;padding-top:10px;border-top:1px solid color-mix(in srgb,currentColor 14%,transparent);}',
    // 速度趋势折线图：SVG 按容器像素宽定点绘制，文字/网格线经类名统一弱化着色
    '.zsb-trend{height:64px;margin-top:4px;}',
    '.zsb-trend svg{display:block;width:100%;height:64px;}',
    '.zsb-trend .zsb-tgrid{stroke:currentColor;stroke-width:1;}',
    '.zsb-trend .zsb-tgrid.dash{stroke-dasharray:2 3;opacity:.18;}',
    '.zsb-trend .zsb-tgrid.base{opacity:.25;}',
    '.zsb-trend text{font-family:inherit;font-size:10px;}',
    '.zsb-trend .zsb-tick{fill:currentColor;opacity:.55;}',
    '.zsb-trend .zsb-tnow{font-weight:500;}',
    '.zsb-menu{display:flex;flex-direction:column;min-width:180px;}',
    '.zsb-menu-title{font-weight:700;margin-bottom:4px;}',
    // 页脚左右两端：左「版本」右号值，与动作项的左对齐边线共列。
    '.zsb-menu-ver{display:flex;justify-content:space-between;gap:12px;opacity:.55;line-height:20px;padding:0 4px;}',
    '.zsb-mi{display:flex;justify-content:space-between;align-items:center;gap:12px;border:0;background:transparent;',
    'color:inherit;font:inherit;line-height:26px;padding:0 4px;border-radius:6px;cursor:pointer;text-align:left;white-space:nowrap;}',
    '.zsb-mi:hover{background:color-mix(in srgb,currentColor 10%,transparent);}',
    // 勾选列：定宽，符号与文字同尺寸；勾选态取官方蓝（深色主题提亮），未勾态只有淡描边。
    '.zsb-mi .tick{display:inline-flex;width:14px;height:14px;flex:none;color:var(--zsb-accent);}',
    '.zsb-mi .tick svg{width:14px;height:14px;display:block;}',
    '.zsb-mi .tick:not(.on){color:currentColor;}',
    '.zsb-mi.danger:hover{background:color-mix(in srgb,#e5484d 14%,transparent);}',
    '.zsb-hr{border:0;border-top:1px solid color-mix(in srgb,currentColor 14%,transparent);margin:6px 0;}',
  ].join('');

  // 主题（深浅）变量兜底：优先采样宿主变量，取不到按 prefers-color-scheme 落固定值
  function applyThemeVars(root) {
    var dark = false;
    try {
      dark = W.matchMedia('(prefers-color-scheme: dark)').matches;
    } catch (e) {
      dark = false;
    }
    var cs = null;
    try {
      cs = W.getComputedStyle(D.documentElement);
    } catch (e) {
      cs = null;
    }
    function hostVar(name) {
      if (!cs) return '';
      try {
        return String(cs.getPropertyValue(name) || '').trim();
      } catch (e) {
        return '';
      }
    }
    // 官方变量桥接（research/zcode-official-context.md）：--font-mono / --text-ui-sm / --color-foreground(-subtle)
    var mono = hostVar('--font-mono');
    var sans = hostVar('--font-sans');
    var smSize = hostVar('--text-ui-sm');
    var xsSize = hostVar('--text-ui-xs');
    var subtle = hostVar('--color-foreground-subtle');
    var primary = hostVar('--color-foreground');
    var bg = hostVar('--color-background');
    if (mono) root.style.setProperty('--zcode-font-mono', mono);
    if (sans) root.style.setProperty('--zsb-font-ui', sans);
    if (smSize) root.style.setProperty('--zcode-font-text-sm-size', smSize);
    if (xsSize) root.style.setProperty('--zcode-font-text-xs-size', xsSize);
    if (subtle) root.style.setProperty('--zcode-color-text-secondary', subtle);
    if (primary) root.style.setProperty('--zcode-color-text-primary', primary);
    if (bg) root.style.setProperty('--zsb-pop-bg', bg);
    // 主题兜底（无宿主变量时生效）：三级灰基色 / hover 二级灰 / 弹层主文字与底色
    root.style.setProperty('--zsb-subtle', dark ? 'rgb(173,178,184)' : 'rgb(129,133,140)');
    root.style.setProperty('--zsb-hover', dark ? 'rgb(200,205,211)' : 'rgb(86,90,96)');
    root.style.setProperty('--zsb-primary', dark ? '#e6e8eb' : '#232629');
    root.style.setProperty('--zsb-pop-bg-fallback', dark ? '#1e1f22' : '#ffffff');
    root.style.setProperty('--zsb-pop-border', dark ? 'rgba(255,255,255,.14)' : 'rgba(0,0,0,.12)');
    // 强调色（菜单勾选）：官方蓝 #3b82f6，深色下提亮到 #4d93f8 保证暗底可辨
    root.style.setProperty('--zsb-accent', dark ? '#4d93f8' : '#3b82f6');
    // 上下文来源配色：系统提示词跟主题灰走（深色下提亮），工具/消息用固定紫蓝（deepseek 同款）
    root.style.setProperty('--zsb-ctx-system', dark ? 'rgb(173,178,184)' : 'rgb(129,133,140)');
    root.style.setProperty('--zsb-ctx-tools', '#a78bfa');
    root.style.setProperty('--zsb-ctx-messages', dark ? 'rgb(77,147,248)' : 'rgb(59,130,246)');
    // 子代理运行态绿点（原插件 zupulse 同色）：深色提亮，浅色压深保证白底可辨
    root.style.setProperty('--zsb-live', dark ? '#3ecf8e' : '#0c8a63');
  }

  // ================= 图标（内联 SVG，14×14，描边继承 currentColor） =================
  // activity / usage / gear 的路径数据取自 deepseek-harness 的 ui-primitives 图标表
  // （packages/client/ui-primitives/src/icons/artwork.ts，MIT，Copyright (c) 2026 DeepSeek）。
  // 画布是 viewBox 16，渲染到 14px 时缩放 0.875，故 stroke-width 写 1.6（生效 1.4px），
  // 与自绘子代理图标（viewBox 14 / 1.4）字重一致。子代理保留自绘三分叉，不用人形头像。

  var ICONS = {
    activity:
      '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
      '<path d="M3.4041 13.096C2.49514 12.187 1.87614 11.0288 1.62537 9.76798C1.37459 8.50716 1.50331 7.20028 1.99525 6.01261C2.48719 4.82494 3.32025 3.80981 4.3891 3.09557C5.45795 2.38134 6.71458 2.00008 8.0001 2C9.28563 2.00008 10.5423 2.38134 11.6111 3.09557C12.68 3.80981 13.513 4.82494 14.005 6.01261C14.4969 7.20028 14.6256 8.50716 14.3748 9.76798C14.1241 11.0288 13.5051 12.187 12.5961 13.096"/>' +
      '<path d="M8 8.49994L11.6114 4.88855"/>' +
      '<path d="M8 9.75C8.69036 9.75 9.25 9.19036 9.25 8.5C9.25 7.80964 8.69036 7.25 8 7.25C7.30964 7.25 6.75 7.80964 6.75 8.5C6.75 9.19036 7.30964 9.75 8 9.75Z" fill="currentColor"/></svg>',
    usage:
      '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
      '<path d="M13.1967 5.1869C13.7232 4.77378 14.0003 4.30517 14.0001 3.82819C14.0003 3.3512 13.7232 2.88259 13.1967 2.46947C12.6702 2.05635 11.9128 1.71328 11.0006 1.47475C10.0885 1.23621 9.05371 1.11062 8.00039 1.1106C6.94707 1.11057 5.9123 1.23612 5.00009 1.47461C4.08742 1.71301 3.32948 2.05604 2.80249 2.46919C2.2755 2.88235 1.99805 3.35106 1.99805 3.82819C1.99805 4.30531 2.2755 4.77402 2.80249 5.18718C3.32948 5.60033 4.08742 5.94336 5.00009 6.18176C5.9123 6.42025 6.94707 6.5458 8.00039 6.54578C9.05371 6.54575 10.0885 6.42016 11.0006 6.18163C11.9128 5.94309 12.6702 5.60002 13.1967 5.1869Z"/>' +
      '<path d="M2 3.80371V11.7848"/><path d="M14 3.80371V11.7848"/>' +
      '<path d="M2 7.81396C2 8.60524 2.63214 9.36411 3.75736 9.92363C4.88258 10.4832 6.4087 10.7975 8 10.7975C9.5913 10.7975 11.1174 10.4832 12.2426 9.92363C13.3679 9.36411 14 8.60524 14 7.81396"/>' +
      '<path d="M2 11.7847C2 12.6081 2.63214 13.3977 3.75736 13.98C4.88258 14.5622 6.4087 14.8893 8 14.8893C9.5913 14.8893 11.1174 14.5622 12.2426 13.98C13.3679 13.3977 14 12.6081 14 11.7847"/></svg>',
    subagent:
      '<svg viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
      '<circle cx="7" cy="2.8" r="1.8"/><circle cx="2.8" cy="11" r="1.8"/><circle cx="11.2" cy="11" r="1.8"/>' +
      '<path d="M7 4.6v3M7 7.6 3.6 9.5M7 7.6l3.4 1.9"/></svg>',
    gear:
      '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
      '<path d="M8 9.75012C8.9665 9.75012 9.75 8.96662 9.75 8.00012C9.75 7.03362 8.9665 6.25012 8 6.25012C7.0335 6.25012 6.25 7.03362 6.25 8.00012C6.25 8.96662 7.0335 9.75012 8 9.75012Z"/>' +
      '<path d="M13.0107 7.79377C12.9505 7.89401 12.9205 7.94413 12.9205 7.99951C12.9205 8.0549 12.9505 8.10502 13.0106 8.20528L13.9849 9.83006C14.045 9.93029 14.0751 9.9804 14.0751 10.0358C14.0751 10.0911 14.045 10.1413 13.9849 10.2415L13.0037 11.8777C12.9468 11.9726 12.9184 12.0201 12.8725 12.0461C12.8267 12.072 12.7713 12.072 12.6607 12.072H10.6704C10.5598 12.072 10.5045 12.072 10.4586 12.098C10.4128 12.1239 10.3843 12.1714 10.3274 12.2662L9.33825 13.9142C9.28133 14.009 9.25287 14.0564 9.20703 14.0823C9.16118 14.1083 9.10588 14.1083 8.99529 14.1083H7.00486C6.89426 14.1083 6.83896 14.1083 6.79312 14.0823C6.74727 14.0564 6.71881 14.009 6.6619 13.9142L5.67273 12.2662C5.61581 12.1714 5.58735 12.1239 5.54151 12.098C5.49566 12.072 5.44036 12.072 5.32977 12.072H3.33945C3.2288 12.072 3.17347 12.072 3.12761 12.0461C3.08176 12.0201 3.0533 11.9726 2.9964 11.8777L2.0152 10.2415C1.9551 10.1413 1.92505 10.0911 1.92505 10.0358C1.92505 9.9804 1.9551 9.93029 2.0152 9.83006L2.98951 8.20528C3.04963 8.10502 3.07969 8.0549 3.07969 7.99951C3.07968 7.94413 3.04961 7.89401 2.98946 7.79377L2.01529 6.17011C1.95514 6.06987 1.92507 6.01975 1.92507 5.96437C1.92506 5.90899 1.95512 5.85886 2.01524 5.7586L2.9964 4.1224C3.0533 4.0275 3.08176 3.98005 3.12761 3.95408C3.17347 3.92811 3.2288 3.92811 3.33945 3.92811H5.32977C5.44036 3.92811 5.49566 3.92811 5.54151 3.90216C5.58735 3.87621 5.61581 3.82879 5.67273 3.73397L6.6619 2.08599C6.71881 1.99116 6.74727 1.94375 6.79312 1.9178C6.83896 1.89185 6.89426 1.89185 7.00486 1.89185H8.99529C9.10588 1.89185 9.16118 1.89185 9.20703 1.9178C9.25287 1.94375 9.28133 1.99116 9.33825 2.08599L10.3274 3.73397C10.3843 3.82879 10.4128 3.87621 10.4586 3.90216C10.5045 3.92811 10.5598 3.92811 10.6704 3.92811H12.6607C12.7713 3.92811 12.8267 3.92811 12.8725 3.95408C12.9184 3.98005 12.9468 4.0275 13.0037 4.1224L13.9849 5.7586C14.045 5.85886 14.0751 5.90899 14.0751 5.96437C14.0751 6.01975 14.045 6.06987 13.9849 6.17011L13.0107 7.79377Z" stroke-miterlimit="10"/></svg>',
  };

  // 上下文圆环（14×14，描边 2px，形态对齐 deepseek ContextMeter）。
  // 底环固定 0.25 透明度；进度环描边色由色阶驱动，dash 长度按占用比例写入。
  var RING_R = 5.5;
  var RING_C = 2 * Math.PI * RING_R;
  var CONTEXT_RING_SVG =
    '<svg viewBox="0 0 14 14" width="14" height="14" fill="none" aria-hidden="true">' +
    '<circle class="zsb-ring-track" cx="7" cy="7" r="' + RING_R + '" stroke="currentColor" stroke-width="2" opacity="0.25"/>' +
    '<circle class="zsb-ring-fill" cx="7" cy="7" r="' + RING_R + '" stroke="currentColor" stroke-width="2" ' +
    'stroke-linecap="round" transform="rotate(-90 7 7)"/></svg>';

  // ================= DOM 装配 =================

  var ui = null; // mountBar 返回的控件引用集：{ bar, pop, pills:{activity,usage,context,subagent,gear}, activityLabel, speedNum, usageNum, cacheNum, ctxPct, ctxFill, subLive, subLabel, subSpeed }
  var popMode = null; // 'activity' | 'usage' | 'context' | 'menu' | null
  var pendingTrend = null; // 待定点绘制的趋势样本：弹层 hidden 期间无像素宽，解除隐藏后 layoutTrend 消费
  var resizeObserver = null; // 容器宽度监听（watchResize 建立，随 bar 生命周期）

  function makePill(name, icon, title) {
    var p = el('button', 'zsb-pill');
    p.type = 'button';
    p.dataset.zsbPill = name;
    p.title = title;
    var ico = el('span', 'zsb-ico');
    ico.innerHTML = icon;
    p.appendChild(ico);
    // 注意：不预置空文本 span——pill 为 flex gap:6px，空子元素也会占一个 gap，
    // 会使图标与文字间距变成 12px（设计要求 6px）。
    return p;
  }

  function mountBar(anchor) {
    var bar = el('div', 'zsb-bar');
    bar.setAttribute('role', 'status');
    bar.setAttribute('aria-label', '状态条');

    // Activity：轮次·步数·tok/s（速度数字单独成 span：上色阶 + 估算态呼吸）
    var pAct = makePill('activity', ICONS.activity, I18N.verifiedTip);
    var actLabel = el('span', 'zsb-f3', '--轮·--步·'); // 窄容器让位次序见 CSS 阶梯
    var speedNum = el('span', 'zsb-num', '--');
    var speedUnit = el('span', 'zsb-f6', ' tok/s');
    pAct.appendChild(actLabel);
    pAct.appendChild(speedNum);
    pAct.appendChild(speedUnit);

    // Usage：累计 token · 缓存 N%（缓存已含在输入，不重复相加）
    var pUsage = makePill('usage', ICONS.usage, I18N.usageTip);
    var usageNum = el('span', 'zsb-num zsb-f4', '-- tok');
    var usageSep = el('span', 'zsb-f1', ' · 缓存');
    var cacheNum = el('span', 'zsb-num zsb-f1', '--');
    pUsage.appendChild(usageNum);
    pUsage.appendChild(usageSep);
    pUsage.appendChild(cacheNum);

    // 上下文：圆环 + 百分比（形态对齐 deepseek ContextMeter）。数据缺失时整 pill 隐藏（见 render）。
    var pCtx = makePill('context', CONTEXT_RING_SVG, I18N.contextTip);
    var ctxPct = el('span', 'zsb-num zsb-f7', '--');
    pCtx.appendChild(ctxPct);
    var ctxFill = pCtx.querySelector('.zsb-ring-fill');

    // 子代理双态：运行中 = 绿点 · 速度；闲 = 会话累计 token（中性灰）。
    // 运行态不显示活跃数——二元状态由绿点承担，个数在子代理面板分组标题里可查。
    var pSub = makePill('subagent', ICONS.subagent, I18N.subIdleTip);
    var subLive = el('i', 'zsb-livedot');
    var subLabel = el('span', 'zsb-num', '--');
    var subSpeed = el('span', 'zsb-num');
    subLive.style.display = 'none'; // 运行态才显示绿点
    subSpeed.style.display = 'none';
    pSub.appendChild(subLive);
    pSub.appendChild(subLabel);
    pSub.appendChild(subSpeed);

    // 齿轮
    var pGear = makePill('gear', ICONS.gear, I18N.gearTip);

    // 弹层容器（内容按 popMode 重建）
    var pop = el('div', 'zsb-pop');
    pop.hidden = true;

    bar.appendChild(pAct);
    bar.appendChild(pUsage);
    bar.appendChild(pSub);
    bar.appendChild(pCtx);
    bar.appendChild(pGear);
    bar.appendChild(pop);

    // 优先挂到滚动容器之外（见 resolveSlot）；结构不认识时回退到输入框容器正下方。
    var slot = resolveSlot(anchor);
    if (slot) {
      placeInSlot(bar, slot, anchor);
    } else {
      var host = anchor.parentElement;
      if (!host) return null;
      bar.setAttribute('data-zsb-slot', 'inner');
      if (anchor.nextSibling) host.insertBefore(bar, anchor.nextSibling);
      else host.appendChild(bar);
    }

    return {
      bar: bar,
      pop: pop,
      slot: slot, // null = 回退到 region 之后的旧挂载
      pills: { activity: pAct, usage: pUsage, context: pCtx, subagent: pSub, gear: pGear },
      activityLabel: actLabel,
      speedNum: speedNum,
      speedUnit: speedUnit,
      usageNum: usageNum,
      cacheNum: cacheNum,
      ctxPct: ctxPct,
      ctxFill: ctxFill,
      subLive: subLive,
      subLabel: subLabel,
      subSpeed: subSpeed,
    };
  }

  // ================= 弹层管理 =================

  // 弹层水平锚定：弹层是 bar 的绝对定位子节点，bar 整体位移（窗口缩放、sticky 换位）
  // 时它自动跟随，只有 pill 在 bar 内的相对位置变了才需要重算。
  // mode 与 pill 名不同（menu ↔ gear），映射集中在此，不散落到五处点击绑定。
  var POP_PILL = { activity: 'activity', usage: 'usage', subagent: 'subagent', context: 'context', menu: 'gear' };
  var popAnchor = null; // 当前锚定的 pill 名，null = 未打开
  var POP_MARGIN = 8; // 视口内边距

  function resetPopAnchor() {
    if (!ui || !ui.pop) return;
    ui.pop.style.transform = '';
    ui.pop.removeAttribute('data-zsb-anchor');
  }

  // 弹层中心对齐被点 pill 中心，越界夹进视口。
  // 保留 CSS 的 left:50% 作为基准位置（弹层的 shrink-to-fit 可用宽度依赖它，改动会
  // 波及弹层宽度），只把 transform 从 -50% 换成目标位移：最终左沿 = 基准位置 + 位移
  // = pill 中心 − 弹层半宽。位移全程在布局坐标系（offsetLeft/offsetWidth，不受宿主
  // transform/zoom 影响），只在夹取时读一次 bar 的视口矩形。
  function placePop() {
    if (!ui || !ui.pop || !popMode || !popAnchor) return;
    // 单测 DOM 桩无几何 API：不定位也不判隐藏，保持弹层可见（否则 offsetWidth 缺失
    // 会被误当成「pill 已隐藏」而关掉弹层）。
    if (typeof ui.bar.getBoundingClientRect !== 'function') return;
    var pill = ui.pills[popAnchor];
    if (!pill || !pill.offsetWidth) {
      closePop(); // 降级阶梯把锚点 pill 隐掉了：弹层留在无主位置没有意义
      return;
    }
    var popW = ui.pop.offsetWidth;
    var barW = ui.bar.offsetWidth;
    var barRect = ui.bar.getBoundingClientRect();
    if (!popW || !barW || !barRect.width) return;
    var scale = barRect.width / barW;
    if (!(scale > 0) || !isFinite(scale)) return;
    var baseX = ui.pop.offsetLeft; // CSS left:50% 的基准位置
    var desired = pill.offsetLeft + pill.offsetWidth / 2 - popW / 2 - baseX;
    var viewportW = D.documentElement.clientWidth || W.innerWidth || 0;
    if (viewportW) {
      var min = (POP_MARGIN - barRect.left) / scale - baseX;
      var max = (viewportW - POP_MARGIN - barRect.left) / scale - popW - baseX;
      // 视口窄到装不下弹层最小宽度时 min > max：取 min，允许右侧溢出。
      desired = Math.max(min, Math.min(desired, max));
    }
    ui.pop.setAttribute('data-zsb-anchor', popAnchor);
    // 同值跳写：render 每秒都会调到这里，取整后位置通常不变。
    // transform 不参与 offsetLeft/offsetWidth 的测量，跳写不会形成反馈环。
    var next = 'translateX(' + Math.round(desired) + 'px)';
    if (ui.pop.style.transform !== next) ui.pop.style.transform = next;
  }

  function closePop() {
    if (!ui) return;
    ui.pop.hidden = true;
    popMode = null;
    popAnchor = null;
    resetPopAnchor();
  }

  function openPop(mode) {
    if (!ui) return;
    popMode = mode;
    popAnchor = POP_PILL[mode] || null;
    ui.pop.innerHTML = '';
    if (mode === 'activity') buildActivityDetail(ui.pop);
    else if (mode === 'usage') buildUsageDetail(ui.pop);
    else if (mode === 'subagent') buildSubagentPanel(ui.pop);
    else if (mode === 'context') {
      state.breakdown = readContextBreakdown(); // 仅打开时读一次，不进 1s 渲染循环
      buildContextDetail(ui.pop);
    } else if (mode === 'menu') buildMenu(ui.pop);
    else {
      closePop();
      return;
    }
    ui.pop.hidden = false;
    placePop(); // 解除隐藏后才有弹层像素宽
    layoutTrend(); // activity 弹层解除隐藏后才有容器像素宽，此时补画趋势图
  }

  function togglePop(mode) {
    if (popMode === mode) closePop();
    else openPop(mode);
  }

  // 活弹层：数据到达时重建，冻结在打开那一刻就等于读数不动。
  // subagent 面板每秒都在变；activity 弹层的耗时、TPS 与趋势曲线同属会话聚合，
  // 只更新其中一行会让新 TPS 与旧曲线并排出现。重建保留 subView（列表/详情位置），
  // 所以详情页会随数据刷新而不是被踢回列表。其余弹层仍是打开时快照。
  function refreshLivePop() {
    if (!ui) return;
    if (popMode === 'subagent') openPop('subagent');
    else if (popMode === 'activity') openPop('activity');
  }

  function sectionTitle(pop, text) {
    var t = el('div', 'zsb-pop-title', text);
    pop.appendChild(t);
  }

  function row(k, v) {
    var r = el('div', 'zsb-row');
    r.appendChild(el('span', 'k', k));
    var vv = el('span', 'v');
    vv.textContent = v;
    r.appendChild(vv);
    return r;
  }

  // 上下文详情（形态对齐 deepseek ContextMeter）：头部一行读数 + 分段占用条 + 来源图例。
  // 头部数字取自宿主隐藏锚点（提供方精确水位）；分段与图例来自宿主 breakdown，
  // 读不到时退化为单色进度条且整块图例不渲染（绝不用猜测值凑三行）。
  function buildContextDetail(pop) {
    var c = state.context;
    if (!c) {
      sectionTitle(pop, I18N.contextTitle);
      pop.appendChild(el('div', 'k', I18N.noData));
      return;
    }
    var pct = Math.min(1, Math.max(0, c.used / c.size));
    var shares = contextShares(c.used);

    var head = el('div', 'zsb-ctx-head');
    head.appendChild(el('span', 'zsb-ctx-headline', I18N.ctxHeadline));
    head.appendChild(el('span', 'zsb-ctx-percent', fmtPct(pct)));
    head.appendChild(el('span', 'zsb-ctx-figures', fmtTok(c.used) + ' / ' + fmtTok(c.size)));
    pop.appendChild(head);

    var bar = el('div', 'zsb-ctxbar');
    if (shares) {
      // 分段长度 = 总水位 × 该来源份额：条的总长仍是精确值，分项只切分它。
      shares.forEach(function (s) {
        var seg = el('i', 'zsb-ctxseg');
        seg.style.width = (pct * s.share * 100).toFixed(2) + '%';
        seg.style.background = s.color;
        bar.appendChild(seg);
      });
    } else {
      var fill = el('i', 'zsb-ctxbar-fill');
      fill.style.width = (pct * 100).toFixed(1) + '%';
      var ramp = rampApi();
      fill.style.background = (ramp && ramp.contextColor(pct)) || '';
      bar.appendChild(fill);
    }
    pop.appendChild(bar);

    if (shares) {
      var list = el('div', 'zsb-ctxlist');
      shares.forEach(function (s) {
        var r = el('div', 'zsb-ctxrow');
        var sw = el('i', 'zsb-ctxsw');
        sw.style.background = s.color;
        r.appendChild(sw);
        r.appendChild(el('span', 'k', s.label));
        r.appendChild(el('span', 'v', '~' + fmtTok(s.tokens)));
        list.appendChild(r);
      });
      pop.appendChild(list);
    }
  }

  // 来源分桶：宿主七个 source 归三桶。未知 source 不计入——枚举扩展时比例在已知来源
  // 内归一，不猜归属（宁可比例偏差，不可错标来源）。
  // 分项 token 由「已知总量 × 桶内份额」分配，不是 chars 独立折算：宿主 breakdown 只给
  // chars（surface 组成的估算），与水位数 used（提供方精确值）不同源，独立折算会让三行
  // 之和与头部对不上。按份额分配则三行恒等于头部，也与分段条的几何一一对应。
  function contextShares(usedTokens) {
    var list = state.breakdown;
    if (!list || !list.length) return null;
    var totals = {};
    var sum = 0;
    for (var i = 0; i < list.length; i++) {
      var b = CTX_BUCKET_OF[list[i].source];
      if (!b) continue;
      var chars = list[i].chars;
      if (typeof chars !== 'number' || !isFinite(chars) || chars <= 0) continue;
      totals[b.key] = (totals[b.key] || 0) + chars;
      sum += chars;
    }
    if (sum <= 0) return null;
    var out = [];
    for (var j = 0; j < CTX_BUCKETS.length; j++) {
      var bucket = CTX_BUCKETS[j];
      var n = totals[bucket.key] || 0;
      if (n <= 0) continue;
      var share = n / sum;
      out.push({
        key: bucket.key,
        label: I18N[bucket.label],
        color: bucket.color,
        share: share,
        tokens: Math.round(usedTokens * share),
      });
    }
    return out.length ? out : null;
  }

  // Activity 详情：模型用时 / 工具用时 / TTFT / 输出速度（TPS）/ 最近速度趋势。
  // 行序对齐 deepseek 弹层；TPS 与底部状态条速度数字同源（currentSpeed）同色阶（speedColor）。
  function buildActivityDetail(pop) {
    var s = state.session || {};
    sectionTitle(pop, I18N.activityTitle);
    var timing = s.timing || {};
    pop.appendChild(row(I18N.modelTime, fmtDur(timing.modelTimeMs)));
    pop.appendChild(row(I18N.toolTime, fmtDur(timing.toolTimeMs)));
    pop.appendChild(row(I18N.ttft, fmtDur(timing.ttftMs)));
    var sp = currentSpeed();
    var rTps = el('div', 'zsb-row');
    rTps.appendChild(el('span', 'k', I18N.tps));
    var tpsVal = el('span', 'v zsb-activity-speed', speedText(sp && sp.v));
    if (sp) {
      var ramp = rampApi();
      tpsVal.style.color = (ramp && ramp.speedColor(sp.v)) || ''; // 与底部速度数字同色阶
      if (sp.est) tpsVal.className += ' zsb-est'; // 估算态呼吸，与底部数字一致
    }
    rTps.appendChild(tpsVal);
    pop.appendChild(rTps);
    // 会话均速单独一行：TPS 行是最近一段，这一行才是整场会话的加权均值。
    var rAvg = el('div', 'zsb-row');
    rAvg.appendChild(el('span', 'k', I18N.avgTps));
    rAvg.appendChild(el('span', 'v zsb-activity-avg', speedText(sessionAvgSpeed())));
    pop.appendChild(rAvg);
    var trendSec = el('div', 'zsb-sec');
    trendSec.appendChild(el('div', 'zsb-pop-title', I18N.trend));
    var trend = Array.isArray(s.speedTrend) ? s.speedTrend : [];
    if (!trend.length) {
      trendSec.appendChild(el('div', 'k', I18N.noData));
    } else {
      // SVG 需容器像素宽定点，构建时弹层仍 hidden；先留空盒，openPop 解除隐藏后 layoutTrend 补画
      trendSec.appendChild(el('div', 'zsb-trend'));
      pendingTrend = trend;
    }
    pop.appendChild(trendSec);
  }

  // 趋势图补画：弹层解除隐藏后读一次 clientWidth（强制回流，宽值可靠）再按真实宽定点。
  function layoutTrend() {
    if (popMode !== 'activity' || !pendingTrend || !ui) return;
    var box = ui.pop.querySelector('.zsb-trend');
    if (!box) return;
    var trend = pendingTrend;
    pendingTrend = null;
    box.innerHTML = buildTrendSvg(trend, box.clientWidth || 280);
  }

  // 速度趋势曲线图（SVG 自绘，零依赖）：
  // - 纵轴按本轮样本动态归一（非固定色阶域），保证小速度样本也有可见波动；
  // - 顶/中虚线网格带峰值与半值标注，底部实线基线；
  // - 描边沿 x 用各采样点 speedColor 取色的 linearGradient，数据点圆点同色，
  //   颜色语义与底部状态条速度数字一致；
  // - 右上角标注当前速度（末点值，同色），左上角标注峰值；
  // - ramp 缺失 → 全图退 currentColor 中性灰（与数字降级口径一致）。
  // 坐标按构建时容器像素宽定点：弹层打开期间宽度稳定，重开弹层即重算。
  var TREND_H = 64; // 与 .zsb-trend 高度一致

  /**
   * 单调三次贝塞尔路径（Fritsch–Carlson 切线钳制）。
   * 逐点折线在 60px 高度里读起来是锯齿；直接套 Catmull-Rom 又会在峰谷处过冲，
   * 越过峰值网格线甚至画出负速度。切线按相邻斜率的加权调和均值取，段间保持单调，
   * 曲线只在相邻样本之间弯，不会凭空造出数据里没有的峰。
   */
  function smoothPath(px, py) {
    var n = px.length;
    var d = 'M' + px[0].toFixed(1) + ',' + py[0].toFixed(1);
    if (n === 2) return d + ' L' + px[1].toFixed(1) + ',' + py[1].toFixed(1);
    var dx = [];
    var dy = [];
    var slope = [];
    for (var i = 0; i < n - 1; i++) {
      dx[i] = px[i + 1] - px[i];
      dy[i] = py[i + 1] - py[i];
      slope[i] = dx[i] === 0 ? 0 : dy[i] / dx[i];
    }
    var t = [];
    t[0] = slope[0];
    t[n - 1] = slope[n - 2];
    for (var j = 1; j < n - 1; j++) {
      if (slope[j - 1] * slope[j] <= 0) {
        t[j] = 0; // 极值点切线取平，峰谷处不过冲
      } else {
        var w1 = 2 * dx[j] + dx[j - 1];
        var w2 = dx[j] + 2 * dx[j - 1];
        t[j] = (w1 + w2) / (w1 / slope[j - 1] + w2 / slope[j]);
      }
    }
    for (var k = 0; k < n - 1; k++) {
      var h = dx[k];
      d +=
        ' C' + (px[k] + h / 3).toFixed(1) + ',' + (py[k] + (t[k] * h) / 3).toFixed(1) +
        ' ' + (px[k + 1] - h / 3).toFixed(1) + ',' + (py[k + 1] - (t[k + 1] * h) / 3).toFixed(1) +
        ' ' + px[k + 1].toFixed(1) + ',' + py[k + 1].toFixed(1);
    }
    return d;
  }

  function buildTrendSvg(trend, w) {
    var padT = 14;
    var padB = 6;
    var plotH = TREND_H - padT - padB;
    var vals = trend.map(function (p) {
      return typeof p.tokPerSec === 'number' && isFinite(p.tokPerSec) ? Math.max(0, p.tokPerSec) : 0;
    });
    var n = vals.length;
    var vpeak = Math.max.apply(null, vals);
    var vmax = vpeak > 0 ? vpeak : 1; // 全零样本也画基线，避免除零
    var plotW = Math.max(1, w - 2);
    function x(i) {
      return n > 1 ? 1 + (i / (n - 1)) * plotW : w / 2;
    }
    function y(v) {
      return padT + (1 - v / vmax) * plotH;
    }
    function col(v) {
      var ramp = rampApi();
      return ramp ? ramp.speedColor(v) : 'currentColor';
    }

    var parts = [];
    parts.push('<svg width="' + w + '" height="' + TREND_H + '" viewBox="0 0 ' + w + ' ' + TREND_H + '" aria-hidden="true">');
    if (n > 1) {
      var stops = '';
      for (var i = 0; i < n; i++) {
        stops += '<stop offset="' + (i / (n - 1)).toFixed(4) + '" stop-color="' + col(vals[i]) + '"/>';
      }
      parts.push('<defs><linearGradient id="zsb-trend-grad" x1="0" y1="0" x2="1" y2="0">' + stops + '</linearGradient></defs>');
    }
    var yTop = y(vpeak > 0 ? vpeak : 0); // 全零时顶网格线落基线，与曲线重合
    var yMid = y(vmax / 2);
    var yBase = y(0);
    parts.push('<line class="zsb-tgrid dash" x1="0" y1="' + yTop.toFixed(1) + '" x2="' + w + '" y2="' + yTop.toFixed(1) + '"/>');
    parts.push('<line class="zsb-tgrid dash" x1="0" y1="' + yMid.toFixed(1) + '" x2="' + w + '" y2="' + yMid.toFixed(1) + '"/>');
    parts.push('<line class="zsb-tgrid base" x1="0" y1="' + yBase.toFixed(1) + '" x2="' + w + '" y2="' + yBase.toFixed(1) + '"/>');
    parts.push('<text class="zsb-tick" x="0" y="' + (yTop - 3).toFixed(1) + '">' + fmtTok(vpeak) + '</text>');
    parts.push('<text class="zsb-tick" x="0" y="' + (yMid - 3).toFixed(1) + '">' + fmtTok(vmax / 2) + '</text>');
    if (n > 1) {
      var px = [];
      var py = [];
      for (var j = 0; j < n; j++) {
        px.push(x(j));
        py.push(y(vals[j]));
      }
      var curve = smoothPath(px, py);
      parts.push('<path d="' + curve + ' L' + px[n - 1].toFixed(1) + ',' + yBase.toFixed(1) +
        ' L' + px[0].toFixed(1) + ',' + yBase.toFixed(1) + ' Z" fill="url(#zsb-trend-grad)" opacity="0.14"/>');
      parts.push('<path d="' + curve + '" fill="none" stroke="url(#zsb-trend-grad)" stroke-width="1.5" stroke-linecap="round"/>');
    }
    for (var k = 0; k < n; k++) {
      parts.push('<circle cx="' + x(k).toFixed(1) + '" cy="' + y(vals[k]).toFixed(1) + '" r="' + (k === n - 1 ? 2.5 : 2) +
        '" fill="' + col(vals[k]) + '"><title>' + Math.round(vals[k]) + ' tok/s</title></circle>');
    }
    var last = vals[n - 1];
    parts.push('<text class="zsb-tnow" x="' + w + '" y="10" text-anchor="end" fill="' + col(last) + '">' +
      Math.round(last) + ' tok/s</text>');
    parts.push('</svg>');
    return parts.join('');
  }

  // Usage 详情：输入/输出/缓存读/缓存写 + 缓存占比 + 今日用量 + 工具调用明细。无任何费用字样。
  function buildUsageDetail(pop) {
    var s = state.session || {};
    var t = s.tokens || {};
    sectionTitle(pop, I18N.usageTitle);
    pop.appendChild(row(I18N.inputTok, fmtTok(t.input)));
    pop.appendChild(row(I18N.outputTok, fmtTok(t.output)));
    pop.appendChild(row(I18N.cacheRead, fmtTok(t.cacheRead)));
    pop.appendChild(row(I18N.cacheWrite, fmtTok(t.cacheWrite)));
    pop.appendChild(row(I18N.cacheShare, fmtPct(s.cacheHitRate)));

    var todaySec = buildTodaySection();
    if (todaySec) pop.appendChild(todaySec);

    var tools = s.tools || {};
    var toolSec = el('div', 'zsb-sec');
    toolSec.appendChild(el('div', 'zsb-pop-title', I18N.toolsTitle));
    var toolList = Array.isArray(tools.list) ? tools.list : [];
    if (!toolList.length) {
      toolSec.appendChild(el('div', 'k', I18N.noData));
    } else {
      toolList.forEach(function (item) {
        var name = item.name || '--';
        var r = el('div', 'zsb-row');
        var k = el('span', 'zsb-tool-k', name);
        k.title = name;
        r.appendChild(k);
        r.appendChild(el('span', 'v', (item.count || 0) + I18N.toolCallsUnit + ' · ' + fmtMsNum(item.durationMs)));
        toolSec.appendChild(r);
      });
    }
    pop.appendChild(toolSec);
  }

  // 今日用量（全库今日 completed 行，来自内核帧的 today 块）：token 总量与平均缓存率。
  // 内核帧缺席（如直接推送 aggregate 的兼容路径）时整组不渲染——宁可少显示，不拿零值冒充。
  function buildTodaySection() {
    var d = state.today;
    if (!d || typeof d !== 'object') return null;
    var input = finNum(d.input);
    var output = finNum(d.output);
    var cacheRead = finNum(d.cache_read);
    // 总量优先取库侧的 computed_total_tokens（与 input+output 同值，实库校验 0 条不符）；
    // 该列缺失时用两项相加兜底，不因此整组降级。
    var total = finNum(d.total);
    if (total == null && input != null && output != null) total = input + output;
    var sec = el('div', 'zsb-sec');
    sec.appendChild(el('div', 'zsb-pop-title', I18N.todayTitle));
    sec.appendChild(row(I18N.todayTokens, total != null ? fmtTok(total) : '--'));
    sec.appendChild(row(I18N.todayCacheRate,
      input != null && cacheRead != null && input > 0 ? fmtPct(cacheRead / input) : '--'));
    return sec;
  }

  // ================= 子代理面板（R2/R3/R4） =================

  // 两种视图共用一次 openPop 的容器：subView.mode 决定画列表还是详情。
  // 详情目标按 key 现查最新数据，不缓存条目对象——子代理在详情页打开期间继续跑，
  // 缓存会让读数冻结在打开那一刻。
  var subView = { mode: 'list', key: null };

  function subItems() {
    var s = state.session || {};
    var sub = s.subagent || {};
    return Array.isArray(sub.list) ? sub.list : [];
  }

  function buildSubagentPanel(pop) {
    if (subView.mode === 'detail') {
      var target = null;
      var list = subItems();
      for (var i = 0; i < list.length; i++) {
        if (list[i].key === subView.key) { target = list[i]; break; }
      }
      if (target) {
        buildSubagentDetail(pop, target);
        return;
      }
      subView.mode = 'list'; // 目标已消失（列表被刷新掉）：退回列表，不留空详情
      subView.key = null;
    }
    var items = subItems();
    var running = items.filter(function (it) { return it.status === 'running'; });
    var done = items.filter(function (it) { return it.status !== 'running'; });
    sectionTitle(pop, I18N.subagents);
    if (!running.length && !done.length) {
      pop.appendChild(el('div', 'k', I18N.noData));
      return;
    }
    appendSubGroup(pop, I18N.subRunning, running);
    appendSubGroup(pop, I18N.subDone, done);
  }

  // 空组不渲染标题：没有运行中条目时不留一个空壳分组（AC9）
  function appendSubGroup(pop, title, items) {
    if (!items.length) return;
    var sec = el('div', 'zsb-subgroup');
    sec.appendChild(el('div', 'zsb-pop-title', title + ' · ' + items.length));
    items.forEach(function (it) {
      var btn = el('button', 'zsb-subrow');
      btn.type = 'button';
      btn.dataset.subkey = it.key;
      var dot = el('i', 'zsb-subdot');
      // 运行中行用绿色（静止；呼吸只留在状态条的绿点上，避免面板内多点同闪）
      if (it.status === 'running') dot.className = 'zsb-subdot zsb-live';
      btn.appendChild(dot);
      // 无类型（历史 Agent 回执缺 agentId、标题前缀也对不上）时用子会话尾号兜底：
      // 任务名无从得知，但至少让几条条目彼此可区分，不显示成一串同名占位。
      var nmText = it.type || shortId(it.childSessionId) || I18N.subUnnamed;
      var nm = el('span', 'nm', nmText);
      nm.title = it.type || '';
      btn.appendChild(nm);
      var tk = el('span', 'tk', it.task || '');
      if (it.task) tk.title = it.task;
      btn.appendChild(tk);
      btn.appendChild(el('span', 'go', '›'));
      sec.appendChild(btn);
    });
    pop.appendChild(sec);
  }

  function buildSubagentDetail(pop, it) {
    var back = el('button', 'zsb-back');
    back.type = 'button';
    back.dataset.act = 'sub-back';
    back.appendChild(el('span', null, '‹ ' + I18N.subBack));
    pop.appendChild(back);
    sectionTitle(pop, it.type || I18N.subUnnamed);
    pop.appendChild(row(I18N.subStatus, subStatusText(it.status)));
    if (it.task) pop.appendChild(row(I18N.subTask, it.task));
    pop.appendChild(row(I18N.subStarted, fmtClock(it.startedAt)));
    pop.appendChild(row(I18N.subDuration, fmtDur(it.durationMs)));
    // 运行中：token 与请求数来自「已跑完的段」（宿主运行期不写 running 行），有就读出来，
    // 读不到显占位。速度优先用近期段实时值，缺了再退回已完成段均值。
    if (it.status === 'running') {
      pop.appendChild(row(I18N.subRequests, it.requests ? String(it.requests) : '--'));
      pop.appendChild(row(I18N.subInput, it.inputTokens ? fmtTok(it.inputTokens) : '--'));
      pop.appendChild(row(I18N.subOutput, it.outputTokens ? fmtTok(it.outputTokens) : '--'));
      pop.appendChild(row(I18N.subTps, it.tpsLive != null ? Math.round(it.tpsLive) + ' tok/s' : '--'));
      return;
    }
    pop.appendChild(row(I18N.subRequests, String(it.requests || 0)));
    pop.appendChild(row(I18N.subInput, fmtTok(it.inputTokens)));
    pop.appendChild(row(I18N.subOutput, fmtTok(it.outputTokens)));
    pop.appendChild(row(I18N.subCache, fmtTok(it.cacheReadTokens) + ' / ' + fmtTok(it.cacheWriteTokens)));
    pop.appendChild(row(I18N.subTps, it.tpsAvg != null ? Math.round(it.tpsAvg) + ' tok/s' : '--'));
  }

  function subStatusText(st) {
    if (st === 'running') return I18N.subStRunning;
    if (st === 'error') return I18N.subStError;
    if (st === 'cancelled') return I18N.subStCancelled;
    return I18N.subStDone;
  }

  // 子会话 id 尾段（后 6 位）：sess_subagent_agent_<uuid> 的 uuid 尾部足够区分同会话内的条目
  function shortId(id) {
    if (typeof id !== 'string' || !id) return '';
    var tail = id.slice(-6);
    return tail.length === 6 ? '#' + tail : '';
  }

  // 起止时间只到分钟：详情页关心"什么时候跑的"，秒级精度对子代理没有意义
  function fmtClock(ms) {
    if (typeof ms !== 'number' || !isFinite(ms) || ms <= 0) return '--';
    var d = new Date(ms);
    var pad = function (n) { return (n < 10 ? '0' : '') + n; };
    return pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
  }

  // ================= 齿轮短菜单（R7，全部短句） =================

  // 勾选图标：常勾态用实心方框 + 反白对勾（视觉重量与文字相当），未勾态只留描边方框。
  // 两态都绘制，右侧因此有一列稳定宽度的对齐刻度，不会像"有勾才出字符"那样左右跳。
  var TICK_CHECKED =
    '<svg viewBox="0 0 14 14" aria-hidden="true">' +
    '<rect x="1.5" y="1.5" width="11" height="11" rx="2.5" fill="currentColor"/>' +
    '<path d="M4.4 7.1 6.2 8.9 9.6 5.3" fill="none" stroke="var(--zsb-pop-bg,var(--zsb-pop-bg-fallback,#fff))" ' +
    'stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  var TICK_UNCHECKED =
    '<svg viewBox="0 0 14 14" aria-hidden="true">' +
    '<rect x="1.5" y="1.5" width="11" height="11" rx="2.5" fill="none" stroke="currentColor" ' +
    'stroke-width="1.4" opacity="0.55"/></svg>';

  function tickIcon(on) {
    var t = el('span', 'tick' + (on ? ' on' : ''));
    t.innerHTML = on ? TICK_CHECKED : TICK_UNCHECKED;
    return t;
  }

  function buildMenu(pop) {
    var menu = el('div', 'zsb-menu');
    menu.appendChild(el('div', 'zsb-menu-title', I18N.menuShow));
    TOGGLE_PILLS.forEach(function (name) {
      var mi = el('button', 'zsb-mi');
      mi.type = 'button';
      mi.dataset.act = 'toggle';
      mi.dataset.pill = name;
      mi.appendChild(el('span', null, I18N[PILL_LABEL[name]]));
      mi.appendChild(tickIcon(state.visible[name]));
      menu.appendChild(mi);
    });
    menu.appendChild(el('hr', 'zsb-hr'));
    [
      ['refresh', I18N.menuRefresh],
      ['reset', I18N.menuReset],
      ['update', I18N.menuUpdate],
    ].forEach(function (pair) {
      var mi = el('button', 'zsb-mi');
      mi.type = 'button';
      mi.dataset.act = pair[0];
      mi.appendChild(el('span', null, pair[1]));
      menu.appendChild(mi);
    });
    var un = el('button', 'zsb-mi danger');
    un.type = 'button';
    un.dataset.act = 'uninstall';
    un.appendChild(el('span', null, I18N.menuUninstall));
    menu.appendChild(un);
    menu.appendChild(el('hr', 'zsb-hr'));
    var ver = el('div', 'zsb-menu-ver');
    ver.appendChild(el('span', null, I18N.menuVersion));
    ver.appendChild(el('span', null, 'v' + VERSION));
    menu.appendChild(ver);
    pop.appendChild(menu);
  }

  function emit(name, detail) {
    // 统一在 window 派发（与 turn-stats.js 的派发面一致，内核监听 window，见 CONTRACT.md）
    try {
      W.dispatchEvent(new CustomEvent(name, { detail: detail || {} }));
    } catch (e) {
      /* 派发失败静默 */
    }
  }

  function onMenuAction(act, pill) {
    if (act === 'sub-back') {
      subView.mode = 'list';
      subView.key = null;
      openPop('subagent'); // 重建列表；数据取最新，不恢复打开前的缓存
      return;
    }
    if (act === 'toggle') {
      state.visible[pill] = !state.visible[pill];
      saveVisible();
      renderVisibility();
      openPop('menu'); // 重建勾选态
    } else if (act === 'refresh') {
      emit(EV.REFRESH, { paneId: state.paneId });
      render(); // 即时反馈：数据由内核重查后经 session 事件到达（CONTRACT.md §7.6）
      closePop();
    } else if (act === 'reset') {
      emit(EV.RESET, { paneId: state.paneId });
      state.session = null;
      render();
      closePop();
    } else if (act === 'update') {
      emit(EV.CHECK_UPDATE, { paneId: state.paneId, from: 'gear-menu' });
      closePop();
    } else if (act === 'uninstall') {
      emit(EV.UNINSTALL, { paneId: state.paneId, from: 'gear-menu' });
      closePop();
    }
  }

  // ================= 渲染 =================

  // 显示 = 用户开关 AND 该 pill 有理由显示。两类"无理由"整只不占位：
  // - 上下文 pill：宿主锚点缺席或占用为 0（R4/R10）
  // - 子代理 pill：本会话还没出现过任何子代理（subSeen 为会话内粘滞标志，
  //   出现过一次后不再回退，避免子代理连续派发时 pill 闪进闪出）
  // 齿轮不经此函数：它常驻，只受降级阶梯影响（任何档位都不隐）。
  function renderVisibility() {
    if (!ui) return;
    TOGGLE_PILLS.forEach(function (n) {
      var hasReason = n !== 'context' || !!state.context;
      if (n === 'subagent') hasReason = state.subSeen;
      var on = state.visible[n] && hasReason;
      ui.pills[n].style.display = on ? '' : 'none';
    });
  }

  // 自适应降级：容器收窄时按档位隐去次要内容（CSS 见 .zsb-bar[data-fit~="n"]），
  // 保证状态条永远单行、不折行、不横向溢出。
  // 溢出判定不用 bar.scrollWidth：弹层 .zsb-pop 是 bar 的绝对定位子节点，
  // 窄容器下它会外溢，把 scrollWidth 撑大，误判为"读数放不下"。
  // 改为量首个可见 pill 左缘到末个可见 pill 右缘的跨度——恰等于 pill 总宽 + 实际 gap。
  var FIT_MAX = 7;
  var fitLevel = 0;
  var fitAvail = -1; // 上次自适应时的可用宽度；-1 = 尚未测过
  var fitSpan = -1; // 上次收敛后的内容跨度（稳态判据）

  function applyFit(level) {
    if (!ui || !ui.bar || level === fitLevel) return;
    fitLevel = level;
    if (level > 0) {
      var tiers = [];
      for (var i = 1; i <= level; i++) tiers.push(i);
      ui.bar.setAttribute('data-fit', tiers.join(' '));
    } else {
      ui.bar.removeAttribute('data-fit');
    }
  }

  function pillsSpan() {
    var bar = ui.bar;
    var first = null;
    var last = null;
    for (var i = 0; i < bar.children.length; i++) {
      var n = bar.children[i];
      if (!n.dataset || !n.dataset.zsbPill) continue; // 跳过弹层
      if (!(n.offsetWidth > 0)) continue; // 已被档位或用户开关隐去
      if (!first) first = n;
      last = n;
    }
    if (!first) return 0;
    return last.offsetLeft + last.offsetWidth - first.offsetLeft;
  }

  // 每轮 render 与尺寸变化时调。稳态（宽度与内容跨度都没变）直接返回，零属性写入、零抖动；
  // 变窄立刻升到刚好放得下；变宽或内容变短（重置统计、子代理收工）才重新收敛。
  function fitBar() {
    if (!ui || !ui.bar) return;
    var avail = ui.bar.clientWidth;
    if (!avail) return; // 未挂载或宿主隐藏：测不出宽度，保持现状
    if (avail === fitAvail && pillsSpan() === fitSpan) return;
    if (avail !== fitAvail) {
      fitAvail = avail;
      applyFit(0); // 宽度变了：从头重算，不沿用旧档位
    }
    // 升档：溢出就一路升到刚好放下（单调收敛，最多 FIT_MAX 次布局读）；+1 容忍亚像素取整
    while (fitLevel < FIT_MAX && pillsSpan() > avail + 1) applyFit(fitLevel + 1);
    // 降档回补：只探一档，探完仍溢出就立刻回滚（原档必不溢出，故稳定不抖）
    if (fitLevel > 0) {
      applyFit(fitLevel - 1);
      if (pillsSpan() > avail + 1) applyFit(fitLevel + 1);
    }
    fitSpan = pillsSpan(); // 记录收敛后的跨度，作为下一轮的稳态判据
  }

  function hasFlowContentAfter(node) {
    for (var next = node.nextSibling; next; next = next.nextSibling) {
      if (next.nodeType === 3 && /\S/.test(next.textContent || '')) return true;
      if (next.nodeType !== 1) continue;
      var cs = W.getComputedStyle(next);
      if (cs.display === 'none' || cs.position === 'absolute' || cs.position === 'fixed') continue;
      var box = next.getBoundingClientRect();
      if (box.width > 0 && box.height > 0) return true;
    }
    return false;
  }

  // 最近的可裁剪祖先：状态条超出它的下沿即被裁掉，超出部分不可见也不可回收。
  function clippingAncestor(node, pane) {
    for (var n = node.parentElement; n && n !== pane; n = n.parentElement) {
      var ov = W.getComputedStyle(n).overflowY;
      if (ov && ov !== 'visible') return n;
    }
    return pane;
  }

  // 锚点所属的会话面板；找不到返回 null（调用方按结构认不出处理）。
  function paneOf(anchor) {
    try {
      return anchor && anchor.closest ? anchor.closest(SESSION_SELECTOR) : null;
    } catch (e) {
      return null;
    }
  }

  // 宿主 dock 层的定位形态，决定状态条能否挂到滚动容器外：
  // - sticky：正常会话，dock 随滚动视口贴底，条可外挂到滚动容器之父节点（outer）。
  // - absolute：侧栏浮窗形态，输入区绝对定位在时间线底部、不被滚动容器裁剪，
  //   条必须留在 dock 内（inner），否则浮窗布局被顶坏。fixed 同理按 absolute 处理。
  // - unknown：结构认不出，调用方按 inner 处理并继续轮询。
  //
  // 宿主 3.18.0 源码里两种形态的唯一差异就是 dock 的定位（ConversationTimeline.tsx：
  // sticky bottom-0 与 absolute inset-x-0 bottom-0），滚动容器在浮窗下同样可滚——
  // 所以「能不能滚」不能作为外挂判据（见 ADR 0002）。
  //
  // 识别顺序：属性层自身是 sticky/absolute 时以它为准；属性层是 static/relative 时
  // 它只是外壳（属性挂在包裹层、sticky 在内层时），继续向上找最近的
  // sticky / absolute 祖先，而不是直接判 unknown——旧实现在这里返回 unknown，
  // 条永久停在 inner，滚动容器外的留白整段留在条下方。absolute 必须认——浮窗形态的
  // dock 就是 absolute，不认它的话 sticky → absolute 切换会卡在 outer（条被拖进
  // 绝对定位盒里，浮窗布局顶坏）。只读。
  function dockPosition(anchor, pane) {
    if (!anchor || !pane || typeof W.getComputedStyle !== 'function') return 'unknown';
    if (!pane.contains(anchor)) return 'unknown';
    try {
      var dock = anchor.closest('[data-v4-composer-dock]');
      if (dock) {
        var pos = W.getComputedStyle(dock).position;
        if (pos === 'sticky') return 'sticky';
        if (pos === 'absolute' || pos === 'fixed') return 'absolute';
        // static/relative：属性层只是外壳，落到下面的祖先搜索继续找真 dock。
      }
      for (var n = anchor.parentElement; n && n !== pane; n = n.parentElement) {
        var style = W.getComputedStyle(n);
        if (style.position === 'sticky') return 'sticky';
        if (style.position === 'absolute' || style.position === 'fixed') return 'absolute';
      }
      return 'unknown';
    } catch (e) {
      return 'unknown';
    }
  }

  // 挂载槽位：把条放在滚动容器【外】的那一层（timeline）。
  //
  // 宿主 3.19.1 的层级（app.asar 反查）：#content(pb-1) > pane > timeline(pb-4) >
  // scroll(overflow-y:auto) > … > dock(sticky bottom-0) > dock-content >
  // region[data-testid=v4-composer]。滚动容器是裁剪祖先，条若住在容器内，其可视下沿就是
  // 容器底，「贴底」与「完整可见」在该位置零和——这正是底部 24px 死区反复回归的根源。
  //
  // 判据是 dock 层为 sticky（见 dockPosition），不是「内容可滚」：冷启动与短会话的
  // 滚动容器不可滚，按可滚判据会永久停在回退挂载（issue #16）。
  //
  // 滚动容器按 overflow-y:auto|scroll 直接找，跳过中间的 overflow:hidden 圆角壳：
  // 壳只裁 dock 本身，条挂到滚动容器之外不受它影响。旧实现先取最近裁剪祖先再要求
  // 它是滚动容器，壳在中间时直接判不出槽位，条永久停在 inner。
  //
  // 结构不认识时返回 null，调用方回退到「region 之后」的旧挂载：宁可有死区，不丢条。
  function resolveSlot(anchor) {
    // 单测的 DOM 桩没有 getComputedStyle：视作结构不认识，走回退挂载。
    if (typeof W.getComputedStyle !== 'function') return null;
    var pane = paneOf(anchor);
    if (!pane) return null;
    if (dockPosition(anchor, pane) !== 'sticky') return null;
    var clip = null;
    for (var n = anchor.parentElement; n && n !== pane; n = n.parentElement) {
      var ovY = W.getComputedStyle(n).overflowY;
      if (ovY === 'auto' || ovY === 'scroll') { clip = n; break; }
    }
    if (!clip) return null;
    var host = clip.parentElement;
    // 宿主槽位不能脱离本会话面板：否则条会挂到别的窗格/页面层级上。
    // host === pane 允许：滚动容器直接挂在面板下时条落在面板末尾，间距仍由实测收敛。
    if (!host || !pane.contains(host)) return null;
    return { host: host, clip: clip, pane: pane };
  }

  // 把条放进槽位并收敛上下间距。宿主留白随断点/迟到布局变化时由 render 与
  // watchResize 反复收敛（见 convergeSlotMargin），不是挂载时算一次就定死。
  function placeInSlot(bar, slot, anchor) {
    slot.host.appendChild(bar); // scroll 之后即 timeline 最后一个子节点
    bar.setAttribute('data-zsb-slot', 'outer');
    applySlotMargin(bar, slot, anchor);
  }

  // 输入框的视觉下沿：锚点 padding-box 底。锚点自身的 padding-bottom / border 是
  // 宿主留白的一部分，不该算进「条到输入框」的间距里——否则 region 带 pb 时
  // 实测间距达标、视觉间距却整段偏大。
  function composerVisualBottom(anchor, scale) {
    var rect = anchor.getBoundingClientRect();
    if (!(rect.height > 0)) return null;
    var cs = W.getComputedStyle(anchor);
    var inset = (parseFloat(cs.paddingBottom) || 0) + (parseFloat(cs.borderBottomWidth) || 0);
    return rect.bottom - inset * scale;
  }

  function paddingBoxBottom(node, scale) {
    var cs = W.getComputedStyle(node);
    // padding-box 底：边框不算可回收留白
    return node.getBoundingClientRect().bottom - (parseFloat(cs.borderBottomWidth) || 0) * scale;
  }

  function clampSlotMargin(value, min, max) {
    var clamped = Math.max(min, Math.min(max, value));
    var rounded = Math.round(clamped * 100) / 100;
    return Math.abs(rounded) < 0.5 ? 0 : rounded;
  }

  // 上下间距双向实测收敛：不假设宿主任何一层的留白。
  //
  // 此前只有下方收敛，上方靠 margin-top 写死 8px。dock / dock-content / scroll 任一层
  // 带 padding-bottom、或 region 带 margin-bottom 时，那段留白整段叠在条上方
  // （夹具实测 dock-content pb-4 即上 24 / 下 8），diag 能报出偏差却无人修正——
  // 这就是「状态条跟输入框之间高度偏大」在 outer 挂载下仍会发生的路径（Windows 报告）。
  // 下方则只在挂载与祖先 resize 时算一次，迟到布局（dock padding 后出现、字体/
  // 滚动条就位）改了留白而祖先尺寸不变时，旧 margin 一直留着。
  //
  // 收敛方式与回退路径同款（偏差 25）：先回到基准态（margin-top=目标、margin-bottom=0）
  // 再读自然几何，目标值由基准几何绝对算出，不拿上一轮的补偿当输入——每轮从同一
  // 自然几何收敛到同一目标，反馈环与两态交替从结构上不可能。先定 margin-top 再量
  // 下方，是为了让 margin-top 对下方位置的耦合（非 flex 宿主）也被第二步吸收。
  // 必须显式写 '0px' 而不是清空——清空会让 CSS 规则的 margin-bottom:4px 回弹，
  // 把测量结果带偏 4px。测不出时清掉内联值，退回 CSS 的 4px 余量。
  function applySlotMargin(bar, slot, anchor) {
    anchor = anchor || mountAnchor;
    bar.style.marginTop = BAR_GAP_ABOVE + 'px';
    bar.style.marginBottom = '0px';
    try {
      if (!anchor || !slot.pane || !slot.pane.contains(bar) || !slot.pane.contains(anchor)) {
        throw new Error('slot geometry unavailable');
      }
      var box = bar.getBoundingClientRect();
      var scale = box.height / bar.offsetHeight;
      // 面板 zoom 时 rect 是缩放后像素，除以 scale 换回 CSS px
      if (!(scale > 0) || !isFinite(scale)) throw new Error('slot scale unavailable');
      var composerBottom = composerVisualBottom(anchor, scale);
      if (composerBottom == null) throw new Error('composer geometry unavailable');
      var above = (box.top - composerBottom) / scale;
      if (!isFinite(above)) throw new Error('slot gap unavailable');
      // 只在输入框确实贴着滚动容器底时补偿上方：dock 未贴底（结构过渡、锚点在
      // 别处）时 above 不是宿主留白，追着它改 margin-top 只会把条推离输入框。
      var dockInset = slot.clip
        ? (paddingBoxBottom(slot.clip, scale) - composerBottom) / scale
        : 0;
      bar.style.marginTop = (dockInset < -8 || dockInset > 64)
        ? BAR_GAP_ABOVE + 'px'
        : clampSlotMargin(
          BAR_GAP_ABOVE - (above - BAR_GAP_ABOVE), SLOT_MARGIN_TOP_MIN, SLOT_MARGIN_TOP_MAX) + 'px';
      box = bar.getBoundingClientRect();
      var below = (paddingBoxBottom(slot.pane, scale) - box.bottom) / scale;
      if (!isFinite(below)) throw new Error('slot gap unavailable');
      bar.style.marginBottom = clampSlotMargin(
        -(below - BAR_GAP_BELOW), SLOT_MARGIN_BOTTOM_MIN, SLOT_MARGIN_BOTTOM_MAX) + 'px';
    } catch (e) {
      bar.style.marginTop = '';
      bar.style.marginBottom = '';
    }
  }

  // 实测上下间距（CSS px，已除 zoom）。outer 与 inner 都量：inner 时 diag 的 gap
  // 此前恒为 null，真机报告分不清是槽位没挂上还是间距没收敛。测不出返回 null。
  function slotGap(bar, slot, anchor) {
    try {
      anchor = anchor || mountAnchor;
      if (!anchor || !slot || !slot.pane || !slot.pane.contains(bar)) return null;
      var box = bar.getBoundingClientRect();
      var scale = bar.offsetHeight ? box.height / bar.offsetHeight : 1;
      if (!(scale > 0) || !isFinite(scale) || !(box.height > 0)) return null;
      var composerBottom = composerVisualBottom(anchor, scale);
      if (composerBottom == null) return null;
      return {
        above: Math.round((box.top - composerBottom) / scale),
        below: Math.round((paddingBoxBottom(slot.pane, scale) - box.bottom) / scale),
      };
    } catch (e) {
      return null;
    }
  }

  // render / resize 时的收敛入口：先只读实测，上下都已达标就不写样式，避免每轮
  // 渲染都强制重排；偏离超过 1px（迟到布局改了宿主留白）才回基准态重算。
  function convergeSlotMargin() {
    if (!mountSlot || !ui || !ui.bar) return;
    var gap = slotGap(ui.bar, mountSlot);
    if (!gap) return;
    var aboveOff = Math.abs(gap.above - BAR_GAP_ABOVE) > 1;
    var belowOff = Math.abs(gap.below - BAR_GAP_BELOW) > 1;
    if (!aboveOff && !belowOff) return;
    if (aboveOff && !belowOff && mountSlot.clip && mountAnchor) {
      // 输入框没贴底时上方偏差不是留白问题，applySlotMargin 也不会补偿它；
      // 在这里先放行，避免每轮渲染都回基准态白测一次。
      try {
        var box = ui.bar.getBoundingClientRect();
        var scale = box.height / ui.bar.offsetHeight;
        var composerBottom = composerVisualBottom(mountAnchor, scale);
        var dockInset = composerBottom == null ? null
          : (paddingBoxBottom(mountSlot.clip, scale) - composerBottom) / scale;
        if (dockInset != null && (dockInset < -8 || dockInset > 64)) return;
      } catch (e) {
        return;
      }
    }
    applySlotMargin(ui.bar, mountSlot);
  }

  // ===== 回退挂载的间距补偿 =====
  // 只在 resolveSlot 判不出「滚动容器 + 其父层」时使用（结构未知的宿主、以及
  // test:layout / test:interaction 这类非滚动夹具）。此时条的上下间距仍按旧语义
  // 对称平衡，保持与旧版本完全一致的行为——回退路径的意义就是「不知道就照旧」。
  function dockBottomMargin(bar, anchor) {
    // 基准态测量：先清掉自身写入的补偿再取几何。补偿 margin 会经 sticky 钳制、flex
    // 剩余空间与宿主滞后重测量（虚拟化列表、输入框自适应）反馈进实测 inset——真机
    // 0.1.3 采样证实两态 guard 互斥、渲染节奏驱动持续交替。清零后每轮都从同一自然
    // 几何收敛到同一目标，判定与写入解耦，振荡从结构上不可能。
    bar.style.marginBottom = '';
    try {
      var pane = anchor.closest(SESSION_SELECTOR);
      if (!pane || !pane.contains(bar)) return null;
      var box = bar.getBoundingClientRect();
      var scale = box.height / bar.offsetHeight;
      if (!(scale > 0) || !isFinite(scale)) return null;
      var hostStyle = W.getComputedStyle(bar.parentElement);
      if ((hostStyle.display === 'flex' || hostStyle.display === 'inline-flex') &&
          /^column/.test(hostStyle.flexDirection) &&
          hostStyle.justifyContent !== 'normal' && hostStyle.justifyContent !== 'flex-start' &&
          hostStyle.justifyContent !== 'start') return null;
      var barStyle = W.getComputedStyle(bar);
      // 实测 gap 会随底部 margin 参与宿主剩余空间分配，不能作为下一轮调整的目标。
      var gap = parseFloat(barStyle.marginTop);
      var margin = parseFloat(barStyle.marginBottom);
      if (!isFinite(gap) || gap < 0 || !isFinite(margin)) return null;

      // 只在最近的裁剪祖先内回收空白：容器外的 padding 不在可视区内，回收它会把
      // 状态条压到裁剪边界上，余量归零后被裁掉。
      var clip = clippingAncestor(bar, pane);
      var inset = 0;
      var node = bar;
      while (node !== clip) {
        if (hasFlowContentAfter(node)) return null;
        var parent = node.parentElement;
        if (!parent) return null;
        var cs = W.getComputedStyle(parent);
        inset += parseFloat(cs.paddingBottom) || 0;
        if (parent !== clip) inset += parseFloat(cs.borderBottomWidth) || 0;
        if (node !== bar) inset += parseFloat(W.getComputedStyle(node).marginBottom) || 0;
        node = parent;
      }
      var clipStyle = W.getComputedStyle(clip);
      var refBottom = clip.getBoundingClientRect().bottom - (parseFloat(clipStyle.borderBottomWidth) || 0) * scale;
      var measuredInset = (refBottom - box.bottom) / scale - margin;
      // 只回收能由面板内部 padding/border/margin 解释的空白，不占用外框间隙或未识别的内容区。
      if (!isFinite(inset) || !isFinite(measuredInset) || Math.abs(measuredInset - inset) > 1) return null;
      return gap - inset;
    } catch (e) {
      return null;
    }
  }

  function balanceDockGap() {
    // 滚动容器外挂载：每轮渲染只读实测上下间距，偏离才回基准态重算（迟到布局
    // 改了宿主留白而祖先尺寸不变时，靠这一轮收敛，而不是等下一次 resize）。
    if (mountSlot) {
      convergeSlotMargin();
      return;
    }
    if (!ui || !mountAnchor || !W.getComputedStyle) return;
    var bar = ui.bar;
    // dockBottomMargin 测量前会清掉补偿，所以非 null 必须无条件写回——
    // 同值重写不改变布局；若按「同值跳写」优化，清掉的补偿就不再恢复，
    // 下一轮再写回，反而在基准态测量下制造新的两态交替。
    var next = dockBottomMargin(bar, mountAnchor);
    if (next == null) {
      if (bar.style.marginBottom) bar.style.marginBottom = '';
    } else {
      bar.style.marginBottom = next + 'px';
    }
  }

  // 会话数据规范化：内核 session 事件的 detail 为 { ...zusage 快照, aggregate }（聚合缝
  // 包裹，见 inject-main.cjs handlePayload / CONTRACT.md §7.2）；本 UI 只消费 aggregate
  // 形状（CONTRACT.md §4.2）。非包裹路径（detail 即 aggregate）按特征键识别放行；
  // 其余形状（如宿主 store 快照）一律拒绝——宁可显示占位符，不可渲染错口径（R10）。
  function normalizeSession(d) {
    if (!d || typeof d !== 'object') return null;
    var agg = d.aggregate;
    if (agg && typeof agg === 'object' && !Array.isArray(agg)) return agg;
    if ('sessionAvgTokPerSec' in d || 'totalTokens' in d || 'subagent' in d) return d;
    return null;
  }

  // 会话身份：内核在 detail 上带 mine（本窗口焦点会话 id）；非包裹路径没有该字段。
  // 用于判定"这条数据属于哪个会话"，是粘滞标志的归属依据——同一窗格换会话时
  // paneId 不变、unmountBar 不触发，只能靠它识别切换。
  function sessionOwner(detail) {
    if (!detail || typeof detail !== 'object') return null;
    return typeof detail.mine === 'string' && detail.mine ? detail.mine : null;
  }

  // 当前速度读数：生成中（样本 3s 内新鲜）→ 估算态；
  // 否则取最近一个完成请求的单段速度，与趋势曲线末点同源（会话均速另列一行）。
  function currentSpeed() {
    var t = state.turn;
    if (t && typeof t.tokPerSec === 'number' && isFinite(t.tokPerSec) && Date.now() - t.updatedAt < TURN_FRESH_MS) {
      return { v: t.tokPerSec, est: true };
    }
    var trend = state.session && Array.isArray(state.session.speedTrend) ? state.session.speedTrend : [];
    for (var i = trend.length - 1; i >= 0; i--) {
      var p = trend[i];
      if (p && typeof p.tokPerSec === 'number' && isFinite(p.tokPerSec)) return { v: p.tokPerSec, est: false };
    }
    // 旧内核帧没有 speedTrend（normalizeSession 兼容的裸 aggregate 路径）：
    // 此时唯一可信读数就是会话均速，宁可退回它也不显 --。
    var avg = sessionAvgSpeed();
    if (avg != null) return { v: avg, est: false };
    return null;
  }

  // 会话均速读数：Σ输出 ÷ Σ有效生成窗，跨全部完成请求而不是最近一段。
  function sessionAvgSpeed() {
    var s = state.session;
    var v = s && s.sessionAvgTokPerSec;
    return typeof v === 'number' && isFinite(v) ? v : null;
  }

  function speedText(v) {
    return v == null ? '--' : Math.round(v) + ' tok/s';
  }

  function render() {
    if (!ui) return;
    var s = state.session || {};
    var sub = s.subagent || {};

    // ---- Activity：轮次·步数·tok/s ----
    ui.activityLabel.textContent = (s.turns || 0) + '轮·' + (s.steps || 0) + '步·';
    var sp = currentSpeed();
    if (sp) {
      ui.speedNum.textContent = String(Math.round(sp.v));
      var color = rampApi() ? rampApi().speedColor(sp.v) : null; // ramp 缺失 → 保持中性灰
      ui.speedNum.style.color = color || '';
      ui.speedNum.className = 'zsb-num' + (sp.est ? ' zsb-est' : ''); // 估算态呼吸动画（R3）
      ui.pills.activity.title = sp.est ? I18N.estTip : I18N.verifiedTip;
    } else {
      ui.speedNum.textContent = '--';
      ui.speedNum.style.color = '';
      ui.speedNum.className = 'zsb-num';
      ui.pills.activity.title = I18N.verifiedTip;
    }
    if (popMode === 'activity') {
      var detailSpeed = ui.pop.querySelector('.zsb-activity-speed');
      if (detailSpeed) {
        detailSpeed.textContent = sp ? Math.round(sp.v) + ' tok/s' : '--';
        detailSpeed.style.color = ui.speedNum.style.color;
        detailSpeed.className = 'v zsb-activity-speed' + (sp && sp.est ? ' zsb-est' : '');
      }
    }

    // ---- Usage：累计 token · 缓存 N%（缓存已含在输入，不重复相加）----
    ui.usageNum.textContent = fmtTok(s.totalTokens) + ' tok';
    ui.cacheNum.textContent = fmtPct(s.cacheHitRate);

    // ---- 上下文：圆环 + 百分比；宿主锚点缺席或占用为 0 → 整只隐藏（R4/R10）----
    var ctx = readContextUsage();
    var ctxChanged = !!ctx !== !!state.context;
    state.context = ctx;
    if (ctx) {
      var ctxPct = ctx.used / ctx.size;
      ui.ctxPct.textContent = fmtPct(ctxPct);
      renderContextRing(ctxPct);
    }
    if (ctxChanged) renderVisibility(); // 有/无占用切换时才动 display，避免每秒重排

    // ---- 子代理双态（R5）：运行中 = 绿点 · 速度；闲 = 会话累计（中性灰）----
    // subSeen 只在这里翻真：会话内第一次看到子代理时显形，之后不再隐藏（见 renderVisibility）。
    // 翻假只发生在换会话（session 事件里重置），那里同步调了 renderVisibility，
    // 所以这里只需处理翻真这一次，避免每秒重排。
    var subRows = Array.isArray(sub.list) ? sub.list : [];
    if (!state.subSeen && (sub.activeCount > 0 || subRows.length > 0)) {
      state.subSeen = true;
      renderVisibility();
    }
    var subRunning = sub.activeCount > 0;
    var subSpeedOk = subRunning && typeof sub.activeTokPerSec === 'number' && isFinite(sub.activeTokPerSec);
    // 绿点是运行态的二元指示，不呼吸数字本身（呼吸挂点上，对齐原插件 zupulse）
    ui.subLive.style.display = subRunning ? '' : 'none';
    ui.subLive.className = subRunning ? 'zsb-livedot zsb-pulse' : 'zsb-livedot';
    if (subSpeedOk) {
      ui.subSpeed.style.display = '';
      ui.subSpeed.textContent = Math.round(sub.activeTokPerSec) + ' tok/s';
      var rampNow = rampApi();
      // ramp 缺失 → 速度退中性灰（继承基色）
      ui.subSpeed.style.color = rampNow ? rampNow.speedColor(sub.activeTokPerSec) || '' : '';
    } else {
      ui.subSpeed.style.display = 'none';
      ui.subSpeed.style.color = '';
    }
    // 运行态只出绿点 + 速度，不显示活跃数；速度尚不可得时用占位符说明"在跑但读数未到"。
    // 空 span 会占掉一个 flex gap，所以用 display 切换而不是只清空文本。
    var labelText = subRunning ? (subSpeedOk ? '' : '--') : fmtTok(sub.sessionTokens || 0);
    ui.subLabel.textContent = labelText;
    ui.subLabel.style.display = labelText ? '' : 'none';
    ui.pills.subagent.title = subRunning ? I18N.subRunningTip : I18N.subIdleTip;

    // 降级档位依赖"子代理是否在跑"（运行态比闲置态更值得保留），与数据同轮刷新，
    // 避免先按旧状态选档、下一轮才改，造成一次可见的跳动。
    if (ui.bar.dataset.sub !== (subRunning ? 'run' : 'idle')) {
      ui.bar.dataset.sub = subRunning ? 'run' : 'idle';
    }
    fitBar();
    balanceDockGap();
    placePop(); // 读数变宽或档位重排会挪 pill：弹层打开时跟着重新对齐
  }

  // ================= 上下文占用（R4，读宿主隐藏锚点；缺失静默） =================

  // 返回 { used, size } 或 null。口径与官方 getRenderableTaskUsage 一致：
  // used/size 必须有限且 > 0，否则视为「无可展示占用」，pill 整只不渲染。
  function readContextUsage() {
    var host = null;
    try {
      host = D.querySelector(USAGE_SELECTOR);
    } catch (e) {
      return null;
    }
    if (!host || !host.getAttribute) return null;
    var used = parseFloat(host.getAttribute('data-usage-used'));
    var size = parseFloat(host.getAttribute('data-usage-max'));
    if (!isFinite(used) || !isFinite(size) || used <= 0 || size <= 0) return null;
    return { used: used, size: size };
  }

  // 圆环进度：dash 长度按占用比例；描边色走 contextColor 色阶（ramp 缺失 → 继承基色）。
  function renderContextRing(pct) {
    if (!ui || !ui.ctxFill) return;
    var ramp = rampApi();
    ui.ctxFill.setAttribute('stroke-dasharray', (RING_C * pct).toFixed(2) + ' ' + RING_C.toFixed(2));
    ui.ctxFill.setAttribute('stroke', (ramp && ramp.contextColor(pct)) || 'currentColor');
  }

  // 上下文来源明细：走桥的窄投影 getContextBreakdown（只取 used/size/breakdown），
  // 不碰 getSessionSnapshot——后者是整份会话深拷贝，长会话点一次弹层要拷掉全部消息行。
  // 旧桥无此方法时退回快照路径，两条路都读不到 → null（退单色条，不猜分项）。
  function readContextBreakdown() {
    var bridge = W.__ZCODE_STATUSBAR_BRIDGE__;
    if (!bridge) return null;
    if (typeof bridge.getContextBreakdown === 'function') {
      var r = null;
      try {
        r = bridge.getContextBreakdown();
      } catch (e) {
        return null;
      }
      return r && Array.isArray(r.breakdown) && r.breakdown.length ? r.breakdown : null;
    }
    if (typeof bridge.getSessionSnapshot !== 'function') return null;
    var snap = null;
    try {
      snap = bridge.getSessionSnapshot();
    } catch (e) {
      return null;
    }
    var usage = snap && snap.snapshot && snap.snapshot.usage;
    var cw = usage && usage.contextWindow;
    return cw && Array.isArray(cw.breakdown) && cw.breakdown.length ? cw.breakdown : null;
  }

  // ================= 身份与挂载 =================

  function findAnchor() {
    for (var i = 0; i < MOUNT_ANCHORS.length; i++) {
      try {
        var n = D.querySelector(MOUNT_ANCHORS[i]);
        if (n) return n;
      } catch (e) {
        /* 非法选择器：跳过 */
      }
    }
    return null;
  }

  function identityOk() {
    var bridge = W.__ZCODE_STATUSBAR_BRIDGE__;
    if (!bridge || typeof bridge.getPaneId !== 'function') return null;
    var paneId = null;
    try {
      paneId = bridge.getPaneId();
    } catch (e) {
      paneId = null;
    }
    if (!paneId) return null; // 身份不可确认：拒绝渲染（防串数，R10）
    return { bridge: bridge, paneId: paneId };
  }

  // 诊断：维护 window.__ZCODE_STATUSBAR_DIAG 供内核 diag 轮询落盘（inject-main 每 16 次推送收集）。
  // 只读快照、永不抛错——诊断通道自身故障不得影响状态条主流程。
  function syncDiag(stage) {
    try {
      var barState = null;
      if (ui && ui.bar) {
        var barRect = ui.bar.getBoundingClientRect();
        barState = {
          top: Math.round(barRect.top),
          height: Math.round(barRect.height),
          margin: ui.bar.style.marginBottom || null,
          marginTop: ui.bar.style.marginTop || null,
        };
      }
      W.__ZCODE_STATUSBAR_DIAG = {
        version: VERSION,
        stage: stage || null,
        ts: Date.now(),
        mounted: !!state.mounted,
        paneId: state.paneId || null,
        lastError: state.lastError || null,
        hasBridge: !!W.__ZCODE_STATUSBAR_BRIDGE__,
        hasRamp: !!(W.__ZCODE_STATUSBAR_RAMP__ || W.ZCodeStatusbarRamp),
        hasTurn: !!W.__ZCODE_STATUSBAR_TURN__,
        hasSession: !!state.session,
        sessionReal: !!state.mounted,
        bar: barState,
        // 挂载槽位：outer = 滚动容器外（死区可归零）；inner = 回退挂载（结构不认识）
        slot: mountSlot ? 'outer' : (ui && ui.bar ? 'inner' : null),
        // 宿主 dock 层的定位形态：sticky 才允许外挂，absolute 即浮窗保持 inner，
        // unknown 表示结构认不出（见 resolveSlot 与 ADR 0002）。未挂载为 null。
        dock: ui && ui.bar ? dockPosition(mountAnchor, paneOf(mountAnchor)) : null,
        // 条的实测上下间距（CSS px，已除 zoom），outer 与 inner 都报：inner 时
        // below 偏大即死区未回收，与 slot/dock 一起读能定位是哪一层没认出来。
        gap: ui && ui.bar
          ? slotGap(ui.bar, mountSlot || { pane: paneOf(mountAnchor) })
          : null,
      };
    } catch (e) {
      /* 诊断写入失败静默 */
    }
  }

  // 说明：桥的 getSessionSnapshot() 返回宿主 conversation store 快照（非 CONTRACT §4.2
  // aggregate 形状），不作为会话统计数据源——会话数据仅来自内核 session 事件（聚合缝），
  // "立即刷新"由内核重查 SQLite 后重发 session 事件（CONTRACT.md §7.6）完成反馈。

  var mountTimer = null;
  var mountAnchor = null; // 当前挂载的输入框容器（用于检测宿主换 DOM 后重挂）
  var mountSlot = null; // 滚动容器外的挂载槽位 { host, clip, pane }；回退挂载时为 null
  var disposers = []; // 全局监听/定时器的清理函数，热重载时由 dispose() 统一回收

  // 会话身份：以挂载点所在 SessionPane 的 data-session-id 为准。
  // "draft" = 首页/新建任务，没有会话数据；找不到所属 pane 也按无会话处理（R10：宁可不显示）。
  function isRealSession(node) {
    var pane = null;
    try {
      pane = node.closest ? node.closest(SESSION_SELECTOR) : null;
    } catch (e) {
      pane = null;
    }
    if (!pane || !pane.getAttribute) return false;
    var sid = pane.getAttribute('data-session-id');
    return !!sid && sid !== DRAFT_SESSION_ID;
  }

  function unmountBar() {
    closePop();
    if (resizeObserver) {
      try {
        resizeObserver.disconnect();
      } catch (e) {
        /* 已断开：忽略 */
      }
      resizeObserver = null;
    }
    if (ui && ui.bar && ui.bar.parentNode) ui.bar.parentNode.removeChild(ui.bar);
    ui = null;
    mountAnchor = null;
    mountSlot = null;
    state.mounted = false;
    state.context = null;
    state.breakdown = null; // 换会话必须丢弃上一会话的来源明细（防串数）
    // 换会话必须丢弃粘滞标志：否则上个会话的子代理会让新会话的 pill 一直占位（防串数）
    state.subSeen = false;
    subView.mode = 'list';
    subView.key = null;
    fitLevel = 0; // 新 bar 从最高档位重新自适应
    fitAvail = -1; // 宽度缓存失效，下次必测
    fitSpan = -1;
    syncDiag('unmounted');
  }
  function attemptMount() {
    var ident = identityOk();
    if (!ident) {
      unmountBar();
      state.lastError = '身份不可确认（桥缺失或 paneId 为空）';
      syncDiag('identity-failed');
      return;
    }

    var anchor = findAnchor();
    if (!anchor) {
      unmountBar();
      state.lastError = '未找到输入框挂载锚点';
      syncDiag('anchor-missing');
      return;
    }

    // 换会话不重注入脚本（SPA 内切换），所以每轮都要核对：当前会话是否真实、宿主是否换了 DOM。
    var stale = state.mounted && (anchor !== mountAnchor || !D.contains(ui && ui.bar));
    // 槽位对账：结构迟到（冷启动先落 inner）、或用户切到/切回浮窗形态时，anchor 可能
    // 不变而 dock 定位已变，必须每轮重判。判定不能只看 dockPosition：resolveSlot 还有
    // 滚动容器与层级健全性检查，只看形态会在「sticky 但不可外挂」时算出 want=outer、
    // have=inner，每秒卸载重建一次（弹层被反复关闭）。所以 want 直接取 resolveSlot 的
    // 结果。形态认不出（unknown）时不迁移——识别失败就保持现状，避免结构抖动时来回搬条。
    // 迁移走卸载重建：ResizeObserver、事件绑定、data-zsb-slot 与 margin 全部按新路径
    // 初始化，不遗留旧状态。
    if (state.mounted && !stale) {
      var dockPos = dockPosition(mountAnchor, paneOf(mountAnchor));
      if (dockPos !== 'unknown') {
        if (mountSlot) {
          // 已是 outer：只在浮窗形态明确（absolute）时降级。sticky 但 resolveSlot 暂时
          // 返回 null（结构过渡态）不降级——那条落点仍是可用的，降级反而丢位置。
          if (dockPos === 'absolute') stale = true;
          else {
            var reSlot = resolveSlot(mountAnchor);
            if (reSlot && reSlot.host !== mountSlot.host) stale = true; // 槽位换层，跟着搬
          }
        } else if (dockPos === 'sticky') {
          // 当前是 inner：只有 resolveSlot 真的产出槽位才升级，避免「sticky 但不可外挂」
          // （缺滚动容器、层级越界）时算出 want=outer 而每秒卸载重建。
          if (resolveSlot(mountAnchor)) stale = true;
        }
      }
    }
    if (stale) unmountBar();
    if (state.mounted) {
      state.paneId = ident.paneId;
      state.lastError = null;
      syncDiag('mounted');
      return;
    }

    if (!isRealSession(anchor)) {
      state.lastError = null; // 首页/新建任务：正常状态，不是错误
      syncDiag('draft-session');
      return;
    }

    var mounted = mountBar(anchor);
    if (!mounted) {
      state.lastError = '挂载点插入失败';
      syncDiag('mount-failed');
      return;
    }
    ui = mounted;
    mountAnchor = anchor;
    mountSlot = mounted.slot || null;
    state.mounted = true;
    state.paneId = ident.paneId;
    state.lastError = null;
    syncDiag('mounted');
    // turn 事件可能早于本文件事件绑定：挂载时补读全局最新样本
    if (W.__ZCODE_STATUSBAR_TURN__ && typeof W.__ZCODE_STATUSBAR_TURN__ === 'object') {
      state.turn = W.__ZCODE_STATUSBAR_TURN__;
    }
    applyThemeVars(ui.bar);
    renderVisibility();
    render();
    bindBarEvents();
    watchResize();
  }

  function startMountLoop() {
    attemptMount();
    mountTimer = setInterval(attemptMount, MOUNT_POLL_MS);
  }

  // ================= 事件绑定 =================

  // 跟随 bar 生命周期的监听：随 REMOUNT 重建，故不挂 window/document 级持久监听。
  function bindBarEvents() {
    ui.pills.activity.addEventListener('click', function () {
      togglePop('activity');
    });
    ui.pills.usage.addEventListener('click', function () {
      togglePop('usage');
    });
    ui.pills.context.addEventListener('click', function () {
      togglePop('context');
    });
    ui.pills.subagent.addEventListener('click', function () {
      subView.mode = 'list'; // 每次从 pill 进入都回到列表，不停在上次的详情
      subView.key = null;
      togglePop('subagent');
    });
    ui.pills.gear.addEventListener('click', function () {
      togglePop('menu');
    });

    // 菜单动作（事件委托）
    ui.pop.addEventListener('click', function (ev) {
      // 子代理行：进详情（key 由行上的 data-subkey 携带，现查最新条目）
      var subRow = ev.target && ev.target.closest ? ev.target.closest('[data-subkey]') : null;
      if (subRow && ui.pop.contains(subRow)) {
        subView.mode = 'detail';
        subView.key = subRow.dataset.subkey;
        openPop('subagent');
        return;
      }
      var mi = ev.target && ev.target.closest ? ev.target.closest('[data-act]') : null;
      if (mi && ui.pop.contains(mi)) onMenuAction(mi.dataset.act, mi.dataset.pill);
    });
  }

  // 容器宽度变化（拖窗口、收窄侧边栏、切分屏）即时重算档位，不等下一次 1s 渲染。
  // 观察对象是 bar 的父容器而非 bar 本身：bar 宽度由父容器决定，自身尺寸监听在部分宿主里不触发。
  // 宿主无 ResizeObserver（或测试桩无此全局）时降级为 1s 渲染周期内的 fitBar，功能不缺。
  function watchResize() {
    if (resizeObserver || !ui || !ui.bar) return;
    var RO = W.ResizeObserver;
    if (typeof RO !== 'function') return;
    var target = ui.bar.parentElement;
    if (!target) return;
    try {
      resizeObserver = new RO(function () {
        fitBar();
        // 断点切换会改宿主各层的底部 padding：实测偏离就重新收敛上下间距。
        if (mountSlot && mountSlot.host === ui.bar.parentElement) {
          convergeSlotMargin();
        } else {
          balanceDockGap(); // 回退挂载：沿用旧的对称间距补偿
        }
        placePop();
      });
      var pane = mountAnchor && mountAnchor.closest(SESSION_SELECTOR);
      for (var node = target; node; node = node.parentElement) {
        resizeObserver.observe(node);
        if (node === pane) break;
      }
    } catch (e) {
      resizeObserver = null; // 观察失败：退回周期渲染路径
    }
  }

  // 全局监听只注册一次：turn/session 事件在 bar 未挂载时也要收，挂载后才能立刻出数据。
  function bindGlobalEvents() {
    // 外点关闭（capture 阶段；点击 pill 本身交给 pill 的 toggle 处理，避免闪烁）
    var onDocClick = function (ev) {
      if (popMode == null || !ui) return;
      var t = ev.target;
      if (ui.pop.contains(t)) return;
      if (t.closest && t.closest('[data-zsb-pill]')) return;
      closePop();
    };
    D.addEventListener('click', onDocClick, true);
    disposers.push(function () { D.removeEventListener('click', onDocClick, true); });

    // Escape 关闭
    var onKeydown = function (ev) {
      if (ev.key === 'Escape' && popMode != null) closePop();
    };
    D.addEventListener('keydown', onKeydown);
    disposers.push(function () { D.removeEventListener('keydown', onKeydown); });

    // turn 样本：turn-stats.js → 本 UI
    var onTurn = function (ev) {
      var d = ev && ev.detail;
      if (d && typeof d === 'object') {
        state.turn = d;
        render();
      }
    };
    W.addEventListener(EV.TURN, onTurn);
    disposers.push(function () { W.removeEventListener(EV.TURN, onTurn); });

    // 会话聚合：内核主进程推送（detail = { ...zusage 快照, aggregate }，经 normalizeSession 取 aggregate）
    var onSession = function (ev) {
      var owner = sessionOwner(ev && ev.detail);
      // 换了会话就直接丢上一会话的粘滞标志与面板位置：同一窗格切会话时 paneId 不变、
      // unmountBar 不触发，只靠卸载路径重置会让上一个会话的子代理把新会话的 pill 一直点亮。
      // 重置后必须立刻刷可见性：render() 只在 subSeen 翻真时动 display，翻假没人管。
      if (owner && owner !== state.sessionOwner) {
        state.sessionOwner = owner;
        state.subSeen = false;
        subView.mode = 'list';
        subView.key = null;
        renderVisibility();
      }
      var d = normalizeSession(ev && ev.detail);
      // 今日用量属于全库口径（内核帧顶层 today），与会话 aggregate 各自独立：
      // 任一到达都存，缺席时保留上一次成功帧的读数而不是抹成零。
      var day = ev && ev.detail && ev.detail.today;
      if (day && typeof day === 'object' && !Array.isArray(day)) state.today = day;
      if (d) {
        state.session = d;
        render();
        refreshLivePop(); // 活弹层跟着刷新（子代理读数、活动耗时与曲线都在变）
      }
    };
    W.addEventListener(EV.SESSION, onSession);
    disposers.push(function () { W.removeEventListener(EV.SESSION, onSession); });

    // 周期渲染：估算态 3s 过期 → 核实态；tabular-nums + min-height 保证无跳动。
    // 常驻而非随 bar 建立，重挂后不会叠加多个定时器。
    var renderTimer = setInterval(function () {
      render();
    }, 1000);
    disposers.push(function () { clearInterval(renderTimer); });

    // 主题变化（深浅切换）时重采变量
    try {
      var mq = W.matchMedia('(prefers-color-scheme: dark)');
      if (mq && typeof mq.addEventListener === 'function') {
        var onScheme = function () {
          if (ui) applyThemeVars(ui.bar);
        };
        mq.addEventListener('change', onScheme);
        disposers.push(function () { mq.removeEventListener('change', onScheme); });
      }
    } catch (e) {
      /* 老宿主无 matchMedia 监听：忽略 */
    }
  }

  // 样式一次性注入（head 未就绪时等 DOMContentLoaded）
  function injectStyle() {
    if (D.getElementById('zcode-statusbar-style')) return;
    if (!D.head) {
      D.addEventListener('DOMContentLoaded', injectStyle, { once: true });
      return;
    }
    var st = D.createElement('style');
    st.id = 'zcode-statusbar-style';
    st.textContent = CSS;
    D.head.appendChild(st);
  }

  // 内核注入热重载入口（inject-main.cjs injectStatusbar(reload) 先调它再重新执行本脚本）：
  // 拆条、清定时器与监听，否则旧实例的 bar 与渲染循环留在页面里，每轮重载叠加一条。
  function dispose() {
    if (mountTimer) {
      clearInterval(mountTimer);
      mountTimer = null;
    }
    while (disposers.length) {
      try {
        disposers.pop()();
      } catch (e) {
        /* 单个清理失败不阻断其余 */
      }
    }
    if (resizeObserver) {
      try {
        resizeObserver.disconnect();
      } catch (e) {
        /* 已断开：忽略 */
      }
      resizeObserver = null;
    }
    closePop();
    if (ui && ui.bar && ui.bar.parentNode) ui.bar.parentNode.removeChild(ui.bar);
    ui = null;
    mountAnchor = null;
    mountSlot = null;
    state.mounted = false;
  }

  W.__ZCODE_STATUSBAR_DISPOSE__ = dispose;

  // 历史遗留清理：旧版本没有 dispose，热重载每轮留下一条孤儿 bar（真机实测会叠成
  // 两条并存，一条贴裁切边、一条正常，表现为「位置有时在上有时在下」）。新实例
  // 启动时扫一次同页孤儿并移除，之后由 DISPOSE 保证不再产生。
  (function pruneOrphanBars() {
    try {
      var stale = D.querySelectorAll('.zsb-bar');
      for (var i = 0; i < stale.length; i++) {
        if (stale[i].parentNode) stale[i].parentNode.removeChild(stale[i]);
      }
    } catch (e) {
      /* 只读页面兜底：清不掉不影响本轮挂载 */
    }
  })();

  injectStyle();
  bindGlobalEvents();
  startMountLoop();
  syncDiag('boot');
})();
