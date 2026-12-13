import type { FastifyInstance } from 'fastify';
import {
  EchoRequestSchema,
  type EchoResponse,
  type HealthResponse,
} from '@agent/shared';
import { env } from '../../config/env.js';
import { AppError } from '../errors.js';

const startedAt = Date.now();

export async function registerHealthRoutes(app: FastifyInstance): Promise<void> {
  app.get('/api/health', async (): Promise<HealthResponse> => ({
    status: 'ok',
    schemaVersion: env.schemaVersion,
    storageMode: env.secretStore,
    uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000),
    timestamp: new Date().toISOString(),
  }));

  /**
   * 阶段 1 的契约验证端点：用 shared 的 Zod schema 校验请求体，
   * 非法输入会命中统一错误体，而不是 500 裸栈。
   */
  app.post('/api/health/echo', async (request): Promise<EchoResponse> => {
    const parsed = EchoRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      throw new AppError(
        'INVALID_REQUEST',
        '请求体校验失败：message 为 1~200 字符，kind 为 ping | probe',
        400,
        parsed.error.flatten(),
      );
    }
    return {
      message: parsed.data.message,
      kind: parsed.data.kind,
      receivedAt: new Date().toISOString(),
      storageMode: env.secretStore,
    };
  });
}
