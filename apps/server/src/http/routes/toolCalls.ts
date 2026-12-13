import type { FastifyInstance } from 'fastify';
import type { SimpleToolCall } from '@agent/shared';
import {
  listToolCalls,
  listToolCallsByMessage,
} from '../../db/repositories/toolCalls.js';
import { getSession } from '../../db/repositories/sessions.js';
import { listToolNames } from '../../tools/registry.js';
import { AppError } from '../errors.js';

interface IdParams {
  id: string;
}

export async function registerToolCallRoutes(
  app: FastifyInstance,
): Promise<void> {
  app.get('/api/tools', async () => ({ tools: listToolNames() }));

  app.get<{ Params: IdParams }>(
    '/api/sessions/:id/tool-calls',
    async (request): Promise<SimpleToolCall[]> => {
      if (!getSession(request.params.id)) {
        throw new AppError('NOT_FOUND', '会话不存在', 404);
      }
      return listToolCalls(request.params.id);
    },
  );

  app.get('/api/tool-calls', async (request): Promise<SimpleToolCall[]> => {
    const query = request.query as { messageId?: string; sessionId?: string };
    if (query.messageId) return listToolCallsByMessage(query.messageId);
    if (query.sessionId) return listToolCalls(query.sessionId);
    throw new AppError('INVALID_REQUEST', '需要 messageId 或 sessionId', 400);
  });
}
