import { z } from 'zod';

export const ProviderKindSchema = z.enum([
  'openai-compatible',
  'anthropic',
  'ollama',
]);
export type ProviderKind = z.infer<typeof ProviderKindSchema>;

export const ProviderStatusSchema = z.enum(['untested', 'ok', 'error']);
export type ProviderStatus = z.infer<typeof ProviderStatusSchema>;

/** 对外 DTO：永远不包含 apiKey 明文，只暴露 hasApiKey 与末四位。 */
export const ProviderDtoSchema = z.object({
  id: z.string().uuid(),
  name: z.string(),
  kind: ProviderKindSchema,
  baseUrl: z.string().url(),
  defaultModel: z.string().nullable(),
  hasApiKey: z.boolean(),
  keyTail: z.string().nullable(),
  extraHeaders: z.record(z.string()),
  status: ProviderStatusSchema,
  lastError: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type ProviderDto = z.infer<typeof ProviderDtoSchema>;

export const CreateProviderRequestSchema = z.object({
  name: z.string().min(1).max(80),
  kind: ProviderKindSchema,
  baseUrl: z.string().url(),
  defaultModel: z.string().max(120).nullable().optional(),
  apiKey: z.string().max(4096).optional(),
  extraHeaders: z.record(z.string()).default({}),
});
export type CreateProviderRequest = z.infer<typeof CreateProviderRequestSchema>;

/** PATCH 时省略 apiKey 表示「不修改」，不允许用空串清除。 */
export const UpdateProviderRequestSchema = z.object({
  name: z.string().min(1).max(80).optional(),
  kind: ProviderKindSchema.optional(),
  baseUrl: z.string().url().optional(),
  defaultModel: z.string().max(120).nullable().optional(),
  apiKey: z.string().min(1).max(4096).optional(),
  extraHeaders: z.record(z.string()).optional(),
});
export type UpdateProviderRequest = z.infer<typeof UpdateProviderRequestSchema>;
