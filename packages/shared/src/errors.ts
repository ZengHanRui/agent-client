import { z } from 'zod';

/** 全链路统一错误码。前端按 retryable 决定是否展示「重试」。 */
export const ErrorCodeSchema = z.enum([
  'INVALID_REQUEST',
  'INVALID_CONFIG',
  'NOT_FOUND',
  'IN_USE',
  'PROVIDER_AUTH',
  'PROVIDER_RATE_LIMIT',
  'PROVIDER_TIMEOUT',
  'UPSTREAM_ERROR',
  'MAX_ROUNDS_EXCEEDED',
  'TOOL_EXEC_FAILED',
  'FILE_TOO_LARGE',
  'FILE_TYPE_DENIED',
  'DB_ERROR',
  'ABORTED',
  'INTERNAL_ERROR',
]);
export type ErrorCode = z.infer<typeof ErrorCodeSchema>;

export const ErrorResponseBodySchema = z.object({
  code: ErrorCodeSchema,
  message: z.string(),
  details: z.unknown().optional(),
  retryable: z.boolean().optional(),
});
export type ErrorResponseBody = z.infer<typeof ErrorResponseBodySchema>;

export const ErrorResponseSchema = z.object({
  error: ErrorResponseBodySchema,
});
export type ErrorResponse = z.infer<typeof ErrorResponseSchema>;
