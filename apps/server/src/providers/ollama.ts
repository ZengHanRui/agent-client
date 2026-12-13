import type {
  AgentEvent,
  NormalizedToolCall,
  TestConnectionResponse,
} from '@agent/shared';
import {
  classifyAbort,
  mapHttpError,
  parseNdjson,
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

interface OllamaToolCall {
  function?: { name?: string; arguments?: unknown; index?: number };
  id?: string;
}
interface OllamaChunk {
  message?: { role?: string; content?: string; thinking?: string; tool_calls?: OllamaToolCall[] };
  done?: boolean;
  prompt_eval_count?: number;
  eval_count?: number;
  error?: string;
}

function headers(apiKey: string): Record<string, string> {
  return {
    'content-type': 'application/json',
    ...(apiKey.length > 0 ? { authorization: `Bearer ${apiKey}` } : {}),
  };
}

function toOllamaMessages(messages: LlmMessage[]): Array<Record<string, unknown>> {
  return messages.map((message) => {
    if (message.role === 'tool') {
      return { role: 'tool', content: message.content };
    }
    if (message.role === 'assistant' && message.toolCalls?.length) {
      return {
        role: 'assistant',
        content: message.content,
        tool_calls: message.toolCalls.map((call) => ({
          function: { name: call.name, arguments: call.arguments },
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

export const ollamaAdapter: ProviderAdapter = {
  kind: 'ollama',

  async *stream(options: StreamOptions): AsyncGenerator<AgentEvent, void, unknown> {
    const {
      baseUrl, apiKey, model, messages, tools, temperature,
      systemPrompt, signal,
    } = options;

    const upstreamMessages: Array<Record<string, unknown>> = [];
    if (systemPrompt.length > 0) {
      upstreamMessages.push({ role: 'system', content: systemPrompt });
    }
    upstreamMessages.push(...toOllamaMessages(messages));

    let response: Response;
    try {
      response = await fetch(endpoint(baseUrl, '/api/chat'), {
        method: 'POST',
        headers: headers(apiKey),
        body: JSON.stringify({
          model,
          messages: upstreamMessages,
          stream: true,
          options: { temperature },
          ...(tools.length > 0 ? { tools: toTools(tools) } : {}),
        }),
        signal,
      });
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

    const calls: NormalizedToolCall[] = [];
    let promptTokens = 0;
    let completionTokens = 0;
    let sawDone = false;
    let streamError: AgentEvent | null = null;

    try {
      for await (const raw of parseNdjson(response.body)) {
        const chunk = raw as OllamaChunk;
        if (chunk.error) {
          streamError = {
            type: 'error',
            code: 'UPSTREAM_ERROR',
            message: chunk.error.slice(0, 300),
            retryable: true,
          };
          break;
        }
        const thinking = chunk.message?.thinking;
        if (typeof thinking === 'string' && thinking.length > 0) {
          yield { type: 'reasoning_delta', text: thinking };
        }
        const text = chunk.message?.content;
        if (typeof text === 'string' && text.length > 0) {
          yield { type: 'text_delta', text };
        }
        for (const toolCall of chunk.message?.tool_calls ?? []) {
          const name = toolCall.function?.name;
          if (!name) continue;
          calls.push({
            id: toolCall.id ?? `ollama_call_${calls.length}`,
            name,
            arguments: normalizeToolArgs(toolCall.function?.arguments),
          });
        }
        promptTokens = chunk.prompt_eval_count ?? promptTokens;
        completionTokens = chunk.eval_count ?? completionTokens;
        if (chunk.done === true) {
          sawDone = true;
          break;
        }
      }
    } catch {
      streamError = { type: 'error', ...classifyAbort(signal) };
    }

    if (streamError) {
      yield streamError;
      return;
    }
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
      const response = await fetch(endpoint(options.baseUrl, '/api/chat'), {
        method: 'POST',
        headers: headers(options.apiKey),
        body: JSON.stringify({
          model: options.model,
          messages: [{ role: 'user', content: 'ping' }],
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
    const response = await fetch(endpoint(options.baseUrl, '/api/tags'), {
      headers: headers(options.apiKey),
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) throw new Error(`模型列表请求失败 (HTTP ${response.status})`);
    const payload = (await response.json()) as {
      models?: Array<{ name?: string }>;
    };
    return (payload.models ?? [])
      .map((item) => item.name)
      .filter((name): name is string => typeof name === 'string');
  },
};
