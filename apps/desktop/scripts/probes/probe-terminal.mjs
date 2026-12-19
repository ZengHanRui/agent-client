/**
 * 内置 shell 终端端到端探针（开发态 dist + CDP）。
 *
 * 验证主进程 terminal:run / terminal:reset 走的是真实 agentshell --serve：
 *   · 绑工作区后执行 echo / cd / 管道 / 退出码，返回结构完整
 *   · 同一线程内 cd 生效并延续到下一命令（cwd 字段变化）
 *   · 未绑工作区时返回可读 error 而不是抛异常
 *
 * 用法：node scripts/probes/probe-terminal.mjs
 */
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const DESKTOP = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const PORT = 9477;
const profile = mkdtempSync(join(tmpdir(), 'agent-terminal-probe-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const env = { ...process.env, DESKTOP_SOFTWARE_GPU: '1', DESKTOP_USER_DATA: profile };
delete env.ELECTRON_RUN_AS_NODE;
delete env.NODE_OPTIONS;

const child = spawn(require('electron'), ['.', `--remote-debugging-port=${PORT}`], {
  cwd: DESKTOP,
  env,
  stdio: 'ignore',
});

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
  process.exit(3);
}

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
  new Promise((resolve_, reject) => {
    const id = (seq += 1);
    waiting.set(id, { resolve: resolve_, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
await send('Runtime.enable');
const evaluate = async (expression) => {
  const result = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? 'eval failed');
  return result.result.value;
};

for (let i = 0; i < 40; i += 1) {
  if (await evaluate('Boolean(window.codexDesktop && window.codexDesktop.terminal)')) break;
  await sleep(300);
}

// 配一个本地占位 provider，让 isRealReady() 成立（真实线程才会从 agent-state 读出来）
await evaluate(`(async () => {
  const api = window.codexDesktop;
  const saved = await api.model.saveProvider({
    name: 'probe-mock', kind: 'openai-compatible', baseUrl: 'http://127.0.0.1:3999/v1', apiKey: 'sk-probe-key',
  });
  await api.model.selectSaved({ providerId: saved.providerId, model: 'mock-model' });
  return true;
})()`);
await send('Page.reload');
await sleep(2200);
for (let i = 0; i < 40; i += 1) {
  if (await evaluate('Boolean(window.codexDesktop && window.codexDesktop.terminal)')) break;
  await sleep(300);
}

const result = await evaluate(`(async () => {
  const api = window.codexDesktop;
  const list = await api.request('thread/list');
  const thread = list.threads[0];
  const out = {};
  if (!thread) return { error: 'no-thread' };
  out.threadId = thread.id;
  // 未绑工作区
  out.noWorkspace = await api.terminal.run(thread.id, 'echo hi');
  const bound = await api.workspace.set(thread.id, ${JSON.stringify(DESKTOP.replace(/\\\\/g, '/'))});
  out.bound = bound;
  const run = (cmd) => api.terminal.run(thread.id, cmd);
  out.echo = await run('echo hello-shell');
  out.exitCode = await run('exit 7');
  out.cd = await run('cd src');
  out.pwdAfterCd = await run('pwd');
  out.pipe = await run('echo alpha | findstr alpha');
  out.reset = await api.terminal.reset(thread.id);
  out.afterReset = await run('pwd');
  return out;
})()`);

console.log(JSON.stringify(result, null, 2));

const ok =
  result.echo?.ok === true &&
  result.echo?.stdout === 'hello-shell\n' &&
  result.exitCode?.exitCode === 7 &&
  result.cd?.cwd?.toLowerCase().endsWith('src') === true &&
  result.pwdAfterCd?.stdout?.toLowerCase().includes('src') === true &&
  result.pipe?.stdout?.includes('alpha') === true &&
  result.afterReset?.cwd?.toLowerCase().endsWith('desktop') === true &&
  result.noWorkspace?.ok === false;

ws.close();
child.kill();
console.log(ok ? 'TERMINAL_PROBE_OK' : 'TERMINAL_PROBE_FAILED');
process.exit(ok ? 0 : 1);
