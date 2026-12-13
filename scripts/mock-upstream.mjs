/**
 * 零依赖的本地 mock 上游，用于在没有真实 API Key 的情况下验证完整 Agent 闭环。
 * 启动：npm run mock:upstream
 *
 * 同时模拟三家原生协议：
 *   OpenAI 兼容   POST /v1/chat/completions   SSE `data:` + [DONE]
 *   Anthropic     POST /v1/messages          多 event: 类型 SSE
 *   Ollama        POST /api/chat             NDJSON（逐行 JSON，非 SSE）
 *   GET /v1/models、GET /api/tags、GET /health
 *
 * 工具链路：首轮用户消息含「echo / 工具 / 调用 / 回显」时返回工具调用；
 * 检测到上下文里已有工具结果时，返回「结果已回填」的最终回复，从而跑通
 * 请求 → 工具调用 → 服务端执行 echo → 结果回填 → 模型继续生成 的完整往返。
 */
import { createServer } from 'node:http';

const PORT = Number(process.env.MOCK_PORT ?? 3999);
const HOST = process.env.MOCK_HOST ?? '127.0.0.1';

/**
 * 能力版本号。改动 mock 的协议/故障注入行为时必须 +1，
 * 否则 verify 脚本无法区分「磁盘代码已更新」与「端口上是旧进程」。
 */
const MOCK_VERSION = 2;
const MOCK_FEATURES = ['retry-faults', 'reasoning', 'prompt-inject', 'tools', 'usage'];
const STARTED_AT = new Date().toISOString();

/** 重试故障注入：按 prompt 计数，RETRY_ONCE 首次失败、之后成功。 */
const retryOnceSeen = new Map();

const TOOLS_TRIGGER =
  /echo|工具|调用|回显|tool|read_file|write_file|edit_file|glob_files|grep_files|list_dir|todo_write|bash|任务清单|执行命令|读取文件|写入文件|搜索代码/i;
const MODELS = ['mock-model', 'mock-model-pro', 'qwen2.5:7b'];

function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 2_000_000) reject(new Error('body too large'));
    });
    req.on('end', () => {
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch (error) {
        reject(error);
      }
    });
    req.on('error', reject);
  });
}

function json(res, status, payload) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(payload));
}

function lastUserText(messages) {
  const last = [...(messages ?? [])]
    .reverse()
    .find((message) => message.role === 'user');
  const content = last?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .filter((block) => block && block.type === 'text')
      .map((block) => block.text ?? '')
      .join('');
  }
  return '';
}

function hasToolResult(messages) {
  return (messages ?? []).some((message) => {
    if (message.role === 'tool') return true;
    if (Array.isArray(message.content)) {
      return message.content.some(
        (block) => block && (block.type === 'tool_result' || block.type === 'tool_use'),
      );
    }
    return Array.isArray(message.tool_calls) && message.tool_calls.length > 0;
  });
}

function toolResultSnippet(messages) {
  for (const message of [...(messages ?? [])].reverse()) {
    if (message.role === 'tool' && typeof message.content === 'string') {
      return message.content.slice(0, 140);
    }
    if (Array.isArray(message.content)) {
      const block = message.content.find((item) => item?.type === 'tool_result');
      if (block) return String(block.content ?? '').slice(0, 140);
    }
  }
  return '';
}

function finalText(body) {
  const prompt = lastUserText(body.messages);

  // 触发一段富文本，用于验证 Markdown 渲染（不影响其他断言）
  if (/markdown|美化测试/i.test(String(prompt))) {
    return [
      '## 工作区结构',
      '',
      '**根目录**下有 3 个主要目录，各自职责清晰：',
      '',
      '- `apps/` — 前端与服务端',
      '- `packages/` — 跨端共享类型',
      '- `scripts/` — 构建与验证',
      '',
      '| 目录 | 用途 |',
      '| --- | --- |',
      '| apps/server | Fastify + Agent 编排 |',
      '| apps/desktop | Electron + React 18 |',
      '',
      '```ts',
      'export const effort = "high";',
      '```',
      '',
      '> 提示：这是一段用于验证渲染的示例输出。',
    ].join('\n');
  }

  if (hasToolResult(body.messages)) {
    return `【工具结果已回填】我收到了工具返回：${toolResultSnippet(body.messages)}。基于这个结果，本轮回复结束，证明完整往返已跑通。`;
  }
  const systemTexts = [
    typeof body.system === 'string' ? body.system : '',
    ...(body.messages ?? [])
      .filter((message) => message.role === 'system')
      .map((message) =>
        typeof message.content === 'string' ? message.content : '',
      ),
  ];
  const fileHint = /文件内容|引用的文件|据此回答/.test(systemTexts.join('\n'));
  // 回显本轮注入提示词是否进入系统提示词（供 verify 断言注入落点）
  const injectedHint = /<user_injected_prompt>/.test(systemTexts.join('\n'))
    ? '（已收到本轮注入提示词）'
    : '';
  // 回显 reasoning_effort，便于端到端验证「思考强度」确实透传到了上游
  const effortHint =
    typeof body.reasoning_effort === 'string'
      ? `（reasoning_effort=${body.reasoning_effort}）`
      : '';
  return `【mock 回复】已收到你的消息：「${String(prompt).slice(0, 60)}」${fileHint ? '（系统提示词里带有引用文件内容）' : ''}${injectedHint}${effortHint}。这是一段逐字流式返回的示例内容，用于验证代理、SSE/NDJSON 与 SQLite 落库。`;
}

/** 把文本切成 2 字符一组，模拟逐字输出。 */
function chunks(text) {
  const chars = [...text];
  const pieces = [];
  for (let index = 0; index < chars.length; index += 2) {
    pieces.push(chars.slice(index, index + 2).join(''));
  }
  return pieces.length > 0 ? pieces : [''];
}

function streamPieces(res, pieces, write) {
  let index = 0;
  const timer = setInterval(() => {
    if (res.writableEnded || res.destroyed) {
      clearInterval(timer);
      return;
    }
    if (index >= pieces.length) {
      write.finish();
      clearInterval(timer);
      res.end();
      return;
    }
    write.piece(pieces[index]);
    index += 1;
  }, 22);
}

// ─────────────────── OpenAI 兼容 ───────────────────
function openAiSse(res, body) {
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache',
  });
  const frame = (obj) =>
    res.write(`data: ${JSON.stringify(obj)}\n\n`);

  const picked = shouldUseTools(body) ? pickTool(body) : null;
  if (picked) {
    const payload = JSON.stringify(picked.args);
    const cut = Math.max(1, Math.floor(payload.length / 2));
    frame({ choices: [{ delta: { content: `我来调用 ${picked.name} 工具。\n` } }] });
    frame({
      choices: [{
        delta: {
          tool_calls: [{
            index: 0,
            id: `call_mock_${picked.name}`,
            type: 'function',
            function: { name: picked.name, arguments: payload.slice(0, cut) },
          }],
        },
      }],
    });
    frame({
      choices: [{
        delta: {
          tool_calls: [{ index: 0, function: { arguments: payload.slice(cut) } }],
        },
      }],
    });
    frame({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] });
    res.write('data: [DONE]\n\n');
    res.end();
    return;
  }

  // 推理帧触发词：模拟 DeepSeek reasoning_content 流式输出
  if (/REASONING_TEST/i.test(String(lastUserText(body.messages)))) {
    for (const piece of ['让我先分析', '这个问题的约束', '再给出结论。']) {
      frame({ choices: [{ delta: { reasoning_content: piece } }] });
    }
  }

  streamPieces(res, chunks(finalText(body)), {
    piece: (text) => frame({ choices: [{ delta: { content: text } }] }),
    finish: () => {
      frame({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 12, completion_tokens: 40 } });
      res.write('data: [DONE]\n\n');
    },
  });
}

function openAiNonStream(res, body) {
  json(res, 200, {
    id: 'chatcmpl-mock',
    object: 'chat.completion',
    model: body.model ?? 'mock-model',
    choices: [{ index: 0, message: { role: 'assistant', content: 'pong' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  });
}

// ─────────────────── Anthropic Messages ───────────────────
function anthropicSse(res, body) {
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache',
  });
  const event = (name, obj) =>
    res.write(`event: ${name}\ndata: ${JSON.stringify(obj)}\n\n`);

  event('message_start', {
    type: 'message_start',
    message: { id: 'msg_mock', usage: { input_tokens: 12 } },
  });

  const picked = shouldUseTools(body) ? pickTool(body) : null;
  if (picked) {
    const payload = JSON.stringify(picked.args);
    const cut = Math.max(1, Math.floor(payload.length / 2));
    event('content_block_start', {
      type: 'content_block_start', index: 0,
      content_block: { type: 'text', text: '' },
    });
    event('content_block_delta', {
      type: 'content_block_delta', index: 0,
      delta: { type: 'text_delta', text: `我来调用 ${picked.name} 工具。\n` },
    });
    event('content_block_stop', { type: 'content_block_stop', index: 0 });
    event('content_block_start', {
      type: 'content_block_start', index: 1,
      content_block: {
        type: 'tool_use', id: `toolu_mock_${picked.name}`, name: picked.name, input: {},
      },
    });
    event('content_block_delta', {
      type: 'content_block_delta', index: 1,
      delta: { type: 'input_json_delta', partial_json: payload.slice(0, cut) },
    });
    event('content_block_delta', {
      type: 'content_block_delta', index: 1,
      delta: { type: 'input_json_delta', partial_json: payload.slice(cut) },
    });
    event('content_block_stop', { type: 'content_block_stop', index: 1 });
    event('message_delta', {
      type: 'message_delta', delta: { stop_reason: 'tool_use' },
      usage: { output_tokens: 20 },
    });
    event('message_stop', { type: 'message_stop' });
    res.end();
    return;
  }

  if (/REASONING_TEST/i.test(String(lastUserText(body.messages)))) {
    event('content_block_start', {
      type: 'content_block_start', index: 9,
      content_block: { type: 'thinking', thinking: '' },
    });
    for (const piece of ['让我先分析', '这个问题的约束', '再给出结论。']) {
      event('content_block_delta', {
        type: 'content_block_delta', index: 9,
        delta: { type: 'thinking_delta', thinking: piece },
      });
    }
    event('content_block_stop', { type: 'content_block_stop', index: 9 });
  }

  event('content_block_start', {
    type: 'content_block_start', index: 0,
    content_block: { type: 'text', text: '' },
  });
  streamPieces(res, chunks(finalText(body)), {
    piece: (text) =>
      event('content_block_delta', {
        type: 'content_block_delta', index: 0,
        delta: { type: 'text_delta', text },
      }),
    finish: () => {
      event('content_block_stop', { type: 'content_block_stop', index: 0 });
      event('message_delta', {
        type: 'message_delta', delta: { stop_reason: 'end_turn' },
        usage: { output_tokens: 40 },
      });
      event('message_stop', { type: 'message_stop' });
    },
  });
}

function anthropicNonStream(res) {
  json(res, 200, {
    id: 'msg_mock', type: 'message', role: 'assistant',
    content: [{ type: 'text', text: 'pong' }],
    stop_reason: 'end_turn',
    usage: { input_tokens: 1, output_tokens: 1 },
  });
}

// ─────────────────── Ollama 原生 NDJSON ───────────────────
function ollamaNdjson(res, body) {
  res.writeHead(200, {
    'content-type': 'application/x-ndjson; charset=utf-8',
    'cache-control': 'no-cache',
  });
  const line = (obj) => res.write(`${JSON.stringify(obj)}\n`);

  const picked = shouldUseTools(body) ? pickTool(body) : null;
  if (picked) {
    line({
      message: { role: 'assistant', content: `我来调用 ${picked.name} 工具。\n` },
      done: false,
    });
    line({
      message: {
        role: 'assistant',
        content: '',
        tool_calls: [{
          function: { name: picked.name, arguments: picked.args },
        }],
      },
      done: false,
    });
    line({ done: true, prompt_eval_count: 12, eval_count: 20 });
    res.end();
    return;
  }

  if (/REASONING_TEST/i.test(String(lastUserText(body.messages)))) {
    for (const piece of ['让我先分析', '这个问题的约束', '再给出结论。']) {
      line({ message: { role: 'assistant', content: '', thinking: piece }, done: false });
    }
  }
  streamPieces(res, chunks(finalText(body)), {
    piece: (text) => line({ message: { role: 'assistant', content: text }, done: false }),
    finish: () => line({ done: true, prompt_eval_count: 12, eval_count: 40 }),
  });
}

function ollamaNonStream(res, body) {
  json(res, 200, {
    model: body.model ?? 'mock-model',
    message: { role: 'assistant', content: 'pong' },
    done: true,
    prompt_eval_count: 1,
    eval_count: 1,
  });
}

/**
 * 按用户消息挑一个「本次请求里真的下发了的」工具，模拟真实模型的工具选择。
 * 全部不匹配时回落到 echo；echo 也没下发则返回 null（关闭开关后不产生 tool 事件）。
 */
function pickTool(body) {
  const text = lastUserText(body.messages) ?? '';
  const names = (body.tools ?? []).map((tool) => tool?.function?.name ?? tool?.name);
  const has = (name) => names.includes(name);

  if (/write_file|写入文件|新建文件/.test(text) && has('write_file')) {
    return {
      name: 'write_file',
      args: { path: 'mock-write-demo.txt', content: 'written by mock agent\nsecond line\n' },
    };
  }
  if (/edit_file|编辑文件|替换/.test(text) && has('edit_file')) {
    return {
      name: 'edit_file',
      args: {
        path: 'mock-write-demo.txt',
        old_string: 'mock agent',
        new_string: 'mock coding agent',
      },
    };
  }
  if (/todo_write|任务清单|待办/.test(text) && has('todo_write')) {
    return {
      name: 'todo_write',
      args: {
        items: [
          { content: '读取项目说明', status: 'completed' },
          { content: '执行验证命令', status: 'in_progress' },
          { content: '清理临时文件', status: 'pending' },
        ],
      },
    };
  }
  if (/BASH_DEMO/.test(text) && has('bash')) {
    return {
      name: 'bash',
      args: { command: 'echo 你好，终端 && dir /b package.json && echo done' },
    };
  }
  if (/bash|执行命令|运行命令/.test(text) && has('bash')) {
    return { name: 'bash', args: { command: 'echo agent-shell-ok' } };
  }
  if (/越界|traversal|逃逸/.test(text) && has('read_file')) {
    return { name: 'read_file', args: { path: '../../package.json' } };
  }
  if (/read_file|读取文件|查看文件|打开文件/.test(text) && has('read_file')) {
    return { name: 'read_file', args: { path: 'README.md', limit: 6 } };
  }
  if (/glob_files|列出文件|文件列表/.test(text) && has('glob_files')) {
    return { name: 'glob_files', args: { pattern: '**/*.md' } };
  }
  if (/grep_files|搜索代码|查找内容/.test(text) && has('grep_files')) {
    return {
      name: 'grep_files',
      args: { pattern: 'Fastify', path: 'apps/server/src', head_limit: 3 },
    };
  }
  if (has('echo')) return { name: 'echo', args: { text: 'hello' } };
  return null;
}

function shouldUseTools(body) {
  // 真实模型只会在请求里带 tools 定义时才发起工具调用；
  // 配置面板关闭工具开关后服务端不下发 tools，这里也必须跟着不返回，
  // 否则「关闭 echo 后无 tool 事件」的断言会失真。
  const hasToolDefinitions =
    Array.isArray(body.tools) && body.tools.length > 0;
  return (
    hasToolDefinitions &&
    TOOLS_TRIGGER.test(lastUserText(body.messages)) &&
    !hasToolResult(body.messages)
  );
}

// ─────────────────── HTTP 路由 ───────────────────
const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', `http://${req.headers.host ?? HOST}`);

  if (req.method === 'GET' && url.pathname === '/health') {
    json(res, 200, {
      status: 'ok',
      service: 'mock-upstream',
      version: MOCK_VERSION,
      features: MOCK_FEATURES,
      protocols: ['openai-compatible', 'anthropic', 'ollama'],
    });
    return;
  }
  // 能力自述：verify 脚本据此判断端口上的进程是否支持所需的故障注入，
  // 避免「代码已改但进程是旧版本」导致的成片假失败。
  if (req.method === 'GET' && url.pathname === '/__meta') {
    json(res, 200, {
      service: 'mock-upstream',
      version: MOCK_VERSION,
      features: MOCK_FEATURES,
      pid: process.pid,
      startedAt: STARTED_AT,
    });
    return;
  }
  if (req.method === 'GET' && url.pathname === '/v1/models') {
    json(res, 200, { object: 'list', data: MODELS.map((id) => ({ id, object: 'model' })) });
    return;
  }
  if (req.method === 'GET' && url.pathname === '/api/tags') {
    json(res, 200, { models: MODELS.map((name) => ({ name, size: 1 })) });
    return;
  }

  // 模拟错误 Key
  const auth = req.headers.authorization ?? '';
  const apiKey = req.headers['x-api-key'] ?? '';
  if (auth.startsWith('Bearer invalid') || String(apiKey).startsWith('invalid')) {
    json(res, 401, { error: { message: 'invalid api key', type: 'authentication_error' } });
    return;
  }

  if (req.method !== 'POST') {
    json(res, 404, { error: { message: 'not found' } });
    return;
  }

  let body;
  try {
    body = await readBody(req);
  } catch {
    json(res, 400, { error: { message: 'invalid json' } });
    return;
  }

  // ── 重试故障注入（供 verify-retry.mjs 验证后端重试契约）──
  const faultPrompt = String(lastUserText(body.messages) ?? '');
  if (/RETRY_AUTH/i.test(faultPrompt)) {
    json(res, 401, { error: { message: 'injected auth failure', type: 'authentication_error' } });
    return;
  }
  if (/RETRY_ALWAYS/i.test(faultPrompt)) {
    json(res, 500, { error: { message: 'injected persistent upstream failure', type: 'server_error' } });
    return;
  }
  if (/RETRY_ONCE/i.test(faultPrompt)) {
    const key = faultPrompt.replace(/RETRY_ONCE/gi, '').trim();
    const seen = retryOnceSeen.get(key) ?? 0;
    retryOnceSeen.set(key, seen + 1);
    if (seen === 0) {
      json(res, 500, { error: { message: 'injected transient upstream failure', type: 'server_error' } });
      return;
    }
  }

  if (url.pathname === '/v1/chat/completions') {
    // 模拟「不认识 reasoning_effort」的端点，用于验证 adapter 的自动降级
    if (body.reasoning_effort && /no-effort/i.test(String(body.model))) {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          error: { message: 'Unsupported parameter: reasoning_effort' },
        }),
      );
      return;
    }
    // SLOW_DEMO：人为延迟 4 秒，用于验证「排队发送 / 插话」这类需要流式窗口的行为
    if (/SLOW_DEMO/i.test(String(lastUserText(body.messages) ?? ''))) {
      await new Promise((resolve) => setTimeout(resolve, 4000));
    }
    if (body.stream === true) openAiSse(res, body);
    else openAiNonStream(res, body);
    return;
  }
  if (url.pathname === '/v1/messages') {
    if (body.stream === true) anthropicSse(res, body);
    else anthropicNonStream(res);
    return;
  }
  if (url.pathname === '/api/chat') {
    if (body.stream === true || body.stream === undefined) ollamaNdjson(res, body);
    else ollamaNonStream(res, body);
    return;
  }

  json(res, 404, { error: { message: 'not found' } });
});

server.listen(PORT, HOST, () => {
  console.log(`[mock-upstream] ready at http://${HOST}:${PORT}`);
  console.log('  OpenAI  兼容 : http://127.0.0.1:' + PORT + '/v1');
  console.log('  Anthropic    : http://127.0.0.1:' + PORT);
  console.log('  Ollama 原生  : http://127.0.0.1:' + PORT);
  console.log('  触发工具调用：消息里包含 echo / 工具 / 调用 / 回显');
});
