import type {
  AgentEvent,
  NormalizedToolCall,
  TestConnectionResponse,
} from '@agent/shared';
import {
  classifyAbort,
  mapHttpError,
  parseSseFrames,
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

interface ContentBlockStart {
  type: 'content_block_start';
  index: number;
  content_block: { type: string; id?: string; name?: string; text?: string; thinking?: string };
}
interface ContentBlockDelta {
  type: 'content_block_delta';
  index: number;
  delta: { type: string; text?: string; thinking?: string; partial_json?: string };
}
interface MessageDelta {
  type: 'message_delta';
  usage?: { output_tokens?: number };
}
type AnthropicFrame = ContentBlockStart | ContentBlockDelta | MessageDelta | { type: string };

function headers(apiKey: string): Record<string, string> {
  return {
    'content-type': 'application/json',
    'x-api-key': apiKey,
    'anthropic-version': '2023-06-01',
  };
}

function toAnthropicMessages(messages: LlmMessage[]): Array<Record<string, unknown>> {
  const output: Array<Record<string, unknown>> = [];
  for (const message of messages) {
    if (message.role === 'tool') {
      output.push({
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: message.toolCallId ?? '',
            content: message.content,
          },
        ],
      });
      continue;
    }
    if (message.role === 'assistant' && message.toolCalls?.length) {
      const content: Array<Record<string, unknown>> = [];
      if (message.content.length > 0) {
        content.push({ type: 'text', text: message.content });
      }
      for (const call of message.toolCalls) {
        content.push({
          type: 'tool_use',
          id: call.id,
          name: call.name,
          input: call.arguments,
        });
      }
      output.push({ role: 'assistant', content });
      continue;
    }
    output.push({ role: message.role, content: message.content });
  }
  return output;
}

function toTools(tools: ToolDefinition[]): Array<Record<string, unknown>> {
  return tools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    input_schema: tool.parameters,
  }));
}

interface BlockState {
  type: 'text' | 'tool_use';
  id: string;
  name: string;
  argsText: string;
}

export const anthropicAdapter: ProviderAdapter = {
  kind: 'anthropic',

  async *stream(options: StreamOptions): AsyncGenerator<AgentEvent, void, unknown> {
    const {
      baseUrl, apiKey, model, messages, tools, temperature,
      systemPrompt, signal, reasoningEffort,
    } = options;
    // Anthropic 用 thinking.budget_tokens；开启时 temperature 必须为 1，
    // 且 max_tokens 必须大于 budget，否则请求直接 400。
    const thinking =
      reasoningEffort === 'off'
        ? null
        : {
            budget:
              reasoningEffort === 'low'
                ? 1024
                : reasoningEffort === 'medium'
                  ? 4096
                  : 8192,
          };
    const maxTokens = thinking ? thinking.budget + 4096 : 4096;

    let response: Response;
    try {
      response = await fetch(endpoint(baseUrl, '/v1/messages'), {
        method: 'POST',
        headers: headers(apiKey),
        body: JSON.stringify({
          model,
          max_tokens: maxTokens,
          temperature: thinking ? 1 : temperature,
          stream: true,
          ...(thinking
            ? {
                thinking: {
                  type: 'enabled',
                  budget_tokens: thinking.budget,
                },
              }
            : {}),
          ...(systemPrompt.length > 0 ? { system: systemPrompt } : {}),
          messages: toAnthropicMessages(messages),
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

    const blocks = new Map<number, BlockState>();
    const calls: NormalizedToolCall[] = [];
    let promptTokens = 0;
    let completionTokens = 0;
    let sawStop = false;
    let streamError: AgentEvent | null = null;

    try {
      for await (const frame of parseSseFrames(response.body)) {
        if (frame.data === '[DONE]') break;
        let parsed: AnthropicFrame;
        try {
          parsed = JSON.parse(frame.data) as AnthropicFrame;
        } catch {
          continue;
        }

        if (parsed.type === 'content_block_start' && 'content_block' in parsed) {
          const block = parsed.content_block;
          blocks.set(parsed.index, {
            type: block.type === 'tool_use' ? 'tool_use' : 'text',
            id: block.id ?? `toolu_${parsed.index}`,
            name: block.name ?? 'unknown',
            argsText: '',
          });
          if (block.type === 'thinking' && typeof block.thinking === 'string' && block.thinking.length > 0) {
            yield { type: 'reasoning_delta', text: block.thinking };
          } else if (block.type === 'text' && typeof block.text === 'string' && block.text.length > 0) {
            yield { type: 'text_delta', text: block.text };
          }
        } else if (parsed.type === 'content_block_delta' && 'delta' in parsed) {
          const state = blocks.get(parsed.index);
          if (parsed.delta.type === 'text_delta' && parsed.delta.text) {
            yield { type: 'text_delta', text: parsed.delta.text };
          } else if (parsed.delta.type === 'thinking_delta' && parsed.delta.thinking) {
            yield { type: 'reasoning_delta', text: parsed.delta.thinking };
          } else if (parsed.delta.type === 'input_json_delta' && parsed.delta.partial_json && state) {
            state.argsText += parsed.delta.partial_json;
          }
        } else if (parsed.type === 'content_block_stop' && 'index' in parsed) {
          const index = (parsed as unknown as { index: number }).index;
          const state = blocks.get(index);
          if (state?.type === 'tool_use') {
            calls.push({
              id: state.id,
              name: state.name,
              arguments: normalizeToolArgs(state.argsText),
            });
          }
          blocks.delete(index);
        } else if (parsed.type === 'message_delta' && 'usage' in parsed) {
          completionTokens = (parsed as MessageDelta).usage?.output_tokens ?? completionTokens;
        } else if (parsed.type === 'message_start') {
          const usage = (parsed as unknown as { message?: { usage?: { input_tokens?: number } } })
            .message?.usage;
          promptTokens = usage?.input_tokens ?? promptTokens;
        } else if (parsed.type === 'message_stop') {
          sawStop = true;
          break;
        } else if (parsed.type === 'error') {
          const detail = (parsed as unknown as { error?: { message?: string } }).error;
          streamError = {
            type: 'error',
            code: 'UPSTREAM_ERROR',
            message: (detail?.message ?? 'Anthropic 返回错误').slice(0, 300),
            retryable: true,
          };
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
      finishReason: sawStop ? 'stop' : 'aborted',
      status: sawStop ? 'complete' : 'interrupted',
    };
  },

  async test(options: ProbeOptions): Promise<TestConnectionResponse> {
    try {
      const response = await fetch(endpoint(options.baseUrl, '/v1/messages'), {
        method: 'POST',
        headers: headers(options.apiKey),
        body: JSON.stringify({
          model: options.model,
          max_tokens: 1,
          messages: [{ role: 'user', content: 'ping' }],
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

  async models(): Promise<string[]> {
    // Anthropic 没有公开的 /v1/models 端点，返回常用静态列表
    return [
      'claude-sonnet-4-5',
      'claude-sonnet-4-0',
      'claude-3-7-sonnet-latest',
      'claude-3-5-haiku-latest',
      'claude-opus-4-1',
    ];
  },
};
