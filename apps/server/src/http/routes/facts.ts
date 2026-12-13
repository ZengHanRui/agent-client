import type { FastifyInstance } from 'fastify';
import {
  CreateFactFromMessageRequestSchema,
  CreateFactRequestSchema,
} from '@agent/shared';
import {
  createFact,
  createFactFromMessage,
  factStats,
  findBestMatch,
  getFact,
  listFacts,
  listHits,
  restoreFact,
  revokeFact,
} from '../../facts/store.js';
import { AppError } from '../errors.js';

export async function registerFactRoutes(app: FastifyInstance): Promise<void> {
  app.get('/api/facts', async (request) => {
    const query = request.query as { includeRevoked?: string; sessionId?: string };
    return listFacts({
      includeRevoked: query.includeRevoked === 'true',
      sessionId: query.sessionId ?? null,
    });
  });

  app.get('/api/facts/stats', async () => factStats());

  app.get('/api/facts/hits', async (request) => {
    const query = request.query as { limit?: string };
    const limit = Math.min(Math.max(Number(query.limit) || 50, 1), 500);
    return listHits(limit);
  });

  /** 纯诊断：返回最佳匹配但不记审计、不消费缓存。 */
  app.post('/api/facts/match', async (request) => {
    const body = request.body as { query?: string; sessionId?: string } | null;
    if (typeof body?.query !== 'string' || body.query.trim().length === 0) {
      throw new AppError('INVALID_REQUEST', '缺少 query', 400);
    }
    return {
      query: body.query,
      match: findBestMatch(body.query, body.sessionId ?? null),
    };
  });

  app.post('/api/facts', async (request) => {
    const parsed = CreateFactRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      throw new AppError('INVALID_REQUEST', '确认事实参数不合法', 400, parsed.error.flatten());
    }
    return createFact(parsed.data);
  });

  /** 前端在助手气泡点「存入确认缓存」时调用。 */
  app.post('/api/facts/from-message', async (request) => {
    const parsed = CreateFactFromMessageRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      throw new AppError('INVALID_REQUEST', '消息 ID 不合法', 400, parsed.error.flatten());
    }
    const fact = createFactFromMessage(parsed.data);
    if (!fact) {
      throw new AppError(
        'NOT_FOUND',
        '未找到同会话内有效的 user/assistant 消息对，或助手内容为空',
        404,
      );
    }
    return fact;
  });

  app.delete('/api/facts/:id', async (request) => {
    const { id } = request.params as { id: string };
    const fact = revokeFact(id);
    if (!fact) throw new AppError('NOT_FOUND', `确认事实不存在: ${id}`, 404);
    return fact;
  });

  app.post('/api/facts/:id/restore', async (request) => {
    const { id } = request.params as { id: string };
    const fact = restoreFact(id);
    if (!fact) throw new AppError('NOT_FOUND', `确认事实不存在: ${id}`, 404);
    if (!getFact(id)) throw new AppError('NOT_FOUND', '恢复后读取失败', 404);
    return fact;
  });
}
