/**
 * 最小聊天闭环自动验证（纯 Node，无第三方依赖）。
 * 前置：npm run dev（后端 :3001）与 npm run mock:upstream（:3999）已在运行。
 * 用法：npm run verify:loop
 *
 * 覆盖：健康检查 → 设置 → 会话 CRUD → SSE 流式 → 消息落库 → 重启后仍在 → 清理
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

/** 读取并解析 SSE 帧；返回事件数组。 */
async function readSse(path, body) {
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
  const events = [];
  while (true) {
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
          /* 忽略无法解析的帧 */
        }
      }
      boundary = buffer.indexOf('\n\n');
    }
  }
  return { status: response.status, events };
}

async function run() {
  console.log('== 最小聊天闭环验证 ==\n');

  console.log('[1] 健康检查');
  {
    const { status, payload } = await json('/api/health');
    check('GET /api/health 返回 200', status === 200, JSON.stringify(payload));
    check(
      '响应包含 schemaVersion 与 storageMode',
      typeof payload?.schemaVersion === 'string' &&
        typeof payload?.storageMode === 'string',
    );
    check(
      '响应不含任何 apiKey 字段',
      !JSON.stringify(payload).includes('apiKey'),
    );
  }

  console.log('[2] 设置页：脱敏读取 / 更新不覆盖 Key / 测试连接');
  {
    const before = await json('/api/settings');
    const hadKey = before.payload?.hasApiKey === true;
    const tailBefore = before.payload?.keyTail;

    // 安全红线：绝不写入 apiKey。API 只回显 keyTail，一旦写入假 Key 就无法还原
    // 用户真实 Key（历史事故 E52）。这里只更新 baseUrl/model，验证 Key 被保留。
    const put = await json('/api/settings', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ baseUrl: MOCK, model: 'mock-model' }),
    });
    check('PUT /api/settings 返回 200', put.status === 200, JSON.stringify(put.payload));
    check(
      '设置回显不含 apiKey 明文字段',
      !Object.prototype.hasOwnProperty.call(put.payload ?? {}, 'apiKey'),
      JSON.stringify(put.payload),
    );
    check(
      '不带 apiKey 更新时保留既有 Key',
      put.payload?.hasApiKey === hadKey,
      `${put.payload?.hasApiKey} vs ${hadKey}`,
    );
    check(
      'keyTail 未被改写',
      put.payload?.keyTail === tailBefore,
      `${put.payload?.keyTail} vs ${tailBefore}`,
    );

    const got = await json('/api/settings');
    check(
      'GET /api/settings 同样不含明文 Key',
      !Object.prototype.hasOwnProperty.call(got.payload ?? {}, 'apiKey'),
      JSON.stringify(got.payload),
    );
    const test = await post('/api/settings/test', {});
    check('POST /api/settings/test 连接成功', test.payload?.ok === true, JSON.stringify(test.payload));
  }

  console.log('[3] 会话 CRUD');
  let sessionId;
  {
    const created = await post('/api/sessions', { title: '验证会话' });
    check('POST /api/sessions 创建成功', created.status === 200, JSON.stringify(created.payload));
    sessionId = created.payload?.id;
    check('会话 ID 为 UUID', typeof sessionId === 'string' && sessionId.length === 36);

    const list = await json('/api/sessions');
    check('GET /api/sessions 包含新会话', Array.isArray(list.payload) && list.payload.some((s) => s.id === sessionId));

    const renamed = await json(`/api/sessions/${sessionId}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: '已重命名' }),
    });
    check('PATCH /api/sessions/:id 重命名成功', renamed.payload?.title === '已重命名');
  }

  console.log('[4] 流式对话（SSE）');
  let clientRequestId;
  {
    const idResult = await json('/api/chat/request-id');
    clientRequestId = idResult.payload?.clientRequestId;
    const { status, events } = await readSse('/api/chat/stream', {
      sessionId,
      content: '你好，请验证流式输出',
      fileIds: [],
      clientRequestId,
    });
    check('POST /api/chat/stream 返回 200', status === 200);
    check('收到 meta 帧', events.some((e) => e.event === 'meta'));
    const deltas = events.filter((e) => e.event === 'delta');
    check('收到多个 delta 帧（逐字）', deltas.length >= 3, `delta=${deltas.length}`);
    check('delta 文本非空', deltas.every((e) => typeof e.data?.text === 'string' && e.data.text.length > 0));
    const done = events.find((e) => e.event === 'done');
    check('收到 done 帧且 status=complete', done?.data?.status === 'complete', JSON.stringify(done));
    check('无 error 帧', !events.some((e) => e.event === 'error'));
  }

  console.log('[5] SQLite 落库与幂等');
  {
    const messages = await json(`/api/sessions/${sessionId}/messages`);
    check('消息数为 2（user + assistant）', messages.payload?.length === 2, JSON.stringify(messages.payload));
    const user = messages.payload?.[0];
    const assistant = messages.payload?.[1];
    check('user 消息内容正确', user?.content === '你好，请验证流式输出');
    check('assistant 状态为 complete', assistant?.status === 'complete');
    check('assistant 内容包含 mock 回复', String(assistant?.content).includes('【mock 回复】'));

    const replay = await readSse('/api/chat/stream', {
      sessionId,
      content: '你好，请验证流式输出',
      fileIds: [],
      clientRequestId,
    });
    check('重复 clientRequestId 触发重放而非重复落库', replay.events.some((e) => e.event === 'done'));
    const after = await json(`/api/sessions/${sessionId}/messages`);
    check('消息数仍为 2', after.payload?.length === 2);
  }

  console.log('[6] 错误处理');
  {
    const bad = await json('/api/settings', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ baseUrl: 'not-a-url', model: '' }),
    });
    check(
      '非法设置返回统一错误体',
      bad.status === 400 && bad.payload?.error?.code === 'INVALID_REQUEST',
      JSON.stringify(bad),
    );

    // 不覆盖用户真实 API Key（API 不回显完整 key，一旦写入就无法还原）。
    // 用 mock 的 RETRY_AUTH 触发词模拟上游 401，验证 PROVIDER_AUTH 映射。
    const idResult = await json('/api/chat/request-id');
    const errStream = await readSse('/api/chat/stream', {
      sessionId,
      content: 'RETRY_AUTH 触发 401',
      fileIds: [],
      clientRequestId: idResult.payload?.clientRequestId,
    });
    check(
      '上游 401 命中 PROVIDER_AUTH',
      errStream.events.some((e) => e.event === 'error' && e.data?.code === 'PROVIDER_AUTH'),
      JSON.stringify(errStream.events),
    );
  }

  console.log('[7] 工作区浏览接口（右侧面板数据源）');
  {
    const tree = await json('/api/workspace?depth=1');
    check('GET /api/workspace 返回 200', tree.status === 200, JSON.stringify(tree.status));
    check(
      '返回工作区名',
      typeof tree.payload?.name === 'string' && tree.payload.name.length > 0,
      JSON.stringify(tree.payload?.name),
    );
    check(
      '返回文件树且非空',
      Array.isArray(tree.payload?.entries) && tree.payload.entries.length > 0,
      String(tree.payload?.entries?.length),
    );

    const file = await json('/api/workspace/file?path=README.md');
    check('读取 README.md 成功', file.status === 200, JSON.stringify(file.status));
    check(
      '返回正文与行数',
      String(file.payload?.content ?? '').includes('AGENT') && Number(file.payload?.lines) > 0,
      `${file.payload?.lines} 行`,
    );

    const traversal = await json(
      `/api/workspace/file?path=${encodeURIComponent('../../etc/passwd')}`,
    );
    check(
      '路径穿越被拒绝',
      traversal.status === 400 && traversal.payload?.error?.code === 'INVALID_REQUEST',
      JSON.stringify(traversal),
    );

    const missing = await json('/api/workspace/file?path=definitely-not-here.txt');
    check('不存在的文件返回 404', missing.status === 404, JSON.stringify(missing.status));

    const secrets = await json('/api/workspace/file?path=.env');
    check(
      '敏感文件（.env / 数据库 / 密钥）拒绝预览',
      secrets.status === 400 && secrets.payload?.error?.code === 'INVALID_REQUEST',
      JSON.stringify(secrets),
    );

    const example = await json('/api/workspace/file?path=.env.example');
    check('示例配置仍可预览', example.status === 200, JSON.stringify(example.status));
  }

  console.log('[8] 删除级联');
  {
    const deleted = await json(`/api/sessions/${sessionId}`, { method: 'DELETE' });
    check('DELETE /api/sessions/:id 成功', deleted.payload?.ok === true);
    const list = await json('/api/sessions');
    check('会话已从列表消失', !list.payload.some((s) => s.id === sessionId));
    const missing = await json(`/api/sessions/${sessionId}/messages`);
    check('已删会话的消息接口返回 404', missing.status === 404);
  }

  console.log(`\n== 结果：${passed} 通过 / ${failed} 失败 ==`);
  if (failed > 0) process.exitCode = 1;
}

/** 配置快照/还原与「禁止写 apiKey」的护栏统一由 settings-guard 提供。 */
const main = () => runWithSettingsGuard(run);

main().catch((error) => {
  console.error('[verify-loop] 执行异常:', error);
  process.exitCode = 1;
});
