import { z } from 'zod';
import { ProviderKindSchema } from './provider.js';
import { MessageStatusSchema } from './entities.js';
import { ErrorCodeSchema } from './errors.js';
import { FactHitPayloadSchema } from './facts.js';

export const FinishReasonSchema = z.enum([
  'stop',
  'tool_limit',
  'aborted',
  'error',
  'cache_hit',
]);
export type FinishReason = z.infer<typeof FinishReasonSchema>;

export const SSE_EVENT = {
  meta: 'meta',
  delta: 'delta',
  reasoning: 'reasoning',
  tool: 'tool',
  todo: 'todo',
  approval: 'approval',
  fact: 'fact',
  usage: 'usage',
  done: 'done',
  error: 'error',
} as const;
export type SseEventName = (typeof SSE_EVENT)[keyof typeof SSE_EVENT];

export const MetaPayloadSchema = z.object({
  messageId: z.string().uuid(),
  round: z.number().int(),
  providerKind: ProviderKindSchema,
  model: z.string(),
  /** 本轮发给模型的历史消息估算 token 数（含 system 与工具定义）。 */
  contextTokens: z.number().int().optional(),
  /** 触发裁剪的预算上限；未超预算时等于 contextTokens。 */
  contextBudget: z.number().int().optional(),
  /** 团队会话的发言人；solo 会话省略 */
  author: z
    .object({
      id: z.string(),
      name: z.string(),
      role: z.string(),
      emoji: z.string(),
    })
    .optional(),
});
export type MetaPayload = z.infer<typeof MetaPayloadSchema>;

/** Agent 的多步任务清单；由 `todo_write` 工具维护，随 SSE 实时推送。 */
export const TodoStatusSchema = z.enum(['pending', 'in_progress', 'completed']);
export type TodoStatus = z.infer<typeof TodoStatusSchema>;

export const TodoItemSchema = z.object({
  id: z.string(),
  content: z.string(),
  status: TodoStatusSchema,
});
export type TodoItem = z.infer<typeof TodoItemSchema>;

export const TodoPayloadSchema = z.object({
  items: z.array(TodoItemSchema),
});
export type TodoPayload = z.infer<typeof TodoPayloadSchema>;

/** `ask` 类工具在执行前发出的审批请求；前端批准后 POST /api/approvals/:id。 */
export const ApprovalPayloadSchema = z.object({
  approvalId: z.string(),
  toolName: z.string(),
  arguments: z.record(z.unknown()),
  expiresAt: z.string(),
});
export type ApprovalPayload = z.infer<typeof ApprovalPayloadSchema>;

export const ToolPhaseSchema = z.enum(['start', 'args', 'result', 'error']);
export type ToolPhase = z.infer<typeof ToolPhaseSchema>;

export const ToolPayloadSchema = z.object({
  toolCallId: z.string().uuid(),
  phase: ToolPhaseSchema,
  toolName: z.string(),
  round: z.number().int(),
  arguments: z.record(z.unknown()).optional(),
  result: z.unknown().optional(),
  error: z.string().optional(),
  durationMs: z.number().int().optional(),
});
export type ToolPayload = z.infer<typeof ToolPayloadSchema>;

/** 命中「已确认事实」缓存时发出的帧；providerCalled 恒为 false。 */
export const FactSsePayloadSchema = FactHitPayloadSchema;
export type FactSsePayload = z.infer<typeof FactSsePayloadSchema>;

export const UsagePayloadSchema = z.object({
  promptTokens: z.number().int(),
  completionTokens: z.number().int(),
});
export type UsagePayload = z.infer<typeof UsagePayloadSchema>;

export const DonePayloadSchema = z.object({
  messageId: z.string().uuid(),
  finishReason: FinishReasonSchema,
  status: MessageStatusSchema,
});
export type DonePayload = z.infer<typeof DonePayloadSchema>;

export const ErrorPayloadSchema = z.object({
  code: ErrorCodeSchema,
  message: z.string(),
  retryable: z.boolean(),
});
export type ErrorPayload = z.infer<typeof ErrorPayloadSchema>;

/** 统一后的「模型发起一次工具调用」描述，三家 adapter 输出同一形状。 */
export const NormalizedToolCallSchema = z.object({
  id: z.string(),
  name: z.string(),
  arguments: z.record(z.unknown()),
});
export type NormalizedToolCall = z.infer<typeof NormalizedToolCallSchema>;

/**
 * ProviderAdapter 的唯一输出。三家协议差异全部在 adapter 内翻译成此联合类型，
 * AgentLoop 与 SSE 编码层只消费它，主链路零分支。
 */
export const AgentEventSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('text_delta'), text: z.string() }),
  /** 模型的实时思考过程（DeepSeek reasoning_content / Anthropic thinking / Ollama thinking）。 */
  z.object({ type: z.literal('reasoning_delta'), text: z.string() }),
  z.object({ type: z.literal('tool_calls'), calls: z.array(NormalizedToolCallSchema) }),
  z.object({
    type: z.literal('tool_start'),
    toolCallId: z.string().uuid(),
    toolName: z.string(),
    round: z.number().int(),
  }),
  z.object({
    type: z.literal('tool_args'),
    toolCallId: z.string().uuid(),
    arguments: z.record(z.unknown()),
  }),
  z.object({
    type: z.literal('tool_result'),
    toolCallId: z.string().uuid(),
    result: z.unknown(),
    durationMs: z.number().int(),
  }),
  z.object({
    type: z.literal('tool_error'),
    toolCallId: z.string().uuid(),
    error: z.string(),
  }),
  z.object({
    type: z.literal('usage'),
    promptTokens: z.number().int(),
    completionTokens: z.number().int(),
  }),
  z.object({
    type: z.literal('done'),
    finishReason: FinishReasonSchema,
    status: MessageStatusSchema,
  }),
  z.object({
    type: z.literal('error'),
    code: ErrorCodeSchema,
    message: z.string(),
    retryable: z.boolean(),
  }),
]);
export type AgentEvent = z.infer<typeof AgentEventSchema>;
