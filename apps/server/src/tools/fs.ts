/**
 * 工作区文件工具：让 Agent 像标准编码客户端一样读写项目文件。
 *
 * 安全边界（与 README「不提供真实 shell」一致）：
 *  - 所有路径 resolve 后必须落在 env.workspaceRoot 内，拒绝 `..` / 绝对路径逃逸；
 *  - 对「已存在的最近祖先」做 realpath 校验，拦住指向工作区外的符号链接；
 *  - 只处理 UTF-8 文本，含 NUL 字节视为二进制直接拒绝；
 *  - 读 512 KiB / 写 2 MiB / 单次遍历 500 条，避免把大文件灌进上下文。
 * 本模块不执行任何 shell 命令。
 */
import { existsSync, promises as fs } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { env } from '../config/env.js';
import { registerTool } from './registry.js';
import { currentToolRuntime } from './runtime.js';

const MAX_READ_BYTES = 2 * 1024 * 1024;
const MAX_WRITE_BYTES = 2 * 1024 * 1024;
const MAX_READ_LINES = 2000;
const MAX_WALK_ENTRIES = 500;
const MAX_GREP_FILE_BYTES = 1024 * 1024;
const MAX_MATCH_TEXT = 300;
const MAX_DEPTH = 16;

/** 遍历时跳过的目录：依赖、产物与运行期数据不属于「可读源码」。 */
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
]);

function workspaceRoot(): string {
  return currentToolRuntime()?.workspaceDir ?? env.workspaceRoot;
}

function posixRelative(absolute: string): string {
  const rel = relative(workspaceRoot(), absolute);
  return (rel === '' ? '.' : rel).split(sep).join('/');
}

function assertInside(root: string, target: string, raw: string): void {
  const rel = relative(root, target);
  if (rel !== '' && (rel.startsWith('..') || isAbsolute(rel))) {
    throw new Error(`路径越界，只允许操作工作区（${root}）内的文件：${raw}`);
  }
}

/**
 * 把调用方给的路径解析成工作区内的绝对路径。
 * 对已存在路径、或「目标不存在时最近的已存在祖先」做 realpath 复核，
 * 防止 `link -> /etc` 这类符号链接把读写带出工作区。
 */
async function safePath(rawInput: unknown, mustExist: boolean): Promise<string> {
  const raw = typeof rawInput === 'string' ? rawInput.trim() : '';
  if (!raw) throw new Error('path 不能为空');
  const root = workspaceRoot();
  const target = resolve(root, raw);
  assertInside(root, target, raw);

  let probe = target;
  while (!existsSync(probe)) {
    const parent = resolve(probe, '..');
    if (parent === probe) break;
    probe = parent;
  }
  if (existsSync(probe)) {
    const realRoot = await fs.realpath(root).catch(() => root);
    const realProbe = await fs.realpath(probe).catch(() => probe);
    assertInside(realRoot, realProbe, raw);
  }
  if (mustExist && !existsSync(target)) {
    throw new Error(`文件不存在：${raw}`);
  }
  return target;
}

/** 读文本；二进制与大文件在入口就挡掉，避免把上下文撑爆。 */
async function readText(absolute: string, raw: string): Promise<string> {
  const stat = await fs.stat(absolute);
  if (!stat.isFile()) throw new Error(`不是普通文件：${raw}`);
  if (stat.size > MAX_READ_BYTES) {
    throw new Error(
      `文件过大（${stat.size} 字节），上限 ${MAX_READ_BYTES}；请先用 grep_files 定位，再读相关文件`,
    );
  }
  const buffer = await fs.readFile(absolute);
  if (buffer.includes(0)) throw new Error(`疑似二进制文件，拒绝按文本读取：${raw}`);
  return buffer.toString('utf8');
}

/** 递归收集文件绝对路径；不跟随符号链接，跳过依赖与产物目录。 */
async function walkFiles(
  dir: string,
  out: string[],
  limit: number,
  depth = 0,
): Promise<void> {
  if (out.length >= limit || depth > MAX_DEPTH) return;
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  // 先收当前目录的文件，再递归子目录：否则大仓库里 presets/ 之类目录会先吃满
  // 500 条上限，根目录的 README.md 反而搜不到（verify-fs 的回归就是这么暴露的）。
  const sorted = [...entries].sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of sorted) {
    if (out.length >= limit) return;
    if (entry.isSymbolicLink() || !entry.isFile()) continue;
    out.push(join(dir, entry.name));
  }
  for (const entry of sorted) {
    if (out.length >= limit) return;
    if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
    if (SKIP_DIRS.has(entry.name)) continue;
    await walkFiles(join(dir, entry.name), out, limit, depth + 1);
  }
}

/** 只支持 `*` / `**` / `?`，够 coding agent 日常使用，不引入第三方 glob 依赖。 */
function globToRegExp(pattern: string): RegExp {
  let out = '';
  let index = 0;
  while (index < pattern.length) {
    const char = pattern.charAt(index);
    if (char === '*') {
      if (pattern.charAt(index + 1) === '*') {
        index += 2;
        if (pattern.charAt(index) === '/') index += 1;
        out += '.*';
        continue;
      }
      out += '[^/]*';
      index += 1;
      continue;
    }
    if (char === '?') {
      out += '[^/]';
      index += 1;
      continue;
    }
    if ('\\^$.|+()[]{}'.includes(char)) {
      out += `\\${char}`;
      index += 1;
      continue;
    }
    out += char;
    index += 1;
  }
  return new RegExp(`^${out}$`);
}

function asString(value: unknown, field: string): string {
  if (typeof value !== 'string') throw new Error(`${field} 必须是字符串`);
  return value;
}

registerTool({
  name: 'read_file',
  description:
    '按行读取工作区内的文本文件，返回带行号的内容。修改文件前先读原文；大文件用 offset/limit 分段读。只读，不修改。',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: '相对工作区根目录的文件路径' },
      offset: { type: 'number', description: '起始行号，从 1 开始，默认 1' },
      limit: { type: 'number', description: `最多读取行数，默认 ${MAX_READ_LINES}` },
    },
    required: ['path'],
  },
  async execute(args: Record<string, unknown>): Promise<unknown> {
    const raw = asString(args.path, 'path');
    const absolute = await safePath(raw, true);
    const text = await readText(absolute, raw);
    const lines = text.split(/\r?\n/);
    const offset = Math.max(1, Number(args.offset ?? 1) || 1);
    const limit = Math.min(
      MAX_READ_LINES,
      Math.max(1, Number(args.limit ?? MAX_READ_LINES) || MAX_READ_LINES),
    );
    const startIndex = Math.min(offset - 1, lines.length);
    const picked = lines.slice(startIndex, startIndex + limit);
    const numbered = picked
      .map((line, index) => `${String(startIndex + index + 1).padStart(5)}→${line}`)
      .join('\n');
    return {
      path: posixRelative(absolute),
      startLine: startIndex + 1,
      endLine: startIndex + picked.length,
      totalLines: lines.length,
      truncated: startIndex + picked.length < lines.length,
      content: numbered,
    };
  },
});

registerTool({
  name: 'write_file',
  description:
    '把完整内容写入工作区内的文件（覆盖写，父目录不存在会自动创建）。新建文件或整体重写时使用；局部修改请用 edit_file。',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: '相对工作区根目录的文件路径' },
      content: { type: 'string', description: '要写入的完整文本内容' },
    },
    required: ['path', 'content'],
  },
  async execute(args: Record<string, unknown>): Promise<unknown> {
    const raw = asString(args.path, 'path');
    const content = asString(args.content, 'content');
    const bytes = Buffer.byteLength(content, 'utf8');
    if (bytes > MAX_WRITE_BYTES) {
      throw new Error(`内容过大（${bytes} 字节），上限 ${MAX_WRITE_BYTES}`);
    }
    const absolute = await safePath(raw, false);
    const existed = existsSync(absolute);
    await fs.mkdir(dirname(absolute), { recursive: true });
    await fs.writeFile(absolute, content, 'utf8');
    return {
      path: posixRelative(absolute),
      bytes,
      created: !existed,
      lines: content.split(/\r?\n/).length,
    };
  },
});

registerTool({
  name: 'edit_file',
  description:
    '对工作区内的文件做精确字符串替换。old_string 必须在文件中唯一（否则会报错），需要多处替换时设 replace_all=true。',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: '相对工作区根目录的文件路径' },
      old_string: { type: 'string', description: '要被替换的原文，必须与文件内容完全一致（含缩进）' },
      new_string: { type: 'string', description: '替换后的新文本' },
      replace_all: { type: 'boolean', description: '是否替换所有匹配，默认 false' },
    },
    required: ['path', 'old_string', 'new_string'],
  },
  async execute(args: Record<string, unknown>): Promise<unknown> {
    const raw = asString(args.path, 'path');
    const oldString = asString(args.old_string, 'old_string');
    const newString = asString(args.new_string, 'new_string');
    if (oldString.length === 0) throw new Error('old_string 不能为空');
    const absolute = await safePath(raw, true);
    const text = await readText(absolute, raw);
    const count = text.split(oldString).length - 1;
    if (count === 0) {
      throw new Error('未找到要替换的文本，请先用 read_file 确认原文（注意缩进与换行）');
    }
    if (count > 1 && args.replace_all !== true) {
      throw new Error(`原文出现 ${count} 次，不唯一；请补充上下文或设置 replace_all=true`);
    }
    // 用函数形式替换，避免 new_string 里的 `$&` / `$1` 被当成替换模式
    const next = args.replace_all === true
      ? text.split(oldString).join(newString)
      : text.replace(oldString, () => newString);
    const bytes = Buffer.byteLength(next, 'utf8');
    if (bytes > MAX_WRITE_BYTES) {
      throw new Error(`修改后内容过大（${bytes} 字节），上限 ${MAX_WRITE_BYTES}`);
    }
    await fs.writeFile(absolute, next, 'utf8');
    return {
      path: posixRelative(absolute),
      replacements: args.replace_all === true ? count : 1,
      bytes,
    };
  },
});

registerTool({
  name: 'list_dir',
  description:
    '列出工作区内某个目录的直接子项（文件 / 目录、大小）。想看整体结构用 glob_files 更合适。',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: '相对工作区根目录的目录路径，默认 "."' },
    },
    required: [],
  },
  async execute(args: Record<string, unknown>): Promise<unknown> {
    const raw = typeof args.path === 'string' ? args.path : '.';
    const absolute = await safePath(raw, true);
    const stat = await fs.stat(absolute);
    if (!stat.isDirectory()) throw new Error(`不是目录：${raw}`);
    const entries = await fs.readdir(absolute, { withFileTypes: true });
    const items = entries
      .map((entry) => ({
        name: entry.name,
        type: entry.isDirectory() ? 'dir' : entry.isSymbolicLink() ? 'link' : 'file',
      }))
      .sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'dir' ? -1 : 1));
    return {
      path: posixRelative(absolute),
      count: items.length,
      entries: items.slice(0, MAX_WALK_ENTRIES),
      truncated: items.length > MAX_WALK_ENTRIES,
    };
  },
});

registerTool({
  name: 'glob_files',
  description:
    '按 glob 模式查找工作区内的文件，支持 *、**、?，例如 "src/**/*.ts" 或 "**/*.md"。只返回路径，不读内容。',
  parameters: {
    type: 'object',
    properties: {
      pattern: { type: 'string', description: 'glob 模式，相对工作区根目录，如 "apps/desktop/src/**/*.tsx"' },
      path: { type: 'string', description: '搜索根目录，默认 "."' },
    },
    required: ['pattern'],
  },
  async execute(args: Record<string, unknown>): Promise<unknown> {
    const pattern = asString(args.pattern, 'pattern');
    const base = await safePath(typeof args.path === 'string' ? args.path : '.', true);
    const absoluteFiles: string[] = [];
    await walkFiles(base, absoluteFiles, MAX_WALK_ENTRIES);
    const matcher = globToRegExp(pattern.split(sep).join('/'));
    const matches = absoluteFiles
      .map((absolute) => posixRelative(absolute))
      .filter((rel) => matcher.test(rel));
    return {
      pattern,
      count: matches.length,
      truncated: absoluteFiles.length >= MAX_WALK_ENTRIES,
      files: matches.slice(0, MAX_WALK_ENTRIES),
    };
  },
});

registerTool({
  name: 'grep_files',
  description:
    '在工作区文件内容里按正则搜索，返回 路径:行号:内容。适合定位函数、常量、报错文本；path 可以是目录或单个文件。',
  parameters: {
    type: 'object',
    properties: {
      pattern: { type: 'string', description: 'JavaScript 正则表达式' },
      path: { type: 'string', description: '搜索目录或文件，默认 "."' },
      glob: { type: 'string', description: '可选的路径过滤，如 "*.ts"' },
      ignore_case: { type: 'boolean', description: '是否忽略大小写，默认 false' },
      head_limit: { type: 'number', description: '最多返回条数，默认 50' },
    },
    required: ['pattern'],
  },
  async execute(args: Record<string, unknown>): Promise<unknown> {
    const pattern = asString(args.pattern, 'pattern');
    const headLimit = Math.min(200, Math.max(1, Number(args.head_limit ?? 50) || 50));
    let regex: RegExp;
    try {
      regex = new RegExp(pattern, args.ignore_case === true ? 'i' : '');
    } catch (error) {
      throw new Error(`正则表达式不合法：${error instanceof Error ? error.message : String(error)}`);
    }
    const base = await safePath(typeof args.path === 'string' ? args.path : '.', true);
    const stat = await fs.stat(base);
    const files: string[] = [];
    if (stat.isFile()) {
      files.push(base);
    } else {
      await walkFiles(base, files, MAX_WALK_ENTRIES);
    }
    const globPattern =
      typeof args.glob === 'string' && args.glob.trim().length > 0
        ? args.glob.trim().split(sep).join('/')
        : null;
    // 不含 `/` 的 glob（如 `*.ts`）按文件名匹配，含 `/` 的按完整相对路径匹配
    const matchBasename = globPattern !== null && !globPattern.includes('/');
    const globFilter = globPattern === null ? null : globToRegExp(globPattern);

    const matches: Array<{ path: string; line: number; text: string }> = [];
    let scanned = 0;
    for (const absolute of files) {
      if (matches.length >= headLimit) break;
      const rel = posixRelative(absolute);
      const target = matchBasename ? (rel.split('/').pop() ?? rel) : rel;
      if (globFilter && !globFilter.test(target)) continue;
      const buffer = await fs.readFile(absolute).catch(() => null);
      if (!buffer || buffer.length > MAX_GREP_FILE_BYTES || buffer.includes(0)) continue;
      scanned += 1;
      const lines = buffer.toString('utf8').split(/\r?\n/);
      for (const [index, line] of lines.entries()) {
        if (line.length === 0) continue;
        regex.lastIndex = 0;
        if (!regex.test(line)) continue;
        matches.push({ path: rel, line: index + 1, text: line.trim().slice(0, MAX_MATCH_TEXT) });
        if (matches.length >= headLimit) break;
      }
    }
    return {
      pattern,
      scannedFiles: scanned,
      count: matches.length,
      truncated: matches.length >= headLimit,
      matches,
    };
  },
});
