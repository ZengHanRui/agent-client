import { randomUUID } from 'node:crypto';
import type {
  CreateScheduledTaskRequest,
  ScheduleKind,
  ScheduledTask,
  UpdateScheduledTaskRequest,
} from '@agent/shared';
import { all, one, run } from '../client.js';

interface ScheduleRow {
  id: string;
  name: string;
  prompt: string;
  kind: ScheduleKind;
  value: string;
  session_id: string | null;
  agent_id: string;
  enabled: number;
  last_run_at: string | null;
  last_status: 'success' | 'error' | 'running' | null;
  last_error: string | null;
  next_run_at: string | null;
  run_count: number;
  created_at: string;
  updated_at: string;
}

const COLUMNS = `id, name, prompt, kind, value, session_id, agent_id, enabled,
                 last_run_at, last_status, last_error, next_run_at, run_count,
                 created_at, updated_at`;

function toDto(row: ScheduleRow): ScheduledTask {
  return {
    id: row.id,
    name: row.name,
    prompt: row.prompt,
    kind: row.kind,
    value: row.value,
    sessionId: row.session_id,
    agentId: row.agent_id,
    enabled: row.enabled === 1,
    lastRunAt: row.last_run_at,
    lastStatus: row.last_status,
    lastError: row.last_error,
    nextRunAt: row.next_run_at,
    runCount: Number(row.run_count),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** 计算下一次触发时间。daily 用本地时区，符合「每天 9 点」的直觉。 */
export function computeNextRun(
  kind: ScheduleKind,
  value: string,
  from: Date = new Date(),
): string {
  if (kind === 'interval') {
    const minutes = Math.max(1, Number(value) || 30);
    return new Date(from.getTime() + minutes * 60_000).toISOString();
  }
  const match = /^(\d{1,2}):(\d{2})$/.exec(value.trim());
  const hour = Math.min(23, Math.max(0, match ? Number(match[1]) : 9));
  const minute = Math.min(59, Math.max(0, match ? Number(match[2]) : 0));
  const next = new Date(from);
  next.setHours(hour, minute, 0, 0);
  if (next.getTime() <= from.getTime()) next.setDate(next.getDate() + 1);
  return next.toISOString();
}

export function listSchedules(): ScheduledTask[] {
  return all<ScheduleRow>(
    `SELECT ${COLUMNS} FROM scheduled_tasks ORDER BY created_at DESC`,
  ).map(toDto);
}

export function getSchedule(id: string): ScheduledTask | null {
  const row = one<ScheduleRow>(
    `SELECT ${COLUMNS} FROM scheduled_tasks WHERE id = ?`,
    [id],
  );
  return row ? toDto(row) : null;
}

export function createSchedule(
  input: CreateScheduledTaskRequest,
): ScheduledTask {
  const id = randomUUID();
  const now = new Date();
  const iso = now.toISOString();
  run(
    `INSERT INTO scheduled_tasks
       (id, name, prompt, kind, value, session_id, agent_id, enabled,
        last_run_at, last_status, last_error, next_run_at, run_count, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?, 0, ?, ?)`,
    [
      id,
      input.name,
      input.prompt,
      input.kind,
      input.value,
      input.sessionId ?? null,
      input.agentId,
      input.enabled ? 1 : 0,
      input.enabled ? computeNextRun(input.kind, input.value, now) : null,
      iso,
      iso,
    ],
  );
  const created = getSchedule(id);
  if (!created) throw new Error('定时任务创建失败');
  return created;
}

export function updateSchedule(
  id: string,
  patch: UpdateScheduledTaskRequest,
): ScheduledTask | null {
  const existing = getSchedule(id);
  if (!existing) return null;
  const next = {
    name: patch.name ?? existing.name,
    prompt: patch.prompt ?? existing.prompt,
    kind: patch.kind ?? existing.kind,
    value: patch.value ?? existing.value,
    sessionId: patch.sessionId === undefined ? existing.sessionId : patch.sessionId,
    agentId: patch.agentId ?? existing.agentId,
    enabled: patch.enabled ?? existing.enabled,
  };
  const now = new Date();
  run(
    `UPDATE scheduled_tasks
        SET name = ?, prompt = ?, kind = ?, value = ?, session_id = ?,
            agent_id = ?, enabled = ?, next_run_at = ?, updated_at = ?
      WHERE id = ?`,
    [
      next.name,
      next.prompt,
      next.kind,
      next.value,
      next.sessionId,
      next.agentId,
      next.enabled ? 1 : 0,
      next.enabled ? computeNextRun(next.kind, next.value, now) : null,
      now.toISOString(),
      id,
    ],
  );
  return getSchedule(id);
}

export function deleteSchedule(id: string): boolean {
  const existing = getSchedule(id);
  if (!existing) return false;
  run('DELETE FROM scheduled_tasks WHERE id = ?', [id]);
  return true;
}

/** ticker 用：到点且未在运行中的任务。 */
export function listDueSchedules(nowIso: string): ScheduledTask[] {
  return all<ScheduleRow>(
    `SELECT ${COLUMNS} FROM scheduled_tasks
      WHERE enabled = 1
        AND (last_status IS NULL OR last_status <> 'running')
        AND (next_run_at IS NULL OR next_run_at <= ?)
      ORDER BY next_run_at ASC
      LIMIT 5`,
    [nowIso],
  ).map(toDto);
}

export function markScheduleRunning(id: string): void {
  run(
    `UPDATE scheduled_tasks
        SET last_status = 'running', last_run_at = ?, last_error = NULL, updated_at = ?
      WHERE id = ?`,
    [new Date().toISOString(), new Date().toISOString(), id],
  );
}

export function markScheduleResult(
  id: string,
  status: 'success' | 'error',
  error: string | null,
): void {
  const existing = getSchedule(id);
  if (!existing) return;
  const now = new Date();
  run(
    `UPDATE scheduled_tasks
        SET last_status = ?, last_error = ?, run_count = run_count + 1,
            next_run_at = ?, updated_at = ?
      WHERE id = ?`,
    [
      status,
      error,
      existing.enabled
        ? computeNextRun(existing.kind, existing.value, now)
        : null,
      now.toISOString(),
      id,
    ],
  );
}

/** 进程重启时把残留的 running 标记清掉，避免任务永远卡住。 */
export function resetStaleRunning(): void {
  run(
    `UPDATE scheduled_tasks SET last_status = 'error', last_error = '进程重启，上次执行被中断'
      WHERE last_status = 'running'`,
  );
}
