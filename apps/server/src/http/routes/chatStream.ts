import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import {
  ChatStreamRequestSchema,
  type ChatStreamRequest,
} from '@agent/shared';
import { runChat } from '../../agent/ChatLoop.js';
import { SseWriter } from '../../events/encode.js';
import { abortChat } from '../../providers/registry.js';
import { getSession } from '../../db/repositories/sessions.js';
import { resolveTeamMentions, resolveTeamResponder, toAuthor } from '../../agent/team.js';
import { AppError } from '../errors.js';

/** POST /api/chat/stream：单通道 SSE，meta → delta… → done/error。 */
export async function registerChatStreamRoutes(
  app: FastifyInstance,
): Promise<void> {
  app.post('/api/chat/stream', async (request, reply) => {
    const parsed = ChatStreamRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      throw new AppError(
        'INVALID_REQUEST',
        '请求参数不合法（需要 sessionId / content / clientRequestId）',
        400,
        parsed.error.flatten(),
      );
    }
    const body: ChatStreamRequest = parsed.data;

    const session = getSession(body.sessionId);
    if (!session) {
      throw new AppError('NOT_FOUND', '会话不存在或已被删除', 404);
    }
    // 团队会话：@名字 指定发言人，未点名由队长回答；多点名时由第一个被点名者代表。
    const responder = session.team
      ? (() => {
          const member = resolveTeamResponder(session.team, body.content);
          const mentioned = resolveTeamMentions(session.team, body.content);
          return {
            author: toAuthor(member),
            systemPrompt: member.systemPrompt,
            // 分组点名：把同时被点名的成员告诉模型，由代表成员回答并按需 @ 接力
            mentions: mentioned
              .filter((item) => item.id !== member.id)
              .map((item) => toAuthor(item)),
          };
        })()
      : undefined;

    // 交给 raw 通道写 SSE，绕开 Fastify reply 的序列化与压缩
    reply.hijack();
    const raw = reply.raw;
    const writer = new SseWriter(raw);

    const onReqAborted = (): void => {
      abortChat(body.sessionId, body.clientRequestId);
    };
    raw.on('close', onReqAborted);

    try {
      await runChat({
        sessionId: body.sessionId,
        content: body.content,
        fileIds: body.fileIds,
        agentConfigId: body.agentConfigId,
        agentId: body.agentId,
        clientRequestId: body.clientRequestId,
        injectedPrompt: body.injectedPrompt,
        retryOf: body.retryOf,
        responder,
        writer,
        responseRaw: raw,
        requestRaw: request.raw,
      });
    } catch (error) {
      writer.send('error', {
        code: 'INTERNAL_ERROR',
        message:
          error instanceof Error ? error.message : '流式请求处理失败',
        retryable: false,
      });
    } finally {
      raw.off('close', onReqAborted);
      writer.close();
    }
  });

  /** 前端点「中止」时调用；会话内同一 clientRequestId 只会命中一次。 */
  app.post('/api/chat/abort', async (request) => {
    const parsed = ChatStreamRequestSchema.pick({
      sessionId: true,
      clientRequestId: true,
    }).safeParse(request.body);
    if (!parsed.success) {
      throw new AppError('INVALID_REQUEST', '缺少会话 ID 或请求 ID', 400);
    }
    const aborted = abortChat(
      parsed.data.sessionId,
      parsed.data.clientRequestId,
    );
    return { ok: aborted, clientRequestId: parsed.data.clientRequestId };
  });

  /** 前端发消息前取一个幂等键（也可自己生成 UUID）。 */
  app.get('/api/chat/request-id', async () => ({
    clientRequestId: randomUUID(),
  }));
}
