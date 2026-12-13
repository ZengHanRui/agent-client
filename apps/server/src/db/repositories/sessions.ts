import { randomUUID } from 'node:crypto';
import type { SimpleSession, Team } from '@agent/shared';
import { all, one, rawRun, run, transaction } from '../client.js';
import { cloneDefaultConfig, deleteConfigIfOrphan } from './agentConfigs.js';
import { deleteFilesBySession } from './files.js';

interface SessionRow {
  id: string;
  title: string;
  agent_config_id: string | null;
  pinned: number;
  kind: 'solo' | 'team';
  team_json: string;
  workspace_dir: string | null;
  created_at: string;
  updated_at: string;
  message_count: number;
}

const SELECT = `
  SELECT s.id, s.title, s.agent_config_id, s.pinned, s.kind, s.team_json,
         s.workspace_dir, s.created_at, s.updated_at,
         (SELECT COUNT(*) FROM messages m WHERE m.session_id = s.id) AS message_count
    FROM sessions s
`;

function parseTeam(raw: string): Team | null {
  try {
    const parsed = JSON.parse(raw) as Team | null;
    return parsed && Array.isArray(parsed.members) && parsed.members.length > 0
      ? parsed
      : null;
  } catch {
    return null;
  }
}

function toDto(row: SessionRow): SimpleSession {
  const team = parseTeam(row.team_json);
  return {
    id: row.id,
    title: row.title,
    agentConfigId: row.agent_config_id,
    pinned: Number(row.pinned) === 1,
    messageCount: Number(row.message_count),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    kind: row.kind === 'team' && team !== null ? 'team' : 'solo',
    team: row.kind === 'team' ? team : null,
    workspaceDir: row.workspace_dir ?? null,
  };
}

export function listSessions(): SimpleSession[] {
  // 置顶优先，其余按最近更新
  return all<SessionRow>(
    `${SELECT} ORDER BY s.pinned DESC, s.updated_at DESC`,
  ).map(toDto);
}

export function setSessionPinned(id: string, pinned: boolean): SimpleSession | null {
  const existing = getSession(id);
  if (!existing) return null;
  run('UPDATE sessions SET pinned = ? WHERE id = ?', [pinned ? 1 : 0, id]);
  return getSession(id);
}

export function getSession(id: string): SimpleSession | null {
  const row = one<SessionRow>(`${SELECT} WHERE s.id = ?`, [id]);
  return row ? toDto(row) : null;
}

export function createSession(
  title = '新会话',
  workspaceDir: string | null = null,
): SimpleSession {
  return createSessionWithTeam(title, null, workspaceDir);
}

/** 创建群聊式团队会话：kind=team，团队成员整体存 team_json。 */
export function createTeamSession(
  title: string,
  team: Team,
  workspaceDir: string | null = null,
): SimpleSession {
  if (team.members.length === 0) throw new Error('团队至少需要一个成员');
  return createSessionWithTeam(title || team.name, team, workspaceDir);
}

function createSessionWithTeam(
  title: string,
  team: Team | null,
  workspaceDir: string | null,
): SimpleSession {
  const id = randomUUID();
  const now = new Date().toISOString();
  const config = cloneDefaultConfig();
  transaction(() => {
    rawRun(
      `INSERT INTO sessions
         (id, title, agent_config_id, kind, team_json, workspace_dir, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        title,
        config.id,
        team ? 'team' : 'solo',
        team ? JSON.stringify(team) : 'null',
        workspaceDir && workspaceDir.trim().length > 0 ? workspaceDir.trim() : null,
        now,
        now,
      ],
    );
  });
  const created = getSession(id);
  if (!created) throw new Error('会话创建后读取失败');
  return created;
}

export function renameSession(id: string, title: string): SimpleSession | null {
  run('UPDATE sessions SET title = ?, updated_at = ? WHERE id = ?', [
    title,
    new Date().toISOString(),
    id,
  ]);
  return getSession(id);
}

/** 设置会话的项目目录；null/空串表示恢复默认工作区。 */
export function setSessionWorkspace(
  id: string,
  workspaceDir: string | null,
): SimpleSession | null {
  const exists = one<{ id: string }>('SELECT id FROM sessions WHERE id = ?', [id]);
  if (!exists) return null;
  const value =
    workspaceDir && workspaceDir.trim().length > 0 ? workspaceDir.trim() : null;
  run('UPDATE sessions SET workspace_dir = ?, updated_at = ? WHERE id = ?', [
    value,
    new Date().toISOString(),
    id,
  ]);
  return getSession(id);
}

export function touchSession(id: string): void {
  run('UPDATE sessions SET updated_at = ? WHERE id = ?', [
    new Date().toISOString(),
    id,
  ]);
}

/** 首条用户消息自动成为会话标题（截断 30 字）。 */
const DEFAULT_TITLES = new Set(['新会话', '新任务', '']);

/**
 * 首条消息自动生成标题。
 * 只覆盖默认标题：用户建会话时显式起的名字不该被第一条消息冲掉。
 */
export function autoTitle(id: string, firstUserMessage: string): void {
  const current = one<{ title: string }>('SELECT title FROM sessions WHERE id = ?', [id]);
  if (!current) return;
  if (!DEFAULT_TITLES.has(current.title.trim())) return;
  const title = firstUserMessage.trim().slice(0, 30) || '新会话';
  run('UPDATE sessions SET title = ?, updated_at = ? WHERE id = ?', [
    title,
    new Date().toISOString(),
    id,
  ]);
}

export function deleteSession(id: string): boolean {
  const existing = one<{ id: string; agent_config_id: string | null }>(
    'SELECT id, agent_config_id FROM sessions WHERE id = ?',
    [id],
  );
  if (!existing) return false;
  deleteFilesBySession(id);
  transaction(() => {
    rawRun('DELETE FROM tool_calls WHERE session_id = ?', [id]);
    rawRun('DELETE FROM messages WHERE session_id = ?', [id]);
    rawRun('DELETE FROM files WHERE session_id = ?', [id]);
    rawRun('DELETE FROM sessions WHERE id = ?', [id]);
  });
  deleteConfigIfOrphan(existing.agent_config_id);
  return true;
}
