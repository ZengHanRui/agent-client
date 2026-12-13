import type { FastifyInstance } from 'fastify';
import {
  CONTEXT_BUDGET_PRESETS,
  SetContextBudgetRequestSchema,
} from '@agent/shared';
import { sessionContextUsage } from '../../agent/contextReport.js';
import { setContextBudget } from '../../agent/contextUsage.js';
import { AppError } from '../errors.js';

export async function registerContextRoutes(app: FastifyInstance): Promise<void> {
  /** 会话当前上下文占用（打开用量弹窗时拉一次，刷新页面后也能显示）。 */
  app.get('/api/sessions/:id/context', async (request) => {
    const { id } = request.params as { id: string };
    const usage = sessionContextUsage(id);
    if (!usage) throw new AppError('NOT_FOUND', `会话不存在: ${id}`, 404);
    return { usage, presets: CONTEXT_BUDGET_PRESETS };
  });

  /** 上下文窗口：本机偏好，存 app_meta，重启后仍在；会直接改变裁剪预算。 */
  app.put('/api/context/budget', async (request) => {
    const parsed = SetContextBudgetRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      throw new AppError(
        'INVALID_REQUEST',
        'contextTokens 需在 2000–2000000 之间',
        400,
        parsed.error.flatten(),
      );
    }
    return { contextTokens: setContextBudget(parsed.data.contextTokens) };
  });
}
