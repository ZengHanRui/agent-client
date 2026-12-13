/**
 * 极简调度器：每 30 秒扫一次「到点且未在运行」的任务。
 *
 * 不引 cron 库：只需要「每 N 分钟」与「每天 HH:MM」两种语义，
 * 自己算 next_run_at 比解析 cron 表达式更可控，也便于在 UI 上解释。
 */
import {
  listDueSchedules,
  markScheduleResult,
  markScheduleRunning,
  resetStaleRunning,
} from '../db/repositories/schedules.js';
import { runScheduledTask } from './runner.js';

const TICK_MS = 10_000;

let timer: NodeJS.Timeout | null = null;
let ticking = false;

export function startScheduler(): void {
  if (timer) return;
  resetStaleRunning();
  timer = setInterval(() => void tick(), TICK_MS);
  timer.unref?.();
  void tick();
}

export function stopScheduler(): void {
  if (timer) clearInterval(timer);
  timer = null;
}

export async function tick(): Promise<void> {
  if (ticking) return;
  ticking = true;
  try {
    const due = listDueSchedules(new Date().toISOString());
    for (const task of due) {
      markScheduleRunning(task.id);
      try {
        const result = await runScheduledTask(task);
        markScheduleResult(task.id, result.status, result.error);
      } catch (error) {
        markScheduleResult(
          task.id,
          'error',
          error instanceof Error ? error.message : String(error),
        );
      }
    }
  } finally {
    ticking = false;
  }
}
