/**
 * 定时任务的无头执行：复用 runChat，但不依赖真实 HTTP 响应。
 *
 * runChat 需要 SseWriter 与 responseRaw（用于监听 close、注册 abort）。
 * 这里用「收集事件的空 writer + EventEmitter 冒充 ServerResponse」，
 * 由于 SseWriter 只用到 send/close，ServerResponse 只用到 on/off，替身足够安全。
 */
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ScheduledTask } from '@agent/shared';
import { runChat } from '../agent/ChatLoop.js';
import type { SseWriter } from '../events/encode.js';
import { createSession } from '../db/repositories/sessions.js';

class CaptureWriter {
  readonly events: Array<{ event: string; data: unknown }> = [];

  send(event: string, data: unknown): void {
    this.events.push({ event, data });
  }

  close(): void {
    /* 无连接可关 */
  }
}

export interface ScheduledRunResult {
  sessionId: string;
  status: 'success' | 'error';
  error: string | null;
}

export async function runScheduledTask(
  task: ScheduledTask,
): Promise<ScheduledRunResult> {
  const sessionId = task.sessionId ?? createSession(`定时 · ${task.name}`).id;
  const writer = new CaptureWriter();
  const raw = new EventEmitter() as unknown as ServerResponse;

  await runChat({
    sessionId,
    content: task.prompt,
    fileIds: [],
    agentId: task.agentId,
    clientRequestId: randomUUID(),
    writer: writer as unknown as SseWriter,
    responseRaw: raw,
    requestRaw: {} as IncomingMessage,
  });

  const errorEvent = writer.events.find((item) => item.event === 'error');
  const message = (errorEvent?.data as { message?: string } | undefined)?.message;
  if (message) return { sessionId, status: 'error', error: message };
  return { sessionId, status: 'success', error: null };
}
