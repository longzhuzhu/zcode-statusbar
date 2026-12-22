import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';
import { CHROME } from './render-statusbar.mjs';

// ZCode 3.19.1 真实 dock 形态的回归（层级从 app.asar 的 renderer bundle 反查得到）：
//   #content(pr-1 pb-1) > pane[data-session-id] > timeline(pb-4) > scroll(overflow-y:auto)
//     > content > layer(消息 + 变更摘要卡)  +  dock(sticky bottom-0) > dock-content(px-2)
//       > anchor(relative) > chip(处理中 N/M) + region(class 含 composer)
// 两条 padding 都在滚动容器【外】：timeline 的 pb-4 与 #content 的 pb-1 共 20px，
// 加上状态条自身 4px margin 就是截图红框里那 24px。滚动容器是裁剪边界，
// 所以状态条若住在容器内，「贴底」与「完整可见」在该位置是零和的。
// 四条不变量：
//   A. 状态条落在输入框下方（不是上方，也不能插进 composer 内部当它最后一个子节点）
//   B. 状态条整体可见，且底边到窗口底 ≤ 4px（以窗口底为基准，不是以滚动容器为基准）
//   C. 重复注入（内核热重载）后页面里仍只有一条状态条，且输入框位置不变
//   D. 采样循环只有一套
const HOST_HTML = (src, { historyHeight = 2400, dockPosition = 'sticky',
  scrollOverflowY = 'auto', dockOpaqueShell = false, dockAttr = false,
  extraCss = '', dockInnerShell = false, attrWrapContents = false } = {}) => `<!doctype html><html><head><meta charset="utf-8"><style>
  * { box-sizing: border-box; }
  html, body { height: 100%; margin: 0; overflow: hidden; }
  body { font: 12px -apple-system, system-ui, sans-serif; }
  .shell { display: flex; height: 738px; padding: 0 4px 4px 0; flex-direction: column; }
  .pane { position: relative; display: flex; flex: 1 1 0%; min-height: 0; flex-direction: column; }
  .timeline { position: relative; display: flex; min-height: 0; flex: 1 1 0%; flex-direction: column; padding-bottom: 16px; }
  .scroll { min-height: 0; flex: 1 1 0%; overflow-x: hidden; overflow-y: ${scrollOverflowY}; }
  .content { display: flex; min-height: 100%; flex-direction: column; }
  /* 宿主消息层是 flex-1（data-v4-timeline-message-layer 带 flex-1）：内容不满一屏时
     由它吸走剩余空间，把 dock 推到底部。缺这条时短会话夹具的 dock 停在内容末尾，
     测到的 composer 位置与真机不符。 */
  .layer { position: relative; display: flex; width: 100%; flex: 1 0 auto; flex-direction: column; }
  .history { height: ${historyHeight}px; flex: none; background: repeating-linear-gradient(#f6f7f8 0 40px, #fff 40px 80px); }
  .card { display: flex; height: 40px; flex: none; align-items: center; justify-content: space-between;
    margin: 0 8px 8px; padding: 0 12px; border: 1px solid #e5e7eb; border-radius: 12px; background: #fff; }
  .dock { pointer-events: none; position: ${dockPosition}; bottom: 0; z-index: 20; display: flex; width: 100%; justify-content: center; }
  /* 圆角裁剪壳：overflow:hidden 但不是滚动容器。包在 dock 外时它同时切断 sticky
     的约束盒（用例 L 的不可外挂形态）；包在 dock 内、dock-content 外时 sticky 不受
     影响，槽位判定应跳过它找到真正的滚动容器（用例 P）。 */
  .dock-shell { overflow: hidden; border-radius: 12px; }
  .dock-inner-shell { overflow: hidden; border-radius: 12px; width: 100%; }
  /* 宿主的宽度基准：dock-content 带 max-w-6xl（72rem=1152px）居中。少了这条，条按
     窗格全宽居中而输入框按内容列居中，左右间隙会差出几百像素（真机实测 220px）。 */
  .dock-content { pointer-events: auto; position: relative; z-index: 10; width: 100%; flex-shrink: 0;
    padding: 0 8px; max-width: 72rem; margin: 0 auto; }
  .anchor { position: relative; }
  .chip { display: block; margin: 0 auto 8px; width: 120px; height: 28px; border-radius: 999px; background: #e9eaee; text-align: center; line-height: 28px; }
  .transition { display: grid; width: 100%; }
  .layer-slot { grid-column-start: 1; grid-row-start: 1; width: 100%; min-width: 0; align-self: end; }
  .region { z-index: 20; width: 100%; flex-shrink: 0; }
  .surface { position: relative; width: 100%; border: 1px solid rgba(0,0,0,.14); border-radius: 16px; padding: 12px; height: 150px; background: #fff; }
  .hidden-usage { display: none; }
  .zsb-est, .zsb-pulse { animation: none !important; opacity: 1 !important; }
  ${extraCss}
</style></head><body>
<div class="shell"><div class="pane" data-session-id="sess_demo">
  <div class="timeline">
    <div class="scroll">
      <div class="content">
        <div class="layer">
          <div class="history"></div>
          <div class="card"><span>7 个文件已更改 +347 -1</span><span>撤销</span></div>
        </div>
        ${dockOpaqueShell ? '<div class="dock-shell">' : ''}
        ${attrWrapContents ? '<div data-v4-composer-dock="true" style="display:contents">' : ''}
        <div class="dock"${dockAttr ? ' data-v4-composer-dock="true"' : ''}>${dockInnerShell ? '<div class="dock-inner-shell">' : ''}<div class="dock-content"><div class="anchor">
          <div class="chip">处理中 5/6</div>
          <div class="transition"><div class="layer-slot">
            <div class="region chat-composer-region" data-testid="v4-composer">
              <div class="hidden-usage" data-usage-used="142600" data-usage-max="200000"></div>
              <div class="chat-composer-input-surface surface">输入消息…</div>
            </div>
          </div></div>
        </div></div>${dockInnerShell ? '</div>' : ''}</div>
        ${attrWrapContents ? '</div>' : ''}
        ${dockOpaqueShell ? '</div>' : ''}
      </div>
    </div>
  </div>
</div></div>
<script>
  window.__ZCODE_STATUSBAR_BRIDGE__ = { getPaneId: () => 'workspace-main', getSessionSnapshot: () => null, getContextBreakdown: () => ({ used: 142600, size: 200000 }) };
  window.__ZCODE_STATUSBAR_VERSION__ = 'test';
  window.__ZCODE_STATUSBAR_TURN__ = { tokPerSec: 87, estimated: true, updatedAt: Date.now() };
  setInterval(() => window.dispatchEvent(new CustomEvent('zcode-statusbar:turn', { detail: window.__ZCODE_STATUSBAR_TURN__ })), 200);
  setInterval(() => window.dispatchEvent(new CustomEvent('zcode-statusbar:session', { detail: { totalTokens: 1, turns: 1, steps: 1 } })), 200);
</script>
<script>${src}</script>
</body></html>`;

// 槽位之上各层底部留白的参数化夹具。真机 #content 的 pb-1(4px) 与宿主版本差异插入的
// 中间层都落在「槽位之外」，applySlotMargin 只看 host 一层时会把它们整段留下。
const VARIANT_HTML = (src, { shellPb, midPb }) => `<!doctype html><html><head><meta charset="utf-8"><style>
  * { box-sizing: border-box; }
  html, body { height: 100%; margin: 0; overflow: hidden; }
  body { font: 12px -apple-system, system-ui, sans-serif; }
  .shell { display: flex; height: 738px; padding: 0 4px ${shellPb}px 0; flex-direction: column; }
  .pane { position: relative; display: flex; flex: 1 1 0%; min-height: 0; flex-direction: column; }
  .timeline { position: relative; display: flex; min-height: 0; flex: 1 1 0%; flex-direction: column; padding-bottom: 16px; }
  .mid { display: flex; min-height: 0; flex: 1 1 0%; flex-direction: column; }
  .scroll { min-height: 0; flex: 1 1 0%; overflow-x: hidden; overflow-y: auto; }
  .content { display: flex; min-height: 100%; flex-direction: column; }
  .history { height: 2400px; flex: none; background: repeating-linear-gradient(#f6f7f8 0 40px, #fff 40px 80px); }
  .dock { pointer-events: none; position: sticky; bottom: 0; z-index: 20; display: flex; width: 100%; justify-content: center; }
  .dock-content { pointer-events: auto; position: relative; z-index: 10; width: 100%; flex-shrink: 0;
    padding: 0 8px; max-width: 72rem; margin: 0 auto; }
  .anchor { position: relative; }
  .region { z-index: 20; width: 100%; flex-shrink: 0; }
  .surface { position: relative; width: 100%; border: 1px solid rgba(0,0,0,.14); border-radius: 16px; padding: 12px; height: 150px; background: #fff; }
  .hidden-usage { display: none; }
  .zsb-est, .zsb-pulse { animation: none !important; opacity: 1 !important; }
</style></head><body>
<div class="shell"><div class="pane" data-session-id="sess_demo">
  <div class="timeline">
    ${midPb != null ? `<div class="mid" style="padding-bottom:${midPb}px">` : ''}
    <div class="scroll">
      <div class="content">
        <div class="history"></div>
        <div class="dock"><div class="dock-content"><div class="anchor">
          <div class="region chat-composer-region" data-testid="v4-composer">
            <div class="hidden-usage" data-usage-used="142600" data-usage-max="200000"></div>
            <div class="chat-composer-input-surface surface">输入消息…</div>
          </div>
        </div></div></div>
      </div>
    </div>
    ${midPb != null ? '</div>' : ''}
  </div>
</div></div>
<script>
  window.__ZCODE_STATUSBAR_BRIDGE__ = { getPaneId: () => 'workspace-main', getSessionSnapshot: () => null, getContextBreakdown: () => ({ used: 142600, size: 200000 }) };
  window.__ZCODE_STATUSBAR_VERSION__ = 'test';
  window.__ZCODE_STATUSBAR_TURN__ = { tokPerSec: 87, estimated: true, updatedAt: Date.now() };
</script>
<script>${src}</script>
</body></html>`;

// 宿主结构变形的兜底：composer 在一个 overflow:hidden 的外壳里，外壳不是滚动容器。
// 「overflow 非 visible」不足以认定滚动容器——必须真是 auto/scroll 且内容可滚。
// 否则条会被挂到不该挂的层（真机曾因把任意裁剪层当滚动容器而错位）。
const NO_SCROLL_HTML = (src) => `<!doctype html><html><head><meta charset="utf-8"><style>
  * { box-sizing: border-box; }
  html, body { height: 100%; margin: 0; overflow: hidden; }
  body { font: 12px -apple-system, system-ui, sans-serif; }
  .pane { position: relative; display: flex; height: 738px; flex-direction: column; padding: 8px; }
  /* overflow:hidden 但不是滚动容器：clip 命中它也不能当成槽位来源 */
  .shell { overflow: hidden; padding-bottom: 16px; }
  .anchor { position: relative; }
  .region { width: 100%; }
  .surface { width: 100%; border: 1px solid rgba(0,0,0,.14); border-radius: 16px; padding: 12px; height: 120px; background: #fff; }
  .hidden-usage { display: none; }
  .zsb-est, .zsb-pulse { animation: none !important; opacity: 1 !important; }
</style></head><body>
<div class="pane" data-session-id="sess_demo">
  <div class="shell"><div class="anchor">
    <div class="region chat-composer-region" data-testid="v4-composer">
      <div class="hidden-usage" data-usage-used="142600" data-usage-max="200000"></div>
      <div class="chat-composer-input-surface surface">输入消息…</div>
    </div>
  </div></div>
</div>
<script>
  window.__ZCODE_STATUSBAR_BRIDGE__ = { getPaneId: () => 'workspace-main', getSessionSnapshot: () => null, getContextBreakdown: () => ({ used: 142600, size: 200000 }) };
  window.__ZCODE_STATUSBAR_VERSION__ = 'test';
  window.__ZCODE_STATUSBAR_TURN__ = { tokPerSec: 87, estimated: true, updatedAt: Date.now() };
</script>
<script>${src}</script>
</body></html>`;

const HERE = path.dirname(new URL(import.meta.url).pathname);const read = (p) => fs.readFileSync(path.join(HERE, '..', 'statusbar', p), 'utf8');
const ASSETS = [read('ramp.js'), read('statusbar.js')].join('\n;\n');
const CLEANUP = '(function(){if(window.__ZCODE_STATUSBAR_DISPOSE__)window.__ZCODE_STATUSBAR_DISPOSE__();window.__ZCODE_STATUSBAR__=false;})();\n';

const browser = await chromium.launch({ executablePath: CHROME });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 738 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.setContent(HOST_HTML(ASSETS));
  await page.waitForTimeout(1500);

  const measure = () => page.evaluate(async () => {
    const sc = document.querySelector('.scroll');
    sc.scrollTop = sc.scrollHeight;
    for (let i = 0; i < 20; i++) await new Promise(requestAnimationFrame);
    const bars = [...document.querySelectorAll('.zsb-bar')];
    const bar = bars[bars.length - 1];
    const b = bar.getBoundingClientRect();
    const region = document.querySelector('.region').getBoundingClientRect();
    const dock = document.querySelector('.dock').getBoundingClientRect();
    // 最近的可裁剪祖先内沿：状态条越过它就是被裁掉的部分
    let clipBottom = Infinity;
    for (let n = bar.parentElement; n; n = n.parentElement) {
      const cs = getComputedStyle(n);
      if (cs.overflowY !== 'visible') {
        clipBottom = n.getBoundingClientRect().bottom - parseFloat(cs.borderBottomWidth);
        break;
      }
    }
    const marginBottom = bar.style.marginBottom || null;
    // 条盒子与输入框的左右边界差：宿主输入框被限制在 max-w-6xl 内容列内，条若按窗格
    // 全宽布局，两者边界会差出几百像素。用 pill 跨度测不出来（flex center 会自己居中），
    // 必须用盒子的实际边界。
    const barBox = bar.getBoundingClientRect();
    return {
      count: bars.length,
      // 状态条是 region 的后代 = 插进了 composer 内部（错位形态）
      insideComposer: document.querySelector('.region').contains(bar),
      bar: [Math.round(b.top), Math.round(b.bottom)],
      composer: [Math.round(region.top), Math.round(region.bottom)],
      dock: [Math.round(dock.top), Math.round(dock.bottom)],
      viewportH: window.innerHeight,
      marginBottom,
      slot: bar.getAttribute('data-zsb-slot'),
      gapAbove: Math.round(b.top - region.bottom),
      // 死区以窗口底为基准：滚动容器底沿不是可视边界，容器外的 padding 同样留在窗口里
      deadGap: Math.round(window.innerHeight - b.bottom),
      // 条到会话面板底的间距：上下对称的判据用这条（面板底是条真正对齐的基准）
      gapBelowPane: Math.round(document.querySelector('[data-session-id]').getBoundingClientRect().bottom - b.bottom),
      clipped: b.bottom > clipBottom + 0.5,
      toClip: Math.round(clipBottom - b.bottom),
      // 条的盒子相对输入框的内缩（px-2 = 8px），左右必须一致且量级正确
      boxLeftInset: Math.round(region.left - barBox.left),
      boxRightInset: Math.round(barBox.right - region.right),
    };
  });

  const first = await measure();
  const ctx = JSON.stringify({ first, errors });

  assert.deepEqual(errors, [], 'page errors: ' + ctx);
  assert.equal(first.count, 1, '挂载后应只有一条状态条: ' + ctx);
  assert.equal(first.insideComposer, false, '状态条不得插进 composer 内部: ' + ctx);
  assert.ok(first.bar[0] >= first.composer[1] - 0.5, '状态条应位于输入框下方: ' + ctx);
  // 不变量 B：条必须完整可见（不得被滚动容器裁掉），且上下两条间距必须相等。
  //
  // 这里曾经踩过两个坑，都是「测试绿但真机丑」：
  //   1. 断言基准取滚动容器底，于是窗口底下那 20px（timeline pb-4 + #content pb-1）
  //      从未被检查，24px 死区在测试里恒绿。
  //   2. 只断言「上方 4px」，把下方留白单独放宽到 6~12px，于是「上 4 / 下 12」的
  //      不对称也能过。用户两次反馈「贴边框」「上下不对称」都来自这里。
  // 正确的不变量是一条：上方间距 == 下方间距（条到底边）。
  assert.equal(first.clipped, false, '状态条不得被任何祖先裁剪: ' + ctx);
  assert.ok(first.gapAbove >= 6, '输入框到状态条应留出可见间距: ' + ctx);
  assert.ok(first.deadGap >= 0, '状态条不得溢出窗口底: ' + ctx);
  // 下方以面板底为基准：壳层的透明 pb-1 不属于条的可控留白
  assert.ok(Math.abs(first.gapBelowPane - first.gapAbove) <= 2,
    '上下间距必须对称（上方 ' + first.gapAbove + ' / 下方 ' + first.gapBelowPane + '）: ' + ctx);
  // 条盒子应与输入框左右各内缩 8px（宿主 dock-content 的 px-2）。真机曾因条按窗格
  // 全宽布局而右沿超出输入框 220px，表现为「左右间隙不对等」。
  assert.ok(Math.abs(first.boxLeftInset - 8) <= 2,
    '条左边界应比输入框内缩 8px: ' + ctx);
  assert.ok(Math.abs(first.boxRightInset - 8) <= 2,
    '条右边界应比输入框内缩 8px: ' + ctx);

  // C：内核渲染端热重载会整段重注入；旧实例必须先自清，否则每轮多一条并把 composer 顶起。
  for (let i = 1; i <= 2; i++) {
    await page.evaluate((src) => { (0, eval)(src); }, CLEANUP + ASSETS);
    await page.waitForTimeout(1200);
    const after = await measure();
    const label = 'hot-reload #' + i;
    assert.equal(after.count, 1, label + ' 后应仍只有一条状态条: ' + JSON.stringify({ after, errors }));
    assert.deepEqual(after.composer, first.composer, label + ' 后输入框位置不得漂移: ' + JSON.stringify({ first, after }));
  }

  // D：不带 cleanup 的重复注入（dom-ready 与 did-finish-load 同毫秒各触发一次的形态）
  // 也必须收敛到一条：实例自己接管清理，旧实例停手后不能再把条挂回来。
  for (let i = 1; i <= 2; i++) {
    await page.evaluate((src) => { (0, eval)(src); }, ASSETS);
    await page.waitForTimeout(2400); // 跨过旧实例那一轮 1s 轮询才看得出是否会复活
    const after = await measure();
    const label = 'bare re-inject #' + i;
    assert.equal(after.count, 1, label + ' 后应仍只有一条状态条: ' + JSON.stringify({ after, errors }));
    assert.deepEqual(after.composer, first.composer, label + ' 后输入框位置不得漂移: ' + JSON.stringify({ first, after }));
  }

  // E：采样循环只能有一套。重复注入若各留一个 100ms 定时器，turn 事件会成倍派发。
  const turnRate = await page.evaluate(async () => {
    const before = window.__ZCODE_STATUSBAR_TURN_API__;
    let n = 0;
    const on = () => { n++; };
    window.addEventListener('zcode-statusbar:turn', on);
    await new Promise((r) => setTimeout(r, 1500));
    window.removeEventListener('zcode-statusbar:turn', on);
    return { sameApi: window.__ZCODE_STATUSBAR_TURN_API__ === before, turns: n };
  });
  assert.equal(turnRate.sameApi, true, '重复注入后应只有最后一套采样 API: ' + JSON.stringify(turnRate));

  // F：槽位契约。真机结构下必须走 outer（滚动容器外），否则死区无法归零。
  const slotInfo = await page.evaluate(() => {
    const bar = document.querySelector('.zsb-bar');
    return { slot: bar.getAttribute('data-zsb-slot'), parentTag: bar.parentElement.className || bar.parentElement.tagName };
  });
  assert.equal(slotInfo.slot, 'outer', '真机结构下应挂到滚动容器外: ' + JSON.stringify(slotInfo));

  // G：结构认不出时必须回退到旧挂载，且条仍在（宁可有死区，不丢条）。
  // 用一个没有滚动容器的宿主页面：composer 直接放在普通流里，任何祖先都不裁剪。
  const fallbackPage = await browser.newPage({ viewport: { width: 1280, height: 738 } });
  try {
    await fallbackPage.setContent(NO_SCROLL_HTML(ASSETS));
    await fallbackPage.waitForTimeout(1600);
    const fallback = await fallbackPage.evaluate(() => {
      const bars = [...document.querySelectorAll('.zsb-bar')];
      const bar = bars[bars.length - 1];
      const composer = document.querySelector('[data-testid="v4-composer"]');
      return {
        count: bars.length,
        slot: bar ? bar.getAttribute('data-zsb-slot') : null,
        // 回退后条应插在 composer 之后（同一父节点）
        parentIsComposerParent: bar ? bar.parentElement === composer.parentElement : false,
      };
    });
    assert.equal(fallback.count, 1, '回退挂载后仍应只有一条状态条: ' + JSON.stringify(fallback));
    assert.equal(fallback.slot, 'inner', '结构认不出时应回退到 inner: ' + JSON.stringify(fallback));
    assert.equal(fallback.parentIsComposerParent, true, '回退后条应插在 composer 之后: ' + JSON.stringify(fallback));
  } finally {
    await fallbackPage.close();
  }

  // H：槽位之上的留白不是常量的。applySlotMargin 只读 host 一层的 padding-bottom，
  // 而这层之上的壳层（真机 #content pb-1）、以及宿主版本差异插入的中间层，它们的
  // padding 会让条离面板底更远。Windows 上表现为「状态条离底边偏高」。判据：无论
  // 壳层与中间层怎么变，条到面板底的距离必须恒等于 bar 到输入框的距离。
  const VARIANTS = [
    { label: '壳层 pb=4（真机 Mac 形态）', shellPb: 4, midPb: null },
    { label: '壳层 pb=16', shellPb: 16, midPb: null },
    { label: '壳层 pb=32', shellPb: 32, midPb: null },
    { label: '中间层 pb=8', shellPb: 4, midPb: 8 },
    { label: '中间层 pb=16', shellPb: 4, midPb: 16 },
    { label: '壳层 16 + 中间层 8', shellPb: 16, midPb: 8 },
  ];
  const spacingRows = [];
  for (const v of VARIANTS) {
    const p = await browser.newPage({ viewport: { width: 1280, height: 738 } });
    try {
      const errs = [];
      p.on('pageerror', (e) => errs.push(String(e)));
      await p.setContent(VARIANT_HTML(ASSETS, v));
      await p.waitForTimeout(1500);
      const row = await p.evaluate(() => {
        const sc = document.querySelector('.scroll');
        sc.scrollTop = sc.scrollHeight;
        const bar = [...document.querySelectorAll('.zsb-bar')].pop();
        const b = bar.getBoundingClientRect();
        const region = document.querySelector('.region').getBoundingClientRect();
        const pane = document.querySelector('[data-session-id]').getBoundingClientRect();
        return {
          gapAbove: Math.round(b.top - region.bottom),
          gapBelow: Math.round(pane.bottom - b.bottom),
          margin: bar.style.marginBottom || null,
        };
      });
      spacingRows.push({ ...row, label: v.label, errors: errs });
    } finally {
      await p.close();
    }
  }
  const spacingCtx = JSON.stringify(spacingRows);
  for (const r of spacingRows) {
    assert.deepEqual(r.errors, [], '变体 ' + r.label + ' 不得报错: ' + spacingCtx);
    assert.ok(Math.abs(r.gapBelow - r.gapAbove) <= 2,
      '变体「' + r.label + '」上下间距必须对称（上 ' + r.gapAbove + ' / 下 ' + r.gapBelow + '）: ' + spacingCtx);
  }
  const belowSet = new Set(spacingRows.map((r) => r.gapBelow));
  assert.equal(belowSet.size, 1,
    '条到面板底的距离不得随外层留白变化（实测 ' + [...belowSet].join(' / ') + '）: ' + spacingCtx);

  console.log('Passed composer-dock: 状态条在输入框下方、完整可见、重载与重复注入都不累积');
  console.log('Passed composer-dock: 外层留白变化时底部间距恒定 ' + JSON.stringify(spacingRows.map((r) => [r.gapAbove, r.gapBelow])));

  // I：短会话。消息不满一屏时滚动容器不可滚（scrollHeight === clientHeight），旧判据
  // 恒假，resolveSlot 永远返回 null，条永久停在 inner，Windows 上 27px 下边距常驻
  // （issue #16 的第二个场景）。新判据只看 dock 层定位形态，与内容多少无关。
  const shortPage = await browser.newPage({ viewport: { width: 1280, height: 738 } });
  try {
    const errs = [];
    shortPage.on('pageerror', (e) => errs.push(String(e)));
    await shortPage.setContent(HOST_HTML(ASSETS, { historyHeight: 200 }));
    await shortPage.waitForTimeout(1500);
    const short = await shortPage.evaluate(() => {
      const sc = document.querySelector('.scroll');
      const bar = [...document.querySelectorAll('.zsb-bar')].pop();
      const b = bar.getBoundingClientRect();
      const region = document.querySelector('.region').getBoundingClientRect();
      const pane = document.querySelector('[data-session-id]').getBoundingClientRect();
      return {
        scrollable: sc.scrollHeight > sc.clientHeight + 1,
        count: document.querySelectorAll('.zsb-bar').length,
        slot: bar.getAttribute('data-zsb-slot'),
        gapAbove: Math.round(b.top - region.bottom),
        gapBelowPane: Math.round(pane.bottom - b.bottom),
      };
    });
    const shortCtx = JSON.stringify({ short, errors: errs });
    assert.deepEqual(errs, [], '短会话不得报错: ' + shortCtx);
    assert.equal(short.scrollable, false, '短会话夹具必须不可滚（否则测不到该场景）: ' + shortCtx);
    assert.equal(short.count, 1, '短会话仍应只有一条状态条: ' + shortCtx);
    assert.equal(short.slot, 'outer', '短会话也应挂到滚动容器外: ' + shortCtx);
    assert.ok(Math.abs(short.gapBelowPane - short.gapAbove) <= 2,
      '短会话上下间距必须对称（上 ' + short.gapAbove + ' / 下 ' + short.gapBelowPane + '）: ' + shortCtx);
  } finally {
    await shortPage.close();
  }

  // J：冷启动迁移（真正的 inner → outer）。宿主先渲染壳、滚动容器后到位（初始
  // overflow:hidden，不构成可外挂槽位），此时条只能落 inner；容器就位后 1 秒内必须
  // 迁到 outer。旧实现落进 inner 后永不重判，会永久停在回退挂载（issue #16）。
  const coldPage = await browser.newPage({ viewport: { width: 1280, height: 738 } });
  try {
    const errs = [];
    coldPage.on('pageerror', (e) => errs.push(String(e)));
    await coldPage.setContent(HOST_HTML(ASSETS, { scrollOverflowY: 'hidden' }));
    await coldPage.waitForTimeout(1400);
    const before = await coldPage.evaluate(() => {
      const bar = [...document.querySelectorAll('.zsb-bar')].pop();
      return {
        count: document.querySelectorAll('.zsb-bar').length,
        slot: bar ? bar.getAttribute('data-zsb-slot') : null,
        composer: Math.round(document.querySelector('.region').getBoundingClientRect().top),
      };
    });
    const scrollTopBefore = await coldPage.evaluate(() => {
      const sc = [...document.querySelectorAll('.scroll')].pop();
      return { scrollTop: sc.scrollTop, barTopBefore: Math.round([...document.querySelectorAll('.zsb-bar')].pop().getBoundingClientRect().top) };
    });
    await coldPage.evaluate(() => { document.querySelector('.scroll').style.overflowY = 'auto'; });
    await coldPage.waitForTimeout(2200);
    const settled = await coldPage.evaluate(() => Math.round(document.querySelector('.region').getBoundingClientRect().top));
    await coldPage.waitForTimeout(1500);
    const late = await coldPage.evaluate(() => Math.round(document.querySelector('.region').getBoundingClientRect().top));
    const after = await coldPage.evaluate(() => {
      const bar = [...document.querySelectorAll('.zsb-bar')].pop();
      const b = bar.getBoundingClientRect();
      const region = document.querySelector('.region').getBoundingClientRect();
      const pane = document.querySelector('[data-session-id]').getBoundingClientRect();
      return {
        count: document.querySelectorAll('.zsb-bar').length,
        slot: bar.getAttribute('data-zsb-slot'),
        gapAbove: Math.round(b.top - region.bottom),
        gapBelowPane: Math.round(pane.bottom - b.bottom),
        composer: Math.round(region.top),
        barTop: Math.round(b.top),
      };
    });
    const coldCtx = JSON.stringify({ before, scrollTopBefore, after, settled, late, errors: errs });
    assert.deepEqual(errs, [], '冷启动迁移不得报错: ' + coldCtx);
    assert.equal(before.count, 1, '初始化应只有一条状态条: ' + coldCtx);
    assert.equal(before.slot, 'inner', '滚动容器未就位时应落 inner: ' + coldCtx);
    assert.equal(after.count, 1, '迁移后仍应只有一条状态条: ' + coldCtx);
    assert.equal(after.slot, 'outer', '滚动容器就位后应迁到 outer: ' + coldCtx);
    assert.ok(Math.abs(after.gapBelowPane - after.gapAbove) <= 2,
      '迁移后上下间距必须对称（上 ' + after.gapAbove + ' / 下 ' + after.gapBelowPane + '）: ' + coldCtx);
    // 条离开 dock 后输入框会一次性下移条所占的高度，这是迁移的固有代价；要求的是
    // 位移有界（不超过条高 + 间距）且此后不再变化，不是零位移。
    assert.ok(Math.abs(after.composer - before.composer) <= 40,
      '迁移造成的输入框位移必须有界: ' + coldCtx);
    assert.equal(late, settled, '迁移收敛后输入框不得继续漂移: ' + coldCtx);
  } finally {
    await coldPage.close();
  }

  // L：防抖。dock 为 sticky 但 resolveSlot 给不出槽位（没有 overflow-y:auto|scroll
  // 的滚动祖先）时，对账必须保持 inner 不动，不能求出 want=outer 而每秒卸载重建
  // （那会关闭弹层、闪屏）。判据：8 秒内 bar 节点身份不变。
  const debouncePage = await browser.newPage({ viewport: { width: 1280, height: 738 } });
  try {
    const errs = [];
    debouncePage.on('pageerror', (e) => errs.push(String(e)));
    await debouncePage.setContent(HOST_HTML(ASSETS, { dockOpaqueShell: true, scrollOverflowY: 'hidden' }));
    await debouncePage.waitForTimeout(1200);
    await debouncePage.evaluate(() => { window.__probeBar = [...document.querySelectorAll('.zsb-bar')].pop(); });
    await debouncePage.waitForTimeout(8000);
    const debounce = await debouncePage.evaluate(() => {
      const bar = [...document.querySelectorAll('.zsb-bar')].pop();
      return {
        count: document.querySelectorAll('.zsb-bar').length,
        sameNode: bar === window.__probeBar,
        slot: bar ? bar.getAttribute('data-zsb-slot') : null,
      };
    });
    const debounceCtx = JSON.stringify({ debounce, errors: errs });
    assert.deepEqual(errs, [], '防抖场景不得报错: ' + debounceCtx);
    assert.equal(debounce.count, 1, '防抖场景仍应只有一条状态条: ' + debounceCtx);
    assert.equal(debounce.slot, 'inner', 'sticky 但不可外挂时应保持 inner: ' + debounceCtx);
    assert.equal(debounce.sameNode, true,
      'sticky 但不可外挂时不得每轮卸载重建（bar 节点身份必须不变）: ' + debounceCtx);
  } finally {
    await debouncePage.close();
  }

  // K：浮窗形态（侧栏完整视图）。dock 为 absolute 且带宿主属性，滚动容器照样可滚——
  // 正是旧判据会误挂 outer 的形态。新判据要求 sticky，识别到 absolute 后保持 inner。
  // 带属性是为了覆盖「识别到浮窗后拒绝外挂」这条路径（无属性时靠 unknown 不动，
  // 测到的是另一件事）。
  const floatingPage = await browser.newPage({ viewport: { width: 1280, height: 738 } });
  try {
    const errs = [];
    floatingPage.on('pageerror', (e) => errs.push(String(e)));
    await floatingPage.setContent(HOST_HTML(ASSETS, { dockPosition: 'absolute', dockAttr: true }));
    await floatingPage.waitForTimeout(1500);
    const at1 = await floatingPage.evaluate(() => {
      const bar = [...document.querySelectorAll('.zsb-bar')].pop();
      return { count: document.querySelectorAll('.zsb-bar').length, slot: bar ? bar.getAttribute('data-zsb-slot') : null };
    });
    await floatingPage.waitForTimeout(1800);
    const at3 = await floatingPage.evaluate(() => {
      const sc = document.querySelector('.scroll');
      const bar = [...document.querySelectorAll('.zsb-bar')].pop();
      return {
        scrollable: sc.scrollHeight > sc.clientHeight + 1,
        count: document.querySelectorAll('.zsb-bar').length,
        slot: bar ? bar.getAttribute('data-zsb-slot') : null,
      };
    });
    const floatCtx = JSON.stringify({ at1, at3, errors: errs });
    assert.deepEqual(errs, [], '浮窗形态不得报错: ' + floatCtx);
    assert.equal(at3.scrollable, true, '浮窗夹具的滚动容器仍可滚（旧判据会误挂 outer）: ' + floatCtx);
    assert.equal(at1.count, 1, '浮窗形态仍应只有一条状态条: ' + floatCtx);
    assert.equal(at1.slot, 'inner', '浮窗形态应保持 inner: ' + floatCtx);
    assert.equal(at3.count, 1, '浮窗形态不得叠条: ' + floatCtx);
    assert.equal(at3.slot, 'inner', '浮窗形态 3 秒内不得迁移: ' + floatCtx);
  } finally {
    await floatingPage.close();
  }

  // M：normal → 浮窗的动态切换。anchor 不变，只有 dock 定位从 sticky 变 absolute。
  // 属性缺失时也必须认出来并降级——兜底识别若只认 sticky，条会卡在 outer、被拖进
  // 绝对定位盒里。这条覆盖「无属性 + sticky → absolute」这一最容易失守的路径。
  const switchPage = await browser.newPage({ viewport: { width: 1280, height: 738 } });
  try {
    const errs = [];
    switchPage.on('pageerror', (e) => errs.push(String(e)));
    await switchPage.setContent(HOST_HTML(ASSETS, { dockPosition: 'sticky' }));
    await switchPage.waitForTimeout(1500);
    const normal = await switchPage.evaluate(() => {
      const bar = [...document.querySelectorAll('.zsb-bar')].pop();
      return { slot: bar ? bar.getAttribute('data-zsb-slot') : null };
    });
    await switchPage.evaluate(() => { document.querySelector('.dock').style.position = 'absolute'; });
    await switchPage.waitForTimeout(2500);
    const floating = await switchPage.evaluate(() => {
      const bar = [...document.querySelectorAll('.zsb-bar')].pop();
      return { count: document.querySelectorAll('.zsb-bar').length, slot: bar ? bar.getAttribute('data-zsb-slot') : null };
    });
    await switchPage.evaluate(() => { document.querySelector('.dock').style.position = 'sticky'; });
    await switchPage.waitForTimeout(2500);
    const back = await switchPage.evaluate(() => {
      const bar = [...document.querySelectorAll('.zsb-bar')].pop();
      return { count: document.querySelectorAll('.zsb-bar').length, slot: bar ? bar.getAttribute('data-zsb-slot') : null };
    });
    const switchCtx = JSON.stringify({ normal, floating, back, errors: errs });
    assert.deepEqual(errs, [], '形态切换不得报错: ' + switchCtx);
    assert.equal(normal.slot, 'outer', '普通形态应挂 outer: ' + switchCtx);
    assert.equal(floating.slot, 'inner', '切到浮窗后应降级 inner（属性缺失也要认 absolute）: ' + switchCtx);
    assert.equal(back.slot, 'outer', '切回普通形态应升回 outer: ' + switchCtx);
    assert.equal(back.count, 1, '来回切换后不得叠条: ' + switchCtx);
  } finally {
    await switchPage.close();
  }

  // N–R：上下间距双向收敛与槽位识别放宽（Windows 高度偏大的三条路径）。
  // 此前只有下方收敛：dock 一带 padding-bottom，上方间距就整段叠上去（上 24 / 下 8）；
  // 属性层是 static 外壳、或 dock 内有 overflow:hidden 壳时槽位判不出，条停在 inner。
  const measureGaps = (page) => page.evaluate(() => {
    const sc = document.querySelector('.scroll');
    sc.scrollTop = sc.scrollHeight;
    const bar = [...document.querySelectorAll('.zsb-bar')].pop();
    const b = bar.getBoundingClientRect();
    const surface = document.querySelector('.surface').getBoundingClientRect();
    const pane = document.querySelector('[data-session-id]').getBoundingClientRect();
    return {
      count: document.querySelectorAll('.zsb-bar').length,
      slot: bar.getAttribute('data-zsb-slot'),
      gapAbove: Math.round(b.top - surface.bottom),
      gapBelowPane: Math.round(pane.bottom - b.bottom),
      barH: Math.round(b.height),
      marginTop: bar.style.marginTop || null,
      diagGap: window.__ZCODE_STATUSBAR_DIAG ? window.__ZCODE_STATUSBAR_DIAG.gap : null,
    };
  });
  const GAP_CASES = [
    // N：dock-content / region 的底部留白叠在条上方，必须被 margin-top 吸收。
    // region 带 padding-bottom 时视觉基准是输入面下沿，不是 region 边框盒下沿。
    { label: 'N dock-content pb16 + region mb8 + region pb12',
      opts: { extraCss: '.dock-content{padding-bottom:16px} .region{margin-bottom:8px;padding-bottom:12px}' } },
    { label: 'N2 scroll pb16', opts: { extraCss: '.scroll{padding-bottom:16px}' } },
    // P：dock 内 overflow:hidden 壳不是滚动容器，槽位判定应跳过它。
    { label: 'P dock 内 hidden 壳', opts: { dockInnerShell: true } },
    // Q：属性层是 static 外壳（display:contents）、sticky 在内层，不得判 unknown。
    { label: 'Q 属性外壳 static', opts: { attrWrapContents: true } },
    // R：宿主全局 button min-height 不得把条撑高（Windows 侧重置形态）。
    { label: 'R host button min-height36', opts: { extraCss: 'button{min-height:36px}' } },
  ];
  for (const c of GAP_CASES) {
    const p = await browser.newPage({ viewport: { width: 1280, height: 738 } });
    try {
      const errs = [];
      p.on('pageerror', (e) => errs.push(String(e)));
      await p.setContent(HOST_HTML(ASSETS, c.opts));
      await p.waitForTimeout(1600);
      const row = await measureGaps(p);
      const ctx = JSON.stringify({ row, errors: errs });
      assert.deepEqual(errs, [], c.label + ' 不得报错: ' + ctx);
      assert.equal(row.count, 1, c.label + ' 应只有一条状态条: ' + ctx);
      assert.equal(row.slot, 'outer', c.label + ' 应挂 outer: ' + ctx);
      assert.ok(Math.abs(row.gapAbove - 8) <= 1,
        c.label + ' 上方间距必须收敛到 8（实测 ' + row.gapAbove + '）: ' + ctx);
      assert.ok(Math.abs(row.gapBelowPane - 8) <= 1,
        c.label + ' 下方间距必须收敛到 8（实测 ' + row.gapBelowPane + '）: ' + ctx);
      assert.equal(row.barH, 22, c.label + ' 条高必须恒为 22: ' + ctx);
    } finally {
      await p.close();
    }
  }

  // O：迟到布局。挂载后宿主才给 dock-content 加 padding-bottom（祖先尺寸不变，
  // ResizeObserver 不触发），下一轮渲染必须把上方间距收敛回来，且不重建 bar 节点。
  const latePage = await browser.newPage({ viewport: { width: 1280, height: 738 } });
  try {
    const errs = [];
    latePage.on('pageerror', (e) => errs.push(String(e)));
    await latePage.setContent(HOST_HTML(ASSETS));
    await latePage.waitForTimeout(1600);
    const before = await measureGaps(latePage);
    await latePage.evaluate(() => {
      window.__probeBar = [...document.querySelectorAll('.zsb-bar')].pop();
      document.querySelector('.dock-content').style.paddingBottom = '16px';
    });
    await latePage.waitForTimeout(2600);
    const after = await measureGaps(latePage);
    const sameNode = await latePage.evaluate(() =>
      [...document.querySelectorAll('.zsb-bar')].pop() === window.__probeBar);
    const lateCtx = JSON.stringify({ before, after, sameNode, errors: errs });
    assert.deepEqual(errs, [], '迟到布局不得报错: ' + lateCtx);
    assert.equal(after.slot, 'outer', '迟到布局后仍应 outer: ' + lateCtx);
    assert.ok(Math.abs(after.gapAbove - 8) <= 1,
      '迟到 padding 后上方间距必须收敛回 8（实测 ' + after.gapAbove + '）: ' + lateCtx);
    assert.ok(Math.abs(after.gapBelowPane - 8) <= 1,
      '迟到 padding 后下方间距必须保持 8（实测 ' + after.gapBelowPane + '）: ' + lateCtx);
    assert.equal(sameNode, true, '收敛不得重建 bar 节点: ' + lateCtx);
  } finally {
    await latePage.close();
  }
  console.log('Passed composer-dock: 上下间距双向收敛、迟到布局与槽位识别放宽');

  console.log('Passed composer-dock: 短会话、冷启动迁移、浮窗与形态切换的槽位判定');
  await page.close();
} finally {
  await browser.close();
}
