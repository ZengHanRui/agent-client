#!/usr/bin/env node
/**
 * Mock app-server 协议断言：握手 → 线程列表/历史 → 回合事件流 → 用量。
 * 用法：node scripts/verify-protocol.mjs
 */
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
let passed = 0;
let failed = 0;

function check(label, ok, detail = '') {
  if (ok) {
    passed += 1;
    console.log(`  ✓ ${label}`);
  } else {
    failed += 1;
    console.error(`  ✗ ${label} ${detail}`);
  }
}

const child = spawn(process.execPath, [join(ROOT, 'mock', 'app-server.mjs')], {
  cwd: ROOT,
  env: { ...process.env, MOCK_SPEED: '40' },
  stdio: ['pipe', 'pipe', 'pipe'],
});
child.stderr.on('data', (chunk) => process.stderr.write(String(chunk)));

const notifications = [];
const waiters = new Map();
let nextId = 0;

function send(method, params) {
  nextId += 1;
  const id = nextId;
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  return id;
}

function request(method, params) {
  const id = send(method, params);
  return new Promise((resolvePromise, rejectPromise) => {
    waiters.set(id, { resolve: resolvePromise, reject: rejectPromise });
    setTimeout(() => {
      if (waiters.has(id)) {
        waiters.delete(id);
        rejectPromise(new Error(`timeout: ${method}`));
      }
    }, 6000);
  });
}

createInterface({ input: child.stdout }).on('line', (line) => {
  const text = line.trim();
  if (!text) return;
  const frame = JSON.parse(text);
  if (frame.id !== undefined && waiters.has(frame.id)) {
    const waiter = waiters.get(frame.id);
    waiters.delete(frame.id);
    if (frame.error) waiter.reject(new Error(frame.error.message));
    else waiter.resolve(frame.result);
    return;
  }
  if (frame.method) notifications.push(frame);
});

function waitFor(method, timeoutMs = 12000) {
  return new Promise((resolvePromise, rejectPromise) => {
    const started = Date.now();
    const tick = () => {
      const found = notifications.find((frame) => frame.method === method);
      if (found) {
        resolvePromise(found);
        return;
      }
      if (Date.now() - started > timeoutMs) {
        rejectPromise(new Error(`timeout waiting ${method}`));
        return;
      }
      setTimeout(tick, 25);
    };
    tick();
  });
}

try {
  console.log('== Mock Codex app-server 协议 ==\n');
  const init = await request('initialize', { clientInfo: { name: 'verify', version: '0' } });
  check('握手返回 serverInfo', init?.serverInfo?.name === 'mock-codex-app-server', JSON.stringify(init));
  check('声明支持线程与回合', init?.capabilities?.threads === true && init?.capabilities?.turns === true);

  const list = await request('thread/list');
  check('线程列表非空', Array.isArray(list?.threads) && list.threads.length >= 6, String(list?.threads?.length));
  const modes = new Set(list.threads.map((thread) => thread.mode));
  check('覆盖 Local / Worktree / Cloud 三种模式',
    ['local', 'worktree', 'cloud'].every((mode) => modes.has(mode)), [...modes].join(','));

  const seeded = list.threads.find((thread) => thread.id === 'thr_01J8JZP4RA');
  const history = await request('thread/read', { threadId: seeded.id });
  check('历史线程可回填', history?.turns?.length === 1, String(history?.turns?.length));
  check('历史消息保留 markdown', String(history?.turns?.[0]?.items?.[1]?.text ?? '').includes('safeStorage'));

  const prompt = '把设置页的密钥存储改成系统钥匙串';
  const started = await request('turn/start', { threadId: seeded.id, prompt });
  check('turn/start 立即返回 turnId', typeof started?.turn?.id === 'string', JSON.stringify(started));

  await waitFor('turn/completed');
  const methods = notifications.map((frame) => frame.method);
  check('首个通知是 turn/started', methods[0] === 'turn/started', methods[0]);
  check('reasoning 先于 message', methods.indexOf('item/started') < methods.indexOf('item/delta'));
  check('有命令执行事件', notifications.some((frame) => frame.params?.item?.type === 'command'));
  check('有文件变更事件', notifications.some((frame) => frame.params?.item?.type === 'file_change'));
  check('有 token 用量更新', notifications.some((frame) => frame.method === 'thread/tokenUsage/updated'));

  const messageItem = notifications
    .filter((frame) => frame.method === 'item/completed')
    .map((frame) => frame.params.item)
    .find((item) => item.type === 'message' && item.role === 'assistant');
  check('最终消息完整', String(messageItem?.text ?? '').includes('SecretStore'), String(messageItem?.text).slice(0, 40));
  check('最终消息包含代码块', String(messageItem?.text ?? '').includes('```ts'));

  const completed = notifications.find((frame) => frame.method === 'turn/completed');
  check('回合状态 complete', completed?.params?.turn?.status === 'complete');
  check('用量为正数',
    Number(completed?.params?.turn?.usage?.outputTokens) > 0 &&
      Number(completed?.params?.turn?.usage?.inputTokens) > 0,
    JSON.stringify(completed?.params?.turn?.usage));

  const deltas = notifications.filter((frame) => frame.method === 'item/delta');
  check('delta 至少 30 帧（真流式，不是一次性）', deltas.length >= 30, String(deltas.length));
} catch (error) {
  failed += 1;
  console.error('  ✗ 执行异常:', error instanceof Error ? error.message : error);
} finally {
  child.stdin.end();
  child.kill();
}

console.log(`\n== 结果：${passed} 通过 / ${failed} 失败 ==`);
if (failed > 0) process.exitCode = 1;
