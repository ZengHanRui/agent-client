/**
 * 对话失败自动重试：后端 retryOf 契约 / 失败轮次清理 / 错误分类。
 * 前置：只需后端 :3001 在跑。mock 上游由本脚本自行拉起（随机空闲端口），
 *       跑完即关，从根上避免「磁盘代码已更新、端口上还是旧进程」造成的成片假失败。
 * 用法：npm run verify:retry
 * 环境变量：API_BASE 后端地址；MOCK_BASE 显式复用外部 mock（会校验能力版本）。
 */
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const BASE = process.env.API_BASE ?? 'http://127.0.0.1:3001';
const EXTERNAL_MOCK = process.env.MOCK_BASE;
/** mock 的能力版本；故障注入从 v2 开始，低于此版本必然跑不出重试契约。 */
const MIN_MOCK_VERSION = 2;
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

/** 取一个空闲端口，避免与用户手动启动的 :3999 mock 抢占。 */
function freePort() {
  return new Promise((resolvePort, reject) => {
    const probe = createServer();
    probe.unref();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolvePort(port));
    });
  });
}

async function fetchMeta(origin) {
  try {
    const response = await fetch(`${origin}/__meta`, { signal: AbortSignal.timeout(1200) });
    if (!response.ok) return { status: response.status, meta: null };
    return { status: response.status, meta: await response.json() };
  } catch {
    return { status: 0, meta: null };
  }
}

async function waitHealthy(origin, child, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`mock 进程启动即退出（code ${child.exitCode}）`);
    }
    try {
      const response = await fetch(`${origin}/health`, { signal: AbortSignal.timeout(500) });
      if (response.ok) return;
    } catch {
      /* 还没起来，继续等 */
    }
    await new Promise((r) => setTimeout(r, 120));
  }
  throw new Error(`mock 未在 ${timeoutMs}ms 内就绪：${origin}`);
}

/**
 * 准备 mock 上游：
 * - 默认自建实例（随机端口，退出即回收），永远跑的是磁盘上的最新代码；
 * - 只有显式传 MOCK_BASE 才复用外部实例，且必须先通过 /__meta 能力版本校验，
 *   版本过低直接给出可执行的处置建议并退出，不再抛 14 个语焉不详的断言失败。
 */
async function startMock() {
  if (EXTERNAL_MOCK) {
    const origin = new URL(EXTERNAL_MOCK).origin;
    const { status, meta } = await fetchMeta(origin);
    if (!meta) {
      if (status === 404) {
        console.error(`\n[前置失败] ${origin} 是一个不提供 /__meta 的旧版 mock。`);
        console.error('  磁盘代码已更新，但该端口上跑的是改动前启动的进程 —— 它没有 RETRY_* 故障注入，');
        console.error('  继续跑只会得到成片「可重试错误」为 false 的假失败。');
      } else {
        console.error(`\n[前置失败] ${origin} 没有可识别的 mock 上游（/__meta ${status === 0 ? '不可达' : `返回 ${status}`}）。`);
        console.error('  可能端口被别的进程占用。');
      }
      console.error('  处理：重启 npm run mock:upstream，或去掉 MOCK_BASE 让本脚本自建实例。\n');
      process.exit(1);
    }
    if (Number(meta.version ?? 0) < MIN_MOCK_VERSION) {
      console.error(`\n[前置失败] ${origin} 上的 mock 是 v${meta.version}，重试契约需要 v${MIN_MOCK_VERSION}+。`);
      console.error(`  该进程 pid ${meta.pid}，启动于 ${meta.startedAt} —— 磁盘代码已更新，但进程是旧的。`);
      console.error('  处理：重启 npm run mock:upstream，或去掉 MOCK_BASE 让本脚本自建实例。\n');
      process.exit(1);
    }
    console.log(`  · 复用外部 mock ${origin}（v${meta.version}，pid ${meta.pid}）`);
    return { mockBase: EXTERNAL_MOCK, stop: async () => {} };
  }

  const port = await freePort();
  const child = spawn(process.execPath, [resolve(ROOT, 'scripts/mock-upstream.mjs')], {
    env: { ...process.env, MOCK_PORT: String(port) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const logs = [];
  child.stdout.on('data', (chunk) => logs.push(String(chunk)));
  child.stderr.on('data', (chunk) => logs.push(String(chunk)));
  // 兜底：无论脚本如何退出，都不留下孤儿 mock 进程
  process.once('exit', () => {
    if (child.exitCode === null) child.kill('SIGKILL');
  });
  const origin = `http://127.0.0.1:${port}`;
  try {
    await waitHealthy(origin, child);
  } catch (error) {
    child.kill('SIGKILL');
    throw new Error(`${error.message}\n${logs.join('').trim()}`);
  }
  console.log(`  · 已自建 mock 上游 ${origin}/v1（pid ${child.pid}）`);
  return {
    mockBase: `${origin}/v1`,
    stop: async () => {
      if (child.exitCode !== null) return;
      child.kill('SIGTERM');
      await new Promise((resolveExit) => {
        const timer = setTimeout(() => {
          child.kill('SIGKILL');
          resolveExit();
        }, 2000);
        child.once('exit', () => {
          clearTimeout(timer);
          resolveExit();
        });
      });
    },
  };
}

async function json(path, init) {
  const response = await fetch(`${BASE}${path}`, init);
  const text = await response.text();
  let payload;
  try {
    payload = JSON.parse(text);
  } catch {
    payload = text;
  }
  return { status: response.status, payload };
}
const post = (path, body = {}) =>
  json(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

/** 发一轮 SSE，返回本轮使用的幂等键与收集到的帧。 */
async function turn(sessionId, content, options = {}) {
  const clientRequestId = options.clientRequestId ?? randomUUID();
  const response = await fetch(`${BASE}/api/chat/stream`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      sessionId,
      content,
      fileIds: [],
      agentId: 'auto',
      clientRequestId,
      ...(options.retryOf ? { retryOf: options.retryOf } : {}),
    }),
  });
  const events = [];
  if (!response.ok || !response.body) {
    return { clientRequestId, events, status: response.status };
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n');
    let boundary = buffer.indexOf('\n\n');
    while (boundary !== -1) {
      const frame = buffer.slice(0, boundary);
      buffer = buffer.slice(boundary + 2);
      const eventLine = frame.split('\n').find((l) => l.startsWith('event:'));
      const dataLines = frame
        .split('\n')
        .filter((l) => l.startsWith('data:'))
        .map((l) => l.slice(5).trimStart());
      if (eventLine && dataLines.length > 0) {
        try {
          events.push({
            event: eventLine.slice(6).trim(),
            data: JSON.parse(dataLines.join('\n')),
          });
        } catch {
          /* 畸形帧忽略 */
        }
      }
      boundary = buffer.indexOf('\n\n');
    }
  }
  return { clientRequestId, events, status: response.status };
}

const messages = (id) => json(`/api/sessions/${id}/messages`).then((r) => r.payload ?? []);
const errFrame = (t) => t.events.find((e) => e.event === 'error')?.data ?? null;
const doneFrame = (t) => t.events.find((e) => e.event === 'done')?.data ?? null;

console.log('== 对话失败自动重试（后端契约）==\n');

const backendUp = await fetch(`${BASE}/api/health`, { signal: AbortSignal.timeout(1500) })
  .then((r) => r.ok)
  .catch(() => false);
if (!backendUp) {
  console.error(`[前置失败] 后端 ${BASE} 不可达。先启动 npm run dev:server（或 npm start）。\n`);
  process.exit(1);
}

const mock = await startMock();
const MOCK = mock.mockBase;

const original = await json('/api/settings');
await json('/api/settings', {
  method: 'PUT',
  headers: { 'content-type': 'application/json' },
  // 不带 apiKey：updateSettings 会保留用户真实 Key
  body: JSON.stringify({ baseUrl: MOCK, model: 'mock-model' }),
});

const created = await post('/api/sessions', { title: '重试验证' });
const sessionId = created.payload?.id;
check('创建验证会话', Boolean(sessionId), JSON.stringify(created.payload));

try {
  console.log('[1] 上游偶发失败 → 重试成功且不留重复提问');
  {
    // 用唯一 prompt，保证脚本可重复执行（mock 按 prompt 记忆「首次失败」）
    const flakyPrompt = `RETRY_ONCE 第一次会失败 ${randomUUID()}`;
    const first = await turn(sessionId, flakyPrompt);
    const error = errFrame(first);
    check('首次收到可重试错误', error?.retryable === true, JSON.stringify(error));
    check('错误码为上游类', error?.code === 'UPSTREAM_ERROR', String(error?.code));
    const afterFail = await messages(sessionId);
    check('失败轮次仍落库 2 条消息', afterFail.length === 2, String(afterFail.length));
    check('助手消息标记为 error', afterFail[1]?.status === 'error',
      String(afterFail[1]?.status));

    const retried = await turn(sessionId, flakyPrompt, {
      retryOf: first.clientRequestId,
    });
    check('重试收到 done 帧', Boolean(doneFrame(retried)), JSON.stringify(doneFrame(retried)));
    check('重试状态 complete', doneFrame(retried)?.status === 'complete',
      String(doneFrame(retried)?.status));
    const afterRetry = await messages(sessionId);
    check('重试后仍是 2 条消息（无重复提问）', afterRetry.length === 2,
      String(afterRetry.length));
    check('用户消息只有 1 条',
      afterRetry.filter((m) => m.role === 'user').length === 1);
    check('助手回复是成功内容',
      String(afterRetry[1]?.content ?? '').includes('mock 回复') ||
        String(afterRetry[1]?.content ?? '').length > 0,
      String(afterRetry[1]?.content).slice(0, 80));
  }

  console.log('[2] retryOf 的安全边界');
  {
    const before = (await messages(sessionId)).length;
    const missing = await turn(sessionId, '普通提问', { retryOf: randomUUID() });
    check('不存在的 retryOf 被拒绝',
      errFrame(missing)?.code === 'INVALID_REQUEST', JSON.stringify(errFrame(missing)));
    check('拒绝后消息数不变', (await messages(sessionId)).length === before);

    const ok = await turn(sessionId, '一条成功的提问');
    check('成功轮次有 done 帧', Boolean(doneFrame(ok)));
    const beforeGood = (await messages(sessionId)).length;
    const replayAsRetry = await turn(sessionId, '另一条提问', {
      retryOf: ok.clientRequestId,
    });
    check('指向已成功轮次时拒绝清理',
      errFrame(replayAsRetry)?.code === 'INVALID_REQUEST',
      JSON.stringify(errFrame(replayAsRetry)));
    check('已成功的历史没有被误删',
      (await messages(sessionId)).length === beforeGood,
      String((await messages(sessionId)).length));
  }

  console.log('[3] 不可重试错误');
  {
    const auth = await turn(sessionId, 'RETRY_AUTH 鉴权失败');
    const error = errFrame(auth);
    check('错误码为 PROVIDER_AUTH', error?.code === 'PROVIDER_AUTH',
      JSON.stringify(error));
    check('标记为不可重试', error?.retryable === false,
      String(error?.retryable));
  }

  console.log('[4] 终态失败时每轮清理都生效');
  {
    // 重试改为「无次数上限」后，RETRY_ALWAYS（持续 500）永远不会返回，
    // 这一条改用 401 造终态失败：要验证的是失败轮次的清理，不是重试次数。
    const before = (await messages(sessionId)).length;
    const first = await turn(sessionId, 'RETRY_AUTH 一直失败');
    check('终态失败返回不可重试错误', errFrame(first)?.retryable === false);
    const second = await turn(sessionId, 'RETRY_AUTH 一直失败', {
      retryOf: first.clientRequestId,
    });
    check('第二次仍失败', Boolean(errFrame(second)));
    const after = await messages(sessionId);
    check('只新增一对消息（旧的失败轮次被清掉）',
      after.length === before + 2, `${after.length} vs ${before + 2}`);
  }

  console.log('[5] 不带 retryOf 时不会误清理');
  {
    const before = (await messages(sessionId)).length;
    const first = await turn(sessionId, '普通提问 A');
    const second = await turn(sessionId, '普通提问 B');
    check('两轮都完成', Boolean(doneFrame(first)) && Boolean(doneFrame(second)));
    check('消息数增加 4 条', (await messages(sessionId)).length === before + 4,
      String((await messages(sessionId)).length));
  }

  console.log('[6] 幂等键重复仍走回放');
  {
    const before = (await messages(sessionId)).length;
    const id = randomUUID();
    await turn(sessionId, '幂等测试', { clientRequestId: id });
    const again = await turn(sessionId, '幂等测试', { clientRequestId: id });
    check('重复请求收到 done', Boolean(doneFrame(again)));
    check('重复请求不新增消息', (await messages(sessionId)).length === before + 2,
      String((await messages(sessionId)).length));
  }
} finally {
  if (sessionId) await json(`/api/sessions/${sessionId}`, { method: 'DELETE' });
  const restore = original.payload ?? {};
  await json('/api/settings', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      baseUrl: restore.baseUrl ?? '',
      model: restore.model ?? '',
      kind: restore.kind ?? 'openai-compatible',
    }),
  }).catch(() => undefined);
  await mock.stop();
  console.log('\n[7] 清理完成');
}

console.log(`\n== 结果：${passed} 通过 / ${failed} 失败 ==`);
if (failed > 0) process.exitCode = 1;
