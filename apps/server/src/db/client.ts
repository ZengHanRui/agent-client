import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import initSqlJs, { type Database } from 'sql.js';
import { env } from '../config/env.js';
import { SCHEMA_SQL } from './schema.js';

export type BindValue = string | number | Uint8Array | null;

let database: Database | null = null;

function getDb(): Database {
  if (!database) throw new Error('数据库尚未初始化，请先 await initDb()');
  return database;
}

function resolveWasm(): string {
  const require = createRequire(import.meta.url);
  try {
    return join(dirname(require.resolve('sql.js/package.json')), 'dist');
  } catch {
    return join(env.repoRoot, 'node_modules', 'sql.js', 'dist');
  }
}

/** 把内存库导出为标准 SQLite 文件；每次写操作后调用，进程重启不丢数据。 */
export function persist(): void {
  if (!database) return;
  mkdirSync(dirname(env.dbPath), { recursive: true });
  writeFileSync(env.dbPath, Buffer.from(database.export()));
}

export function all<T>(sql: string, params: BindValue[] = []): T[] {
  const result = getDb().exec(sql, params);
  const first = result[0];
  if (!first) return [];
  return first.values.map((row) => {
    const record: Record<string, unknown> = {};
    first.columns.forEach((column, index) => {
      record[column] = row[index];
    });
    return record as T;
  });
}

export function one<T>(sql: string, params: BindValue[] = []): T | null {
  return all<T>(sql, params)[0] ?? null;
}

/** 幂等列迁移：旧库（阶段 2）没有这些列，逐条补齐。 */
function migrate(): void {
  const addColumn = (table: string, column: string, ddl: string): void => {
    const columns = all<{ name: string }>(`PRAGMA table_info(${table})`);
    if (!columns.some((item) => item.name === column)) {
      getDb().run(`ALTER TABLE ${table} ADD COLUMN ${ddl}`);
    }
  };
  addColumn('settings', 'kind', "kind TEXT NOT NULL DEFAULT 'openai-compatible'");
  addColumn('settings', 'research_mode', 'research_mode INTEGER NOT NULL DEFAULT 0');
  addColumn('sessions', 'agent_config_id', 'agent_config_id TEXT');
  addColumn('sessions', 'pinned', 'pinned INTEGER NOT NULL DEFAULT 0');
  addColumn('sessions', 'kind', "kind TEXT NOT NULL DEFAULT 'solo'");
  addColumn('sessions', 'team_json', "team_json TEXT NOT NULL DEFAULT 'null'");
  addColumn('sessions', 'workspace_dir', 'workspace_dir TEXT');
  addColumn('messages', 'file_ids', "file_ids TEXT NOT NULL DEFAULT '[]'");
  addColumn('messages', 'reasoning', "reasoning TEXT NOT NULL DEFAULT ''");
  addColumn('messages', 'usage_json', "usage_json TEXT NOT NULL DEFAULT '{}'");
  addColumn('messages', 'author_id', 'author_id TEXT');
  addColumn('messages', 'author_name', 'author_name TEXT');
  addColumn('messages', 'author_role', 'author_role TEXT');
  addColumn('messages', 'author_emoji', 'author_emoji TEXT');
  addColumn(
    'agent_configs',
    'reasoning_effort',
    "reasoning_effort TEXT NOT NULL DEFAULT 'off'",
  );

  // 确保默认配置存在
  const count = one<{ n: number }>(
    'SELECT COUNT(*) AS n FROM agent_configs WHERE is_default = 1',
  );
  if ((count?.n ?? 0) === 0) {
    const now = new Date().toISOString();
    getDb().run(
      `INSERT INTO agent_configs
         (id, name, system_prompt, model, temperature, max_rounds, enabled_tools, is_default, created_at, updated_at)
       VALUES (?, '默认配置', '', NULL, 0.7, 8, '["*"]', 1, ?, ?)`,
      ['00000000-0000-4000-8000-000000000001', now, now],
    );
  }
  // 阶段 5：引入 Agent 预设与 MCP/插件/Skill 后，旧的 ["echo"] 白名单
  // 会静默屏蔽所有新能力；只迁移恰好等于旧默认值的记录，不动用户显式配置。
  getDb().run(
    "UPDATE agent_configs SET enabled_tools = '[\"*\"]' WHERE enabled_tools = '[\"echo\"]'",
  );

  // 版本唯一来源在 env，避免文档/代码编号漂移
  getDb().run(
    'INSERT OR REPLACE INTO app_meta (key, value) VALUES (?, ?)',
    ['schema_version', env.schemaVersion],
  );
}

export async function initDb(): Promise<void> {
  const wasmDir = resolveWasm();
  const SQL = await initSqlJs({
    locateFile: (file: string) => join(wasmDir, file),
  });
  mkdirSync(dirname(env.dbPath), { recursive: true });
  database = existsSync(env.dbPath)
    ? new SQL.Database(readFileSync(env.dbPath))
    : new SQL.Database();
  database.run('PRAGMA foreign_keys = ON;');
  database.exec(SCHEMA_SQL);
  migrate();
  persist();
}

/** 执行写语句但不落盘，供事务内批量调用。 */
export function rawRun(sql: string, params: BindValue[] = []): void {
  getDb().run(sql, params);
}

export function run(sql: string, params: BindValue[] = []): void {
  rawRun(sql, params);
  persist();
}

/** 同步事务：sql.js 是内存库，BEGIN/COMMIT 后统一导出一次。 */
export function transaction(fn: () => void): void {
  const db = getDb();
  db.run('BEGIN TRANSACTION;');
  try {
    fn();
    db.run('COMMIT;');
    persist();
  } catch (error) {
    db.run('ROLLBACK;');
    throw error;
  }
}

export function closeDb(): void {
  if (database) {
    persist();
    database.close();
    database = null;
  }
}
