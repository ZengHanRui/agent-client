import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { resolveApproval } from '../../agent/approvals.js';
import { AppError } from '../errors.js';

const ResolveSchema = z.object({ approved: z.boolean() });

/**
 * 前端对 `ask` 类工具的审批回执。
 * 审批本身是内存态的：超时、对话中止或进程重启后返回 404，不会误放行。
 */
export async function registerApprovalRoutes(app: FastifyInstance): Promise<void> {
  app.post('/api/approvals/:id', async (request) => {
    const params = request.params as { id?: string };
    const parsed = ResolveSchema.safeParse(request.body);
    if (!parsed.success) {
      throw new AppError(
        'INVALID_REQUEST',
        '请求体需要 { approved: boolean }',
        400,
        parsed.error.flatten(),
      );
    }
    if (!params.id) throw new AppError('INVALID_REQUEST', '缺少审批 ID');
    if (!resolveApproval(params.id, parsed.data.approved)) {
      throw new AppError('NOT_FOUND', '审批不存在或已超时', 404);
    }
    return { ok: true };
  });
}
