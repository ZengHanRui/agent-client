/**
 * 模型提供商连接重试回归（model-provider.mjs）。
 *
 * 产品要求：不管上游返回什么错误（含 400/401/403/404/429/5xx、超时、断连），
 * 只要还没吐出内容、用户也没点停止，就以固定 1 秒间隔无限重连。
 * 这里用本地假上游验证：400 / 401 都会重试并最终成功；用户中止时立即停止不再重试。
 *
 * 用法：node data/provider-retry-check.mjs
 */
import { createServer } from 'node:http';
import { streamChat } from '../electron/model-provider.mjs';

let pass = 0;
const failures = [];
function check(name, ok, detail = '') {
  if (ok) {
    pass += 1;
    console.log(`  ok   ${name}`);
  } else {
    failures.push(`${name}${detail ? ` — ${detail}` : ''}`);
    console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

/** 起一个可编排响应的假 OpenAI 兼容上游；返回 { baseUrl, calls, close }。 */
async function startServer(respond) {
  const calls = [];
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
    });
    req.on('end', () => {
      calls.push({ at: Date.now(), body: raw });
      respond({ req, res, callIndex: calls.length, body: raw });
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    calls,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

function sendSseText(res, text) {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`);
  res.write('data: [DONE]\n\n');
  res.end();
}

const config = (baseUrl) => ({ kind: 'openai-compatible', baseUrl, model: 'mock-model', apiKey: 'sk-test' });
const input = () => ({ messages: [{ role: 'user', content: '你好' }] });

// ── 1) 400 两次后成功：按 1s 间隔重试 ──────────────────────────────────────
{
  const upstream = await startServer(({ res, callIndex }) => {
    if (callIndex <= 2) {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'field Messages invalid, should be greater than 0' } }));
      return;
    }
    sendSseText(res, '恢复成功');
  });
  const retries = [];
  const result = await streamChat(config(upstream.baseUrl), input(), {
    onText: () => {},
    onReasoning: () => {},
    onUsage: () => {},
    onRetry: (info) => retries.push(info),
  });
  check('400 重试后成功返回内容', result.text === '恢复成功', JSON.stringify(result.text));
  check('400 一共请求 3 次', upstream.calls.length === 3, `calls=${upstream.calls.length}`);
  check('400 重试回调 2 次且间隔 1000ms', retries.length === 2 && retries.every((r) => r.delay === 1000), JSON.stringify(retries));
  if (upstream.calls.length >= 2) {
    const gap = upstream.calls[1].at - upstream.calls[0].at;
    check('400 两次尝试间隔约 1s', gap >= 900 && gap < 2500, `gap=${gap}ms`);
  }
  await upstream.close();
}

// ── 2) 401（以前直接放弃）也按 1s 重试 ─────────────────────────────────────
{
  const upstream = await startServer(({ res, callIndex }) => {
    if (callIndex === 1) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'invalid api key' } }));
      return;
    }
    sendSseText(res, '401 之后成功');
  });
  const retries = [];
  const result = await streamChat(config(upstream.baseUrl), input(), {
    onText: () => {},
    onReasoning: () => {},
    onUsage: () => {},
    onRetry: (info) => retries.push(info),
  });
  check('401 也重试并成功', result.text === '401 之后成功' && upstream.calls.length === 2, `text=${result.text} calls=${upstream.calls.length}`);
  check('401 重试间隔 1000ms', retries[0]?.delay === 1000, JSON.stringify(retries));
  await upstream.close();
}

// ── 3) 用户中止：立即停止，不再重试 ────────────────────────────────────────
{
  const upstream = await startServer(({ res }) => {
    res.writeHead(400, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'always bad' } }));
  });
  const controller = new AbortController();
  const retries = [];
  let caught = null;
  const startedAt = Date.now();
  setTimeout(() => controller.abort(new Error('用户已停止')), 350);
  try {
    await streamChat(
      config(upstream.baseUrl),
      { ...input(), signal: controller.signal, controller },
      { onText: () => {}, onReasoning: () => {}, onUsage: () => {}, onRetry: (info) => retries.push(info) },
    );
  } catch (error) {
    caught = error;
  }
  const elapsed = Date.now() - startedAt;
  check('中止后抛出错误而不是继续重试', Boolean(caught), String(caught));
  check('中止后不再产生新的请求', upstream.calls.length <= 2, `calls=${upstream.calls.length}`);
  check('中止在 1.5s 内结束', elapsed < 1500, `elapsed=${elapsed}ms`);
  await upstream.close();
}

console.log(`\n${pass} 通过 / ${failures.length} 失败`);
if (failures.length) {
  for (const item of failures) console.log(`  - ${item}`);
  process.exit(1);
}
console.log('PROVIDER_RETRY_OK');
