import type { FastifyInstance } from 'fastify';
import {
  CreateSessionRequestSchema,
  PinSessionRequestSchema,
  RenameSessionRequestSchema,
  RewindSessionRequestSchema,
  SetSessionWorkspaceRequestSchema,
  type RewindSessionResponse,
  type SimpleMessage,
  type SimpleSession,
} from '@agent/shared';
import {
  createSession,
  createTeamSession,
  deleteSession,
  getSession,
  listSessions,
  renameSession,
  setSessionPinned,
  setSessionWorkspace,
} from '../../db/repositories/sessions.js';
import { normalizeUserDir } from '../../agent/workspaceRoot.js';
import { listMessages, rewindMessages } from '../../db/repositories/messages.js';
import { AppError } from '../errors.js';

interface IdParams {
  id: string;
}

export async function registerSessionRoutes(
  app: FastifyInstance,
): Promise<void> {
  app.get('/api/sessions', async (): Promise<SimpleSession[]> => listSessions());

  app.post('/api/sessions', async (request): Promise<SimpleSession> => {
    const parsed = CreateSessionRequestSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      throw new AppError('INVALID_REQUEST', '会话标题不合法', 400);
    }
    const rawDir = parsed.data.workspaceDir?.trim() ?? '';
    let workspaceDir: string | null = null;
    if (rawDir.length > 0) {
      try {
        workspaceDir = normalizeUserDir(rawDir);
      } catch (error) {
        throw new AppError(
          'INVALID_REQUEST',
          `项目目录无效：${error instanceof Error ? error.message : '未知错误'}`,
          400,
        );
      }
    }
    if (parsed.data.team) {
      return createTeamSession(
        parsed.data.title ?? parsed.data.team.name,
        parsed.data.team,
        workspaceDir,
      );
    }
    return createSession(parsed.data.title ?? '新会话', workspaceDir);
  });

  app.patch<{ Params: IdParams }>(
    '/api/sessions/:id',
    async (request): Promise<SimpleSession> => {
      const parsed = RenameSessionRequestSchema.safeParse(request.body);
      if (!parsed.success) {
        throw new AppError('INVALID_REQUEST', '标题不能为空', 400);
      }
      const updated = renameSession(request.params.id, parsed.data.title);
      if (!updated) throw new AppError('NOT_FOUND', '会话不存在', 404);
      return updated;
    },
  );

  app.put<{ Params: IdParams }>(
    '/api/sessions/:id/pin',
    async (request): Promise<SimpleSession> => {
      const parsed = PinSessionRequestSchema.safeParse(request.body);
      if (!parsed.success) {
        throw new AppError('INVALID_REQUEST', '需要 pinned 布尔值', 400);
      }
      const updated = setSessionPinned(request.params.id, parsed.data.pinned);
      if (!updated) throw new AppError('NOT_FOUND', '会话不存在', 404);
      return updated;
    },
  );

  app.put<{ Params: IdParams }>(
    '/api/sessions/:id/workspace',
    async (request): Promise<SimpleSession> => {
      const parsed = SetSessionWorkspaceRequestSchema.safeParse(request.body);
      if (!parsed.success) {
        throw new AppError('INVALID_REQUEST', '需要 workspaceDir（字符串或 null）', 400);
      }
      const raw = parsed.data.workspaceDir;
      let normalized: string | null = null;
      if (raw && raw.trim().length > 0) {
        try {
          normalized = normalizeUserDir(raw);
        } catch (error) {
          throw new AppError(
            'INVALID_REQUEST',
            `项目目录无效：${error instanceof Error ? error.message : '未知错误'}`,
            400,
          );
        }
      }
      const updated = setSessionWorkspace(request.params.id, normalized);
      if (!updated) throw new AppError('NOT_FOUND', '会话不存在', 404);
      return updated;
    },
  );

  app.delete<{ Params: IdParams }>(
    '/api/sessions/:id',
    async (request): Promise<{ ok: boolean; id: string }> => {
      const removed = deleteSession(request.params.id);
      if (!removed) throw new AppError('NOT_FOUND', '会话不存在', 404);
      return { ok: true, id: request.params.id };
    },
  );

  app.post<{ Params: IdParams }>(
    '/api/sessions/:id/rewind',
    async (request): Promise<RewindSessionResponse> => {
      const parsed = RewindSessionRequestSchema.safeParse(request.body);
      if (!parsed.success) {
        throw new AppError('INVALID_REQUEST', '需要合法的 messageId', 400);
      }
      const sessionId = request.params.id;
      if (!getSession(sessionId)) {
        throw new AppError('NOT_FOUND', '会话不存在', 404);
      }
      // 流式生成中不允许回退：否则会删到一半的 assistant 占位与工具记录
      const streaming = listMessages(sessionId).some((m) => m.status === 'streaming');
      if (streaming) {
        throw new AppError('IN_USE', '正在生成中，请先停止生成再回退', 409);
      }
      const result = rewindMessages(
        sessionId,
        parsed.data.messageId,
        parsed.data.includeAnchor,
      );
      if (!result) throw new AppError('NOT_FOUND', '锚点消息不存在', 404);
      return {
        ok: true,
        sessionId,
        removedMessages: result.removedMessages,
        removedToolCalls: result.removedToolCalls,
        messages: result.messages,
      };
    },
  );

  app.get<{ Params: IdParams }>(
    '/api/sessions/:id/messages',
    async (request): Promise<SimpleMessage[]> => {
      if (!getSession(request.params.id)) {
        throw new AppError('NOT_FOUND', '会话不存在', 404);
      }
      return listMessages(request.params.id);
    },
  );
}
