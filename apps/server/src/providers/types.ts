import type {
  AgentEvent,
  NormalizedToolCall,
  ProviderKind,
  ReasoningEffort,
  TestConnectionResponse,
} from '@agent/shared';

export type { ProviderKind };

export interface ToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

/** 归一化后的对话消息，三家 adapter 各自负责翻译成自家格式。 */
export interface LlmMessage {
  role: 'user' | 'assistant' | 'tool';
  content: string;
  /** role=tool 时对应上游的 tool_call_id / tool_use_id */
  toolCallId?: string;
  /** role=assistant 且该轮发起过工具调用 */
  toolCalls?: NormalizedToolCall[];
}

export interface StreamOptions {
  baseUrl: string;
  apiKey: string;
  model: string;
  messages: LlmMessage[];
  tools: ToolDefinition[];
  temperature: number;
  systemPrompt: string;
  /** 思考强度：off 表示不向上游传该参数 */
  reasoningEffort: ReasoningEffort;
  signal: AbortSignal;
}

export interface ProbeOptions {
  baseUrl: string;
  apiKey: string;
  model: string;
}

/**
 * 三家协议差异全部关在 adapter 内，输出统一为 shared 的 AgentEvent。
 * AgentLoop 与 SSE 编码层只消费它，主链路零分支。
 */
export interface ProviderAdapter {
  readonly kind: ProviderKind;
  stream(options: StreamOptions): AsyncGenerator<AgentEvent, void, unknown>;
  test(options: ProbeOptions): Promise<TestConnectionResponse>;
  models(options: ProbeOptions): Promise<string[]>;
}

/** 端点拼接：已以目标路径结尾则原样使用，否则补上。 */
export function endpoint(baseUrl: string, suffix: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, '');
  return trimmed.endsWith(suffix) ? trimmed : `${trimmed}${suffix}`;
}

export function normalizeToolArgs(raw: unknown): Record<string, unknown> {
  if (raw !== null && typeof raw === 'object' && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  if (typeof raw === 'string') {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return { text: raw };
    }
  }
  return {};
}
