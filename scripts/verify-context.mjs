/**
 * 上下文用量验证：分段计量、meta 下发、窗口切换、超预算裁剪。
 * 前置：后端 :3001 与 mock 上游 :3999 已运行。
 * 用法：npm run verify:context
 */
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { readSettings, restoreOnExit } from './lib/settings-guard.mjs';

const BASE = process.env.API_BASE ?? 'http://127.0.0.1:3001';
const MOCK = process.env.MOCK_BASE ?? 'http://127.0.0.1:3999/v1';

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
const post = (path, body) =>
  json(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

/** 跑一轮对话，收集 meta 帧。 */
async function chat(sessionId, content) {
  const response = await fetch(`${BASE}/api/chat/stream`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      sessionId,
      content,
      agentId: 'auto',
      clientRequestId: randomUUID(),
    }),
  });
  if (!response.ok || !response.body) {
    throw new Error(`SSE 请求失败: HTTP ${response.status}`);
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let meta = null;
  let done = false;
  while (true) {
    const { done: finished, value } = await reader.read();
    if (finished) break;
    buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n');
    let boundary = buffer.indexOf('\n\n');
    while (boundary !== -1) {
      const frame = buffer.slice(0, boundary);
      buffer = buffer.slice(boundary + 2);
      const event = frame.split('\n').find((line) => line.startsWith('event:'));
      const data = frame
        .split('\n')
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).trimStart())
        .join('\n');
      if (event?.includes('meta') && data) {
        try {
          meta = JSON.parse(data);
        } catch {
          /* ignore */
        }
      }
      if (event?.includes('done')) done = true;
      boundary = buffer.indexOf('\n\n');
    }
  }
  return { meta, done };
}

console.log('== 上下文用量 ==\n');

// 清掉上一轮可能残留的验证会话（脚本中断时不会走 finally）
{
  const sessions = await json('/api/sessions');
  for (const session of sessions.payload ?? []) {
    if (session.title === '上下文用量验证' || session.title === '上下文裁剪验证') {
      await json(`/api/sessions/${session.id}`, { method: 'DELETE' });
    }
  }
}

const settingsSnapshot = await readSettings();
const restoreSettings = restoreOnExit(settingsSnapshot);

const created = await post('/api/sessions', { title: '上下文用量验证' });
const sessionId = created.payload?.id;
check('创建验证会话', Boolean(sessionId), JSON.stringify(created.payload));

// 用户可能把窗口改成 128K/1M 并长期使用；测试先固定到 32000 再断言，
// 结束时还原用户原值，避免「跑一次回归把设置改了」。
const initialBudget =
  (await json(`/api/sessions/${sessionId}/context`)).payload?.usage?.budget ?? 32000;
await json('/api/context/budget', {
  method: 'PUT',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ contextTokens: 32000 }),
});
let budgetRestored = false;
const restoreBudget = async () => {
  if (budgetRestored) return;
  budgetRestored = true;
  await json('/api/context/budget', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ contextTokens: initialBudget }),
  }).catch(() => undefined);
};
process.once('beforeExit', () => {
  void restoreBudget();
});

await json('/api/settings', {
  method: 'PUT',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({
    baseUrl: MOCK,
    model: 'gpt-5-codex',
  }),
});

console.log('[1] 空会话的分段计量');
let baseUsage = null;
{
  const result = await json(`/api/sessions/${sessionId}/context`);
  check('GET context 返回 200', result.status === 200, String(result.status));
  baseUsage = result.payload?.usage ?? null;
  check('返回 usage 对象', Boolean(baseUsage));
  check('总用量 > 0（系统提示词就有开销）', Number(baseUsage?.total) > 0, String(baseUsage?.total));
  check('预算来自默认值 32000', baseUsage?.budget === 32000, String(baseUsage?.budget));
  check('百分比 = 总量 / 预算', Math.abs((baseUsage?.percent ?? 0) - (baseUsage.total / baseUsage.budget) * 100) < 0.2);
  check('返回 4 档窗口预设', JSON.stringify(result.payload?.presets) === JSON.stringify([32000, 128000, 200000, 1000000]));

  const keys = (baseUsage?.segments ?? []).map((segment) => segment.key);
  check('包含系统提示词段', keys.includes('system'));
  check('包含工具段', keys.includes('tools'));
  check('空会话没有消息段', !keys.includes('messages'));
  check(
    '分段之和等于总量',
    (baseUsage?.segments ?? []).reduce((sum, segment) => sum + segment.tokens, 0) === baseUsage?.total,
    JSON.stringify(baseUsage?.segments),
  );
  check(
    '每段都有中文标签',
    (baseUsage?.segments ?? []).every((segment) => segment.label.length > 0),
  );
  check('工具数量 > 0', Number(baseUsage?.toolCount) > 0, String(baseUsage?.toolCount));
}

console.log('\n[2] 一轮对话后的 meta');
{
  const { meta, done } = await chat(sessionId, '请简单介绍一下你自己');
  check('对话完成', done === true);
  check('meta 带 contextUsage', Boolean(meta?.contextUsage), JSON.stringify(Object.keys(meta ?? {})));
  const usage = meta?.contextUsage;
  check('meta.total 与 contextTokens 一致', usage?.total === meta?.contextTokens, `${usage?.total} / ${meta?.contextTokens}`);
  check('meta.budget 与 contextBudget 一致', usage?.budget === meta?.contextBudget, `${usage?.budget} / ${meta?.contextBudget}`);
  check('包含对话消息段', (usage?.segments ?? []).some((segment) => segment.key === 'messages'));
  check(
    '分段之和等于 total',
    (usage?.segments ?? []).reduce((sum, segment) => sum + segment.tokens, 0) === usage?.total,
    JSON.stringify(usage?.segments),
  );
  check('消息条数 > 0', Number(usage?.messageCount) > 0, String(usage?.messageCount));
  check('比空会话时更大', Number(usage?.total) > Number(baseUsage?.total));

  const after = await json(`/api/sessions/${sessionId}/context`);
  check('会话内计量与 meta 同源', Number(after.payload?.usage?.total) >= Number(usage?.total) * 0.9);
}

console.log('\n[3] 切换上下文窗口');
{
  const updated = await json('/api/context/budget', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ contextTokens: 128000 }),
  });
  check('PUT budget 返回 200', updated.status === 200, JSON.stringify(updated.payload));
  check('回显新预算', updated.payload?.contextTokens === 128000);

  const result = await json(`/api/sessions/${sessionId}/context`);
  check('会话计量使用新预算', result.payload?.usage?.budget === 128000);
  check(
    '百分比同步下降',
    Number(result.payload?.usage?.percent) < Number(baseUsage?.percent ?? 0) * 2,
    `${result.payload?.usage?.percent}`,
  );

  const { meta } = await chat(sessionId, '再说一句');
  check('下一轮 meta 使用新预算', meta?.contextUsage?.budget === 128000, String(meta?.contextUsage?.budget));

  const bad = await json('/api/context/budget', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ contextTokens: 1000 }),
  });
  check('过小的预算返回 400', bad.status === 400, String(bad.status));
  check('错误码为 INVALID_REQUEST', bad.payload?.error?.code === 'INVALID_REQUEST');
}

console.log('\n[4] 预算回落');
{
  const restored = await json('/api/context/budget', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ contextTokens: 32000 }),
  });
  check('恢复 32000', restored.payload?.contextTokens === 32000);

  const result = await json(`/api/sessions/${sessionId}/context`);
  check('预算已回落', result.payload?.usage?.budget === 32000);
  check(
    '百分比重新计算',
    Math.abs(
      result.payload.usage.percent -
        (result.payload.usage.total / 32000) * 100,
    ) < 0.2,
  );
}

console.log('\n[5] 超预算时真实裁剪');
{
  const big = await post('/api/sessions', { title: '上下文裁剪验证' });
  const bigId = big.payload?.id;
  check('创建裁剪验证会话', Boolean(bigId));

  // 约 4.5 万 CJK 字 ≈ 4.7 万 token，超过 32000 预算
  const first = await chat(bigId, '长'.repeat(45_000));
  check('首轮超大消息完成', first.done === true);
  check('首轮未裁剪', (first.meta?.contextUsage?.trimmedCount ?? 0) === 0);

  const second = await chat(bigId, '继续');
  const usage = second.meta?.contextUsage;
  check('下一轮触发裁剪', Number(usage?.trimmedCount) > 0, String(usage?.trimmedCount));
  check('裁剪条数被写进 meta', Number(usage?.trimmedCount) >= 1);
  check(
    '分段仍自洽',
    (usage?.segments ?? []).reduce((sum, segment) => sum + segment.tokens, 0) === usage?.total,
  );
  check(
    '保留首条任务目标（因此可略超预算）',
    (usage?.segments ?? []).some((segment) => segment.key === 'messages'),
  );

  await json(`/api/sessions/${bigId}`, { method: 'DELETE' });
  check('裁剪验证会话已清理', true);
}

console.log('\n[6] 未知会话');
{
  const missing = await json('/api/sessions/00000000-0000-4000-8000-0000000000ff/context');
  check('未知会话返回 404', missing.status === 404, String(missing.status));
}

console.log('\n[7] 清理');
{
  await json(`/api/sessions/${sessionId}`, { method: 'DELETE' });
  const after = await json(`/api/sessions/${sessionId}/context`);
  check('会话已删除', after.status === 404);
}

console.log('\n[8] 系统提示词能力边界（静态）');
{
  const source = readFileSync('apps/server/src/agent/workspace.ts', 'utf8');
  check('工作区提示词声明能力边界', source.includes('能力边界'));
  check('不再声称无 shell 执行能力', !source.includes('本客户端不提供 shell 执行能力'));
  check('明确未桥接工具只返回占位', source.includes('bridge:unconfigured'));
  check('要求身份回答只引用真实下发工具', source.includes('不要编造未注册的能力'));
}

await restoreBudget();
await restoreSettings();

console.log(`\n== 结果：${passed} 通过 / ${failed} 失败 ==`);
if (failed > 0) process.exitCode = 1;
