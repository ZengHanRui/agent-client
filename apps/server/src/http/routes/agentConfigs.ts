import type { FastifyInstance } from 'fastify';
import {
  UpdateAgentConfigBodySchema,
  type AgentConfig,
} from '@agent/shared';
import {
  getConfig,
  getDefaultConfig,
  listConfigs,
  updateConfig,
} from '../../db/repositories/agentConfigs.js';
import { AppError } from '../errors.js';

interface IdParams {
  id: string;
}

export async function registerAgentConfigRoutes(
  app: FastifyInstance,
): Promise<void> {
  app.get('/api/agent-configs', async (): Promise<AgentConfig[]> => listConfigs());

  app.get('/api/agent-configs/default', async (): Promise<AgentConfig> =>
    getDefaultConfig(),
  );

  app.get<{ Params: IdParams }>(
    '/api/agent-configs/:id',
    async (request): Promise<AgentConfig> => {
      const config = getConfig(request.params.id);
      if (!config) throw new AppError('NOT_FOUND', '配置不存在', 404);
      return config;
    },
  );

  app.put<{ Params: IdParams }>(
    '/api/agent-configs/:id',
    async (request): Promise<AgentConfig> => {
      const parsed = UpdateAgentConfigBodySchema.safeParse(request.body);
      if (!parsed.success) {
        throw new AppError(
          'INVALID_REQUEST',
          '配置参数不合法（temperature 0~2，maxRounds 1~32）',
          400,
          parsed.error.flatten(),
        );
      }
      const updated = updateConfig(request.params.id, parsed.data);
      if (!updated) throw new AppError('NOT_FOUND', '配置不存在', 404);
      return updated;
    },
  );
}
