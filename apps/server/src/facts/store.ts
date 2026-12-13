import { randomUUID } from 'node:crypto';
import type {
  ConfirmedFact,
  CreateFactRequest,
  FactCacheStats,
  FactHit,
  FactMatch,
  FactScope,
} from '@agent/shared';
import { all, one, rawRun, run, transaction } from '../db/client.js';
import {
  estimateSavedTokens,
  keywordsOf,
  MATCH_THRESHOLD,
  normalizeText,
  scoreMatch,
} from './matcher.js';

interface FactRow {
  id: string;
  scope: FactScope;
  session_id: string | null;
  question: string;
  answer: string;
  normalized_key: string;
  keywords: string;
  source: ConfirmedFact['source'];
  expires_at: string | null;
  hit_count: number;
  revoked_at: string | null;
  created_at: string;
  updated_at: string;
}

interface HitRow {
  id: string;
  fact_id: string;
  session_id: string | null;
  query: string;
  score: number;
  match_type: FactMatch['matchType'];
  saved_tokens_estimate: number;
  created_at: string;
}

function toFact(row: FactRow): ConfirmedFact {
  let keywords: string[] = [];
  try { keywords = JSON.parse(row.keywords) as string[]; } catch { /* 容错 */ }
  return {
    id: row.id,
    scope: row.scope,
    sessionId: row.session_id,
    question: row.question,
    answer: row.answer,
    normalizedKey: row.normalized_key,
    keywords,
    source: row.source,
    expiresAt: row.expires_at,
    hitCount: row.hit_count,
    revokedAt: row.revoked_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toHit(row: HitRow): FactHit {
  return {
    id: row.id,
    factId: row.fact_id,
    sessionId: row.session_id,
    query: row.query,
    score: row.score,
    matchType: row.match_type,
    savedTokensEstimate: row.saved_tokens_estimate,
    createdAt: row.created_at,
  };
}

function isExpired(row: FactRow, now = Date.now()): boolean {
  if (!row.expires_at) return false;
  const t = Date.parse(row.expires_at);
  return Number.isFinite(t) && t <= now;
}

export function createFact(input: CreateFactRequest): ConfirmedFact {
  const id = randomUUID();
  const now = new Date().toISOString();
  const key = normalizeText(input.question);
  const keywords = keywordsOf(input.question);
  run(
    `INSERT INTO confirmed_facts
       (id, scope, session_id, question, answer, normalized_key, keywords, source,
        expires_at, hit_count, revoked_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, ?, ?)`,
    [
      id,
      input.scope,
      input.scope === 'session' ? input.sessionId : null,
      input.question,
      input.answer,
      key,
      JSON.stringify(keywords),
      input.source,
      input.expiresAt,
      now,
      now,
    ],
  );
  return toFact(
    one<FactRow>('SELECT * FROM confirmed_facts WHERE id = ?', [id]) as FactRow,
  );
}

export function listFacts(options: {
  includeRevoked?: boolean;
  sessionId?: string | null;
} = {}): ConfirmedFact[] {
  const rows = all<FactRow>(
    'SELECT * FROM confirmed_facts ORDER BY created_at DESC',
  );
  return rows
    .filter((r) => (options.includeRevoked ? true : !r.revoked_at && !isExpired(r)))
    .filter((r) =>
      r.scope === 'global' || !options.sessionId
        ? true
        : r.session_id === options.sessionId,
    )
    .map(toFact);
}

export function getFact(id: string): ConfirmedFact | null {
  const row = one<FactRow>('SELECT * FROM confirmed_facts WHERE id = ?', [id]);
  return row ? toFact(row) : null;
}

export function revokeFact(id: string): ConfirmedFact | null {
  const row = one<FactRow>('SELECT * FROM confirmed_facts WHERE id = ?', [id]);
  if (!row) return null;
  run(
    'UPDATE confirmed_facts SET revoked_at = ?, updated_at = ? WHERE id = ?',
    [new Date().toISOString(), new Date().toISOString(), id],
  );
  return getFact(id);
}

export function restoreFact(id: string): ConfirmedFact | null {
  const row = one<FactRow>('SELECT * FROM confirmed_facts WHERE id = ?', [id]);
  if (!row) return null;
  run(
    'UPDATE confirmed_facts SET revoked_at = NULL, updated_at = ? WHERE id = ?',
    [new Date().toISOString(), id],
  );
  return getFact(id);
}

/**
 * 找最佳匹配。只返回 active、未过期、作用域可见的候选；
 * 同分时优先 global、优先创建更早的（确定性）。
 */
export function findBestMatch(query: string, sessionId: string | null): FactMatch | null {
  const rows = all<FactRow>(
    `SELECT * FROM confirmed_facts
      WHERE revoked_at IS NULL
      ORDER BY created_at ASC`,
  );
  let best: { row: FactRow; score: number; matchType: FactMatch['matchType'] } | null = null;

  for (const row of rows) {
    if (isExpired(row)) continue;
    if (row.scope === 'session' && row.session_id !== sessionId) continue;
    let keywords: string[] = [];
    try { keywords = JSON.parse(row.keywords) as string[]; } catch { /* 容错 */ }
    const scored = scoreMatch(query, row.question, keywords);
    if (!scored) continue;
    if (
      !best ||
      scored.score > best.score ||
      (scored.score === best.score && row.scope === 'global' && best.row.scope !== 'global')
    ) {
      best = { row, score: scored.score, matchType: scored.matchType };
    }
  }
  if (!best) return null;
  return {
    factId: best.row.id,
    question: best.row.question,
    answer: best.row.answer,
    score: best.score,
    matchType: best.matchType,
  };
}

/** 记录命中并累加 hit_count；两件事放同一事务，避免出现「有审计没计数」。 */
export function recordHit(
  match: FactMatch,
  query: string,
  sessionId: string | null,
): FactHit {
  const id = randomUUID();
  const now = new Date().toISOString();
  const saved = estimateSavedTokens(match.answer, query);
  transaction(() => {
    // 事务内必须走 rawRun：run() 会立刻 persist 中间态，
    // 一旦第二条失败并 ROLLBACK，磁盘会与内存不一致。
    rawRun(
      `INSERT INTO fact_hits
         (id, fact_id, session_id, query, score, match_type, saved_tokens_estimate, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [id, match.factId, sessionId, query, match.score, match.matchType, saved, now],
    );
    rawRun('UPDATE confirmed_facts SET hit_count = hit_count + 1 WHERE id = ?', [match.factId]);
  });
  return {
    id,
    factId: match.factId,
    sessionId,
    query,
    score: match.score,
    matchType: match.matchType,
    savedTokensEstimate: saved,
    createdAt: now,
  };
}

export function listHits(limit = 50): FactHit[] {
  return all<HitRow>(
    'SELECT * FROM fact_hits ORDER BY created_at DESC LIMIT ?',
    [limit],
  ).map(toHit);
}

export function factStats(): FactCacheStats {
  const rows = all<FactRow>('SELECT * FROM confirmed_facts');
  const hitSum = one<{ n: number }>(
    'SELECT COALESCE(SUM(hit_count), 0) AS n FROM confirmed_facts',
  );
  return {
    total: rows.length,
    active: rows.filter((r) => !r.revoked_at && !isExpired(r)).length,
    revoked: rows.filter((r) => r.revoked_at !== null).length,
    expired: rows.filter((r) => !r.revoked_at && isExpired(r)).length,
    totalHits: hitSum?.n ?? 0,
    matchThreshold: MATCH_THRESHOLD,
  };
}

/** 从一对已落库消息生成确认事实；校验 role 与会话归属，防止串会话。 */
export function createFactFromMessage(options: {
  sessionId: string;
  userMessageId: string;
  assistantMessageId: string;
  scope: FactScope;
}): ConfirmedFact | null {
  const user = one<{ content: string; session_id: string; role: string }>(
    'SELECT content, session_id, role FROM messages WHERE id = ?',
    [options.userMessageId],
  );
  const assistant = one<{ content: string; session_id: string; role: string }>(
    'SELECT content, session_id, role FROM messages WHERE id = ?',
    [options.assistantMessageId],
  );
  if (
    !user || !assistant ||
    user.role !== 'user' || assistant.role !== 'assistant' ||
    user.session_id !== options.sessionId || assistant.session_id !== options.sessionId ||
    assistant.content.trim().length === 0
  ) {
    return null;
  }
  return createFact({
    question: user.content,
    answer: assistant.content,
    scope: options.scope,
    sessionId: options.scope === 'session' ? options.sessionId : null,
    source: 'chat',
    expiresAt: null,
  });
}
