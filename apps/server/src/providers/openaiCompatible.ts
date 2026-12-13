import type {
  AgentEvent,
  NormalizedToolCall,
  TestConnectionResponse,
} from '@agent/shared';
import {
  classifyAbort,
  mapHttpError,
  parseUpstreamSse,
  readErrorText,
} from './sse.js';
import {
  endpoint,
  normalizeToolArgs,
  type LlmMessage,
  type ProbeOptions,
  type ProviderAdapter,
  type StreamOptions,
  type ToolDefinition,
} from './types.js';

interface ToolCallPiece {
  index?: number;
  id?: string;
  type?: string;
  function?: { name?: string; arguments?: string };
}

interface DeltaChunk {
  choices?: Array<{
    delta?: {
      content?: string | null;
      tool_calls?: ToolCallPiece[];
      /** DeepSeek / Kimi / Qwen 等 OpenAI 兼容端点的推理内容字段（多种别名） */
      reasoning_content?: string | null;
      reasoning?: string | null;
      reasoning_content_delta?: string | null;
    };
    finish_reason?: string | null;
  }>;
  usage?: { prompt_tokens?: number; completion_tokens?: number } | null;
  error?: { message?: string } | null;
}

interface ModelsChunk {
  data?: Array<{ id?: string }>;
}

function headers(apiKey: string): Record<string, string> {
  return {
    'content-type': 'application/json',
    ...(apiKey.length > 0 ? { authorization: `Bearer ${apiKey}` } : {}),
  };
}

function toOpenAiMessages(messages: LlmMessage[]): Array<Record<string, unknown>> {
  return messages.map((message) => {
    if (message.role === 'tool') {
      return {
        role: 'tool',
        tool_call_id: message.toolCallId ?? '',
        content: message.content,
      };
    }
    if (message.role === 'assistant' && message.toolCalls?.length) {
      return {
        role: 'assistant',
        content: message.content,
        tool_calls: message.toolCalls.map((call) => ({
          id: call.id,
          type: 'function',
          function: { name: call.name, arguments: JSON.stringify(call.arguments) },
        })),
      };
    }
    return { role: message.role, content: message.content };
  });
}

function toTools(tools: ToolDefinition[]): Array<Record<string, unknown>> {
  return tools.map((tool) => ({
    type: 'function',
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
    },
  }));
}

/** OpenAI 的 tool_calls 按 index 跨多个 chunk 分片，必须累积拼接。 */
class ToolCallAccumulator {
  private readonly slots = new Map<
    number,
    { id: string; name: string; argsText: string }
  >();

  add(raw: ToolCallPiece[] | undefined): void {
    for (const piece of raw ?? []) {
      const index = piece.index ?? 0;
      const slot = this.slots.get(index) ?? { id: '', name: '', argsText: '' };
      if (piece.id) slot.id = piece.id;
      if (piece.function?.name) slot.name = piece.function.name;
      if (piece.function?.arguments) slot.argsText += piece.function.arguments;
      this.slots.set(index, slot);
    }
  }

  drain(): NormalizedToolCall[] {
    const calls: NormalizedToolCall[] = [...this.slots.entries()]
      .sort(([a], [b]) => a - b)
      .map(([index, slot], position) => ({
        id: slot.id || `call_${index}_${position}`,
        name: slot.name || 'unknown',
        arguments: normalizeToolArgs(slot.argsText),
      }));
    this.slots.clear();
    return calls;
  }
}

export const openaiCompatibleAdapter: ProviderAdapter = {
  kind: 'openai-compatible',

  async *stream(options: StreamOptions): AsyncGenerator<AgentEvent, void, unknown> {
    const {
      baseUrl, apiKey, model, messages, tools, temperature,
      systemPrompt, signal, reasoningEffort,
    } = options;

    const upstreamMessages: Array<Record<string, unknown>> = [];
    if (systemPrompt.length > 0) {
      upstreamMessages.push({ role: 'system', content: systemPrompt });
    }
    upstreamMessages.push(...toOpenAiMessages(messages));

    const buildBody = (withEffort: boolean): string =>
      JSON.stringify({
        model,
        messages: upstreamMessages,
        temperature,
        stream: true,
        // 让上游在流末尾附带 usage 帧，否则大多数端点不返回真实 token 数
        stream_options: { include_usage: true },
        // 仅显式选择时才下发：非 reasoning 模型收到该字段会直接 400
        ...(withEffort && reasoningEffort !== 'off'
          ? { reasoning_effort: reasoningEffort }
          : {}),
        ...(tools.length > 0 ? { tools: toTools(tools), tool_choice: 'auto' } : {}),
      });

    let response: Response;
    try {
      response = await fetch(endpoint(baseUrl, '/chat/completions'), {
        method: 'POST',
        headers: headers(apiKey),
        body: buildBody(true),
        signal,
      });
      // 部分 OpenAI 兼容端点（Kimi / Qwen / GLM 等）不认 reasoning_effort：
      // 命中 400 且错误提到该字段时，去掉它重试一次，而不是让整轮对话失败。
      if (response.status === 400 && reasoningEffort !== 'off') {
        const detail = await readErrorText(response.clone());
        if (/reasoning|effort|unsupported|unknown|invalid/i.test(detail)) {
          response = await fetch(endpoint(baseUrl, '/chat/completions'), {
            method: 'POST',
            headers: headers(apiKey),
            body: buildBody(false),
            signal,
          });
        }
      }
    } catch (error) {
      const classified = classifyAbort(signal);
      yield {
        type: 'error',
        ...classified,
        message: signal.aborted
          ? classified.message
          : `无法连接上游: ${error instanceof Error ? error.message : 'unknown'}`,
      };
      return;
    }

    if (!response.ok || !response.body) {
      const mapped = mapHttpError(response.status, await readErrorText(response));
      yield { type: 'error', ...mapped };
      return;
    }

    let promptTokens = 0;
    let completionTokens = 0;
    let sawDone = false;
    let streamError: AgentEvent | null = null;
    const accumulator = new ToolCallAccumulator();

    try {
      for await (const raw of parseUpstreamSse(response.body)) {
        if (raw === '[DONE]') {
          sawDone = true;
          break;
        }
        let chunk: DeltaChunk;
        try {
          chunk = JSON.parse(raw) as DeltaChunk;
        } catch {
          continue;
        }
        if (chunk.error?.message) {
          streamError = {
            type: 'error',
            code: 'UPSTREAM_ERROR',
            message: chunk.error.message.slice(0, 300),
            retryable: true,
          };
          break;
        }
        const choice = chunk.choices?.[0];
        const delta = choice?.delta;
        // 推理内容先于/独立于正文产出，单独成帧，前端可折叠展示。
        const reasoning =
          delta?.reasoning_content ??
          delta?.reasoning ??
          delta?.reasoning_content_delta;
        if (typeof reasoning === 'string' && reasoning.length > 0) {
          yield { type: 'reasoning_delta', text: reasoning };
        }
        const text = delta?.content;
        if (typeof text === 'string' && text.length > 0) {
          yield { type: 'text_delta', text };
        }
        if (delta?.tool_calls) accumulator.add(delta.tool_calls);
        if (chunk.usage) {
          promptTokens = chunk.usage.prompt_tokens ?? promptTokens;
          completionTokens = chunk.usage.completion_tokens ?? completionTokens;
        }
      }
    } catch {
      streamError = { type: 'error', ...classifyAbort(signal) };
    }

    if (streamError) {
      yield streamError;
      return;
    }

    const calls = accumulator.drain();
    if (calls.length > 0) yield { type: 'tool_calls', calls };
    if (promptTokens > 0 || completionTokens > 0) {
      yield { type: 'usage', promptTokens, completionTokens };
    }
    yield {
      type: 'done',
      finishReason: sawDone ? 'stop' : 'aborted',
      status: sawDone ? 'complete' : 'interrupted',
    };
  },

  async test(options: ProbeOptions): Promise<TestConnectionResponse> {
    try {
      const response = await fetch(endpoint(options.baseUrl, '/chat/completions'), {
        method: 'POST',
        headers: headers(options.apiKey),
        body: JSON.stringify({
          model: options.model,
          messages: [{ role: 'user', content: 'ping' }],
          max_tokens: 1,
          stream: false,
        }),
        signal: AbortSignal.timeout(15_000),
      });
      if (!response.ok) {
        const mapped = mapHttpError(response.status, await readErrorText(response));
        return { ok: false, code: mapped.code, message: mapped.message };
      }
      return { ok: true, message: '连接成功', model: options.model };
    } catch (error) {
      return {
        ok: false,
        code: 'UPSTREAM_ERROR',
        message: `连接失败: ${error instanceof Error ? error.message : 'unknown'}`,
      };
    }
  },

  async models(options: ProbeOptions): Promise<string[]> {
    const response = await fetch(endpoint(options.baseUrl, '/models'), {
      headers: headers(options.apiKey),
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) throw new Error(`模型列表请求失败 (HTTP ${response.status})`);
    const payload = (await response.json()) as ModelsChunk;
    return (payload.data ?? [])
      .map((item) => item.id)
      .filter((id): id is string => typeof id === 'string');
  },
};
