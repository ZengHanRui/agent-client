/**
 * 浏览器多开 / 指纹 / 拟人行为的纯 Node 断言（不需要 Electron）。
 *
 *   node data/browser-human-fingerprint-check.mjs
 *   → BROWSER_MULTI_OK
 *
 * 为什么要有这一层：human.mjs 与 fingerprint.mjs 的逻辑可以完全脱离 Electron 验证 ——
 * 用一个假 guest 收集 sendInputEvent，就能断言「轨迹不是直线」「按压时长在人类区间」
 * 「输入节奏有方差」「指纹画像自洽」。这些正是站点侧判断机器人时看的东西，
 * 靠肉眼点两下看不出来。
 */
import { buildFingerprint, fingerprintSummary, shimSource, FINGERPRINT_IDS } from '../electron/agent/fingerprint.mjs';
import { humanClick, humanDrag, humanMove, humanScroll, humanType } from '../electron/agent/human.mjs';
import {
  closeSession,
  createSession,
  initSessions,
  listSessions,
  resolveSession,
  view,
} from '../electron/agent/browser-sessions.mjs';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const failures = [];
const check = (ok, label, detail) => {
  if (ok) {
    console.log(`  ✓ ${label}`);
  } else {
    console.log(`  ✗ ${label}${detail === undefined ? '' : ` → ${JSON.stringify(detail)}`}`);
    failures.push(label);
  }
};

/** 假 guest：只记录事件与时间戳。 */
function mockGuest(id = 1) {
  const events = [];
  return {
    id,
    events,
    sendInputEvent(event) {
      events.push({ ...event, at: Date.now() });
    },
  };
}

// ── 1. 指纹画像 ─────────────────────────────────────────────────────────────
console.log('== 指纹画像 ==');
const fpA = buildFingerprint('brw_abc');
const fpB = buildFingerprint('brw_abc');
const fpC = buildFingerprint('brw_xyz');

check(fpA.id === fpB.id, '同一 seed 得到同一画像（刷新不变才是人）', { a: fpA.id, b: fpB.id });
check(
  FINGERPRINT_IDS.every((id) => buildFingerprint('seed', id).id === id),
  '四个预设都能显式指定',
  FINGERPRINT_IDS,
);
check(
  fpA.ua.includes('Chrome/') && !fpA.ua.includes('Electron'),
  'UA 不含 Electron 痕迹',
  fpA.ua,
);
const brandVersion = fpA.uaBrands.find((item) => item.brand === 'Google Chrome' || item.brand === 'Microsoft Edge');
check(
  Boolean(brandVersion) && fpA.ua.includes(`/${brandVersion.version}.0.0.0`),
  'UA 主版本与 UA-CH brands 一致（不自洽最容易被抓）',
  { brand: brandVersion, ua: fpA.ua },
);
check(fpA.uaFullVersion.startsWith(brandVersion.version), 'uaFullVersion 与主版本一致', fpA.uaFullVersion);
check(fpA.languages[0] === 'zh-CN', '语言列表首项是 zh-CN', fpA.languages);
check(fpA.hardwareConcurrency >= 4 && fpA.hardwareConcurrency <= 32, '硬件并发数在真实区间', fpA.hardwareConcurrency);
check(fpA.webgl.renderer.includes('ANGLE'), 'WebGL renderer 是 ANGLE（不是 SwiftShader 软件渲染）', fpA.webgl.renderer);
check(fpA.canvasSeed > 0 && fpA.audioSeed > 0, 'Canvas / Audio 噪声种子已生成', {
  canvas: fpA.canvasSeed,
  audio: fpA.audioSeed,
});
check(fpA.canvasSeed !== buildFingerprint('brw_other').canvasSeed || fpA.id !== buildFingerprint('brw_other').id, '不同会话的噪声种子不同');
check(typeof fingerprintSummary(fpA) === 'string' && fingerprintSummary(fpA).includes('核'), '摘要可读', fingerprintSummary(fpA));
check(fpC.id !== undefined, '其它 seed 也能生成画像');

// ── 2. 注入脚本 ─────────────────────────────────────────────────────────────
console.log('== 注入脚本 ==');
const shim = shimSource(fpA);
const must = [
  ["navigator.webdriver", 'webdriver'],
  ['userAgentData', 'userAgentData'],
  ['getHighEntropyValues', 'getHighEntropyValues'],
  ['UNMASKED 相关常量 37445', '37445'],
  ['UNMASKED 相关常量 37446', '37446'],
  ['Canvas 噪声', 'getImageData'],
  ['Audio 噪声', 'getFloatFrequencyData'],
  ['window.chrome', 'chrome.loadTimes'],
  ['插件列表', 'PluginArray'],
  ['时区', 'resolvedOptions'],
  ['幂等守卫', '__agentFingerprintApplied'],
];
for (const [label, needle] of must) check(shim.includes(needle), `注入脚本包含 ${label}`);
check(!shim.includes('Electron'), '注入脚本不含 Electron 字样');
check(shim.includes(JSON.stringify(fpA.timezone)), '脚本里写入了该画像的时区');
check(shim.length > 3000, '脚本不是空壳', shim.length);

// ── 3. 拟人鼠标轨迹 ─────────────────────────────────────────────────────────
console.log('== 拟人鼠标 ==');
const guest = mockGuest();
await humanMove(guest, { x: 640, y: 380 });
const moves = guest.events.filter((event) => event.type === 'mouseMove');
check(moves.length >= 8, '移动被拆成多步（不是一步瞬移）', moves.length);

// 直线判定：所有点都落在起终点连线上 → 机器
const from = { x: moves[0].x, y: moves[0].y };
const to = moves[moves.length - 1];
const dx = to.x - from.x;
const dy = to.y - from.y;
const length = Math.hypot(dx, dy) || 1;
let maxDeviation = 0;
for (const point of moves) {
  const deviation = Math.abs((point.x - from.x) * dy - (point.y - from.y) * dx) / length;
  maxDeviation = Math.max(maxDeviation, deviation);
}
check(maxDeviation > 0.5, '轨迹是曲线（偏离直线 > 0.5px）', { maxDeviation: Number(maxDeviation.toFixed(2)) });
check(to.x === 640 && to.y === 380, '终点精确落在目标点', to);
const gaps = moves.slice(1).map((point, index) => point.at - moves[index].at);
const avgGap = gaps.reduce((sum, gap) => sum + gap, 0) / Math.max(1, gaps.length);
check(avgGap >= 5 && avgGap <= 40, '步间隔在人类区间（5~40ms）', { avgGap: Number(avgGap.toFixed(1)) });

// ── 4. 拟人点击 ─────────────────────────────────────────────────────────────
console.log('== 拟人点击 ==');
const clickGuest = mockGuest(2);
await humanClick(clickGuest, { x: 300, y: 220 });
const down = clickGuest.events.find((event) => event.type === 'mouseDown');
const up = clickGuest.events.find((event) => event.type === 'mouseUp');
check(Boolean(down) && Boolean(up), '按下与抬起都发生了');
check(up.at - down.at >= 35 && up.at - down.at <= 180, '按压时长在 35~180ms', { hold: up.at - down.at });
check(
  clickGuest.events.filter((event) => event.type === 'mouseMove').length >= 8,
  '点击前有移动轨迹',
);
check(clickGuest.events[0].type === 'mouseMove', '先移动后按下');

const dblGuest = mockGuest(3);
await humanClick(dblGuest, { x: 200, y: 200 }, { clickCount: 2 });
check(
  dblGuest.events.filter((event) => event.type === 'mouseDown').length === 2,
  '双击产生两次按下',
);

// ── 5. 拟人输入 ─────────────────────────────────────────────────────────────
console.log('== 拟人输入 ==');
const typeGuest = mockGuest(4);
const sample = 'hello world';
const started = Date.now();
await humanType(typeGuest, sample, { typoRate: 0 });
const elapsed = Date.now() - started;
const chars = typeGuest.events.filter((event) => event.type === 'char');
check(chars.length === sample.length, '每个字符一个 char 事件', { chars: chars.length, expect: sample.length });
check(
  chars.map((event) => event.text).join('') === sample,
  '字符顺序正确',
  chars.map((event) => event.text).join(''),
);
const charGaps = chars.slice(1).map((event, index) => event.at - chars[index].at);
const avgChar = charGaps.reduce((sum, gap) => sum + gap, 0) / Math.max(1, charGaps.length);
check(avgChar >= 20, '字符间隔有节奏（平均 ≥ 20ms，不是零间隔刷屏）', { avgChar: Number(avgChar.toFixed(1)) });
check(elapsed > sample.length * 20, '整体输入耗时符合逐字输入', { elapsed });
const variance =
  charGaps.reduce((sum, gap) => sum + (gap - avgChar) ** 2, 0) / Math.max(1, charGaps.length);
check(variance > 0, '间隔有方差（固定间隔就是机器）', { variance: Number(variance.toFixed(1)) });

// ── 6. 拟人滚动 ─────────────────────────────────────────────────────────────
console.log('== 拟人滚动 ==');
const scrollGuest = mockGuest(5);
await humanScroll(scrollGuest, { x: 400, y: 300, dy: 600 });
const wheels = scrollGuest.events.filter((event) => event.type === 'mouseWheel');
check(wheels.length >= 3, '滚动被拆成多档（不是一次跳到底）', wheels.length);
check(
  wheels.reduce((sum, event) => sum + event.deltaY, 0) === 600,
  '总滚动量精确等于请求值',
  wheels.reduce((sum, event) => sum + event.deltaY, 0),
);
check(new Set(wheels.map((event) => event.deltaY)).size > 1, '每档增量不同（有加速度感）');

// ── 7. 拟人拖拽 ─────────────────────────────────────────────────────────────
console.log('== 拟人拖拽 ==');
const dragGuest = mockGuest(6);
await humanDrag(dragGuest, { x: 100, y: 100 }, { x: 420, y: 320 });
const dragMoves = dragGuest.events.filter((event) => event.type === 'mouseMove' && event.button === 'left');
check(dragMoves.length >= 6, '拖拽过程中有中间移动', dragMoves.length);
check(
  dragGuest.events.some((event) => event.type === 'mouseDown') &&
    dragGuest.events.some((event) => event.type === 'mouseUp'),
  '拖拽有按下与抬起',
);

// ── 8. 多开会话注册表 ───────────────────────────────────────────────────────
console.log('== 多开会话注册表 ==');
const stateDir = mkdtempSync(join(tmpdir(), 'brw-sessions-'));
initSessions({ userDataDir: stateDir });

check(listSessions().length === 0, '初始没有会话');

const s1 = createSession({ url: 'https://example.com', label: '窗口 1' });
const s2 = createSession({ url: 'https://example.org', label: '窗口 2' });
check(s1.ok && s2.ok, '能连开两个会话');
check(listSessions().length === 2, '注册表里有 2 个会话', listSessions().length);
check(
  new Set(listSessions().map((item) => item.partition)).size === 2,
  '两个会话的 partition 不同（Cookie 隔离）',
  listSessions().map((item) => item.partition),
);
check(
  new Set(listSessions().map((item) => item.presetId)).size >= 1,
  '每个会话都分配了指纹预设',
  listSessions().map((item) => item.presetId),
);

const byId = resolveSession(s1.session.id);
check(byId.ok && byId.session.id === s1.session.id, '能按会话 id 定位');
const byLabel = resolveSession('窗口 2');
check(byLabel.ok && byLabel.session.id === s2.session.id, '能按窗口名定位');
const byIndex = resolveSession('1');
check(byIndex.ok && byIndex.session.id === s1.session.id, '能按序号定位');
const byActive = resolveSession();
check(byActive.ok && byActive.session.id === s2.session.id, '省略参数时用当前激活窗口', byActive.session?.label);
const byUrl = resolveSession('example.org');
check(byUrl.ok && byUrl.session.id === s2.session.id, '能按网址片段定位');
const miss = resolveSession('不存在的窗口');
check(!miss.ok && miss.error.includes('窗口'), '找不到时给出可读错误与现有窗口', miss.error);

const closed = closeSession(s2.session.id);
check(closed.ok && listSessions().length === 1, '关闭后列表减少');
check(view().activeId !== s2.session.id, '关闭当前窗口后激活窗口自动转移', view().activeId);

// 上限保护：默认最多 8 个
while (listSessions().length < 8) createSession({ url: 'about:blank' });
const overflow = createSession({ url: 'about:blank' });
check(!overflow.ok && overflow.error.includes('最多'), '超过上限时拒绝并说明原因', overflow.error);

if (failures.length > 0) {
  console.error(`\n✗ 失败 ${failures.length} 项：${failures.join(' / ')}`);
  process.exit(1);
}
console.log('\nBROWSER_MULTI_OK');
