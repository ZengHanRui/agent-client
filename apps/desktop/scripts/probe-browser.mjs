/**
 * 浏览器多开 + 指纹 的端到端验收探针。
 *
 * 覆盖：
 *   1. 进入浏览器页签会自动建一个窗口；点「+」能再开独立窗口
 *   2. 每个窗口的 webview 有**不同的 partition**（Cookie 隔离是真的，不是标签页）
 *   3. 每个 guest 的 navigator 都被改写过：UA 不含 Electron、webdriver=false、
 *      插件 5 个、userAgentData.brands 与 UA 主版本一致、时区正确
 *   4. WebGL UNMASKED_RENDERER 不是 SwiftShader（软件渲染是硬特征）
 *   5. 关掉一个窗口后列表与 webview 同步减少
 *
 * 用法：
 *   node scripts/probe-browser.mjs                     # 开发态（dist + electron .）
 *   node scripts/probe-browser.mjs <exe 路径>          # 打包产物
 *
 * 为什么必须连 webview 的 target：指纹注入在 guest 的渲染进程里，
 * 从宿主页面读不到；只有 CDP 挂到 webview target 上才能验到真实值。
 */
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 9451;
const profile = mkdtempSync(join(tmpdir(), 'agent-browser-probe-'));
const packagedExe = process.argv[2] ? resolve(process.argv[2]) : null;

const env = { ...process.env, DESKTOP_SOFTWARE_GPU: '1', DESKTOP_USER_DATA: profile };
delete env.ELECTRON_RUN_AS_NODE;
delete env.NODE_OPTIONS;

const child = packagedExe
  ? spawn(packagedExe, [`--remote-debugging-port=${PORT}`], { cwd: dirname(packagedExe), env, stdio: 'ignore' })
  : spawn(require('electron'), ['.', `--remote-debugging-port=${PORT}`], { cwd: ROOT, env, stdio: 'ignore' });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function fail(message, detail) {
  console.log(`[FAIL] ${message}${detail === undefined ? '' : ' ' + JSON.stringify(detail)}`);
  console.log('BROWSER_PROBE_FAILED');
  child.kill();
  process.exit(1);
}

// ── CDP 客户端（browser 级，支持 attach 到子 target） ────────────────────────
class Cdp {
  constructor(url) {
    this.ws = new WebSocket(url);
    this.seq = 0;
    this.waiting = new Map();
    this.ready = new Promise((ok, bad) => {
      this.ws.onopen = ok;
      this.ws.onerror = bad;
    });
    this.ws.onmessage = (event) => {
      const frame = JSON.parse(event.data);
      const entry = this.waiting.get(frame.id);
      if (!entry) return;
      this.waiting.delete(frame.id);
      if (frame.error) entry.reject(new Error(`${frame.error.message} (${frame.error.code})`));
      else entry.resolve(frame.result);
    };
  }

  send(method, params = {}, sessionId) {
    const id = (this.seq += 1);
    const payload = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;
    return new Promise((ok, bad) => {
      this.waiting.set(id, { resolve: ok, reject: bad });
      this.ws.send(JSON.stringify(payload));
    });
  }
}

let browserVersion = null;
for (let i = 0; i < 80; i += 1) {
  await sleep(500);
  try {
    browserVersion = await (await fetch(`http://127.0.0.1:${PORT}/json/version`)).json();
    if (browserVersion?.webSocketDebuggerUrl) break;
  } catch {
    /* 还没起来 */
  }
}
if (!browserVersion?.webSocketDebuggerUrl) fail('连不上调试端口');

const cdp = new Cdp(browserVersion.webSocketDebuggerUrl);
await cdp.ready;

// 找到应用窗口的 page target
let pageTarget = null;
for (let i = 0; i < 40; i += 1) {
  const { targetInfos } = await cdp.send('Target.getTargets');
  pageTarget = targetInfos.find((item) => item.type === 'page' && !item.url.startsWith('devtools://'));
  if (pageTarget) break;
  await sleep(300);
}
if (!pageTarget) fail('找不到应用窗口 target');

const { sessionId: pageSession } = await cdp.send('Target.attachToTarget', {
  targetId: pageTarget.targetId,
  flatten: true,
});
await cdp.send('Runtime.enable', {}, pageSession);

async function evaluate(expression) {
  const result = await cdp.send(
    'Runtime.evaluate',
    { expression, awaitPromise: true, returnByValue: true },
    pageSession,
  );
  if (result.exceptionDetails) {
    throw new Error(result.exceptionDetails.exception?.description ?? 'eval failed');
  }
  return result.result.value;
}

const checks = [];
const check = (name, ok, detail) => {
  checks.push({ name, ok });
  console.log(`[${ok ? 'OK' : 'FAIL'}] ${name}${detail === undefined ? '' : ' ' + JSON.stringify(detail)}`);
};

// 等首屏
for (let i = 0; i < 40; i += 1) {
  if (await evaluate("Boolean(document.querySelector('[data-thread-search]'))")) break;
  await sleep(400);
}

// ── 1. 打开浏览器页签，自动建第一个窗口 ────────────────────────────────────
await evaluate(`(async () => {
  document.querySelector('[data-workbench-tab="browser"]')?.click();
  await new Promise((r) => setTimeout(r, 900));
})()`);

for (let i = 0; i < 30; i += 1) {
  const ready = await evaluate("Boolean(document.querySelector('[data-browser-tab]'))");
  if (ready) break;
  await sleep(300);
}

let state = await evaluate(`(() => {
  const tabs = [...document.querySelectorAll('[data-browser-tab-item]')];
  const panes = [...document.querySelectorAll('webview[data-browser-pane]')];
  return {
    tabCount: tabs.length,
    paneCount: panes.length,
    partitions: panes.map((pane) => pane.getAttribute('partition')),
    labels: tabs.map((tab) => tab.innerText.trim()),
    hasNewButton: Boolean(document.querySelector('[data-browser-tab-new]')),
  };
})()`);
check('进入浏览器页签自动建了一个窗口', state.tabCount === 1 && state.paneCount === 1, state);
check('有「新开窗口」按钮', state.hasNewButton === true);

// ── 2. 点 + 再开两个窗口 ───────────────────────────────────────────────────
await evaluate(`(async () => {
  const button = document.querySelector('[data-browser-tab-new]');
  button?.click();
  await new Promise((r) => setTimeout(r, 700));
  document.querySelector('[data-browser-tab-new]')?.click();
  await new Promise((r) => setTimeout(r, 900));
})()`);

state = await evaluate(`(() => {
  const tabs = [...document.querySelectorAll('[data-browser-tab-item]')];
  const panes = [...document.querySelectorAll('webview[data-browser-pane]')];
  // webview 是走渲染层合成的，visibility:hidden 能真正隐藏，但它仍有布局盒，
  // 所以判据必须是计算样式，不是 getBoundingClientRect。
  const visible = panes.filter((pane) => {
    const style = getComputedStyle(pane);
    return style.visibility !== 'hidden' && style.display !== 'none' && Number(style.opacity) > 0;
  });
  return {
    tabCount: tabs.length,
    paneCount: panes.length,
    partitions: panes.map((pane) => pane.getAttribute('partition')),
    labels: tabs.map((tab) => tab.innerText.trim()),
    visibleCount: visible.length,
  };
})()`);
check('多开后共有 3 个窗口', state.tabCount === 3, state);
check('3 个 webview 都挂载着（隐藏的也没卸载）', state.paneCount === 3, state);
check(
  '每个窗口的 partition 互不相同（Cookie 真正隔离）',
  new Set(state.partitions).size === 3 && state.partitions.every(Boolean),
  state.partitions,
);
check('同时只有当前窗口可见', state.visibleCount === 1, { visibleCount: state.visibleCount });

// ── 3. 连到每个 webview target，验真实指纹 ─────────────────────────────────
async function webviewTargets() {
  const { targetInfos } = await cdp.send('Target.getTargets');
  return targetInfos.filter((item) => item.type === 'webview');
}

let guests = [];
for (let i = 0; i < 30; i += 1) {
  guests = await webviewTargets();
  if (guests.length >= 3) break;
  await sleep(400);
}
check('CDP 能看到 3 个 webview target', guests.length >= 3, { count: guests.length });

const probes = [];
for (const guest of guests.slice(0, 3)) {
  let value = null;
  let lastError = null;
  for (let attempt = 0; attempt < 8; attempt += 1) {
    try {
      const { sessionId } = await cdp.send('Target.attachToTarget', { targetId: guest.targetId, flatten: true });
      await cdp.send('Runtime.enable', {}, sessionId);
      const result = await cdp.send(
        'Runtime.evaluate',
        {
          expression: `(() => {
            let renderer = '';
            let hasGl = false;
            try {
              const canvas = document.createElement('canvas');
              const gl = canvas.getContext('webgl') || canvas.getContext('experimental-webgl');
              hasGl = Boolean(gl);
              if (gl) {
                const ext = gl.getExtension('WEBGL_debug_renderer_info');
                renderer = ext ? String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL)) : String(gl.getParameter(gl.RENDERER));
              }
            } catch (_) {}
            return {
              ua: navigator.userAgent,
              webdriver: navigator.webdriver,
              platform: navigator.platform,
              languages: (navigator.languages || []).join(','),
              pluginCount: navigator.plugins ? navigator.plugins.length : -1,
              hardwareConcurrency: navigator.hardwareConcurrency,
              timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
              brands: navigator.userAgentData ? navigator.userAgentData.brands.map((b) => b.brand + '/' + b.version).join(' ') : '',
              hasChrome: Boolean(window.chrome && window.chrome.runtime),
              applied: window.__agentFingerprintApplied === true,
              hasGl,
              renderer,
            };
          })()`,
          returnByValue: true,
          awaitPromise: false,
        },
        sessionId,
      );
      if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description);
      value = result.result.value;
      lastError = null;
      break;
    } catch (error) {
      // 刚开的窗口还在导航时没有 default execution context（-32000），等一拍重试
      lastError = String(error?.message ?? error);
      await sleep(500);
    }
  }
  probes.push(value ?? { error: lastError ?? 'unknown' });
}

const good = probes.filter((item) => item && !item.error);
check('三个 guest 都读到了 navigator', good.length === 3, probes.map((item) => item.error ?? 'ok'));

if (good.length > 0) {
  check(
    '所有 guest 的 UA 都不含 Electron',
    good.every((item) => !/Electron/i.test(item.ua)),
    good.map((item) => item.ua),
  );
  check(
    '所有 guest 的 UA 都是真实 Chrome/Edge 版本号',
    good.every((item) => /Chrome\/\d+\.\d+\.\d+\.\d+/.test(item.ua)),
    good.map((item) => item.ua),
  );
  check(
    'navigator.webdriver 为 false（不是 true）',
    good.every((item) => item.webdriver === false),
    good.map((item) => item.webdriver),
  );
  check(
    '插件列表为 5 个（不是空）',
    good.every((item) => item.pluginCount === 5),
    good.map((item) => item.pluginCount),
  );
  check(
    'platform 与画像一致（Win32 或 MacIntel）',
    good.every((item) => item.platform === 'Win32' || item.platform === 'MacIntel'),
    good.map((item) => item.platform),
  );
  check(
    '语言列表含 zh-CN',
    good.every((item) => item.languages.includes('zh-CN')),
    good.map((item) => item.languages),
  );
  check(
    '时区被覆盖为 Asia/Shanghai',
    good.every((item) => item.timezone === 'Asia/Shanghai'),
    good.map((item) => item.timezone),
  );
  check(
    'userAgentData.brands 非空且与 UA 主版本一致',
    good.every((item) => {
      const major = (item.ua.match(/Chrome\/(\d+)\./) ?? [])[1];
      return item.brands.length > 0 && (!major || item.brands.includes('/' + major));
    }),
    good.map((item) => item.brands),
  );
  const withGl = good.filter((item) => item.hasGl);
  check(
    'WebGL 上下文可用（否则该项无法验证）',
    withGl.length > 0,
    good.map((item) => item.hasGl),
  );
  if (withGl.length > 0) {
    check(
      'WebGL renderer 被改写为画像值（不是 SwiftShader 软件渲染）',
      withGl.every((item) => item.renderer.length > 0 && !/SwiftShader/i.test(item.renderer)),
      withGl.map((item) => item.renderer.slice(0, 70)),
    );
  }
  check(
    'window.chrome 存在（真实 Chrome 必有）',
    good.every((item) => item.hasChrome === true),
    good.map((item) => item.hasChrome),
  );
  check(
    '注入脚本已执行（__agentFingerprintApplied）',
    good.every((item) => item.applied === true),
    good.map((item) => item.applied),
  );
  // 画像在存活会话间排除重复（4 个预设以内必定各不相同），所以这里断言「两两不同」，
  // 而不是弱化成「不完全相同」——否则撞了身份也照样通过。
  const identities = good.map((item) => `${item.ua}|${item.hardwareConcurrency}|${item.platform}`);
  check(
    '不同窗口的画像两两不同（多开=多身份）',
    new Set(identities).size === identities.length || good.length > 4,
    good.map((item) => `${item.ua.slice(-24)}|${item.hardwareConcurrency}|${item.platform}`),
  );
}

// ── 4. 关闭一个窗口 ────────────────────────────────────────────────────────
// 关窗之前留一张图，用于人工核对窗口条与地址栏的观感
if (process.env.PROBE_SHOT) {
  try {
    const shot = await cdp.send('Page.captureScreenshot', { format: 'png' }, pageSession);
    const { writeFileSync } = await import('node:fs');
    writeFileSync(resolve(process.env.PROBE_SHOT), Buffer.from(shot.data, 'base64'));
    console.log(`[SHOT] ${resolve(process.env.PROBE_SHOT)}`);
  } catch (error) {
    console.log(`[WARN] 截图失败：${error?.message ?? error}`);
  }
}

const beforeClose = await evaluate("document.querySelectorAll('[data-browser-tab-item]').length");
await evaluate(`(async () => {
  const close = document.querySelector('[data-browser-tab-close]');
  close?.click();
  await new Promise((r) => setTimeout(r, 900));
})()`);
const afterClose = await evaluate(`(() => ({
  tabs: document.querySelectorAll('[data-browser-tab-item]').length,
  panes: document.querySelectorAll('webview[data-browser-pane]').length,
}))()`);
check('关闭按钮减少一个窗口', afterClose.tabs === beforeClose - 1, { before: beforeClose, ...afterClose });
check('webview 同步减少（不留孤儿）', afterClose.panes === afterClose.tabs, afterClose);

// ── 5. 持久化文件写出来了 ──────────────────────────────────────────────────
const persisted = await evaluate(`(async () => {
  return typeof window.codexDesktop?.browser?.list === 'function';
})()`);
check('渲染层拿得到 browser API', persisted === true);

const failed = checks.filter((item) => !item.ok);
console.log(`\n== ${checks.length - failed.length} 通过 / ${failed.length} 失败 ==`);
child.kill();
if (failed.length > 0) {
  console.log('BROWSER_PROBE_FAILED');
  process.exit(1);
}
console.log('BROWSER_PROBE_OK');
process.exit(0);
