/**
 * 三家协议的流式实现（主进程内），支持文本 / 推理 / 用量 / 工具调用。
 *
 * 统一入口 streamChat(config, input, emit) 返回 { toolCalls, text, reasoning, usage }：
 *  - input.messages：完整历史（含 tool 结果），由 runtime 组装
 *  - input.tools：OpenAI function calling 形状的定义数组
 *  - emit.onText / onReasoning / onUsage：增量回调，供上层实时推事件
 *
 * 工具调用的差异只在这里消化：OpenAI 用 delta.tool_calls 按 index 拼接参数；
 * Anthropic 用 content_block_start(tool_use) + input_json_delta；Ollama 用 message.tool_calls。
 */

const DEFAULTS = {
  'openai-compatible': { timeoutMs: 180000 },
  anthropic: { timeoutMs: 180000, version: '2023-06-01', maxTokens: 8192 },
  ollama: { timeoutMs: 300000 },
};

async function readLines(response, onLine) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let index = buffer.indexOf('\n');
    while (index >= 0) {
      const line = buffer.slice(0, index).replace(/\r$/, '');
      buffer = buffer.slice(index + 1);
      await onLine(line);
      index = buffer.indexOf('\n');
    }
  }
  const tail = buffer.replace(/\r$/, '');
  if (tail) await onLine(tail);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function ensureOk(response) {
  if (response.ok) return;
  const body = await response.text().catch(() => '');
  const error = new Error(
    `HTTP ${response.status}${body ? ` · ${body.trim().slice(0, 400)}` : ''}`,
  );
  error.status = response.status;
  const retryAfter = Number(response.headers.get('retry-after'));
  if (Number.isFinite(retryAfter) && retryAfter > 0) error.retryAfter = retryAfter;
  throw error;
}

/**
 * 失败后的重试间隔：**固定 1 秒**。
 *
 * 这里刻意不做指数退避，也不采用服务端 `Retry-After`：
 * 产品要求是「不管上游返回什么错误（含 400/401/403/404/429/5xx、超时、断连），
 * 都以 1 秒间隔反复重新连接」，节奏对用户可预期，重试不设次数上限，用户点停止即中断。
 */
const RETRY_INTERVAL_MS = 1000;

function retryDelayMs() {
  return RETRY_INTERVAL_MS;
}

/** 供回归测试断言重试节奏，避免测试里再抄一份常量。 */
export function retryDelayMsForTest() {
  return retryDelayMs();
}

function emptyResult() {
  return { toolCalls: [], text: '', reasoning: '', usage: { inputTokens: 0, outputTokens: 0 } };
}

// ── OpenAI 兼容 ───────────────────────────────────────────────────────────
async function streamOpenAI({ baseUrl, apiKey, model, messages, system, tools, effort, signal, emit }, result) {
  // system 提示必须作为第一条 system 消息发给 OpenAI 兼容网关：
  // 之前只把它传给 Anthropic，OpenAI/Ollama 路径整个丢了系统提示（输出风格、工具用法、MCP 说明全不生效）
  const chatMessages = system ? [{ role: 'system', content: system }, ...messages] : messages;
  const response = await fetch(`${baseUrl}/chat/completions`, {
    method: 'POST',
    signal,
    headers: {
      'content-type': 'application/json',
      ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
    },
    body: JSON.stringify({
      model,
      messages: chatMessages,
      stream: true,
      stream_options: { include_usage: true },
      ...(tools?.length ? { tools: tools.map((tool) => ({ type: 'function', function: tool })) } : {}),
      // auto/off 一律不发：多数 OpenAI 兼容网关不认识该字段，个别严格实现会直接 400
      ...(effort === 'low' || effort === 'medium' || effort === 'high'
        ? { reasoning_effort: effort }
        : {}),
    }),
  });
  await ensureOk(response);

  const pending = new Map();

  await readLines(response, (line) => {
    if (!line.startsWith('data:')) return;
    const payload = line.slice(5).trim();
    if (!payload || payload === '[DONE]') return;
    let frame;
    try {
      frame = JSON.parse(payload);
    } catch {
      return;
    }
    const delta = frame.choices?.[0]?.delta ?? {};

    const reasoning = delta.reasoning_content ?? delta.reasoning;
    if (typeof reasoning === 'string' && reasoning) {
      result.reasoning += reasoning;
      emit.onReasoning(reasoning);
    }
    if (typeof delta.content === 'string' && delta.content) {
      result.text += delta.content;
      emit.onText(delta.content);
    }
    if (Array.isArray(delta.tool_calls)) {
      for (const call of delta.tool_calls) {
        const index = Number(call.index ?? 0);
        const entry = pending.get(index) ?? { id: '', name: '', args: '' };
        if (call.id) entry.id = call.id;
        if (call.function?.name) entry.name += call.function.name;
        if (call.function?.arguments) entry.args += call.function.arguments;
        pending.set(index, entry);
      }
    }
    if (frame.usage) {
      result.usage = {
        inputTokens: Number(frame.usage.prompt_tokens ?? 0),
        outputTokens: Number(frame.usage.completion_tokens ?? 0),
      };
      emit.onUsage(result.usage);
    }
  });

  for (const [index, entry] of [...pending.entries()].sort((a, b) => a[0] - b[0])) {
    result.toolCalls.push({
      id: entry.id || `call_${index}`,
      name: entry.name,
      input: parseArgs(entry.args),
      rawArgs: entry.args,
    });
  }
}

// ── Anthropic Messages ────────────────────────────────────────────────────
async function streamAnthropic({ baseUrl, apiKey, model, messages, system, tools, effort, signal, emit }, result) {
  // budget 必须小于 max_tokens；这里 max_tokens=8192，高强度的 6144 留有余量
  const thinkingBudget = { low: 1024, medium: 3072, high: 6144 }[effort] ?? null;
  const endpoint = /\/v1$/i.test(baseUrl) ? `${baseUrl}/messages` : `${baseUrl}/v1/messages`;
  const response = await fetch(endpoint, {
    method: 'POST',
    signal,
    headers: {
      'content-type': 'application/json',
      'x-api-key': apiKey ?? '',
      'anthropic-version': DEFAULTS.anthropic.version,
    },
    body: JSON.stringify({
      model,
      max_tokens: DEFAULTS.anthropic.maxTokens,
      stream: true,
      ...(system ? { system } : {}),
      messages,
      ...(tools?.length
        ? { tools: tools.map((tool) => ({ name: tool.name, description: tool.description, input_schema: tool.parameters })) }
        : {}),
      ...(thinkingBudget ? { thinking: { type: 'enabled', budget_tokens: thinkingBudget } } : {}),
    }),
  });
  await ensureOk(response);

  let currentTool = null;

  await readLines(response, (line) => {
    if (!line.startsWith('data:')) return;
    const payload = line.slice(5).trim();
    if (!payload) return;
    let frame;
    try {
      frame = JSON.parse(payload);
    } catch {
      return;
    }

    if (frame.type === 'message_start') {
      result.usage.inputTokens = Number(frame.message?.usage?.input_tokens ?? 0);
      return;
    }
    if (frame.type === 'content_block_start') {
      const block = frame.content_block ?? {};
      if (block.type === 'tool_use') {
        currentTool = { id: block.id, name: block.name, args: '' };
      }
      return;
    }
    if (frame.type === 'content_block_delta') {
      const delta = frame.delta ?? {};
      if (delta.type === 'text_delta' && delta.text) {
        result.text += delta.text;
        emit.onText(delta.text);
      }
      if (delta.type === 'thinking_delta' && delta.thinking) {
        result.reasoning += delta.thinking;
        emit.onReasoning(delta.thinking);
      }
      if (delta.type === 'input_json_delta' && currentTool) {
        currentTool.args += delta.partial_json ?? '';
      }
      return;
    }
    if (frame.type === 'content_block_stop' && currentTool) {
      result.toolCalls.push({
        id: currentTool.id,
        name: currentTool.name,
        input: parseArgs(currentTool.args),
        rawArgs: currentTool.args,
      });
      currentTool = null;
      return;
    }
    if (frame.type === 'message_delta' && frame.usage) {
      result.usage.outputTokens = Number(frame.usage.output_tokens ?? 0);
      emit.onUsage(result.usage);
    }
  });
}

// ── Ollama 原生 ───────────────────────────────────────────────────────────
async function streamOllama({ baseUrl, model, messages, system, tools, effort, signal, emit }, result) {
  const response = await fetch(`${baseUrl}/api/chat`, {
    method: 'POST',
    signal,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model,
      stream: true,
      messages: system ? [{ role: 'system', content: system }, ...messages] : messages,
      ...(tools?.length ? { tools } : {}),
      // Ollama 用布尔 think 开关；auto/off 不下发，保持端点默认
      ...(effort === 'low' || effort === 'medium' || effort === 'high' ? { think: true } : {}),
    }),
  });
  await ensureOk(response);

  await readLines(response, (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let frame;
    try {
      frame = JSON.parse(trimmed);
    } catch {
      return;
    }
    const thinking = frame.message?.thinking;
    if (typeof thinking === 'string' && thinking) {
      result.reasoning += thinking;
      emit.onReasoning(thinking);
    }
    const content = frame.message?.content;
    if (typeof content === 'string' && content) {
      result.text += content;
      emit.onText(content);
    }
    if (Array.isArray(frame.message?.tool_calls)) {
      for (const call of frame.message.tool_calls) {
        result.toolCalls.push({
          id: call.id ?? `call_${result.toolCalls.length}`,
          name: call.function?.name ?? '',
          input: call.function?.arguments ?? {},
          rawArgs: JSON.stringify(call.function?.arguments ?? {}),
        });
      }
    }
    if (frame.done) {
      result.usage = {
        inputTokens: Number(frame.prompt_eval_count ?? 0),
        outputTokens: Number(frame.eval_count ?? 0),
      };
      emit.onUsage(result.usage);
    }
  });
}

function parseArgs(raw) {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : { value: parsed };
  } catch {
    return { __raw: raw };
  }
}

/**
 * 发起一次流式补全。
 * @param {{kind:string, baseUrl:string, model:string, apiKey:string|null}} config
 * @param {{messages: Array<object>, system?: string, tools?: Array<object>, signal?: AbortSignal, controller?: AbortController}} input
 * @param {{onReasoning: Function, onText: Function, onUsage: Function}} emit
 */
export async function streamChat(config, input, emit) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await streamOnce(config, input, emit);
    } catch (error) {
      // 用户点停止：直接结束，不再重试
      if (input.signal?.aborted) throw error;
      // 已经往外吐过内容（含推理）就不能重试，否则界面会出现重复文本；
      // 这种情况极少（流到一半断连），交由上层把已收到的内容收尾。
      const emittedSomething = Boolean(input.__emitted);
      if (emittedSomething) throw error;
      // 产品要求：不管上游返回什么错误（400/401/403/404/429/5xx、超时、断连、空响应），
      // 一律按固定 1s 间隔无限重连，直到成功或用户点停止。
      const delay = retryDelayMs();
      emit.onRetry?.({ attempt, delay, message: String(error?.message ?? error) });
      await sleep(delay);
    }
  }
}

async function streamOnce(config, input, emit) {
  const { kind, baseUrl, model, apiKey } = config;
  // 包一层 emit，记录「是否已经吐过内容」，供重试判定
  const wrappedEmit = {
    onText: (chunk) => {
      input.__emitted = true;
      emit.onText(chunk);
    },
    onReasoning: (chunk) => {
      input.__emitted = true;
      emit.onReasoning(chunk);
    },
    onUsage: (chunk) => emit.onUsage(chunk),
  };
  const result = emptyResult();
  // 每次尝试用独立的 AbortController：超时只中止「这一次请求」，由 streamChat 在 1s 后重试，
  // 不能去 abort 上层（整个回合）的 controller，否则一次超时就把回合永久打断了。
  // 外部 signal（用户点停止）仍然联动中止本次请求。
  const attemptController = new AbortController();
  const external = input.signal;
  const onExternalAbort = () => {
    try {
      attemptController.abort(external?.reason ?? new Error('已中止'));
    } catch {
      /* 忽略 */
    }
  };
  if (external) {
    if (external.aborted) {
      attemptController.abort(external.reason ?? new Error('已中止'));
      throw external.reason instanceof Error ? external.reason : new Error('已中止');
    }
    external.addEventListener('abort', onExternalAbort, { once: true });
  }
  const common = {
    baseUrl,
    apiKey,
    model,
    messages: input.messages,
    tools: input.tools,
    effort: config.reasoningEffort ?? 'auto',
    signal: attemptController.signal,
    emit: wrappedEmit,
  };
  const timeout = DEFAULTS[kind]?.timeoutMs ?? 180000;
  const timer = setTimeout(() => {
    try {
      attemptController.abort(new Error(`请求超时（${timeout}ms）`));
    } catch {
      /* 忽略 */
    }
  }, timeout);

  try {
    if (kind === 'anthropic') {
      await streamAnthropic({ ...common, system: input.system }, result);
    } else if (kind === 'ollama') {
      await streamOllama({ ...common, system: input.system }, result);
    } else {
      await streamOpenAI({ ...common, system: input.system }, result);
    }
  } finally {
    clearTimeout(timer);
    external?.removeEventListener('abort', onExternalAbort);
  }
  return result;
}

/**
 * 拉取可用模型清单。三家各有端点：
 *  - OpenAI 兼容：GET /models（多数网关实现，返回 data[].id）
 *  - Anthropic：GET /v1/models（需要 x-api-key 与版本头）
 *  - Ollama：GET /api/tags（返回 models[].name，无需 key）
 * 失败时抛错并带上状态码与响应片段，界面直接显示原文，不做「拉取失败」这种含糊提示。
 */
export async function listModels(config) {
  const { kind, baseUrl, apiKey } = config;
  if (!baseUrl) throw new Error('未设置 Base URL');

  if (kind === 'ollama') {
    const response = await fetch(`${baseUrl}/api/tags`, { method: 'GET' });
    await ensureOk(response);
    const body = await response.json().catch(() => ({}));
    const models = (body.models ?? [])
      .map((entry) => String(entry.name ?? entry.model ?? ''))
      .filter(Boolean);
    return dedupe(models);
  }

  if (kind === 'anthropic') {
    const endpoint = /\/v1$/i.test(baseUrl) ? `${baseUrl}/models` : `${baseUrl}/v1/models`;
    const response = await fetch(endpoint, {
      method: 'GET',
      headers: { 'x-api-key': apiKey ?? '', 'anthropic-version': DEFAULTS.anthropic.version },
    });
    await ensureOk(response);
    const body = await response.json().catch(() => ({}));
    return dedupe((body.data ?? []).map((entry) => String(entry.id ?? '')).filter(Boolean));
  }

  const response = await fetch(`${baseUrl}/models`, {
    method: 'GET',
    headers: apiKey ? { authorization: `Bearer ${apiKey}` } : {},
  });
  await ensureOk(response);
  const body = await response.json().catch(() => ({}));
  // 兼容两种常见形状：{data:[{id}]} 与 {models:[{name}]}
  const ids = body.data
    ? body.data.map((entry) => String(entry.id ?? entry.name ?? ''))
    : (body.models ?? []).map((entry) => String(entry.name ?? entry.id ?? ''));
  return dedupe(ids.filter(Boolean));
}

function dedupe(list) {
  return [...new Set(list)].sort((a, b) => a.localeCompare(b));
}

/** 连通性测试：尽量少花 token。 */
export async function testConnection(config) {
  const { kind, baseUrl, apiKey, model } = config;
  if (kind === 'ollama') {
    const response = await fetch(`${baseUrl}/api/tags`, { method: 'GET' });
    await ensureOk(response);
    return 'Ollama 可访问';
  }

  if (!apiKey) throw new Error('未配置 API Key');

  if (kind === 'anthropic') {
    const endpoint = /\/v1$/i.test(baseUrl) ? `${baseUrl}/messages` : `${baseUrl}/v1/messages`;
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': DEFAULTS.anthropic.version,
      },
      body: JSON.stringify({ model, max_tokens: 16, messages: [{ role: 'user', content: 'ping' }] }),
    });
    await ensureOk(response);
    return '密钥有效，模型可调用';
  }

  const list = await fetch(`${baseUrl}/models`, { headers: { authorization: `Bearer ${apiKey}` } }).catch(
    () => null,
  );
  if (list?.ok) return '密钥有效（/models 可用）';

  const response = await fetch(`${baseUrl}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({ model, max_tokens: 8, messages: [{ role: 'user', content: 'ping' }] }),
  });
  await ensureOk(response);
  return '密钥有效，模型可调用';
}
