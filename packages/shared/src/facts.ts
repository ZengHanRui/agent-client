import { z } from 'zod';

/**
 * 「已确认事实」缓存：用户确认过的问答对落库，后续等价提问直接命中缓存返回，
 * 不再向 LLM 发起请求。宁可不命中，也不误命中（见 matcher.ts 的阈值与守门规则）。
 */

export const FactScopeSchema = z.enum(['global', 'session']);
export type FactScope = z.infer<typeof FactScopeSchema>;

export const ConfirmedFactSchema = z.object({
  id: z.string().uuid(),
  scope: FactScopeSchema,
  sessionId: z.string().uuid().nullable(),
  question: z.string().min(1),
  answer: z.string().min(1),
  normalizedKey: z.string(),
  keywords: z.array(z.string()),
  source: z.enum(['manual', 'chat', 'api']),
  expiresAt: z.string().nullable(),
  hitCount: z.number().int(),
  revokedAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type ConfirmedFact = z.infer<typeof ConfirmedFactSchema>;

export const CreateFactRequestSchema = z.object({
  question: z.string().min(1).max(2000),
  answer: z.string().min(1).max(20_000),
  scope: FactScopeSchema.default('global'),
  sessionId: z.string().uuid().nullable().default(null),
  /** 过期时间（ISO）；null 表示永不过期。 */
  expiresAt: z.string().datetime().nullable().default(null),
  source: z.enum(['manual', 'chat', 'api']).default('manual'),
});
export type CreateFactRequest = z.infer<typeof CreateFactRequestSchema>;

/** 从一对已落库消息直接生成确认事实（前端「存入缓存」按钮走这里）。 */
export const CreateFactFromMessageRequestSchema = z.object({
  sessionId: z.string().uuid(),
  userMessageId: z.string().uuid(),
  assistantMessageId: z.string().uuid(),
  scope: FactScopeSchema.default('global'),
});
export type CreateFactFromMessageRequest = z.infer<
  typeof CreateFactFromMessageRequestSchema
>;

export const FactMatchSchema = z.object({
  factId: z.string().uuid(),
  question: z.string(),
  answer: z.string(),
  score: z.number(),
  matchType: z.enum(['exact', 'keyword', 'fuzzy']),
});
export type FactMatch = z.infer<typeof FactMatchSchema>;

export const FactCacheStatsSchema = z.object({
  total: z.number().int(),
  active: z.number().int(),
  revoked: z.number().int(),
  expired: z.number().int(),
  totalHits: z.number().int(),
  matchThreshold: z.number(),
});
export type FactCacheStats = z.infer<typeof FactCacheStatsSchema>;

export const FactHitSchema = z.object({
  id: z.string().uuid(),
  factId: z.string().uuid(),
  sessionId: z.string().uuid().nullable(),
  query: z.string(),
  score: z.number(),
  matchType: z.enum(['exact', 'keyword', 'fuzzy']),
  savedTokensEstimate: z.number().int(),
  createdAt: z.string(),
});
export type FactHit = z.infer<typeof FactHitSchema>;

/** SSE 新增帧：命中缓存时先发它，前端据此显示「来自已确认缓存」徽标。 */
export const FactHitPayloadSchema = z.object({
  factId: z.string().uuid(),
  question: z.string(),
  score: z.number(),
  matchType: z.enum(['exact', 'keyword', 'fuzzy']),
  savedTokensEstimate: z.number().int(),
  providerCalled: z.literal(false),
});
export type FactHitPayload = z.infer<typeof FactHitPayloadSchema>;
