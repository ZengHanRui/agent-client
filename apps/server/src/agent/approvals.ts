/**
 * 工具审批：`ask` 类工具执行前挂起，等前端点「允许 / 拒绝」。
 * 哪些工具是 ask 由 Agent 预设决定：Build 下为全部工具，general 下为 bash。
 *
 * 单进程内存实现：审批请求只在「当前这条 SSE 连接」的生命周期内有效。
 * 超时、客户端断开、用户中止对话都会 resolve(false)，不会留下悬挂 Promise。
 */
import { randomUUID } from 'node:crypto';
import { env } from '../config/env.js';
import type { SseWriter } from '../events/encode.js';

export type ApprovalOutcome = 'approved' | 'rejected' | 'timeout' | 'aborted';

interface PendingApproval {
  id: string;
  sessionId: string;
  toolName: string;
  resolve: (outcome: ApprovalOutcome) => void;
}

const pending = new Map<string, PendingApproval>();

export function requestApproval(input: {
  sessionId: string;
  toolName: string;
  args: Record<string, unknown>;
  writer: SseWriter;
  signal?: AbortSignal;
}): Promise<ApprovalOutcome> {
  const id = randomUUID();
  const expiresAt = new Date(Date.now() + env.approvalTimeoutMs).toISOString();

  return new Promise<ApprovalOutcome>((resolve) => {
    let settled = false;
    const state: { timer: NodeJS.Timeout | null } = { timer: null };

    const finish = (outcome: ApprovalOutcome): void => {
      if (settled) return;
      settled = true;
      if (state.timer) clearTimeout(state.timer);
      pending.delete(id);
      input.signal?.removeEventListener('abort', onAbort);
      resolve(outcome);
    };

    const onAbort = (): void => finish('aborted');

    state.timer = setTimeout(() => finish('timeout'), env.approvalTimeoutMs);
    state.timer.unref?.();
    pending.set(id, {
      id,
      sessionId: input.sessionId,
      toolName: input.toolName,
      resolve: finish,
    });

    if (input.signal) {
      if (input.signal.aborted) {
        finish('aborted');
        return;
      }
      input.signal.addEventListener('abort', onAbort, { once: true });
    }

    input.writer.send('approval', {
      approvalId: id,
      toolName: input.toolName,
      arguments: input.args,
      expiresAt,
    });
  });
}

/** 前端批准/拒绝；返回 false 表示该审批已超时或不存在。 */
export function resolveApproval(id: string, approved: boolean): boolean {
  const item = pending.get(id);
  if (!item) return false;
  item.resolve(approved ? 'approved' : 'rejected');
  return true;
}

/** 中止对话时调用：把所有等待中的审批按「已中止」处理。 */
export function cancelApprovals(sessionId: string): void {
  for (const item of [...pending.values()]) {
    if (item.sessionId !== sessionId) continue;
    item.resolve('aborted');
  }
}

export function pendingApprovalCount(): number {
  return pending.size;
}
