import { z } from 'zod';

export const AgentConfigDtoSchema = z.object({
  id: z.string().uuid(),
  name: z.string(),
  systemPrompt: z.string(),
  providerId: z.string().uuid().nullable(),
  model: z.string().nullable(),
  temperature: z.number().min(0).max(2),
  maxRounds: z.number().int().min(1).max(32),
  enabledTools: z.array(z.string()),
  isDefault: z.boolean(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type AgentConfigDto = z.infer<typeof AgentConfigDtoSchema>;

export const CreateAgentConfigRequestSchema = z.object({
  name: z.string().min(1).max(80),
  systemPrompt: z.string().max(20000).default(''),
  providerId: z.string().uuid().nullable().default(null),
  model: z.string().max(120).nullable().default(null),
  temperature: z.number().min(0).max(2).default(0.7),
  maxRounds: z.number().int().min(1).max(32).default(8),
  enabledTools: z.array(z.string()).default(['echo']),
  isDefault: z.boolean().default(false),
});
export type CreateAgentConfigRequest = z.infer<
  typeof CreateAgentConfigRequestSchema
>;

export const UpdateAgentConfigRequestSchema = z.object({
  name: z.string().min(1).max(80).optional(),
  systemPrompt: z.string().max(20000).optional(),
  providerId: z.string().uuid().nullable().optional(),
  model: z.string().max(120).nullable().optional(),
  temperature: z.number().min(0).max(2).optional(),
  maxRounds: z.number().int().min(1).max(32).optional(),
  enabledTools: z.array(z.string()).optional(),
  isDefault: z.boolean().optional(),
});
export type UpdateAgentConfigRequest = z.infer<
  typeof UpdateAgentConfigRequestSchema
>;
