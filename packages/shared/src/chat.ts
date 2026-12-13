import { z } from 'zod';

export const ChatStreamRequestSchema = z.object({
  sessionId: z.string().uuid(),
  content: z.string().min(1).max(100_000),
  fileIds: z.array(z.string().uuid()).max(20).default([]),
  agentConfigId: z.string().uuid().optional(),
  /** opencode 风格 Agent 预设 ID；省略则使用能力中心选中的当前 Agent。 */
  agentId: z.string().min(1).max(64).optional(),
  /** 幂等键：防双击重复发送，同时作为 abort 的关联键。 */
  clientRequestId: z.string().uuid(),
  /**
   * 本轮临时注入的系统提示词。仅作用于本轮，不写库、不污染后续会话；
   * 作为「用户指令」放在系统提示词最前，并带围栏防止越权覆盖安全规则。
   */
  injectedPrompt: z.string().max(8000).optional(),
  /**
   * 自动重试时携带上一失败的幂等键。服务端据此清理失败轮次后再落库，
   * 避免一次用户提问出现多条重复消息。
   */
  retryOf: z.string().uuid().optional(),
});
export type ChatStreamRequest = z.infer<typeof ChatStreamRequestSchema>;

export const AbortRequestSchema = z.object({
  sessionId: z.string().uuid(),
  clientRequestId: z.string().uuid(),
});
export type AbortRequest = z.infer<typeof AbortRequestSchema>;
