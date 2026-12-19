/**
 * 「发不出消息 / 选不了项目目录」复现探针。
 *
 * 用户现象：切到空项目 → 新建会话 → 输入框打字回车没反应；点「选择目录」也不生效。
 * 这里用隔离 profile 起打包产物（或开发态），配好本地 mock 上游后按真实 UI 路径操作，
 * 把「消息有没有发出去 / 有没有报错 / 目录有没有绑上」逐项打出来。
 *
 * 用法：node scripts/probes/probe-send.mjs [exe 路径]
 */
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const REPO = resolve(ROOT, '..', '..');
const PORT = 9455;
const MOCK_PORT = 3999;
const profile = process.env.PROBE_PROFILE || mkdtempSync(join(tmpdir(), 'agent-send-probe-'));
const packagedExe = process.argv[2] ? resolve(process.argv[2]) : null;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const mock = spawn(process.execPath, [join(REPO, 'scripts', 'mock-upstream.mjs')], {
  cwd: REPO,
  env: { ...process.env, MOCK_PORT: String(MOCK_PORT) },
  stdio: 'ignore',
});
await sleep(1200);

const env = { ...process.env, DESKTOP_SOFTWARE_GPU: '1', DESKTOP_USER_DATA: profile };
delete env.ELECTRON_RUN_AS_NODE;
delete env.NODE_OPTIONS;

const child = packagedExe
  ? spawn(packagedExe, [`--remote-debugging-port=${PORT}`], { cwd: dirname(packagedExe), env, stdio: 'ignore' })
  : spawn(require('electron'), ['.', `--remote-debugging-port=${PORT}`], { cwd: ROOT, env, stdio: 'ignore' });

let target = null;
for (let i = 0; i < 60; i += 1) {
  await sleep(500);
  try {
    const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
    target = list.find((item) => item.type === 'page' && item.webSocketDebuggerUrl);
    if (target) break;
  } catch {
    /* 等启动 */
  }
}
if (!target) {
  console.error('PROBE_FAILED 连不上调试端口');
  child.kill();
  mock.kill();
  process.exit(3);
}

const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((ok, bad) => {
  ws.onopen = ok;
  ws.onerror = bad;
});
let seq = 0;
const waiting = new Map();
const consoleErrors = [];
ws.onmessage = (event) => {
  const frame = JSON.parse(event.data);
  if (frame.method === 'Runtime.consoleAPICalled' && frame.params.type === 'error') {
    consoleErrors.push(frame.params.args.map((a) => a.value ?? a.description ?? '').join(' ').slice(0, 200));
  }
  const entry = waiting.get(frame.id);
  if (!entry) return;
  waiting.delete(frame.id);
  if (frame.error) entry.reject(new Error(frame.error.message));
  else entry.resolve(frame.result);
};
function send(method, params = {}) {
  return new Promise((resolve_, reject) => {
    const id = (seq += 1);
    waiting.set(id, { resolve: resolve_, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
}
await send('Runtime.enable');
await send('Page.enable');
async function evaluate(expression) {
  const result = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? 'eval failed');
  return result.result.value;
}

const out = {};
// 1) 配好本地 mock 上游，让 realReady 成立（PROBE_KEEP_MODEL=1 时沿用 profile 里已有的模型配置）
out.provider = process.env.PROBE_KEEP_MODEL ? { skipped: true } : await evaluate(`(async () => {
  const api = window.codexDesktop;
  const saved = await api.model.saveProvider({
    name: 'probe-mock', kind: 'openai-compatible', baseUrl: 'http://127.0.0.1:${MOCK_PORT}/v1', apiKey: 'sk-probe-key',
  });
  const picked = await api.model.selectSaved({ providerId: saved.providerId, model: 'mock-model' });
  const state = await api.model.state();
  return { saved: saved.ok, providerId: saved.providerId, picked: picked.ok, realReady: state.realReady, activeModel: state.activeModel };
})()`);

// 2) 重载渲染层：让 store 按真实模式重新初始化
await send('Page.reload');
await sleep(2500);
for (let i = 0; i < 40; i += 1) {
  if (await evaluate("Boolean(document.querySelector('[data-thread-search]'))")) break;
  await sleep(300);
}
out.afterReload = await evaluate(`(() => ({
  rows: document.querySelectorAll('[data-thread-id]').length,
  realReady: window.codexDesktop ? 'ok' : 'no-bridge',
}))()`);

// 3) 点项目（切到 handbook，等它空着）→ 点 + 新建 → 打字 → 回车
out.flow = await evaluate(`(async () => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const rows = () => [...document.querySelectorAll('[data-thread-id]')];
  const projectBtn = document.querySelector('[data-project-id="handbook"]');
  projectBtn?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  await wait(900);
  const afterProject = rows().length;
  const noticeAfterProject = document.querySelector('[data-stream-notice]')?.textContent.trim() ?? null;

  document.querySelector('[data-new-thread]')?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  await wait(1200);
  const afterPlus = rows().length;
  const activeAfterPlus = document.querySelector('[data-thread-active="true"]')?.getAttribute('data-thread-id') ?? null;

  const area = document.querySelector('textarea');
  if (!area) return { error: 'no-textarea', afterProject, afterPlus };
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(area), 'value')?.set;
  setter?.call(area, 'probe-send-hello');
  area.dispatchEvent(new Event('input', { bubbles: true }));
  await wait(200);
  const disabled = document.querySelector('button[aria-label*="发送"]')?.disabled ?? null;
  area.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true }));
  await wait(2500);
  const textAfter = area.value;
  const bodyText = document.body.innerText;
  return {
    afterProject,
    noticeAfterProject,
    afterPlus,
    activeAfterPlus,
    sendButtonDisabled: disabled,
    textareaAfterEnter: textAfter,
    userMessageShown: bodyText.includes('probe-send-hello'),
    runningShown: bodyText.includes('运行中') || bodyText.includes('正在执行'),
    errorShown: /错误|失败|不存在/.test(bodyText),
  };
})()`);

// 4) 项目目录绑定（不弹系统对话框：直接走 workspace.set 看能不能绑上）
out.workspace = await evaluate(`(async () => {
  const active = document.querySelector('[data-thread-active="true"]')?.getAttribute('data-thread-id') ?? null;
  const api = window.codexDesktop;
  if (!active) return { active: null };
  const bound = await api.workspace.set(active, '${REPO.replace(/\\/g, '/')}');
  const info = await api.workspace.thread(active);
  return { active, bound, threadWorkspace: info.workspace ?? null };
})()`);

// 5) 诊断：新建的线程到底在不在主进程真实存储里
out.diag = await evaluate(`(async () => {
  const api = window.codexDesktop;
  const list = await api.request('thread/list');
  const state = await api.model.state();
  const active = document.querySelector('[data-thread-active="true"]')?.getAttribute('data-thread-id') ?? null;
  return {
    realReady: state.realReady,
    activeModel: state.activeModel,
    threadCount: list.threads.length,
    ids: list.threads.map((t) => t.id).slice(0, 8),
    active,
    activeInList: list.threads.some((t) => t.id === active),
  };
})()`);

out.consoleErrors = consoleErrors.slice(0, 5);
console.log(JSON.stringify(out, null, 2));

ws.close();
child.kill();
mock.kill();
process.exit(0);
