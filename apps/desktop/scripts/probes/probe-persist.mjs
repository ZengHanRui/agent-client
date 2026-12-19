/**
 * 会话持久化探针：新建对话 → 发送 → 关掉客户端 → 重新打开 → 会话与记录还在吗？
 *
 * 复现过的 bug：新建对话发送后关掉客户端，重开对话记录全没了。
 * 用法：node scripts/probes/probe-persist.mjs
 */
import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const DESKTOP = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const REPO = resolve(DESKTOP, '..', '..');
const profile = mkdtempSync(join(tmpdir(), 'agent-persist-probe-'));
const PORT = 9479;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...args) => console.log('[probe]', ...args);

// 1) mock 上游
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
  // PROBE_EXE=打包后的 AGENT-Client.exe 可验证打包态；默认用开发态 electron
  if (process.env.PROBE_EXE) {
    return spawn(process.env.PROBE_EXE, [`--remote-debugging-port=${PORT}`], {
      cwd: DESKTOP,
      env,
      stdio: 'ignore',
    });
  }
  return spawn(require('electron'), ['.', `--remote-debugging-port=${PORT}`], {
    cwd: DESKTOP,
    env,
    stdio: 'ignore',
  });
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
  for (let i = 0; i < 50; i += 1) {
    if (await evaluate('Boolean(window.codexDesktop && window.codexDesktop.request)')) break;
    await sleep(300);
  }
  return { ws, send, evaluate };
}

// 2) 首次启动：配 provider → 新建对话 → 发消息 → 等回合完成
let app = launch();
let cdp = await connect();
await cdp.evaluate(`(async () => {
  const api = window.codexDesktop;
  const saved = await api.model.saveProvider({
    name: 'probe-mock', kind: 'openai-compatible', baseUrl: 'http://127.0.0.1:3999/v1', apiKey: 'sk-probe-key',
  });
  await api.model.selectSaved({ providerId: saved.providerId, model: 'mock-model' });
  return true;
})()`);
const cfgPath0 = join(profile, 'model-config.json');
log('保存后配置文件', existsSync(cfgPath0) ? JSON.stringify((JSON.parse(readFileSync(cfgPath0, 'utf8')).providers ?? []).map((p) => ({ id: p.id, weak: p.weak, sealedLen: (p.keySealed ?? '').length }))) : '不存在');
await cdp.send('Page.reload');
await sleep(2200);
for (let i = 0; i < 50; i += 1) {
  if (await cdp.evaluate('Boolean(window.codexDesktop && window.codexDesktop.request)')) break;
  await sleep(300);
}

const first = await cdp.evaluate(`(async () => {
  const api = window.codexDesktop;
  const created = await api.request('thread/start', { projectId: 'local', title: '持久化测试' });
  const threadId = created.thread.id;
  const turn = await api.request('turn/start', { threadId, prompt: '你好，这是一条持久化测试消息' });
  return { threadId, turnId: turn.turn?.id ?? null };
})()`);
log('创建对话', JSON.stringify(first));

const statePath = join(profile, 'agent-state.json');
let persisted = null;
for (let i = 0; i < 60; i += 1) {
  await sleep(500);
  if (!existsSync(statePath)) continue;
  try {
    const data = JSON.parse(readFileSync(statePath, 'utf8'));
    const thread = data.threads?.find((item) => item.id === first.threadId);
    if (thread?.turns?.length > 0) {
      persisted = { threads: data.threads.length, turns: thread.turns.length, title: thread.title };
      break;
    }
  } catch {
    /* 写入中 */
  }
}
log('关闭前状态文件', JSON.stringify(persisted));

// 3) 关掉客户端（优雅关闭：模拟用户点窗口 X，让 Chromium 落盘 Local State 等）
cdp.ws.close();
const closed = await new Promise((resolve) => {
  const timer = setTimeout(() => resolve(false), 8000);
  app.once('exit', () => {
    clearTimeout(timer);
    resolve(true);
  });
  spawnSync('taskkill', ['/PID', String(app.pid)], { stdio: 'ignore' });
});
if (!closed) spawnSync('taskkill', ['/PID', String(app.pid), '/T', '/F'], { stdio: 'ignore' });
log('客户端已关闭', closed ? 'graceful' : 'forced');
await sleep(1200);

// 4) 重新打开：会话与记录还在吗
app = launch();
cdp = await connect();
const after = await cdp.evaluate(`(async () => {
  const api = window.codexDesktop;
  const model = await api.model.state();
  const list = await api.request('thread/list');
  const thread = list.threads.find((item) => item.id === ${JSON.stringify(first.threadId)});
  const read = thread ? await api.request('thread/read', { threadId: thread.id }) : null;
  return {
    modelRealReady: model?.realReady ?? null,
    unsealError: model?.unsealError ?? null,
    encryptionAvailable: model?.encryptionAvailable ?? null,
    threads: list.threads.length,
    found: Boolean(thread),
    title: thread?.title ?? null,
    turns: read?.turns?.length ?? 0,
    firstPrompt: read?.turns?.[0]?.prompt ?? null,
  };
})()`);
log('重开后的会话', JSON.stringify(after));
log('重开后配置文件', existsSync(cfgPath0) ? JSON.stringify((JSON.parse(readFileSync(cfgPath0, 'utf8')).providers ?? []).map((p) => ({ id: p.id, weak: p.weak, sealedLen: (p.keySealed ?? '').length }))) : '不存在');

const ok =
  persisted?.turns >= 1 &&
  after.found === true &&
  after.turns >= 1 &&
  String(after.firstPrompt ?? '').includes('持久化测试');

cdp.ws.close();
spawnSync('taskkill', ['/PID', String(app.pid), '/T', '/F'], { stdio: 'ignore' });
upstream.kill();
console.log(ok ? 'PERSIST_OK' : 'PERSIST_FAILED');
process.exit(ok ? 0 : 1);
