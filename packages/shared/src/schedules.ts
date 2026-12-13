import { z } from 'zod';

export const ScheduleKindSchema = z.enum(['interval', 'daily']);
export type ScheduleKind = z.infer<typeof ScheduleKindSchema>;

/**
 * 定时任务：按「每 N 分钟」或「每天 HH:MM」触发一次对话。
 * 执行结果写入 sessionId 指向的会话；为空时每次新建一个会话。
 */
export const ScheduledTaskSchema = z.object({
  id: z.string().uuid(),
  name: z.string(),
  prompt: z.string(),
  kind: ScheduleKindSchema,
  /** interval: 分钟数（字符串）；daily: "HH:MM" */
  value: z.string(),
  sessionId: z.string().nullable(),
  agentId: z.string(),
  enabled: z.boolean(),
  lastRunAt: z.string().nullable(),
  lastStatus: z.enum(['success', 'error', 'running']).nullable(),
  lastError: z.string().nullable(),
  nextRunAt: z.string().nullable(),
  runCount: z.number().int(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type ScheduledTask = z.infer<typeof ScheduledTaskSchema>;

export const CreateScheduledTaskRequestSchema = z.object({
  name: z.string().min(1).max(80),
  prompt: z.string().min(1).max(20_000),
  kind: ScheduleKindSchema.default('interval'),
  value: z.string().min(1).max(20),
  sessionId: z.string().uuid().nullable().optional(),
  agentId: z.string().min(1).max(64).default('auto'),
  enabled: z.boolean().default(true),
});
export type CreateScheduledTaskRequest = z.infer<
  typeof CreateScheduledTaskRequestSchema
>;

export const UpdateScheduledTaskRequestSchema =
  CreateScheduledTaskRequestSchema.partial();
export type UpdateScheduledTaskRequest = z.infer<
  typeof UpdateScheduledTaskRequestSchema
>;
