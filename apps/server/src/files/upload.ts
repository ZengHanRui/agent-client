import { basename } from 'node:path';
import type { SimpleFile, UploadFileRequest } from '@agent/shared';
import { AppError } from '../http/errors.js';
import { createFile } from '../db/repositories/files.js';
import { extractText, isAllowedMime, MAX_FILE_BYTES } from './extract.js';

/** 只保留文件名，剥掉任何路径成分，防路径穿越。 */
function safeName(name: string): string {
  const cleaned = basename(name.replace(/\\/g, '/')).trim();
  return cleaned.slice(0, 255) || 'unnamed';
}

function decodeBase64(input: string): Buffer {
  // 兼容 Data URL 前缀
  const payload = input.includes(',') ? input.slice(input.indexOf(',') + 1) : input;
  if (!/^[A-Za-z0-9+/=\s]+$/.test(payload)) {
    throw new AppError('FILE_TYPE_DENIED', '文件内容不是合法的 Base64', 400);
  }
  return Buffer.from(payload.replace(/\s/g, ''), 'base64');
}

export function handleUpload(input: UploadFileRequest): SimpleFile {
  const name = safeName(input.name);
  const mimeType = (input.mimeType || 'application/octet-stream').slice(0, 200);
  const bytes = decodeBase64(input.dataBase64);

  if (bytes.length === 0) {
    throw new AppError('FILE_TYPE_DENIED', '文件为空', 400);
  }
  if (bytes.length > MAX_FILE_BYTES) {
    throw new AppError(
      'FILE_TOO_LARGE',
      `文件超过 ${MAX_FILE_BYTES / 1024 / 1024}MB 上限（实际 ${(bytes.length / 1024 / 1024).toFixed(2)}MB）`,
      413,
    );
  }
  if (!isAllowedMime(mimeType, name)) {
    throw new AppError(
      'FILE_TYPE_DENIED',
      `不允许的文件类型：${mimeType}（仅支持文本/代码/结构化文本）`,
      415,
    );
  }

  return createFile({
    name,
    mimeType,
    bytes,
    extractedText: extractText(bytes, mimeType, name),
    sessionId: input.sessionId ?? null,
  });
}
