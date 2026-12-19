/**
 * UI 路径持久化探针：真实点击「+」新建对话 → 输入 → Enter 发送 → 优雅关客户端 → 重开 → 记录还在吗？
 * 与 probe-persist 的区别：走的是界面点击（newThread/send 的完整渲染层链路），不是直接调 request。
 *
 * 用法：node scripts/probes/probe-ui-persist.mjs [PROBE_EXE]
 */
import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { copyFileSync, existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const DESKTOP = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const REPO = resolve(DESKTOP, '..', '..');
const profile = mkdtempSync(join(tmpdir(), 'agent-uiprobe-'));
// PROBE_PROFILE_DIR：把某个已有 profile 的关键文件拷进来（模拟「老用户重开客户端」）
if (process.env.PROBE_PROFILE_DIR) {
  const src = process.env.PROBE_PROFILE_DIR;
  for (const name of ['model-config.json', 'Local State', 'agent-state.json', 'Preferences']) {
    const from = join(src, name);
    if (existsSync(from)) copyFileSync(from, join(profile, name));
  }
}
const PORT = 9486;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...args) => console.log('[uiprobe]', ...args);

const upstream = spawn(process.execPath, [join(REPO, 'scripts', 'mock-upstream.mjs')], {
  cwd: REPO,
  env: { ...process.env, MOCK_PORT: '3999' },
  stdio: 'ignore',
});
await sleep(1200);

function launch() {
  const env = { ...process.env, DESKTOP_SOFTWARE_GPU: '1', DESKTOP_USER_DATA: profile };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.NODE_OPTIONS;
  if (process.env.PROBE_EXE) {
    return spawn(process.env.PROBE_EXE, [`--remote-debugging-port=${PORT}`], { cwd: DESKTOP, env, stdio: 'ignore' });
  }
  return spawn(require('electron'), ['.', `--remote-debugging-port=${PORT}`], { cwd: DESKTOP, env, stdio: 'ignore' });
}

async function connect() {
  let target = null;
  for (let i = 0; i < 80; i += 1) {
    await sleep(400);
    try {
      const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
      target = list.find((item) => item.type === 'page' && item.webSocketDebuggerUrl);
      if (target) break;
    } catch {
      /* 等启动 */
    }
  }
  if (!target) throw new Error('连不上调试端口');
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((ok, bad) => {
    ws.onopen = ok;
    ws.onerror = bad;
  });
  let seq = 0;
  const waiting = new Map();
  ws.onmessage = (event) => {
    const frame = JSON.parse(event.data);
    const entry = waiting.get(frame.id);
    if (!entry) return;
    waiting.delete(frame.id);
    if (frame.error) entry.reject(new Error(frame.error.message));
    else entry.resolve(frame.result);
  };
  const send = (method, params = {}) =>
    new Promise((res, rej) => {
      const id = (seq += 1);
      waiting.set(id, { resolve: res, reject: rej });
      ws.send(JSON.stringify({ id, method, params }));
    });
  await send('Runtime.enable');
  const evaluate = async (expression) => {
    const result = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? 'eval failed');
    return result.result.value;
  };
  for (let i = 0; i < 60; i += 1) {
    if (await evaluate('Boolean(window.codexDesktop && window.codexDesktop.request)')) break;
    await sleep(300);
  }
  return { ws, evaluate };
}

async function waitIdle(evaluate, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const running = await evaluate(
      "[...document.querySelectorAll('button')].some((b) => b.textContent.trim() === '停止')",
    );
    if (!running) return true;
    if (Date.now() > deadline) return false;
    await sleep(300);
  }
}

// 首次启动：配置 provider（没给现成 profile 时）→ 优雅关闭
let app = launch();
let cdp = await connect();
if (!process.env.PROBE_PROFILE_DIR) {
  await cdp.evaluate(`(async () => {
    const api = window.codexDesktop;
    const saved = await api.model.saveProvider({ name: 'probe-mock', kind: 'openai-compatible', baseUrl: 'http://127.0.0.1:3999/v1', apiKey: 'sk-probe-key' });
    await api.model.selectSaved({ providerId: saved.providerId, model: 'mock-model' });
    return true;
  })()`);
}
await cdp.ws.close();
// 优雅关掉再开（模拟用户关掉客户端后重新打开）
await new Promise((resolveClose) => {
  const timer = setTimeout(() => resolveClose(), 8000);
  app.once('exit', () => {
    clearTimeout(timer);
    resolveClose();
  });
  spawnSync('taskkill', ['/PID', String(app.pid)], { stdio: 'ignore' });
});
await sleep(800);

app = launch();
cdp = await connect();
const before = await cdp.evaluate(`(async () => {
  const l = await window.codexDesktop.request('thread/list');
  return { threads: l.threads.length, titles: l.threads.map((t) => t.title) };
})()`);
log('重开后的初始会话', JSON.stringify(before));

let clicked = false;
for (let i = 0; i < 40 && !clicked; i += 1) {
  clicked = await cdp.evaluate(`(() => {
    const btn = document.querySelector('[data-new-thread]');
    if (!btn) return false;
    btn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    return true;
  })()`);
  if (!clicked) await sleep(300);
}
await sleep(900);
const typed = await cdp.evaluate(`(async () => {
  const area = document.querySelector('textarea');
  if (!area) return false;
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(area), 'value')?.set;
  if (setter) setter.call(area, 'UI 路径新建对话测试');
  area.dispatchEvent(new Event('input', { bubbles: true }));
  await new Promise((r) => setTimeout(r, 150));
  area.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true }));
  return true;
})()`);
await sleep(1500);
const diag = await cdp.evaluate(`(() => {
  const banner = document.querySelector('[data-error-banner]');
  return {
    errorBanner: banner ? banner.innerText.replace(/\\s+/g, ' ').slice(0, 200) : null,
    turnsInDom: document.querySelectorAll('[data-turn-id]').length,
    stopBtn: [...document.querySelectorAll('button')].some((b) => b.textContent.trim() === '停止'),
    textareaValue: document.querySelector('textarea')?.value ?? null,
    bodyTail: document.body.innerText.replace(/\\s+/g, ' ').slice(-200),
  };
})()`);
log('发送后诊断', JSON.stringify(diag));
const idle = await waitIdle(cdp.evaluate);
const mid = await cdp.evaluate(`(async () => {
  const l = await window.codexDesktop.request('thread/list');
  return { threads: l.threads.length, titles: l.threads.map((t) => t.title) };
})()`);
log('发送后会话', JSON.stringify(mid), 'clicked', clicked, 'typed', typed, 'idle', idle);

cdp.ws.close();
await new Promise((resolveClose) => {
  const timer = setTimeout(() => resolveClose(), 8000);
  app.once('exit', () => {
    clearTimeout(timer);
    resolveClose();
  });
  spawnSync('taskkill', ['/PID', String(app.pid)], { stdio: 'ignore' });
});
await sleep(800);

const statePath = join(profile, 'agent-state.json');
let disk = null;
try {
  const data = JSON.parse(readFileSync(statePath, 'utf8'));
  disk = data.threads.map((t) => ({ id: t.id, title: t.title, turns: t.turns?.length ?? 0 }));
} catch {
  disk = 'missing';
}
log('关闭后磁盘状态', JSON.stringify(disk));

app = launch();
cdp = await connect();
const after = await cdp.evaluate(`(async () => {
  const l = await window.codexDesktop.request('thread/list');
  const first = l.threads[0];
  const read = first ? await window.codexDesktop.request('thread/read', { threadId: first.id }) : null;
  const items = read?.turns?.[0]?.items ?? [];
  const assistant = [...items].reverse().find((it) => it.type === 'message' && it.role === 'assistant');
  return {
    threads: l.threads.length,
    titles: l.threads.map((t) => t.title),
    firstTurns: read?.turns?.length ?? 0,
    firstPrompt: read?.turns?.[0]?.prompt ?? null,
    firstStatus: read?.turns?.[0]?.status ?? null,
    assistantTextLen: String(assistant?.text ?? '').length,
  };
})()`);
log('重开后的会话', JSON.stringify(after));

// 场景 2：回合还在跑（SLOW_DEMO 延迟 4s）时关掉客户端，重开后用户消息与回合仍在
let midOk = true;
{
  let clicked2 = false;
  for (let i = 0; i < 40 && !clicked2; i += 1) {
    clicked2 = await cdp.evaluate(`(() => {
      const btn = document.querySelector('[data-new-thread]');
      if (!btn) return false;
      btn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      return true;
    })()`);
    if (!clicked2) await sleep(300);
  }
  await sleep(900);
  await cdp.evaluate(`(async () => {
    const area = document.querySelector('textarea');
    if (!area) return false;
    const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(area), 'value')?.set;
    if (setter) setter.call(area, 'SLOW_DEMO 中途关闭测试');
    area.dispatchEvent(new Event('input', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 150));
    area.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true }));
    return true;
  })()`);
  await sleep(1200); // 回合正在跑
  cdp.ws.close();
  await new Promise((resolveClose) => {
    const timer = setTimeout(() => resolveClose(), 8000);
    app.once('exit', () => {
      clearTimeout(timer);
      resolveClose();
    });
    spawnSync('taskkill', ['/PID', String(app.pid)], { stdio: 'ignore' });
  });
  await sleep(800);
  app = launch();
  cdp = await connect();
  const mid = await cdp.evaluate(`(async () => {
    const l = await window.codexDesktop.request('thread/list');
    // 回合没跑完时标题不会改成提问摘要，仍是「未命名线程」：按最新线程取，用 prompt 认
    const hit = l.threads[0];
    const read = hit ? await window.codexDesktop.request('thread/read', { threadId: hit.id }) : null;
    const turn = read?.turns?.[0] ?? null;
    const items = turn?.items ?? [];
    return {
      found: Boolean(hit),
      turns: read?.turns?.length ?? 0,
      prompt: turn?.prompt ?? null,
      status: turn?.status ?? null,
      hasUserBubble: items.some((it) => it.type === 'message' && it.role === 'user'),
      items: items.length,
    };
  })()`);
  log('中途关闭重开后', JSON.stringify(mid), 'clicked', clicked2);
  midOk = mid.found === true && mid.turns >= 1 && mid.prompt === 'SLOW_DEMO 中途关闭测试' && mid.status === 'complete' && mid.hasUserBubble === true;
}

const ok =
  clicked === true &&
  typed === true &&
  after.titles.some((t) => String(t).includes('UI 路径新建对话测试')) &&
  after.firstPrompt === 'UI 路径新建对话测试' &&
  after.assistantTextLen > 0 &&
  midOk;

cdp.ws.close();
spawnSync('taskkill', ['/PID', String(app.pid), '/T', '/F'], { stdio: 'ignore' });
upstream.kill();
console.log(ok ? 'UI_PERSIST_OK' : 'UI_PERSIST_FAILED');
process.exit(ok ? 0 : 1);
