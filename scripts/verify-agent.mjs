/**
 * Agent 能力层端到端验证（纯 Node，零第三方依赖）。
 * 前置：npm run dev（后端）与 npm run mock:upstream 已运行。
 * 用法：npm run verify:agent
 *
 * 覆盖：三家原生协议 / 完整配置面板 / 文件上传引用 / echo 工具多轮往返 /
 *       轮数上限 / 幂等 / 错误码 / 级联删除
 */
import { runWithSettingsGuard } from './lib/settings-guard.mjs';

const BASE = process.env.API_BASE ?? 'http://127.0.0.1:3001';
const MOCK = process.env.MOCK_BASE ?? 'http://127.0.0.1:3999';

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

function put(path, body) {
  return json(path, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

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
          /* 忽略心跳与畸形帧 */
        }
      }
      boundary = buffer.indexOf('\n\n');
    }
  }
  return { status: response.status, events };
}

async function newSession(title) {
  const result = await post('/api/sessions', { title });
  if (result.status !== 200) throw new Error(`建会话失败: ${JSON.stringify(result.payload)}`);
  return result.payload;
}

async function requestId() {
  return (await json('/api/chat/request-id')).payload.clientRequestId;
}

async function chat(sessionId, content, extra = {}) {
  return readSse('/api/chat/stream', {
    sessionId,
    content,
    fileIds: [],
    clientRequestId: await requestId(),
    ...extra,
  });
}

const KINDS = [
  { kind: 'openai-compatible', baseUrl: `${MOCK}/v1`, label: 'OpenAI 兼容 SSE' },
  { kind: 'anthropic', baseUrl: MOCK, label: 'Anthropic Messages SSE' },
  { kind: 'ollama', baseUrl: MOCK, label: 'Ollama 原生 NDJSON' },
];

async function configure(kind, baseUrl) {
  const result = await put('/api/settings', {
    baseUrl,
    kind,
    model: 'mock-model',
  });
  check(`[${kind}] 设置保存成功`, result.status === 200, JSON.stringify(result.payload));
  check(
    `[${kind}] 回显不含 apiKey 明文字段`,
    !Object.prototype.hasOwnProperty.call(result.payload ?? {}, 'apiKey'),
    JSON.stringify(result.payload),
  );
}

async function main() {
  console.log('== Agent 能力层端到端验证 ==\n');
  // 记录进入时的 Key 指纹：全程禁止写 apiKey，结束时指纹必须原样（事故 E52）。
  const initialSettings = (await json('/api/settings')).payload ?? {};

  console.log('[1] 健康检查与工具注册表');
  {
    const health = await json('/api/health');
    check('GET /api/health 返回 200', health.status === 200);
    check('响应不含 apiKey', !JSON.stringify(health.payload).includes('apiKey'));
    const tools = await json('/api/tools');
    check('GET /api/tools 返回已注册 echo', Array.isArray(tools.payload?.tools) && tools.payload.tools.includes('echo'));
    const kinds = await json('/api/settings/kinds');
    check('GET /api/settings/kinds 返回三家', kinds.payload?.kinds?.length === 3);
  }

  console.log('[2] 三家协议：保存 / 测试连接 / 模型列表');
  for (const item of KINDS) {
    await configure(item.kind, item.baseUrl);
    const test = await post('/api/settings/test', {});
    check(`[${item.kind}] 测试连接成功`, test.payload?.ok === true, JSON.stringify(test.payload));
    const models = await json('/api/settings/models');
    check(
      `[${item.kind}] 模型列表非空`,
      Array.isArray(models.payload?.models) && models.payload.models.length > 0,
      JSON.stringify(models.payload),
    );
  }

  console.log('[3] 三家协议：逐字流式输出');
  for (const item of KINDS) {
    await configure(item.kind, item.baseUrl);
    const session = await newSession(`${item.label} · 流式`);
    const stream = await chat(session.id, '普通消息，请逐字输出');
    const deltas = stream.events.filter((event) => event.event === 'delta');
    check(`[${item.kind}] 收到多个 delta 帧`, deltas.length >= 3, `delta=${deltas.length}`);
    const done = stream.events.find((event) => event.event === 'done');
    check(`[${item.kind}] done.status=complete`, done?.data?.status === 'complete', JSON.stringify(done));
    check(`[${item.kind}] 无 error 帧`, !stream.events.some((event) => event.event === 'error'));
    const messages = await json(`/api/sessions/${session.id}/messages`);
    check(
      `[${item.kind}] assistant 内容落库`,
      String(messages.payload?.[1]?.content).includes('【mock 回复】'),
    );
    await json(`/api/sessions/${session.id}`, { method: 'DELETE' });
  }

  console.log('[4] 三家协议：echo 工具完整往返');
  for (const item of KINDS) {
    await configure(item.kind, item.baseUrl);
    const session = await newSession(`${item.label} · 工具`);
    const stream = await chat(session.id, '请调用 echo 工具回显 hello');
    const toolEvents = stream.events.filter((event) => event.event === 'tool');
    check(
      `[${item.kind}] 收到 tool start 事件`,
      toolEvents.some((event) => event.data?.phase === 'start'),
      JSON.stringify(toolEvents),
    );
    check(
      `[${item.kind}] 收到 tool result 且 status 成功`,
      toolEvents.some(
        (event) =>
          event.data?.phase === 'result' &&
          event.data?.result?.echoed === 'hello',
      ),
      JSON.stringify(toolEvents),
    );
    const finalText = stream.events
      .filter((event) => event.event === 'delta')
      .map((event) => event.data?.text ?? '')
      .join('');
    check(
      `[${item.kind}] 工具结果回填后模型继续生成`,
      finalText.includes('【工具结果已回填】') && finalText.includes('echoed'),
      finalText.slice(0, 200),
    );
    const calls = await json(`/api/sessions/${session.id}/tool-calls`);
    check(
      `[${item.kind}] tool_calls 表有 success 记录`,
      calls.payload?.length === 1 && calls.payload[0].status === 'success',
      JSON.stringify(calls.payload),
    );
    check(
      `[${item.kind}] 工具记录含 round 与 durationMs`,
      calls.payload?.[0]?.round >= 1 && typeof calls.payload[0].durationMs === 'number',
    );
    await json(`/api/sessions/${session.id}`, { method: 'DELETE' });
  }

  console.log('[5] Agent 配置面板：参数生效与快照隔离');
  {
    await configure('openai-compatible', `${MOCK}/v1`);
    const session = await newSession('配置验证');
    const configId = session.agentConfigId;
    check('会话绑定独立配置快照', typeof configId === 'string' && configId.length === 36);
    const updated = await put(`/api/agent-configs/${configId}`, {
      systemPrompt: '你是一个严格的助手，回答必须简洁。',
      temperature: 0.15,
      maxRounds: 5,
      enabledTools: ['echo'],
      model: 'mock-model-pro',
    });
    check('PUT 配置返回 200', updated.status === 200, JSON.stringify(updated.payload));
    check('temperature 已生效', updated.payload?.temperature === 0.15);
    check('maxRounds 已生效', updated.payload?.maxRounds === 5);
    check('model 覆盖已生效', updated.payload?.model === 'mock-model-pro');

    const other = await newSession('另一个会话');
    const otherConfig = await json(`/api/agent-configs/${other.agentConfigId}`);
    check(
      '另一个会话不受本次修改影响（快照隔离）',
      otherConfig.payload?.systemPrompt === '' && otherConfig.payload?.temperature === 0.7,
      JSON.stringify(otherConfig.payload),
    );

    // 关闭工具后不再产生工具调用
    await put(`/api/agent-configs/${configId}`, { enabledTools: [] });
    const off = await chat(session.id, '请调用 echo 工具回显 hello');
    check(
      '关闭 echo 开关后无 tool 事件',
      !off.events.some((event) => event.event === 'tool'),
      JSON.stringify(off.events.filter((event) => event.event === 'tool')),
    );

    // maxRounds = 1 且触发工具 → 命中轮数上限
    await put(`/api/agent-configs/${configId}`, {
      enabledTools: ['echo'],
      maxRounds: 1,
    });
    const limited = await chat(session.id, '请调用 echo 工具回显 hello');
    check(
      'maxRounds=1 命中 MAX_ROUNDS_EXCEEDED',
      limited.events.some(
        (event) =>
          event.event === 'error' && event.data?.code === 'MAX_ROUNDS_EXCEEDED',
      ),
      JSON.stringify(limited.events.filter((event) => event.event === 'error')),
    );
    check(
      '轮数上限时 done.finishReason=tool_limit',
      limited.events.find((event) => event.event === 'done')?.data?.finishReason === 'tool_limit',
    );

    await json(`/api/sessions/${session.id}`, { method: 'DELETE' });
    await json(`/api/sessions/${other.id}`, { method: 'DELETE' });
  }

  console.log('[6] 文件上传 / 引用 / 校验');
  {
    await configure('openai-compatible', `${MOCK}/v1`);
    const session = await newSession('文件验证');
    const fileResult = await post('/api/files', {
      name: 'note.md',
      mimeType: 'text/markdown',
      dataBase64: Buffer.from('# 标记词 MAGIC_TOKEN_42\n这是被引用的文件。', 'utf8').toString('base64'),
      sessionId: session.id,
    });
    check('POST /api/files 上传成功', fileResult.status === 200, JSON.stringify(fileResult.payload));
    check('文件 DTO 不含存储路径', !JSON.stringify(fileResult.payload).includes('storagePath'));
    const fileId = fileResult.payload?.id;
    const content = await json(`/api/files/${fileId}/content`);
    check('GET /api/files/:id/content 返回提取文本', String(content.payload?.text).includes('MAGIC_TOKEN_42'));

    const stream = await chat(session.id, '请根据引用文件回答', { fileIds: [fileId] });
    const text = stream.events
      .filter((event) => event.event === 'delta')
      .map((event) => event.data?.text ?? '')
      .join('');
    check('文件片段已注入系统提示词', text.includes('系统提示词里带有引用文件内容'), text.slice(0, 200));
    const messages = await json(`/api/sessions/${session.id}/messages`);
    check('user 消息记录 fileIds', messages.payload?.[0]?.fileIds?.[0] === fileId);

    // 超大文件
    const tooLarge = await post('/api/files', {
      name: 'big.txt',
      mimeType: 'text/plain',
      dataBase64: Buffer.alloc(11 * 1024 * 1024, 65).toString('base64'),
      sessionId: session.id,
    });
    check('超过 10MB 命中 FILE_TOO_LARGE', tooLarge.status === 413 && tooLarge.payload?.error?.code === 'FILE_TOO_LARGE');

    // 非法类型
    const denied = await post('/api/files', {
      name: 'malware.exe',
      mimeType: 'application/x-msdownload',
      dataBase64: Buffer.from('MZ').toString('base64'),
      sessionId: session.id,
    });
    check('可执行文件命中 FILE_TYPE_DENIED', denied.status === 415 && denied.payload?.error?.code === 'FILE_TYPE_DENIED');

    // 路径穿越
    const traversal = await post('/api/files', {
      name: '../../etc/passwd.txt',
      mimeType: 'text/plain',
      dataBase64: Buffer.from('safe').toString('base64'),
      sessionId: session.id,
    });
    check('路径穿越文件名被剥离', traversal.payload?.name === 'passwd.txt', JSON.stringify(traversal.payload));

    // 删除级联
    await json(`/api/sessions/${session.id}`, { method: 'DELETE' });
    const after = await json(`/api/files/${fileId}`);
    check('删除会话后文件记录一并消失', after.status === 404);
  }

  console.log('[7] 错误码、幂等与脱敏');
  {
    // 不写假 Key：用 mock 的 RETRY_AUTH 触发词让上游返回 401，
    // 验证的仍是「上游 401 → PROVIDER_AUTH」这条映射。
    const session = await newSession('错误验证');
    const err = await chat(session.id, 'RETRY_AUTH 触发 401');
    check(
      '上游 401 命中 PROVIDER_AUTH',
      err.events.some((event) => event.event === 'error' && event.data?.code === 'PROVIDER_AUTH'),
      JSON.stringify(err.events.filter((event) => event.event === 'error')),
    );

    // 幂等测试单独开一个会话，避免把上面 401 那轮的消息算进来
    const idempotentSession = await newSession('幂等验证');
    const id = await requestId();
    const first = await readSse('/api/chat/stream', {
      sessionId: idempotentSession.id, content: '幂等', fileIds: [], clientRequestId: id,
    });
    check('首次请求成功', first.events.some((event) => event.event === 'done'));
    const replay = await readSse('/api/chat/stream', {
      sessionId: idempotentSession.id, content: '幂等', fileIds: [], clientRequestId: id,
    });
    check('重复 clientRequestId 触发重放', replay.events.some((event) => event.event === 'done'));
    const messages = await json(`/api/sessions/${idempotentSession.id}/messages`);
    check('幂等后消息数仍为 2', messages.payload?.length === 2, JSON.stringify(messages.payload));

    const settings = await json('/api/settings');
    check(
      'GET /api/settings 不回显 apiKey 明文字段',
      !Object.prototype.hasOwnProperty.call(settings.payload ?? {}, 'apiKey'),
      JSON.stringify(settings.payload),
    );
    check(
      '全程未改写用户 Key（keyTail 不变）',
      settings.payload?.keyTail === initialSettings.keyTail &&
        settings.payload?.hasApiKey === initialSettings.hasApiKey,
      `${settings.payload?.keyTail} / ${settings.payload?.hasApiKey} vs ${initialSettings.keyTail} / ${initialSettings.hasApiKey}`,
    );

    await json(`/api/sessions/${session.id}`, { method: 'DELETE' });
    await json(`/api/sessions/${idempotentSession.id}`, { method: 'DELETE' });
  }

  console.log(`\n== 结果：${passed} 通过 / ${failed} 失败 ==`);
  if (failed > 0) process.exitCode = 1;
}

runWithSettingsGuard(main).catch((error) => {
  console.error('[verify-agent] 执行异常:', error);
  process.exitCode = 1;
});
