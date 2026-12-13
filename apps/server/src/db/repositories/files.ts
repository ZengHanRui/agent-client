import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { SimpleFile } from '@agent/shared';
import { env } from '../../config/env.js';
import { all, one, run } from '../client.js';

interface FileRow {
  id: string;
  session_id: string | null;
  name: string;
  mime_type: string;
  size: number;
  storage_path: string;
  extracted_text: string | null;
  status: 'ready' | 'failed';
  created_at: string;
}

const COLUMNS = `id, session_id, name, mime_type, size, storage_path,
                 extracted_text, status, created_at`;

function toDto(row: FileRow): SimpleFile {
  return {
    id: row.id,
    sessionId: row.session_id,
    name: row.name,
    mimeType: row.mime_type,
    size: Number(row.size),
    status: row.status,
    hasExtractedText:
      row.extracted_text !== null && row.extracted_text.length > 0,
    createdAt: row.created_at,
  };
}

export function uploadDir(): string {
  return join(env.dataDir, 'uploads');
}

export function createFile(input: {
  name: string;
  mimeType: string;
  bytes: Buffer;
  extractedText: string | null;
  sessionId: string | null;
}): SimpleFile {
  const id = randomUUID();
  const now = new Date().toISOString();
  // 只用随机 ID 作磁盘文件名，绝不保留用户原始路径
  const relativePath = join('uploads', `${id}.bin`);
  const absolutePath = join(env.dataDir, relativePath);
  mkdirSync(dirname(absolutePath), { recursive: true });
  writeFileSync(absolutePath, input.bytes);

  run(
    `INSERT INTO files
       (id, session_id, name, mime_type, size, storage_path, extracted_text, status, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'ready', ?)`,
    [
      id,
      input.sessionId,
      input.name,
      input.mimeType,
      input.bytes.length,
      relativePath,
      input.extractedText,
      now,
    ],
  );
  const row = one<FileRow>(`SELECT ${COLUMNS} FROM files WHERE id = ?`, [id]);
  if (!row) throw new Error('文件记录创建失败');
  return toDto(row);
}

export function getFile(id: string): FileRow | null {
  return one<FileRow>(`SELECT ${COLUMNS} FROM files WHERE id = ?`, [id]);
}

export function getFileDto(id: string): SimpleFile | null {
  const row = getFile(id);
  return row ? toDto(row) : null;
}

export function listFiles(sessionId: string | null): SimpleFile[] {
  const rows = sessionId
    ? all<FileRow>(
        `SELECT ${COLUMNS} FROM files WHERE session_id = ? ORDER BY created_at DESC`,
        [sessionId],
      )
    : all<FileRow>(`SELECT ${COLUMNS} FROM files ORDER BY created_at DESC`);
  return rows.map(toDto);
}

export function getExtractedText(id: string): string | null {
  const row = one<Pick<FileRow, 'extracted_text'>>(
    'SELECT extracted_text FROM files WHERE id = ?',
    [id],
  );
  return row?.extracted_text ?? null;
}

export function deleteFile(id: string): boolean {
  const row = getFile(id);
  if (!row) return false;
  const absolutePath = join(env.dataDir, row.storage_path);
  if (existsSync(absolutePath)) rmSync(absolutePath, { force: true });
  run('DELETE FROM files WHERE id = ?', [id]);
  return true;
}

/** 删除会话时清掉磁盘文件（由 sessions 仓储调用）。 */
export function deleteFilesBySession(sessionId: string): void {
  const rows = all<Pick<FileRow, 'storage_path'>>(
    'SELECT storage_path FROM files WHERE session_id = ?',
    [sessionId],
  );
  for (const row of rows) {
    const absolutePath = join(env.dataDir, row.storage_path);
    if (existsSync(absolutePath)) rmSync(absolutePath, { force: true });
  }
}
