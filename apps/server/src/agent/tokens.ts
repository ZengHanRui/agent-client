/**
 * 上下文 token 估算（无第三方依赖）。
 *
 * 没有引入 tiktoken 这类分词器：它们体积大、带原生依赖，而这里只需要
 * 「够用来触发裁剪」的近似值。经验系数：CJK 1 字 ≈ 1 token，
 * 拉丁文 4 字符 ≈ 1 token，消息与工具定义各加固定开销。
 */
import type { LlmMessage, ToolDefinition } from '../providers/types.js';

const CJK = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/g;
const MESSAGE_OVERHEAD = 8;

export function estimateTokens(text: string): number {
  if (text.length === 0) return 0;
  const cjk = text.match(CJK)?.length ?? 0;
  return Math.ceil(cjk * 1.05 + (text.length - cjk) / 4);
}

export function estimateMessageTokens(message: LlmMessage): number {
  let total = MESSAGE_OVERHEAD + estimateTokens(message.content);
  if (message.toolCalls && message.toolCalls.length > 0) {
    total += estimateTokens(JSON.stringify(message.toolCalls));
  }
  return total;
}

export function estimateMessagesTokens(messages: LlmMessage[]): number {
  return messages.reduce((sum, message) => sum + estimateMessageTokens(message), 0);
}

export function estimateToolsTokens(tools: ToolDefinition[]): number {
  if (tools.length === 0) return 0;
  return estimateTokens(JSON.stringify(tools));
}
