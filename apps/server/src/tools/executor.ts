import type { NormalizedToolCall, SimpleTool } from '@agent/shared';
import {
  createToolCall,
  finishToolCall,
} from '../db/repositories/toolCalls.js';
import { getTool } from './registry.js';

export interface ExecutedTool {
  call: NormalizedToolCall;
  /** 回填给模型的工具结果消息内容（字符串化 JSON） */
  resultText: string;
  sseEvents: SimpleTool[];
}

export async function executeToolCalls(input: {
  calls: NormalizedToolCall[];
  messageId: string;
  sessionId: string;
  round: number;
  enabledTools: string[];
  /** callId → 拒绝原因（preset deny 或用户拒绝审批） */
  blocked?: Map<string, string>;
  /** 需要审批的工具名：不在 approvedCallIds 里就拒绝执行 */
  askToolNames?: Set<string>;
  approvedCallIds?: Set<string>;
}): Promise<ExecutedTool[]> {
  const output: ExecutedTool[] = [];

  for (const call of input.calls) {
    const handler = getTool(call.name);
    const record = createToolCall({
      messageId: input.messageId,
      sessionId: input.sessionId,
      toolName: call.name,
      args: call.arguments,
      round: input.round,
    });
    const events: SimpleTool[] = [
      {
        toolCallId: record.id,
        phase: 'start',
        toolName: call.name,
        round: input.round,
        arguments: call.arguments,
      },
    ];

    const startedAt = Date.now();
    const blockedReason = input.blocked?.get(call.id);
    const needsApproval =
      input.askToolNames?.has(call.name) === true &&
      input.approvedCallIds?.has(call.id) !== true;
    if (!handler || !input.enabledTools.includes(call.name) || blockedReason || needsApproval) {
      const message = blockedReason
        ? blockedReason
        : needsApproval
          ? `工具 ${call.name} 需要用户批准，但当前执行上下文没有审批通道`
          : !handler
            ? `未注册的工具: ${call.name}`
            : `工具 ${call.name} 已在配置面板中关闭`;
      const durationMs = Date.now() - startedAt;
      finishToolCall({ id: record.id, status: 'error', error: message, durationMs });
      events.push({
        toolCallId: record.id,
        phase: 'error',
        toolName: call.name,
        round: input.round,
        error: message,
        durationMs,
      });
      output.push({
        call,
        resultText: JSON.stringify({ error: message }),
        sseEvents: events,
      });
      continue;
    }

    try {
      const result = await handler.execute(call.arguments);
      const durationMs = Date.now() - startedAt;
      finishToolCall({ id: record.id, status: 'success', result, durationMs });
      events.push({
        toolCallId: record.id,
        phase: 'result',
        toolName: call.name,
        round: input.round,
        result,
        durationMs,
      });
      output.push({
        call,
        resultText: JSON.stringify(result),
        sseEvents: events,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : '工具执行异常';
      const durationMs = Date.now() - startedAt;
      finishToolCall({ id: record.id, status: 'error', error: message, durationMs });
      events.push({
        toolCallId: record.id,
        phase: 'error',
        toolName: call.name,
        round: input.round,
        error: message,
        durationMs,
      });
      output.push({
        call,
        resultText: JSON.stringify({ error: message }),
        sseEvents: events,
      });
    }
  }

  return output;
}
