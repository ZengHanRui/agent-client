/**
 * 团队模式：模板 / 建会话 / @点名路由 / 发言人落库。
 * 前置：后端 :3001 与 mock 上游 :3999 已运行。
 * 用法：npm run verify:team
 */
import { randomUUID } from 'node:crypto';
import { runWithSettingsGuard } from './lib/settings-guard.mjs';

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

async function turn(sessionId, content) {
  const clientRequestId = randomUUID();
  const response = await fetch(`${BASE}/api/chat/stream`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      sessionId,
      content,
      fileIds: [],
      agentId: 'auto',
      clientRequestId,
    }),
  });
  const events = [];
  if (!response.ok || !response.body) return { events, status: response.status };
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
      const eventLine = frame.split('\n').find((line) => line.startsWith('event:'));
      const dataLines = frame
        .split('\n')
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).trimStart());
      if (eventLine && dataLines.length > 0) {
        try {
          events.push({
            event: eventLine.slice(6).trim(),
            data: JSON.parse(dataLines.join('\n')),
          });
        } catch {
          /* 忽略畸形帧 */
        }
      }
      boundary = buffer.indexOf('\n\n');
    }
  }
  return { events, status: response.status };
}
const metaOf = (t) => t.events.find((event) => event.event === 'meta')?.data ?? null;
const messages = (id) => json(`/api/sessions/${id}/messages`).then((r) => r.payload ?? []);

await runWithSettingsGuard(async () => {
  console.log('== 团队模式（模板 / 路由 / 发言人）==\n');

  await json('/api/settings', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ baseUrl: MOCK, model: 'mock-model' }),
  });

  console.log('[1] 团队模板');
  let templates = [];
  {
    const result = await json('/api/teams/templates');
    templates = result.payload?.templates ?? [];
    check('GET /api/teams/templates 返回 200', result.status === 200);
    check('至少 3 个模板', templates.length >= 3, `实际 ${templates.length}`);
    const fullstack = templates.find((item) => item.id === 'fullstack');
    check('包含全栈小队', Boolean(fullstack));
    check('全栈小队有 4 名成员', fullstack?.team?.members?.length === 4);
    check(
      '有且只有一名队长',
      (fullstack?.team?.members ?? []).filter((member) => member.isLead).length === 1,
    );
    check(
      '成员带角色与系统提示',
      (fullstack?.team?.members ?? []).every(
        (member) =>
          typeof member.role === 'string' &&
          member.role.length > 0 &&
          typeof member.systemPrompt === 'string' &&
          member.systemPrompt.length > 0,
      ),
    );
  }

  const template = templates.find((item) => item.id === 'fullstack');
  if (!template) {
    console.error('缺少全栈小队模板，后续用例跳过');
    return;
  }

  console.log('[2] 创建团队会话');
  let sessionId;
  {
    const created = await post('/api/sessions', { team: template.team });
    sessionId = created.payload?.id;
    check('POST /api/sessions 返回 200', created.status === 200, JSON.stringify(created.payload));
    check('kind=team', created.payload?.kind === 'team');
    check('team 成员随 DTO 返回', created.payload?.team?.members?.length === 4);
    check('标题使用团队名', created.payload?.title === template.team.name);
  }

  console.log('[3] 未点名 → 队长回答');
  {
    const result = await turn(sessionId, '大家先说一下这个需求怎么拆');
    const meta = metaOf(result);
    check('收到 meta 帧', Boolean(meta));
    check('meta 带发言人', meta?.author?.name === '队长', JSON.stringify(meta?.author));
    check('发言人角色正确', meta?.author?.role === '协调 / 汇总');
    check(
      '助手消息落库作者',
      (await messages(sessionId)).some(
        (message) => message.role === 'assistant' && message.author?.name === '队长',
      ),
    );
  }

  console.log('[4] @前端 → 前端回答');
  {
    const result = await turn(sessionId, '@前端 你先给一个界面方案');
    const meta = metaOf(result);
    check('meta 发言人切换到前端', meta?.author?.name === '前端', JSON.stringify(meta?.author));
    const list = await messages(sessionId);
    check(
      '最新助手消息作者是前端',
      list.filter((message) => message.role === 'assistant').at(-1)?.author?.name === '前端',
    );
    check('用户消息没有作者字段', list.filter((message) => message.role === 'user').every((message) => !message.author));
  }

  console.log('[5] @角色 也能点名');
  {
    const result = await turn(sessionId, '@质量 / 风险 帮忙看一下边界');
    const meta = metaOf(result);
    check('按角色命中评审', meta?.author?.name === '评审', JSON.stringify(meta?.author));
  }

  console.log('[6] 未知点名 → 回落队长');
  {
    const result = await turn(sessionId, '@不存在的人 你说呢');
    const meta = metaOf(result);
    check('未知点名回落队长', meta?.author?.name === '队长', JSON.stringify(meta?.author));
  }

  console.log('[7] 分组点名 → 第一个被点名者代表回答');
  {
    const result = await turn(sessionId, '@前端 @评审 一起看下这个方案');
    const meta = metaOf(result);
    check(
      '分组点名由第一个被点名者回答',
      meta?.author?.name === '前端',
      JSON.stringify(meta?.author),
    );
    const list = await messages(sessionId);
    check(
      '分组点名的落库作者一致',
      list.filter((message) => message.role === 'assistant').at(-1)?.author?.name === '前端',
    );
    const reversed = await turn(sessionId, '@评审 @前端 换个顺序');
    check(
      '点名顺序改变时代表人也改变',
      metaOf(reversed)?.author?.name === '评审',
      JSON.stringify(metaOf(reversed)?.author),
    );
  }

  console.log('[8] 清理');
  {
    const removed = await json(`/api/sessions/${sessionId}`, { method: 'DELETE' });
    check('删除团队会话', removed.payload?.ok === true);
    const after = await json(`/api/sessions/${sessionId}/messages`);
    check('级联删除消息', after.status === 404);
  }
});

console.log(`\n== 结果：${passed} 通过 / ${failed} 失败 ==`);
if (failed > 0) process.exitCode = 1;
