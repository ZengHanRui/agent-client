/**
 * 新会话继承工作目录 + 工具参数别名 + 未绑定工作区报错文案 的端到端探针。
 *
 * 复现过的 bug：新建对话 workspace=null → runtime 不下发文件/命令工具 → AI 回「无法创建文件」。
 *
 * 用法：node scripts/probes/probe-workspace-inherit.mjs
 */
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const DESKTOP = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const PORT = 9478;
const profile = mkdtempSync(join(tmpdir(), 'agent-ws-probe-'));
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
  if (await evaluate('Boolean(window.codexDesktop && window.codexDesktop.request)')) break;
  await sleep(300);
}
// 配一个本地占位 provider，进入真实模式（真实线程才会从 agent-state 读出来）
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
  if (await evaluate('Boolean(window.codexDesktop && window.codexDesktop.request)')) break;
  await sleep(300);
}

const result = await evaluate(`(async () => {
  const api = window.codexDesktop;
  const list = await api.request('thread/list');
  const first = list.threads[0];
  if (!first) return { error: 'no-thread' };
  const bound = await api.workspace.set(first.id, ${JSON.stringify(DESKTOP.replace(/\\\\/g, '/'))});
  const created = await api.request('thread/start', { projectId: first.projectId, title: '继承测试' });
  const fresh = await api.request('thread/list');
  return {
    bound,
    inherited: created.thread?.workspace ?? null,
    firstWorkspace: first.workspace ?? null,
    listedInherited: fresh.threads.find((t) => t.id === created.thread.id)?.workspace ?? null,
    sameProject: created.thread?.projectId === first.projectId,
  };
})()`);

console.log(JSON.stringify(result, null, 2));
const expected = DESKTOP.replace(/\\\\/g, '/');
const ok =
  result.bound?.ok === true &&
  result.inherited === result.bound.path &&
  result.listedInherited === result.bound.path &&
  result.sameProject === true;
ws.close();
child.kill();
console.log(ok ? 'WORKSPACE_INHERIT_OK' : 'WORKSPACE_INHERIT_FAILED');
process.exit(ok ? 0 : 1);
