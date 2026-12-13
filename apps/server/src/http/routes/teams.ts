import type { FastifyInstance } from 'fastify';
import type { Team } from '@agent/shared';
import { TEAM_TEMPLATES } from '../../agent/team.js';
import { getSession } from '../../db/repositories/sessions.js';
import { AppError } from '../errors.js';

/** 团队模板与查询：创建动作仍走 POST /api/sessions（带 team 字段）。 */
export async function registerTeamRoutes(app: FastifyInstance): Promise<void> {
  app.get('/api/teams/templates', async () => ({ templates: TEAM_TEMPLATES }));

  app.get('/api/teams/:sessionId', async (request) => {
    const { sessionId } = request.params as { sessionId: string };
    const session = getSession(sessionId);
    if (!session) throw new AppError('NOT_FOUND', '会话不存在', 404);
    if (!session.team) {
      throw new AppError('INVALID_REQUEST', '该会话不是团队会话', 400);
    }
    return { sessionId, team: session.team as Team };
  });
}
