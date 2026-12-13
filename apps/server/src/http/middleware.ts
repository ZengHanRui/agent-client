import type { FastifyInstance } from 'fastify';
import { redactUrl } from '../security/redact.js';

/**
 * 自定义请求日志：关闭 Fastify 内置 request logging，避免它把完整 URL
 * （可能含 query 中的 key）直接写进日志。请求体永远不记录。
 */
export function registerMiddleware(app: FastifyInstance): void {
  app.addHook('onRequest', async (request) => {
    request.log.info(
      {
        method: request.method,
        url: redactUrl(request.url),
      },
      'incoming request',
    );
  });
}
