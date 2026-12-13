/**
 * 对话回退验证：按锚点删尾部、级联工具记录、保留到此、参数校验、流式冲突。
 * 前置：后端 :3001 与 mock 上游 :3999 已运行。
 * 用法：npm run verify:rewind
 */
import { randomUUID } from 'node:crypto';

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
const post = (path, body = {}) =>
  json(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

/** 跑完一整轮 SSE；返回是否收到 done 帧。 */
async function turn(sessionId, content) {
  const idResult = await json('/api/chat/request-id');
  const response = await fetch(`${BASE}/api/chat/stream`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      sessionId,
      content,
      agentId: 'auto',
      clientRequestId: idResult.payload?.clientRequestId ?? randomUUID(),
    }),
  });
  if (!response.ok || !response.body) return false;
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    if (buffer.includes('event: done')) {
      await reader.cancel();
      return true;
    }
  }
  return buffer.includes('event: done');
}

const messages = (id) => json(`/api/sessions/${id}/messages`).then((r) => r.payload ?? []);
const toolCalls = (id) =>
  json(`/api/sessions/${id}/tool-calls`).then((r) => r.payload ?? []);

console.log('== 对话回退 ==\n');

const original = await json('/api/settings');
await json('/api/settings', {
  method: 'PUT',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ baseUrl: MOCK, model: 'mock-model' }),
});

const created = await post('/api/sessions', { title: '回退验证会话' });
const sessionId = created.payload?.id;
check('创建验证会话', Boolean(sessionId), JSON.stringify(created.payload));

try {
  console.log('[1] 造多轮对话');
  check('第 1 轮完成', await turn(sessionId, '第一轮：介绍这个项目'));
  check('第 2 轮完成（触发工具）', await turn(sessionId, '请调用 echo 工具回显 hello'));
  check('第 3 轮完成', await turn(sessionId, '第三轮：总结一下'));

  const before = await messages(sessionId);
  const callsBefore = await toolCalls(sessionId);
  check('至少 6 条消息', before.length >= 6, String(before.length));
  check('产生了工具调用记录', callsBefore.length > 0, String(callsBefore.length));
  const userMessages = before.filter((m) => m.role === 'user');
  check('至少 3 条用户消息', userMessages.length >= 3, String(userMessages.length));

  console.log('[2] 回退到某条用户消息（连锚点一起删）');
  {
    const anchor = userMessages[1];
    const doomedIds = before.filter((m) => m.seq >= anchor.seq).map((m) => m.id);
    const expectedKept = before.filter((m) => m.seq < anchor.seq).length;
    const result = await post(`/api/sessions/${sessionId}/rewind`, {
      messageId: anchor.id,
      includeAnchor: true,
    });
    check('回退返回 200', result.status === 200, JSON.stringify(result.payload));
    check('回显 ok=true', result.payload?.ok === true);
    check(
      '删除条数正确',
      result.payload?.removedMessages === doomedIds.length,
      `${result.payload?.removedMessages} vs ${doomedIds.length}`,
    );
    check(
      '响应带回剩余消息',
      result.payload?.messages?.length === expectedKept,
      String(result.payload?.messages?.length),
    );
    const after = await messages(sessionId);
    check('数据库只剩锚点之前的消息', after.length === expectedKept, String(after.length));
    check('锚点已被删除', !after.some((m) => m.id === anchor.id));
    const callsAfter = await toolCalls(sessionId);
    check(
      '被删回复的工具记录级联清理',
      !callsAfter.some((call) => doomedIds.includes(call.messageId)),
      JSON.stringify(callsAfter.map((c) => c.messageId)),
    );
    check(
      '返回 removedToolCalls 数量',
      result.payload?.removedToolCalls === callsBefore.length - callsAfter.length,
      `${result.payload?.removedToolCalls} vs ${callsBefore.length - callsAfter.length}`,
    );
  }

  console.log('[3] 保留到此（只删锚点之后）');
  {
    await turn(sessionId, '第四轮：再问一次');
    await turn(sessionId, '第五轮：继续');
    const before2 = await messages(sessionId);
    const anchor = before2.find((m) => m.role === 'assistant');
    const expectedKept = before2.filter((m) => m.seq <= anchor.seq).length;
    const result = await post(`/api/sessions/${sessionId}/rewind`, {
      messageId: anchor.id,
      includeAnchor: false,
    });
    check('默认/显式 false 都保留锚点', result.status === 200);
    const after2 = await messages(sessionId);
    check('剩余条数正确', after2.length === expectedKept, String(after2.length));
    check('锚点仍在', after2.some((m) => m.id === anchor.id));
    check(
      '删除条数 = 锚点之后的数量',
      result.payload?.removedMessages === before2.length - expectedKept,
    );
  }

  console.log('[4] 边界与参数校验');
  {
    const last = (await messages(sessionId)).at(-1);
    const noop = await post(`/api/sessions/${sessionId}/rewind`, {
      messageId: last.id,
      includeAnchor: false,
    });
    check('回退到最后一条且无后续：200', noop.status === 200, String(noop.status));
    check('删除 0 条', noop.payload?.removedMessages === 0);

    const missing = await post(`/api/sessions/${sessionId}/rewind`, {
      messageId: randomUUID(),
      includeAnchor: true,
    });
    check('不存在的锚点返回 404', missing.status === 404, String(missing.status));

    const badId = await post(`/api/sessions/${sessionId}/rewind`, {
      messageId: 'not-a-uuid',
    });
    check('非法 messageId 返回 400', badId.status === 400, String(badId.status));

    const empty = await post(`/api/sessions/${sessionId}/rewind`, {});
    check('缺少 messageId 返回 400', empty.status === 400, String(empty.status));

    const unknownSession = await post(`/api/sessions/${randomUUID()}/rewind`, {
      messageId: last.id,
    });
    check('未知会话返回 404', unknownSession.status === 404, String(unknownSession.status));

    const beforeCross = (await messages(sessionId)).length;
    const other = await post('/api/sessions', { title: '另一个会话' });
    await turn(other.payload?.id, '别的会话的问题');
    const otherMsg = (await messages(other.payload?.id)).find((m) => m.role === 'user');
    const cross = await post(`/api/sessions/${sessionId}/rewind`, {
      messageId: otherMsg.id,
      includeAnchor: true,
    });
    check('跨会话锚点返回 404', cross.status === 404, String(cross.status));
    check(
      '跨会话回退没有破坏当前会话',
      (await messages(sessionId)).length === beforeCross,
    );
    await json(`/api/sessions/${other.payload?.id}`, { method: 'DELETE' });
  }

  console.log('[5] 流式进行中拒绝回退');
  {
    const idResult = await json('/api/chat/request-id');
    const controller = new AbortController();
    const pending = fetch(`${BASE}/api/chat/stream`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId,
        content: '这是一条用于制造流式状态的长消息',
        agentId: 'auto',
        clientRequestId: idResult.payload?.clientRequestId ?? randomUUID(),
      }),
      signal: controller.signal,
    });
    await new Promise((resolve) => setTimeout(resolve, 180));
    const streamingMessages = await messages(sessionId);
    const anchor = streamingMessages.find((m) => m.role === 'user');
    const blocked = await post(`/api/sessions/${sessionId}/rewind`, {
      messageId: anchor.id,
      includeAnchor: true,
    });
    check(
      '流式期间返回 409',
      blocked.status === 409,
      `${blocked.status} ${JSON.stringify(blocked.payload)}`,
    );
    controller.abort();
    await pending.catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 300));
  }

  console.log('[6] 回退到第一条并重新开始');
  {
    // 先中止上一轮残留的 streaming 占位（abort 后服务端可能仍标 streaming）
    const all = await messages(sessionId);
    const firstUser = all.find((m) => m.role === 'user');
    const result = await post(`/api/sessions/${sessionId}/rewind`, {
      messageId: firstUser.id,
      includeAnchor: true,
    });
    check('清空全部历史返回 200', result.status === 200, JSON.stringify(result.payload));
    check('消息列表为空', (await messages(sessionId)).length === 0);
    check('工具记录为空', (await toolCalls(sessionId)).length === 0);
    check('重新发消息成功', await turn(sessionId, '重新开始的第一句话'));
    const restarted = await messages(sessionId);
    check('seq 从头开始', restarted[0]?.seq === 1, String(restarted[0]?.seq));
    const sessionsAfter = (await json('/api/sessions')).payload ?? [];
    check(
      '显式标题未被覆盖',
      sessionsAfter.find((s) => s.id === sessionId)?.title === '回退验证会话',
      String(sessionsAfter.find((s) => s.id === sessionId)?.title),
    );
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
  console.log('\n[7] 清理完成');
}

console.log(`\n== 结果：${passed} 通过 / ${failed} 失败 ==`);
if (failed > 0) process.exitCode = 1;
