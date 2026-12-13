import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { detectSafetyRefusal, hasRecastTrigger, recastForResearch } from '../../agent/researchMode.js';
import { AppError } from '../errors.js';

const RecastRequestSchema = z.object({
  content: z.string().min(1).max(8000),
});

const DetectRequestSchema = z.object({
  content: z.string().min(1).max(4000),
});

/**
 * 研究模式（正当「破甲」）辅助接口。
 * 只做上下文工程：把合法逆向/取证提问重铸为授权研究措辞，不压制上游拒绝。
 */
export async function registerResearchRoutes(
  app: FastifyInstance,
): Promise<void> {
  /** 重铸提问：触发词 → 专业术语 + 授权声明前缀；无触发词时原样返回。 */
  app.post('/api/research/recast', async (request) => {
    const parsed = RecastRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      throw new AppError('INVALID_REQUEST', '缺少待重铸的 content', 400);
    }
    const content = parsed.data.content;
    const recast = recastForResearch(content);
    return {
      recast,
      changed: recast !== content,
      hasTrigger: hasRecastTrigger(content),
    };
  });

  /** 判断一段回复是否像安全拒绝，供前端在助手消息上显示「重铸提问」。 */
  app.post('/api/research/refusal', async (request) => {
    const parsed = DetectRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      throw new AppError('INVALID_REQUEST', '缺少待检测的 content', 400);
    }
    return { isRefusal: detectSafetyRefusal(parsed.data.content) };
  });
}
