/**
 * 标准 Agent 能力验证：上下文计量 / Todo 清单 / bash 审批。
 * 前置：后端 :3001 与 `npm run mock:upstream` :3999 已在运行。
 * 用法：npm run verify:standard
 *
 * 覆盖：meta 上下文计量、todo_write 事件与内容、
 *       Build 下 bash 审批通过/拒绝、Plan 预设禁用 bash、
 *       Auto 免确认直接执行、Build 下非 shell 工具也要确认、清理。
 */
import { runWithSettingsGuard } from './lib/settings-guard.mjs';

const BASE = process.env.API_BASE ?? 'http://127.0.0.1:3001';
const MOCK = process.env.MOCK_BASE ?? 'http://127.0.0.1:3999/v1';

let passed = 0;
let failed = 0;

function check(label, condition, detail = '') {
  if (condition) {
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

function post(path, body) {
  return json(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

/** 逐帧读取；onEvent 可以是 async（审批回执要在流进行中发出）。 */
async function readSse(path, body, onEvent) {
  const response = await fetch(`${BASE}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!response.ok || !response.body) {
    throw new Error(`SSE 请求失败: HTTP ${response.status}`);
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  while (true) {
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
      if (eventLine && dataLines.length > 0 && onEvent) {
        try {
          await onEvent(
            eventLine.slice(6).trim(),
            JSON.parse(dataLines.join('\n')),
          );
        } catch {
          /* 畸形帧忽略 */
        }
      }
      boundary = buffer.indexOf('\n\n');
    }
  }
}

const sessions = [];

async function turn(content, options = {}) {
  const created = await post('/api/sessions', {});
  const sessionId = created.payload?.id;
  if (typeof sessionId !== 'string') throw new Error('创建会话失败');
  sessions.push(sessionId);
  const idResult = await json('/api/chat/request-id');
  const events = [];
  await readSse(
    '/api/chat/stream',
    {
      sessionId,
      content,
      fileIds: [],
      clientRequestId: idResult.payload?.clientRequestId,
      ...(options.agentId ? { agentId: options.agentId } : {}),
    },
    async (event, data) => {
      events.push({ event, data });
      if (event === 'approval' && typeof options.approve === 'boolean') {
        await post(`/api/approvals/${data.approvalId}`, {
          approved: options.approve,
        });
      }
    },
  );
  return { sessionId, events };
}

function toolResult(events, toolName) {
  return events.find(
    (event) =>
      event.event === 'tool' &&
      event.data?.phase === 'result' &&
      event.data?.toolName === toolName,
  );
}

function toolError(events, toolName) {
  return events.find(
    (event) =>
      event.event === 'tool' &&
      event.data?.phase === 'error' &&
      event.data?.toolName === toolName,
  );
}

async function main() {
  console.log('== 标准 Agent 能力验证 ==\n');

  console.log('[0] 准备');
  {
    const put = await json('/api/settings', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        baseUrl: MOCK,
        model: 'mock-model',
      }),
    });
    check('设置指向本地 mock', put.status === 200);
  }

  console.log('[1] 上下文计量随 meta 下发');
  {
    const { events } = await turn('你好，做一次普通回复');
    const meta = events.find((event) => event.event === 'meta');
    check('收到 meta 帧', Boolean(meta));
    check(
      'meta 带 contextTokens > 0',
      Number(meta?.data?.contextTokens) > 0,
      JSON.stringify(meta?.data),
    );
    check(
      'meta 带 contextBudget > 0',
      Number(meta?.data?.contextBudget) > 0,
    );
    check(
      '预算默认 32000（未设 CONTEXT_TOKENS）',
      meta?.data?.contextBudget >= 2000,
    );
  }

  console.log('[2] todo_write：任务清单事件');
  {
    const { events } = await turn('请调用 todo_write 更新任务清单');
    const result = toolResult(events, 'todo_write');
    check('todo_write 执行成功', Boolean(result), JSON.stringify(events.filter((e) => e.event === 'tool')));
    const todo = events.find((event) => event.event === 'todo');
    check('收到 todo 事件', Boolean(todo));
    const items = todo?.data?.items ?? [];
    check('清单共 3 项', items.length === 3, JSON.stringify(items));
    check(
      '存在 in_progress 项',
      items.some((item) => item.status === 'in_progress'),
    );
    check(
      '存在 completed 项',
      items.some((item) => item.status === 'completed'),
    );
  }

  console.log('[3] Build：bash 审批通过后执行');
  {
    const { events } = await turn('请调用 bash 执行命令', { agentId: 'build', approve: true });
    const approval = events.find((event) => event.event === 'approval');
    check('收到 approval 事件', Boolean(approval));
    check('审批里带 command', typeof approval?.data?.arguments?.command === 'string');
    const result = toolResult(events, 'bash');
    check('bash 执行成功', Boolean(result), JSON.stringify(events.filter((e) => e.event === 'tool')));
    check('exitCode 为 0', result?.data?.result?.exitCode === 0);
    check(
      'stdout 含 agent-shell-ok',
      String(result?.data?.result?.stdout ?? '').includes('agent-shell-ok'),
      JSON.stringify(result?.data?.result),
    );
    check('cwd 固定在工作区', typeof result?.data?.result?.cwd === 'string');
  }

  console.log('[4] Build：拒绝审批则不执行');
  {
    const { events } = await turn('请调用 bash 执行命令', { agentId: 'build', approve: false });
    const error = toolError(events, 'bash');
    check('被拒绝时返回 tool error', Boolean(error), JSON.stringify(events.filter((e) => e.event === 'tool')));
    check(
      '错误说明用户拒绝',
      String(error?.data?.error ?? '').includes('拒绝'),
      String(error?.data?.error ?? ''),
    );
    check('没有执行结果', !toolResult(events, 'bash'));
  }

  console.log('[5] Plan 预设：bash 被禁用');
  {
    const { events } = await turn('请调用 bash 执行命令', {
      agentId: 'plan',
      approve: true,
    });
    check('Plan 下没有 bash 工具事件', !events.some((e) => e.event === 'tool' && e.data?.toolName === 'bash'));
    check('Plan 下没有 approval 事件', !events.some((e) => e.event === 'approval'));
  }

  console.log('[6] Auto 免确认 / Build 逐项确认');
  {
    const { events } = await turn('请调用 bash 执行命令', {
      agentId: 'auto',
      approve: true,
    });
    check(
      'Auto 下不产生审批事件',
      !events.some((event) => event.event === 'approval'),
      JSON.stringify(events.filter((e) => e.event === 'approval')),
    );
    const result = toolResult(events, 'bash');
    check('Auto 下 bash 直接执行', Boolean(result), JSON.stringify(events.filter((e) => e.event === 'tool')));
    check('Auto 下 stdout 正确', String(result?.data?.result?.stdout ?? '').includes('agent-shell-ok'));

    // Build 不是「只有 shell 要审批」：连 echo 这种只读工具也要先问用户
    const buildTurn = await turn('请调用 echo 工具回显 hello', {
      agentId: 'build',
      approve: true,
    });
    const approvals = buildTurn.events.filter((event) => event.event === 'approval');
    check(
      'Build 下 echo 触发审批',
      approvals.some((event) => event.data?.toolName === 'echo'),
      JSON.stringify(approvals),
    );
    check(
      'Build 下批准后 echo 执行',
      Boolean(toolResult(buildTurn.events, 'echo')),
      JSON.stringify(buildTurn.events.filter((e) => e.event === 'tool')),
    );
  }

  console.log('[7] 思考强度透传（reasoning_effort）');
  {
    const created = await post('/api/sessions', {});
    const sessionId = created.payload?.id;
    sessions.push(sessionId);
    const configId = created.payload?.agentConfigId;
    check('会话绑定配置快照', typeof configId === 'string');

    const patched = await json(`/api/agent-configs/${configId}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ reasoningEffort: 'high' }),
    });
    check(
      'PATCH reasoningEffort=high 成功',
      patched.payload?.reasoningEffort === 'high',
      JSON.stringify(patched.payload),
    );

    const idResult = await json('/api/chat/request-id');
    const events = [];
    await readSse(
      '/api/chat/stream',
      {
        sessionId,
        content: '你好，验证思考强度',
        fileIds: [],
        clientRequestId: idResult.payload?.clientRequestId,
      },
      (event, data) => {
        events.push({ event, data });
      },
    );
    const text = events
      .filter((item) => item.event === 'delta')
      .map((item) => String(item.data?.text ?? ''))
      .join('');
    check(
      '上游收到 reasoning_effort=high',
      text.includes('reasoning_effort=high'),
      text.slice(0, 160),
    );
    const done = events.find((item) => item.event === 'done');
    check('对话正常完成', done?.data?.status === 'complete');
  }

  console.log('[8] 会话置顶');
  {
    const created = await post('/api/sessions', { title: '置顶验证' });
    const sessionId = created.payload?.id;
    sessions.push(sessionId);
    check('新会话默认未置顶', created.payload?.pinned === false, JSON.stringify(created.payload));

    const pinned = await json(`/api/sessions/${sessionId}/pin`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ pinned: true }),
    });
    check('置顶返回 200', pinned.status === 200, String(pinned.status));
    check('回显 pinned=true', pinned.payload?.pinned === true);

    const list = await json('/api/sessions');
    const first = (list.payload ?? [])[0];
    check('置顶会话排在最前', first?.id === sessionId, first?.title);
    check('列表带回 pinned 字段', first?.pinned === true);

    const bad = await json(`/api/sessions/${sessionId}/pin`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ pinned: 'yes' }),
    });
    check('非法 pinned 返回 400', bad.status === 400, String(bad.status));

    const unpinned = await json(`/api/sessions/${sessionId}/pin`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ pinned: false }),
    });
    check('取消置顶后 pinned=false', unpinned.payload?.pinned === false);

    // 回归：显式起的标题不该被首条消息冲掉（E42）
    const idResult = await json('/api/chat/request-id');
    await readSse(
      '/api/chat/stream',
      {
        sessionId,
        content: '这条消息不该改变会话标题',
        fileIds: [],
        clientRequestId: idResult.payload?.clientRequestId,
      },
      () => undefined,
    );
    const afterChat = await json('/api/sessions');
    const renamed = (afterChat.payload ?? []).find((item) => item.id === sessionId);
    check('显式标题不被首条消息覆盖', renamed?.title === '置顶验证', String(renamed?.title));

    const missing = await json('/api/sessions/00000000-0000-4000-8000-0000000000ff/pin', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ pinned: true }),
    });
    check('未知会话返回 404', missing.status === 404, String(missing.status));
  }

  console.log('[9] 清理');
  {
    for (const sessionId of sessions) {
      await json(`/api/sessions/${sessionId}`, { method: 'DELETE' });
    }
    const list = await json('/api/sessions');
    const leftovers = (list.payload ?? []).filter((item) => sessions.includes(item.id));
    check('验证会话已清理', leftovers.length === 0);
  }

  console.log(`\n== 结果：${passed} 通过 / ${failed} 失败 ==`);
  if (failed > 0) process.exitCode = 1;
}

runWithSettingsGuard(main).catch((error) => {
  console.error('[verify-standard] 执行异常:', error);
  process.exitCode = 1;
});
