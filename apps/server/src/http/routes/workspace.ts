/**
 * 工作区浏览接口：给右侧 Files / Review / Terminal 面板供数据。
 *
 * 只读、只暴露工作区内的文本文件：
 *  - 路径 resolve + realpath 双重复核，拒绝 `..`、绝对路径与符号链接逃逸；
 *  - 跳过 node_modules/.git/dist/data 等目录，避免把依赖树灌给前端；
 *  - 单文件上限 512 KiB，含 NUL 视为二进制直接拒绝。
 */
import { promises as fs } from 'node:fs';
import { basename, extname, isAbsolute, relative, resolve, sep } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { env } from '../../config/env.js';
import { AppError } from '../errors.js';
import { workspaceRootFor } from '../../agent/workspaceRoot.js';

const MAX_FILE_BYTES = 512 * 1024;
const MAX_ENTRIES = 400;
const MAX_PER_DIR = 60;

/** 即使直接构造 path 也不允许预览的目录 / 文件（.env、数据库、密钥、内部数据）。 */
const BLOCKED_SEGMENTS = new Set(['.git', 'node_modules', 'data', 'vendor', '.workbuddy']);
const BLOCKED_FILE = /^(?:\.env(?!\.example$)|.*\.(?:db|sqlite|sqlite3|key|pem|p12))$/i;

const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'build',
  'coverage',
  '.vite',
  '__pycache__',
  'data',
  '.workbuddy',
  'vendor',
]);

interface TreeEntry {
  name: string;
  path: string;
  type: 'dir' | 'file';
  /** 文件大小（字节），目录不返回 */
  size?: number;
  children?: TreeEntry[];
}

function posix(value: string): string {
  return value.split(sep).join('/');
}

function insideRoot(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

async function safeResolve(root: string, raw: string): Promise<string> {
  const trimmed = raw.trim();
  if (trimmed.length === 0) throw new AppError('INVALID_REQUEST', 'path 不能为空', 400);
  const absolute = resolve(root, trimmed);
  if (!insideRoot(root, absolute)) {
    throw new AppError('INVALID_REQUEST', `路径越界：${raw}`, 400);
  }
  // 对已存在的路径做 realpath 复核，拦住 link -> 工作区外
  const real = await fs.realpath(absolute).catch(() => absolute);
  if (!insideRoot(root, real)) {
    throw new AppError('INVALID_REQUEST', `路径越界：${raw}`, 400);
  }
  const segments = relative(root, real).split(sep);
  const name = segments[segments.length - 1] ?? '';
  if (segments.some((segment) => BLOCKED_SEGMENTS.has(segment)) || BLOCKED_FILE.test(name)) {
    throw new AppError('INVALID_REQUEST', `该文件不允许预览：${raw}`, 400);
  }
  return real;
}

async function walk(dir: string, depth: number, budget: { left: number }, root: string): Promise<TreeEntry[]> {
  if (depth < 0 || budget.left <= 0) return [];
  let items;
  try {
    items = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const visible = items
    .filter((item) => !SKIP_DIRS.has(item.name))
    .filter((item) => !item.name.startsWith('.') || item.name === '.env.example')
    .sort((a, b) =>
      a.isDirectory() === b.isDirectory()
        ? a.name.localeCompare(b.name)
        : a.isDirectory()
          ? -1
          : 1,
    )
    .slice(0, MAX_PER_DIR);

  const entries: TreeEntry[] = [];
  for (const item of visible) {
    if (budget.left <= 0) break;
    budget.left -= 1;
    const absolute = resolve(dir, item.name);
    const rel = posix(relative(root, absolute));
    if (item.isDirectory()) {
      entries.push({
        name: item.name,
        path: rel,
        type: 'dir',
        children: await walk(absolute, depth - 1, budget, root),
      });
    } else if (item.isFile()) {
      const stat = await fs.stat(absolute).catch(() => null);
      if (!stat) continue;
      entries.push({ name: item.name, path: rel, type: 'file', size: stat.size });
    }
  }
  return entries;
}

const LANGUAGE: Record<string, string> = {
  '.ts': 'typescript',
  '.tsx': 'tsx',
  '.js': 'javascript',
  '.jsx': 'jsx',
  '.json': 'json',
  '.md': 'markdown',
  '.css': 'css',
  '.html': 'html',
  '.yml': 'yaml',
  '.yaml': 'yaml',
  '.sh': 'bash',
  '.py': 'python',
  '.go': 'go',
  '.rs': 'rust',
  '.sql': 'sql',
  '.toml': 'toml',
};

export async function registerWorkspaceRoutes(app: FastifyInstance): Promise<void> {
  /** 工作区树：depth 默认 2（根 + 一层子目录），供文件面板渲染。 */
  app.get('/api/workspace', async (request) => {
    const query = request.query as { depth?: string; sessionId?: string };
    const depth = Math.max(0, Math.min(4, Number(query.depth ?? 2) || 2));
    const root = query.sessionId ? workspaceRootFor(query.sessionId) : env.workspaceRoot;
    const budget = { left: MAX_ENTRIES };
    const entries = await walk(root, depth, budget, root);
    return { name: basename(root), root, entries, truncated: budget.left <= 0 };
  });

  /** 目录浏览：给「选择项目目录」逐级导航用。path 为空时返回盘符/主目录。 */
  app.get('/api/workspace/dirs', async (request) => {
    const query = request.query as { path?: string };
    const raw = String(query.path ?? '').trim();
    if (raw.length === 0) {
      const roots: Array<{ name: string; path: string }> = [];
      const home = process.platform === 'win32' ? process.env.USERPROFILE : process.env.HOME;
      if (home) roots.push({ name: `主目录 · ${home}`, path: home });
      if (process.platform === 'win32') {
        for (const letter of 'CDEFGHIJKLMNOPQRSTUVWXYZ') {
          const p = `${letter}:\\`;
          try {
            if ((await fs.stat(p)).isDirectory()) roots.push({ name: p, path: p });
          } catch {
            /* 盘符不存在 */
          }
        }
      } else {
        roots.push({ name: '/', path: '/' });
      }
      return { path: null as string | null, parent: null as string | null, dirs: roots };
    }
    const abs = resolve(raw);
    const stat = await fs.stat(abs).catch(() => null);
    if (!stat || !stat.isDirectory()) {
      throw new AppError('INVALID_REQUEST', `目录不存在：${raw}`, 400);
    }
    const items = await fs.readdir(abs, { withFileTypes: true }).catch(() => []);
    const dirs = items
      .filter((item) => item.isDirectory())
      .map((item) => ({ name: item.name, path: resolve(abs, item.name) }))
      .sort((a, b) => a.name.localeCompare(b.name))
      .slice(0, 300);
    const parent = resolve(abs, '..');
    return { path: abs, parent: parent === abs ? null : parent, dirs };
  });

  /** 只读预览单个文本文件。 */
  app.get('/api/workspace/file', async (request) => {
    const query = request.query as { path?: string; sessionId?: string };
    const root = query.sessionId ? workspaceRootFor(query.sessionId) : env.workspaceRoot;
    const absolute = await safeResolve(root, String(query.path ?? ''));
    const stat = await fs.stat(absolute).catch(() => null);
    if (!stat || !stat.isFile()) {
      throw new AppError('NOT_FOUND', `文件不存在：${query.path ?? ''}`, 404);
    }
    if (stat.size > MAX_FILE_BYTES) {
      throw new AppError('INVALID_REQUEST', `文件过大（${stat.size} 字节），上限 512 KiB`, 400);
    }
    const buffer = await fs.readFile(absolute);
    if (buffer.includes(0)) {
      throw new AppError('INVALID_REQUEST', '二进制文件不支持预览', 400);
    }
    const content = buffer.toString('utf8');
    return {
      path: posix(relative(root, absolute)),
      size: stat.size,
      lines: content.split(/\r?\n/).length,
      language: LANGUAGE[extname(absolute).toLowerCase()] ?? 'text',
      content,
    };
  });
}
