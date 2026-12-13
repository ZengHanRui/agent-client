import type { FastifyInstance } from 'fastify';
import {
  CreateScheduledTaskRequestSchema,
  UpdateScheduledTaskRequestSchema,
  type ScheduleKind,
} from '@agent/shared';
import {
  createSchedule,
  deleteSchedule,
  getSchedule,
  listSchedules,
  markScheduleResult,
  markScheduleRunning,
  updateSchedule,
} from '../../db/repositories/schedules.js';
import { runScheduledTask } from '../../schedules/runner.js';
import { AppError } from '../errors.js';

function assertValue(kind: ScheduleKind, value: string): void {
  if (kind === 'interval') {
    const minutes = Number(value);
    if (!Number.isFinite(minutes) || minutes < 1 || minutes > 10_080) {
      throw new AppError(
        'INVALID_REQUEST',
        'interval 的 value 必须是 1–10080 之间的分钟数',
      );
    }
    return;
  }
  const match = /^(\d{1,2}):(\d{2})$/.exec(value.trim());
  if (!match) {
    throw new AppError('INVALID_REQUEST', 'daily 的 value 必须是 HH:MM');
  }
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour > 23 || minute > 59) {
    throw new AppError(
      'INVALID_REQUEST',
      'daily 的时间必须在 00:00–23:59 之间',
    );
  }
}

export async function registerScheduleRoutes(
  app: FastifyInstance,
): Promise<void> {
  app.get('/api/schedules', async () => listSchedules());

  app.post('/api/schedules', async (request) => {
    const parsed = CreateScheduledTaskRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      throw new AppError(
        'INVALID_REQUEST',
        '定时任务参数不合法（需要 name / prompt / kind / value）',
        400,
        parsed.error.flatten(),
      );
    }
    assertValue(parsed.data.kind, parsed.data.value);
    return createSchedule(parsed.data);
  });

  app.patch('/api/schedules/:id', async (request) => {
    const params = request.params as { id?: string };
    if (!params.id) throw new AppError('INVALID_REQUEST', '缺少任务 ID');
    const parsed = UpdateScheduledTaskRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      throw new AppError(
        'INVALID_REQUEST',
        '更新参数不合法',
        400,
        parsed.error.flatten(),
      );
    }
    if (parsed.data.kind && parsed.data.value) {
      assertValue(parsed.data.kind, parsed.data.value);
    }
    const updated = updateSchedule(params.id, parsed.data);
    if (!updated) throw new AppError('NOT_FOUND', '定时任务不存在', 404);
    return updated;
  });

  app.delete('/api/schedules/:id', async (request) => {
    const params = request.params as { id?: string };
    if (!params.id) throw new AppError('INVALID_REQUEST', '缺少任务 ID');
    if (!deleteSchedule(params.id)) {
      throw new AppError('NOT_FOUND', '定时任务不存在', 404);
    }
    return { ok: true };
  });

  /** 立即执行一次（不改 cron，执行完按正常周期推进 next_run_at）。 */
  app.post('/api/schedules/:id/run', async (request) => {
    const params = request.params as { id?: string };
    if (!params.id) throw new AppError('INVALID_REQUEST', '缺少任务 ID');
    const task = getSchedule(params.id);
    if (!task) throw new AppError('NOT_FOUND', '定时任务不存在', 404);
    if (task.lastStatus === 'running') {
      throw new AppError('INVALID_REQUEST', '该任务正在执行中', 409);
    }
    markScheduleRunning(task.id);
    try {
      const result = await runScheduledTask(task);
      markScheduleResult(task.id, result.status, result.error);
      return { ok: true, ...result };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      markScheduleResult(task.id, 'error', message);
      throw new AppError('INTERNAL_ERROR', message, 500);
    }
  });
}
