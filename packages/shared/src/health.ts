import { z } from 'zod';

export const StorageModeSchema = z.enum(['plain', 'encrypted']);
export type StorageMode = z.infer<typeof StorageModeSchema>;

export const HealthResponseSchema = z.object({
  status: z.literal('ok'),
  schemaVersion: z.string(),
  storageMode: StorageModeSchema,
  uptimeSeconds: z.number(),
  timestamp: z.string(),
});
export type HealthResponse = z.infer<typeof HealthResponseSchema>;

export const EchoKindSchema = z.enum(['ping', 'probe']);
export type EchoKind = z.infer<typeof EchoKindSchema>;

/** 阶段 1 用于验证「前后端复用同一份 Zod 契约 + 统一错误体」。 */
export const EchoRequestSchema = z.object({
  message: z.string().min(1).max(200),
  kind: EchoKindSchema.default('ping'),
});
export type EchoRequest = z.infer<typeof EchoRequestSchema>;

export const EchoResponseSchema = z.object({
  message: z.string(),
  kind: EchoKindSchema,
  receivedAt: z.string(),
  storageMode: StorageModeSchema,
});
export type EchoResponse = z.infer<typeof EchoResponseSchema>;
