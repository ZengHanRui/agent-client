import 'fastify';

declare module 'fastify' {
  interface FastifyRequest {
    /** 阶段 3 起由 /api/chat/stream 写入，用于日志串联与幂等键关联。 */
    clientRequestId?: string;
  }
}
