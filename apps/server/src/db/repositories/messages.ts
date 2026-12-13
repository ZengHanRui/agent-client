import { randomUUID } from 'node:crypto';
import type { MessageAuthor, MessageUsage, SimpleMessage } from '@agent/shared';
import { all, one, rawRun, run, transaction } from '../client.js';
import { clearTodos } from '../../tools/todo.js';

interface MessageRow {
  id: string;
  session_id: string;
  seq: number;
  role: 'user' | 'assistant';
  content: string;
  status: 'streaming' | 'complete' | 'interrupted' | 'error';
  error_code: string | null;
  file_ids: string;
  reasoning: string;
  usage_json: string;
  author_id: string | null;
  author_name: string | null;
  author_role: string | null;
  author_emoji: string | null;
  created_at: string;
}

const COLUMNS =
  'id, session_id, seq, role, content, status, error_code, file_ids, reasoning, usage_json, author_id, author_name, author_role, author_emoji, created_at';

function parseFileIds(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === 'string')
      : [];
  } catch {
    return [];
  }
}

function parseUsage(raw: string): MessageUsage | undefined {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (
      typeof parsed.promptTokens === 'number' &&
      typeof parsed.completionTokens === 'number'
    ) {
      return {
        promptTokens: parsed.promptTokens,
        completionTokens: parsed.completionTokens,
        ...(typeof parsed.reasoningMs === 'number'
          ? { reasoningMs: parsed.reasoningMs }
          : {}),
      };
    }
  } catch {
    /* 空或损坏都视为无用量 */
  }
  return undefined;
}

function toDto(row: MessageRow): SimpleMessage {
  return {
    id: row.id,
    sessionId: row.session_id,
    seq: Number(row.seq),
    role: row.role,
    content: row.content,
    status: row.status,
    errorCode: row.error_code,
    fileIds: parseFileIds(row.file_ids),
    createdAt: row.created_at,
    ...(row.reasoning ? { reasoning: row.reasoning } : {}),
    ...(parseUsage(row.usage_json) ? { usage: parseUsage(row.usage_json) } : {}),
    ...(row.author_id !== null && row.author_name !== null
      ? {
          author: {
            id: row.author_id,
            name: row.author_name,
            role: row.author_role ?? '',
            emoji: row.author_emoji ?? '🤖',
          },
        }
      : {}),
  };
}

export function listMessages(sessionId: string): SimpleMessage[] {
  return all<MessageRow>(
    `SELECT ${COLUMNS} FROM messages WHERE session_id = ? ORDER BY seq ASC`,
    [sessionId],
  ).map(toDto);
}

export function findByClientRequestId(
  sessionId: string,
  clientRequestId: string,
): SimpleMessage | null {
  const row = one<MessageRow>(
    `SELECT ${COLUMNS} FROM messages
      WHERE session_id = ? AND client_request_id = ? LIMIT 1`,
    [sessionId, clientRequestId],
  );
  return row ? toDto(row) : null;
}

export function nextSeq(sessionId: string): number {
  const row = one<{ max_seq: number | null }>(
    'SELECT MAX(seq) AS max_seq FROM messages WHERE session_id = ?',
    [sessionId],
  );
  return (row?.max_seq ?? 0) + 1;
}

export function insertUserMessage(
  sessionId: string,
  content: string,
  clientRequestId: string,
  fileIds: string[] = [],
): SimpleMessage {
  const id = randomUUID();
  const now = new Date().toISOString();
  transaction(() => {
    const seq = nextSeq(sessionId);
    rawRun(
      `INSERT INTO messages
         (id, session_id, seq, role, content, status, error_code, file_ids, client_request_id, created_at)
       VALUES (?, ?, ?, 'user', ?, 'complete', NULL, ?, ?, ?)`,
      [id, sessionId, seq, content, JSON.stringify(fileIds), clientRequestId, now],
    );
  });
  const inserted = one<MessageRow>(`SELECT ${COLUMNS} FROM messages WHERE id = ?`, [
    id,
  ]);
  if (!inserted) throw new Error('用户消息落库失败');
  return toDto(inserted);
}

export function insertAssistantPlaceholder(
  sessionId: string,
  author: MessageAuthor | null = null,
): SimpleMessage {
  const id = randomUUID();
  const now = new Date().toISOString();
  transaction(() => {
    const seq = nextSeq(sessionId);
    rawRun(
      `INSERT INTO messages
         (id, session_id, seq, role, content, status, error_code, file_ids,
          client_request_id, author_id, author_name, author_role, author_emoji, created_at)
       VALUES (?, ?, ?, 'assistant', '', 'streaming', NULL, '[]', NULL, ?, ?, ?, ?, ?)`,
      [
        id,
        sessionId,
        seq,
        author?.id ?? null,
        author?.name ?? null,
        author?.role ?? null,
        author?.emoji ?? null,
        now,
      ],
    );
  });
  const inserted = one<MessageRow>(`SELECT ${COLUMNS} FROM messages WHERE id = ?`, [
    id,
  ]);
  if (!inserted) throw new Error('助手占位消息落库失败');
  return toDto(inserted);
}

export function updateAssistantContent(
  id: string,
  content: string,
  status: 'streaming' | 'complete' | 'interrupted' | 'error',
  errorCode: string | null = null,
): void {
  run(
    'UPDATE messages SET content = ?, status = ?, error_code = ? WHERE id = ?',
    [content, status, errorCode, id],
  );
}

/** 流式思考落库（节流调用即可，刷新后仍可展开回看）。 */
export function updateAssistantReasoning(id: string, reasoning: string): void {
  run('UPDATE messages SET reasoning = ? WHERE id = ?', [reasoning.slice(0, 60_000), id]);
}

/** 回合结束写入真实 token 用量。 */
export function finalizeAssistantUsage(
  id: string,
  usage: MessageUsage,
): void {
  run('UPDATE messages SET usage_json = ? WHERE id = ?', [
    JSON.stringify(usage),
    id,
  ]);
}

export interface RewindResult {
  removedMessages: number;
  removedToolCalls: number;
  messages: SimpleMessage[];
}

/**
 * 把会话回退到某条消息：按 seq 删除锚点（可选）及其之后的全部消息，
 * 级联清掉这些助手消息的工具调用记录与 Todo 清单，最后刷新会话更新时间。
 *
 * 只删尾部，所以 seq 的连续性不受影响；文件记录与全局确认缓存不动
 * （文件仍可在输入框重新引用，事实缓存不属于某个会话）。
 * 锚点不存在返回 null，由路由转成 404。
 */
export function rewindMessages(
  sessionId: string,
  anchorId: string,
  includeAnchor: boolean,
): RewindResult | null {
  const anchor = one<{ seq: number }>(
    'SELECT seq FROM messages WHERE id = ? AND session_id = ?',
    [anchorId, sessionId],
  );
  if (!anchor) return null;

  const operator = includeAnchor ? '>=' : '>';
  const doomed = all<{ id: string }>(
    `SELECT id FROM messages WHERE session_id = ? AND seq ${operator} ?`,
    [sessionId, anchor.seq],
  );
  const ids = doomed.map((row) => row.id);
  let removedToolCalls = 0;

  if (ids.length > 0) {
    const placeholders = ids.map(() => '?').join(',');
    transaction(() => {
      const count = one<{ count: number }>(
        `SELECT COUNT(*) AS count FROM tool_calls
           WHERE session_id = ? AND message_id IN (${placeholders})`,
        [sessionId, ...ids],
      );
      removedToolCalls = count?.count ?? 0;
      rawRun(
        `DELETE FROM tool_calls WHERE session_id = ? AND message_id IN (${placeholders})`,
        [sessionId, ...ids],
      );
      rawRun(
        `DELETE FROM messages WHERE session_id = ? AND seq ${operator} ?`,
        [sessionId, anchor.seq],
      );
      rawRun('UPDATE sessions SET updated_at = ? WHERE id = ?', [
        new Date().toISOString(),
        sessionId,
      ]);
    });
    clearTodos(sessionId);
  }

  return {
    removedMessages: ids.length,
    removedToolCalls,
    messages: listMessages(sessionId),
  };
}

/**
 * 自动重试专用：丢弃 clientRequestId 对应的失败轮次（那条 user + 同轮 error 助手）。
 * 只允许清理「尾部失败轮」——user 之后不能夹着已完成的成功回复，
 * 否则说明这一轮其实成功了，重试不能把它删掉（verify-retry [2] 的安全边界）。
 *
 * 返回 true 表示清理成功，false 表示不满足条件（不存在 / 已完成 / 非尾部）。
 */
export function discardFailedTurn(
  sessionId: string,
  retryClientRequestId: string,
): boolean {
  const user = findByClientRequestId(sessionId, retryClientRequestId);
  if (!user || user.role !== 'user') return false;

  const after = all<MessageRow>(
    `SELECT ${COLUMNS} FROM messages
      WHERE session_id = ? AND seq > ? ORDER BY seq ASC`,
    [sessionId, user.seq],
  );
  // 这一轮必须至少有一条助手消息，且全部处于 error（没有成功内容）
  const assistants = after.filter((row) => row.role === 'assistant');
  if (assistants.length === 0) return false;
  if (assistants.some((row) => row.status !== 'error')) return false;
  // user 之后不能有多余的下一轮 user（说明不是尾部）
  if (after.some((row) => row.role === 'user')) return false;

  rewindMessages(sessionId, user.id, true);
  return true;
}

export function isFirstUserMessage(sessionId: string): boolean {
  const row = one<{ count: number }>(
    "SELECT COUNT(*) AS count FROM messages WHERE session_id = ? AND role = 'user'",
    [sessionId],
  );
  return (row?.count ?? 0) <= 1;
}
