/**
 * 会话级工作区根解析。
 *
 * 每个会话可以绑定一个项目目录（绝对路径）。工具、文件树、终端与系统提示词
 * 都应以「该会话的根」为准，而不是全局 env.workspaceRoot。目录失效（被删/被移）
 * 时自动回退到默认工作区，避免整个会话不可用。
 */
import { statSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { env } from '../config/env.js';
import { getSession } from '../db/repositories/sessions.js';

function isDir(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** 校验并归一化用户提交的项目目录；不存在或非目录则抛错。 */
export function normalizeUserDir(raw: string): string {
  const value = raw.trim();
  if (value.length === 0) throw new Error('目录不能为空');
  const abs = isAbsolute(value) ? value : resolve(env.workspaceRoot, value);
  if (!isDir(abs)) throw new Error(`目录不存在或不可访问：${abs}`);
  return resolve(abs);
}

/** 解析某会话实际的工作区根：会话目录有效则用之，否则回退默认工作区。 */
export function workspaceRootFor(sessionId: string): string {
  const session = getSession(sessionId);
  const dir = session?.workspaceDir ?? null;
  if (dir && isDir(dir)) return resolve(dir);
  return env.workspaceRoot;
}
