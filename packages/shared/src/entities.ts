import { z } from 'zod';

export const MessageRoleSchema = z.enum(['user', 'assistant', 'system', 'tool']);
export type MessageRole = z.infer<typeof MessageRoleSchema>;

export const MessageStatusSchema = z.enum([
  'streaming',
  'complete',
  'interrupted',
  'error',
]);
export type MessageStatus = z.infer<typeof MessageStatusSchema>;

export const ToolCallStatusSchema = z.enum([
  'pending',
  'running',
  'success',
  'error',
]);
export type ToolCallStatus = z.infer<typeof ToolCallStatusSchema>;

export const FileStatusSchema = z.enum(['uploading', 'ready', 'failed']);
export type FileStatus = z.infer<typeof FileStatusSchema>;

export const SessionDtoSchema = z.object({
  id: z.string().uuid(),
  title: z.string(),
  agentConfigId: z.string().uuid().nullable(),
  messageCount: z.number().int(),
  lastMessageAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type SessionDto = z.infer<typeof SessionDtoSchema>;

export const MessageDtoSchema = z.object({
  id: z.string().uuid(),
  sessionId: z.string().uuid(),
  seq: z.number().int(),
  role: MessageRoleSchema,
  content: z.string(),
  status: MessageStatusSchema,
  errorCode: z.string().nullable(),
  fileIds: z.array(z.string().uuid()),
  promptTokens: z.number().int().nullable(),
  completionTokens: z.number().int().nullable(),
  clientRequestId: z.string().nullable(),
  createdAt: z.string(),
});
export type MessageDto = z.infer<typeof MessageDtoSchema>;

export const ToolCallDtoSchema = z.object({
  id: z.string().uuid(),
  messageId: z.string().uuid(),
  sessionId: z.string().uuid(),
  toolName: z.string(),
  arguments: z.unknown(),
  result: z.unknown(),
  status: ToolCallStatusSchema,
  error: z.string().nullable(),
  round: z.number().int(),
  durationMs: z.number().int().nullable(),
  startedAt: z.string(),
  finishedAt: z.string().nullable(),
});
export type ToolCallDto = z.infer<typeof ToolCallDtoSchema>;

export const FileDtoSchema = z.object({
  id: z.string().uuid(),
  sessionId: z.string().uuid().nullable(),
  name: z.string(),
  mimeType: z.string(),
  size: z.number().int(),
  status: FileStatusSchema,
  hasExtractedText: z.boolean(),
  createdAt: z.string(),
});
export type FileDto = z.infer<typeof FileDtoSchema>;
