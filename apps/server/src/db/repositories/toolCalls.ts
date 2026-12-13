import { randomUUID } from 'node:crypto';
import type { SimpleToolCall } from '@agent/shared';
import { all, run } from '../client.js';

interface ToolRow {
  id: string;
  message_id: string;
  session_id: string;
  tool_name: string;
  arguments: string;
  result: string | null;
  status: 'pending' | 'running' | 'success' | 'error';
  error: string | null;
  round: number;
  duration_ms: number | null;
  started_at: string;
  finished_at: string | null;
}

const COLUMNS = `id, message_id, session_id, tool_name, arguments, result,
                 status, error, round, duration_ms, started_at, finished_at`;

function parseJson(raw: string | null, fallback: unknown): unknown {
  if (raw === null) return fallback;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return fallback;
  }
}

function toDto(row: ToolRow): SimpleToolCall {
  return {
    id: row.id,
    messageId: row.message_id,
    sessionId: row.session_id,
    toolName: row.tool_name,
    arguments: parseJson(row.arguments, {}) as Record<string, unknown>,
    result: parseJson(row.result, null),
    status: row.status,
    error: row.error,
    round: Number(row.round),
    durationMs: row.duration_ms === null ? null : Number(row.duration_ms),
    startedAt: row.started_at,
    finishedAt: row.finished_at,
  };
}

export function createToolCall(input: {
  messageId: string;
  sessionId: string;
  toolName: string;
  args: Record<string, unknown>;
  round: number;
}): SimpleToolCall {
  const id = randomUUID();
  const now = new Date().toISOString();
  run(
    `INSERT INTO tool_calls
       (id, message_id, session_id, tool_name, arguments, result, status, error, round, duration_ms, started_at, finished_at)
     VALUES (?, ?, ?, ?, ?, NULL, 'running', NULL, ?, NULL, ?, NULL)`,
    [
      id,
      input.messageId,
      input.sessionId,
      input.toolName,
      JSON.stringify(input.args),
      input.round,
      now,
    ],
  );
  const created = one(id);
  if (!created) throw new Error('工具调用记录创建失败');
  return created;
}

function one(id: string): SimpleToolCall | null {
  const row = all<ToolRow>(`SELECT ${COLUMNS} FROM tool_calls WHERE id = ?`, [
    id,
  ])[0];
  return row ? toDto(row) : null;
}

export function finishToolCall(input: {
  id: string;
  status: 'success' | 'error';
  result?: unknown;
  error?: string;
  durationMs: number;
}): void {
  run(
    `UPDATE tool_calls
        SET status = ?, result = ?, error = ?, duration_ms = ?, finished_at = ?
      WHERE id = ?`,
    [
      input.status,
      input.result === undefined ? null : JSON.stringify(input.result),
      input.error ?? null,
      input.durationMs,
      new Date().toISOString(),
      input.id,
    ],
  );
}

export function listToolCalls(sessionId: string): SimpleToolCall[] {
  return all<ToolRow>(
    `SELECT ${COLUMNS} FROM tool_calls WHERE session_id = ? ORDER BY round, started_at`,
    [sessionId],
  ).map(toDto);
}

export function listToolCallsByMessage(messageId: string): SimpleToolCall[] {
  return all<ToolRow>(
    `SELECT ${COLUMNS} FROM tool_calls WHERE message_id = ? ORDER BY round, started_at`,
    [messageId],
  ).map(toDto);
}

/** 中止时把残留的 running 记录收尾，避免僵尸卡片。 */
export function markRunningAsError(sessionId: string, error: string): void {
  run(
    `UPDATE tool_calls
        SET status = 'error', error = ?, finished_at = ?
      WHERE session_id = ? AND status IN ('pending','running')`,
    [error, new Date().toISOString(), sessionId],
  );
}
