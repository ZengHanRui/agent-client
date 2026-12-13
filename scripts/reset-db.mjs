/** 删除本地 SQLite 文件，下次启动会重新建表。 */
import { existsSync, rmSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = fileURLToPath(new URL('../', import.meta.url));
const dataDir = resolve(repoRoot, process.env.DATA_DIR ?? 'data');
const dbPath = resolve(repoRoot, process.env.DB_PATH ?? 'data/agent.db');

mkdirSync(dirname(dbPath), { recursive: true });
if (existsSync(dbPath)) {
  rmSync(dbPath);
  console.log(`[reset-db] 已删除 ${dbPath}`);
} else {
  console.log(`[reset-db] 无数据库文件，无需删除：${dbPath}`);
}
if (!existsSync(dataDir)) {
  mkdirSync(dataDir, { recursive: true });
  console.log(`[reset-db] 已创建数据目录 ${dataDir}`);
}
