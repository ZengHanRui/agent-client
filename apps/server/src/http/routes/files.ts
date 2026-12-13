import type { FastifyInstance } from 'fastify';
import {
  UploadFileRequestSchema,
  type SimpleFile,
} from '@agent/shared';
import { handleUpload } from '../../files/upload.js';
import { getSession } from '../../db/repositories/sessions.js';
import {
  deleteFile,
  getExtractedText,
  getFileDto,
  listFiles,
} from '../../db/repositories/files.js';
import { AppError } from '../errors.js';

interface IdParams {
  id: string;
}

export async function registerFileRoutes(app: FastifyInstance): Promise<void> {
  app.post('/api/files', async (request): Promise<SimpleFile> => {
    const parsed = UploadFileRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      throw new AppError(
        'INVALID_REQUEST',
        '上传参数不合法（需要 name / mimeType / dataBase64）',
        400,
        parsed.error.flatten(),
      );
    }
    if (parsed.data.sessionId && !getSession(parsed.data.sessionId)) {
      throw new AppError('NOT_FOUND', '关联会话不存在', 404);
    }
    return handleUpload(parsed.data);
  });

  app.get('/api/files', async (request): Promise<SimpleFile[]> => {
    const query = request.query as { sessionId?: string };
    return listFiles(query.sessionId ?? null);
  });

  app.get<{ Params: IdParams }>(
    '/api/files/:id',
    async (request): Promise<SimpleFile> => {
      const file = getFileDto(request.params.id);
      if (!file) throw new AppError('NOT_FOUND', '文件不存在', 404);
      return file;
    },
  );

  app.get<{ Params: IdParams }>(
    '/api/files/:id/content',
    async (request): Promise<{ id: string; text: string | null }> => {
      const file = getFileDto(request.params.id);
      if (!file) throw new AppError('NOT_FOUND', '文件不存在', 404);
      return { id: file.id, text: getExtractedText(file.id) };
    },
  );

  app.delete<{ Params: IdParams }>(
    '/api/files/:id',
    async (request): Promise<{ ok: boolean }> => {
      const removed = deleteFile(request.params.id);
      if (!removed) throw new AppError('NOT_FOUND', '文件不存在', 404);
      return { ok: true };
    },
  );
}
