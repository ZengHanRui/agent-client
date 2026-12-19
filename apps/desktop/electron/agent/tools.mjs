/**
 * 本地文件/命令工具（桌面端 Agent 运行时用）。
 *
 * 安全边界（比功能更重要）：
 *  - 所有路径先 resolve 再校验是否落在会话工作区内，拒绝 `..`、绝对路径逃逸与符号链接逃逸。
 *  - 读 2MiB / 写 2MiB 上限；二进制文件拒绝读取。
 *  - 写文件 / 改文件 / `run_command` / MCP 工具都受权限档位约束：
 *    Plan 直接拒绝、Build 弹审批（超时/拒绝/中止一律不执行）、Auto 放行；
 *    环境变量过滤 key/token/secret/password；输出截断 20KB；默认 30s 超时。
 *  - 「Auto 放行」只跳过人工审批，路径沙箱、2MiB 上限与超时仍然生效。
 *  - 没有 `rm -rf` 这类破坏性快捷方式：删除只能由用户自己在终端操作。
 */
import { spawn } from 'node:child_process';
import { execFile } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { computeChange } from './diff.mjs';
import { diffNative, readNative } from './native-core.mjs';
import { configureNativeScan, scanRequest } from './native-scan.mjs';
import { runAiShellCommand } from './ai-shell.mjs';
import { checkDangerousCommand } from './shell-guard.mjs';

/**
 * 原生扫描器（native/agentscan）。
 *
 * 纯 JS 的 grep 在 2000+ 文件上要 0.7 秒（Windows 上单线程遍历 + 逐文件 stat + 逐行正则），
 * 换成 Rust sidecar 后实测 0.09–0.13 秒（并行分层遍历 + 句柄 stat + 整文件预筛），
 * 结果按 (路径, 行号) 稳定排序。同一个二进制还提供 glob 子命令，
 * 把 glob_files 的遍历也从主进程的同步阻塞里搬走（0.08 秒 → 0.03 秒且不阻塞）。
 * 二进制缺失、正则不被 Rust 支持、或子进程失败时自动回落到 JS 实现，功能不受影响。
 */
let scanBinary = null;
export function setScanBinary(path) {
  scanBinary = path && existsSync(path) ? path : null;
  // 同一个二进制同时用于常驻扫描会话（--serve）：省掉每次 ~10ms 的进程启动
  configureNativeScan(scanBinary);
}

/**
 * 内置 Rust shell（native/agentshell）。
 *
 * run_command 优先走它：一次性执行 `agentshell -c <cmd> --cwd <dir> --timeout-ms <ms>`，
 * 输出单行 JSON。它有内建 cd/echo/export、管道、重定向、通配与环境变量展开，
 * 不再依赖系统 cmd.exe（但 .bat/.cmd 与 cmd 内建仍由它转交 cmd.exe 执行）。
 * 二进制缺失 / 启动失败 / 输出不是合法 JSON 时自动回落到系统 shell，功能不受影响。
 */
let shellBinary = null;
export function setShellBinary(path) {
  shellBinary = path && existsSync(path) ? path : null;
}

function runScan(args) {
  return new Promise((done) => {
    execFile(
      scanBinary,
      args,
      { timeout: 15000, windowsHide: true, maxBuffer: 32 * 1024 * 1024 },
      (error, stdout) => done({ error, stdout: String(stdout ?? '') }),
    );
  });
}

/** 把一次性 CLI 参数数组转成常驻会话的请求对象（两者参数一一对应）。 */
function argsToScanRequest(args) {
  const [cmd, ...rest] = args;
  const params = { cmd };
  for (let i = 0; i < rest.length; i += 2) {
    const flag = rest[i];
    const value = rest[i + 1];
    if (flag === '--root') params.root = value;
    else if (flag === '--pattern') params.pattern = value;
    else if (flag === '--limit') params.limit = Number(value);
    else if (flag === '--max-files') params.maxFiles = Number(value);
    else if (flag === '--max-depth') params.maxDepth = Number(value);
    else if (flag === '--budget') params.budget = Number(value);
  }
  return params;
}

/** 统一解析 sidecar 的 JSON 输出；失败返回 null 让调用方回落 JS。 */
async function runScanJson(args) {
  if (!scanBinary) return null;
  // 常驻扫描会话优先：tree 从 ~19ms 降到 ~2ms，grep/glob 省掉 ~10ms 进程启动
  const persistent = await scanRequest(argsToScanRequest(args));
  if (persistent?.fallback) return null; // 正则不被 Rust 支持：交给 JS 实现
  if (persistent) return persistent;
  // 常驻会话不可用 / 失败：回落一次性 spawn（行为与引入常驻会话前完全一致）
  const { error, stdout } = await runScan(args);
  if (error || !stdout.trim()) return null;
  let payload;
  try {
    payload = JSON.parse(stdout.trim());
  } catch {
    return null;
  }
  return payload?.ok ? payload : null;
}

/** 返回 null 表示「请走 JS 兜底」，不是失败。 */
async function grepViaNative(workspace, pattern, limit) {
  const payload = await runScanJson([
    'grep',
    '--root',
    workspace,
    '--pattern',
    pattern,
    '--limit',
    String(limit),
  ]);
  if (!payload) return null;
  const hits = (payload.hits ?? []).map((hit) => `${hit.file}:${hit.line}: ${hit.text}`);
  return {
    ok: true,
    output: hits.length ? hits.join('\n') : '（无匹配）',
    meta: { count: hits.length, native: true, elapsedMs: payload.elapsedMs ?? null },
  };
}

/** glob_files 的原生实现：只遍历不读内容，命中集合与 JS 的 globToRegExp 一致。 */
async function globViaNative(workspace, pattern, limit) {
  const payload = await runScanJson([
    'glob',
    '--root',
    workspace,
    '--pattern',
    pattern,
    '--limit',
    String(limit),
  ]);
  if (!payload) return null;
  const matched = payload.matches ?? [];
  return {
    ok: true,
    output: matched.length ? matched.join('\n') : '（无匹配）',
    meta: { count: matched.length, native: true, elapsedMs: payload.elapsedMs ?? null },
  };
}


/**
 * 变更记录器由 main.mjs 注入。工具层保持纯逻辑，不直接碰持久化；
 * 写入成功后把 before/after 与结构化 hunk 交给审阅系统。
 */
let changeRecorder = null;
export function setChangeRecorder(fn) {
  changeRecorder = typeof fn === 'function' ? fn : null;
}

function recordWrite(ctx, { rel, absPath, before, after, change, tool }) {
  if (!changeRecorder || !change?.hunks?.length) return;
  try {
    changeRecorder({
      workspace: ctx.workspace,
      path: rel,
      absPath,
      beforeText: before,
      afterText: after,
      change,
      threadId: ctx.threadId ?? '',
      tool,
    });
  } catch (error) {
    process.stderr.write(`[tools] 记录变更失败：${String(error)}\n`);
  }
}

const READ_LIMIT = 2 * 1024 * 1024;
const WRITE_LIMIT = 2 * 1024 * 1024;
const OUTPUT_LIMIT = 20 * 1024;
const DEFAULT_TIMEOUT = 30000;
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', '.next', '.cache', 'vendor', '__pycache__', 'release']);

/** 工具定义（OpenAI function calling 形状，Anthropic 侧做一次转换）。 */
export const TOOL_DEFS = [
  {
    name: 'read_file',
    description: '读取工作区内文本文件，返回带行号的内容。用于查看代码与配置。',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '相对工作区根目录的路径' },
        offset: { type: 'number', description: '起始行（1 起，可选）' },
        limit: { type: 'number', description: '最多读取行数（默认 200）' },
      },
      required: ['path'],
    },
  },
  {
    name: 'write_file',
    description: '写入（覆盖）工作区内的文件，父目录会自动创建。',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        content: { type: 'string' },
      },
      required: ['path', 'content'],
    },
  },
  {
    name: 'edit_file',
    description: '把文件中的一段原文替换为新内容。old 必须唯一命中，否则报错。',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        old: { type: 'string', description: '要替换的原文（需唯一）' },
        new: { type: 'string', description: '替换后的内容' },
      },
      required: ['path', 'old', 'new'],
    },
  },
  {
    name: 'list_dir',
    description: '列出目录下的文件与子目录（跳过 node_modules/.git 等）。',
    parameters: {
      type: 'object',
      properties: { path: { type: 'string', description: '相对路径，默认根目录' } },
    },
  },
  {
    name: 'glob_files',
    description: '按通配模式查找文件，如 "**/*.ts"。最多返回 200 条。',
    parameters: {
      type: 'object',
      properties: { pattern: { type: 'string' } },
      required: ['pattern'],
    },
  },
  {
    name: 'grep_files',
    description: '在工作区文本文件中正则搜索，返回 文件:行号:内容。',
    parameters: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: '正则表达式' },
        limit: { type: 'number', description: '最多返回条数，默认 50' },
      },
      required: ['pattern'],
    },
  },
  {
    name: 'run_command',
    description: [
      '在给 AI 用的持久 shell 会话里执行命令（不是一次性 cmd.exe）：同一会话内 cd 与 export 跨调用保持，例如上一条 cd src 后，下一条命令就在 src 下。',
      '支持 POSIX 风格语法：| && || ;、> >> < 2> 2>&1 &>、$VAR ${VAR} $?、~、按段通配 * ? [...]、FOO=bar cmd 前缀赋值；',
      '内建 cd pwd echo export unset set env exit true false type，其中 type 文件 打印文件内容；',
      '其它命令按 PATH/PATHEXT 解析，.bat/.cmd 与 dir/copy/del 等 cmd 内建会转交 cmd.exe /d /s /c 执行。',
      '默认超时 30000ms（timeout_ms 可调，0 不限），输出超 20KB 截断，超时会杀整棵进程树。',
      '输出第一行是状态头 [exit N · 耗时 · cwd=...]，据此判断成功/失败与当前目录（超时为 [timeout · ...]，中止为 [aborted · ...]）。',
      '明显破坏性的命令（格式化磁盘、关机、删除盘符根、改注册表 HKLM 等）会被直接拒绝并返回原因。',
    ].join('\n'),
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string' },
        timeout_ms: { type: 'number', description: '超时毫秒，默认 30000' },
      },
      required: ['command'],
    },
  },
  {
    name: 'echo',
    description: '回显一段文本，用于自检工具链路。',
    parameters: {
      type: 'object',
      properties: { text: { type: 'string' } },
      required: ['text'],
    },
  },
];

export const TOOL_NAMES = new Set(TOOL_DEFS.map((tool) => tool.name));

/**
 * 跨对话工具：读别的对话、向别的对话提问（AI 之间交流）。
 *
 * 与文件工具分开，因为它们**不需要工作区**——新开一个空对话也要能读历史。
 * 三个工具都是只读语义：不写文件、不改对话，因此不受权限档位约束。
 */
export const THREAD_TOOL_DEFS = [
  {
    name: 'list_threads',
    description:
      '列出本机所有对话（线程）：id、标题、用户消息条数、最近更新时间、绑定的工作区。需要访问别的对话时先调它拿到目标 id。',
    parameters: { type: 'object', properties: {} },
  },
  {
    name: 'read_thread',
    description:
      '读取指定对话的历史正文（用户与助手消息、工具调用摘要）。target 可以是线程 id 或标题关键词；limit 控制最多读多少个回合（默认 20）。',
    parameters: {
      type: 'object',
      properties: {
        target: { type: 'string', description: '线程 id 或标题关键词' },
        limit: { type: 'number', description: '最多读取的回合数，默认 20' },
      },
      required: ['target'],
    },
  },
  {
    name: 'ask_thread',
    description:
      '向另一个对话提问：以那个对话的历史为背景，用当前模型回答你的问题，并把它的回答带回来。用于让两个对话里的助手互相交流。target 是线程 id 或标题关键词，question 是要问它的问题。',
    parameters: {
      type: 'object',
      properties: {
        target: { type: 'string', description: '线程 id 或标题关键词' },
        question: { type: 'string', description: '要问那个对话的问题' },
      },
      required: ['target', 'question'],
    },
  },
];

/** 由 runtime 注入：跨对话能力依赖运行时的线程状态与模型配置，工具层不自己持有。 */
let threadBridge = null;
export function setThreadBridge(bridge) {
  threadBridge = bridge && typeof bridge === 'object' ? bridge : null;
}

function bridgeOrFail() {
  if (!threadBridge) return fail('跨对话能力尚未就绪');
  return null;
}


/**
 * 权限档位：plan 只读 / build 每步确认 / auto 放行。
 * MCP 工具的效果由第三方 server 决定，统一按「有副作用」处理。
 */
const MUTATING_TOOLS = new Set(['write_file', 'edit_file', 'run_command']);
const BROWSER_READONLY = new Set(['browser_snapshot', 'browser_screenshot', 'browser_move', 'browser_tabs']);
const PERMISSION_MODES = new Set(['plan', 'build', 'auto']);

/**
 * 哪些工具算「有副作用」：写文件/命令、所有 MCP 工具（效果由第三方 server 决定）、
 * 以及除「只读看页面」之外的浏览器操作（导航、点击、输入、滚动、拖拽、eval）。
 * 只读的 snapshot / screenshot / move 不弹审批，否则每看一眼页面都要确认一次。
 */
export function isMutatingTool(name) {
  return (
    MUTATING_TOOLS.has(name) ||
    name.startsWith('mcp__') ||
    (name.startsWith('browser_') && !BROWSER_READONLY.has(name))
  );
}

function fail(message) {
  return { ok: false, error: message };
}

/** 给审批卡的一句话说明，不展示工具调用原始 JSON。 */
function describeWrite(kind, rel, diff) {
  return {
    tool: kind,
    path: rel,
    summary: `${kind === 'write_file' ? '写入' : '修改'}文件 ${rel}`,
    additions: diff?.additions ?? 0,
    deletions: diff?.deletions ?? 0,
  };
}

/**
 * 按档位判定一个工具能否执行；返回 null 表示放行。
 * plan 档连审批都不弹，直接拒绝；build 档弹审批；auto 档静默放行。
 */
export async function checkPermission(name, ctx, payload) {
  const mode = PERMISSION_MODES.has(ctx.permissionMode) ? ctx.permissionMode : 'build';
  if (mode === 'plan' && isMutatingTool(name)) {
    return fail('当前是 Plan（只读）档位，写入文件、执行命令与操作浏览器已被阻止。切换到 Build 或 Auto 档位后再试。');
  }
  if (mode === 'build' && isMutatingTool(name)) {
    if (!ctx.approve) return fail('当前是 Build 档位，需要人工确认，但没有审批通道。');
    const verdict = await ctx.approve({ ...payload, tool: name, permissionMode: 'build' });
    if (verdict !== 'allow') return fail('用户拒绝了该操作');
  }
  return null;
}

/** 解析并校验路径：必须落在 workspace 内。 */
export function safePath(workspace, input, { allowMissing = false } = {}) {
  const root = resolve(workspace);
  const raw = String(input ?? '').trim();
  if (!raw) return { ok: false, error: '缺少 path' };
  if (isAbsolute(raw)) return { ok: false, error: '只接受相对工作区根目录的路径' };
  if (raw.split(/[\\/]/).includes('..')) return { ok: false, error: '路径不允许包含 ..' };

  const target = resolve(root, raw);
  if (target !== root && !target.startsWith(root + sep)) return { ok: false, error: '路径越界' };

  if (!allowMissing && !existsSync(target)) return { ok: false, error: `文件不存在：${raw}` };
  // 已存在的路径额外做 realpath 复核，挡住符号链接逃逸
  if (existsSync(target)) {
    try {
      const real = realpathSync(target);
      const realRoot = realpathSync(root);
      if (real !== realRoot && !real.startsWith(realRoot + sep)) {
        return { ok: false, error: '符号链接指向工作区之外' };
      }
    } catch {
      return { ok: false, error: '无法解析真实路径' };
    }
  }
  return { ok: true, path: target, rel: relative(root, target) || '.' };
}

/**
 * 写入前校验「最近的已存在祖先目录」仍在工作区内。
 * 为什么不能只信 safePath：目标文件可能尚不存在，`safePath(allowMissing)` 跳过 realpath，
 * 而父目录完全可能是指向工作区外的符号链接（写 sub/x.txt 就落到 C://Windows//x.txt）。
 * 必须从目标向上找到第一个存在的目录，realpath 后再判定，且在 mkdir 之前判定。
 */
function parentStaysInside(workspace, targetPath) {
  const rootReal = realpathSync(resolve(workspace));
  let cursor = dirname(targetPath);
  for (;;) {
    if (existsSync(cursor)) {
      let real;
      try {
        real = realpathSync(cursor);
      } catch {
        return false;
      }
      return real === rootReal || real.startsWith(rootReal + sep);
    }
    const parent = dirname(cursor);
    if (parent === cursor) return false;
    cursor = parent;
  }
}

function isBinary(buffer) {
  const probe = buffer.subarray(0, 4096);
  for (const byte of probe) if (byte === 0) return true;
  return false;
}

function clampLines(text, offset, limit) {
  const lines = text.split('\n');
  const start = Math.max(0, (offset ?? 1) - 1);
  const end = Math.min(lines.length, start + (limit ?? 200));
  return {
    slice: lines.slice(start, end),
    total: lines.length,
    start: start + 1,
    end,
  };
}

function walk(root, dir, depth, out, budget) {
  if (out.length >= budget) return;
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (out.length >= budget) return;
    if (entry.name.startsWith('.') && depth > 0) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      walk(root, full, depth + 1, out, budget);
    } else if (entry.isFile()) {
      out.push(relative(root, full).split(sep).join('/'));
    }
  }
}

/** 极简 glob → 正则（支持 ** 与 *），够用即可。 */
function globToRegExp(pattern) {
  let out = '';
  const normalized = pattern.split('\\').join('/');
  for (let i = 0; i < normalized.length; i += 1) {
    const ch = normalized[i];
    if (ch === '*' && normalized[i + 1] === '*') {
      // `**/` 允许零层目录：**/*.ts 必须也能命中根目录的 index.ts
      if (normalized[i + 2] === '/') {
        out += '(?:.*/)?';
        i += 2;
      } else {
        out += '.*';
        i += 1;
      }
    } else if (ch === '*') {
      out += '[^/]*';
    } else if (ch === '?') {
      out += '[^/]';
    } else if ('\\^$+.()|{}[]'.includes(ch)) {
      out += `\\${ch}`;
    } else {
      out += ch;
    }
  }
  return new RegExp(`^${out}$`);
}

/**
 * 执行一次工具调用。
 * @param {string} name
 * @param {Record<string, unknown>} input
 * @param {{workspace: string, approve?: (payload: {command: string}) => Promise<'allow'|'deny'>, signal?: AbortSignal}} ctx
 */
/** 取第一个存在的参数名：不同模型对 path/file_path、content/contents、old_string 的叫法不一致，宽容兼容。 */
function pickArg(input, keys) {
  if (!input || typeof input !== 'object') return undefined;
  for (const key of keys) {
    if (input[key] !== undefined && input[key] !== null) return input[key];
  }
  return undefined;
}
const PATH_KEYS = ['path', 'file_path', 'filePath', 'filename', 'file', 'target_path'];

export async function runTool(name, input, ctx) {
  // 跨对话工具不依赖工作区，必须先于工作区校验处理
  if (name === 'list_threads') {
    const missing = bridgeOrFail();
    if (missing) return missing;
    const threads = threadBridge.list().slice(0, 100);
    if (!threads.length) return { ok: true, output: '（本机没有任何对话）' };
    const lines = threads.map(
      (thread) =>
        `- ${thread.id} | ${thread.title} | 用户消息 ${thread.turns} 条 | ${thread.updatedAt} | ${thread.workspace ?? '未绑定工作区'}`,
    );
    return { ok: true, output: `共 ${threads.length} 个对话：\n${lines.join('\n')}` };
  }

  if (name === 'read_thread' || name === 'ask_thread') {
    const missing = bridgeOrFail();
    if (missing) return missing;
    const target = String(input?.target ?? '').trim();
    if (!target) return fail('缺少 target（线程 id 或标题关键词）');
    const found = threadBridge.resolve(target);
    if (!found.ok) return found;
    if (ctx?.threadId && found.thread.id === ctx.threadId) {
      return fail('目标就是当前对话：它的内容已经在本轮上下文里，不需要再读一次');
    }
    if (name === 'read_thread') {
      const limit = Math.min(Math.max(Number(input?.limit) || 20, 1), 100);
      return threadBridge.read(found.thread.id, limit);
    }
    const question = String(input?.question ?? '').trim();
    if (!question) return fail('缺少 question');
    return threadBridge.ask(found.thread.id, question, { signal: ctx?.signal, config: ctx?.config });
  }

  const workspace = ctx.workspace;
  if (!workspace || !existsSync(workspace)) {
    return fail(
      workspace
        ? `工作目录不存在：${workspace}（可能被移动或删除）。请用户在输入框下方点「选择目录」重新绑定后再试。`
        : '当前会话还没有绑定工作目录，文件与命令工具不可用。请用户在输入框下方点「选择目录」选择项目目录后再试。',
    );
  }

  switch (name) {
    case 'echo':
      return { ok: true, output: String(input?.text ?? '') };

    case 'read_file': {
      const resolved = safePath(workspace, pickArg(input, PATH_KEYS));
      if (!resolved.ok) return resolved;
      const stat = statSync(resolved.path);
      if (stat.size > READ_LIMIT) return fail(`文件超过 2MiB（${stat.size} 字节），拒绝读取`);
      // 原生 read：二进制探测 + 行裁剪 + 行号格式化都在常驻子进程里做，
      // 2MiB 文件不再在主进程 split/map/join；返回 null 才回落下面的 JS 实现
      const nativeRead = await readNative(resolved.path, input?.offset, input?.limit);
      if (nativeRead?.status === 'ok') {
        return {
          ok: true,
          output: `${resolved.rel} (${nativeRead.start}-${nativeRead.end}/${nativeRead.total})\n${nativeRead.output}`,
        };
      }
      if (nativeRead?.status === 'binary') return fail('二进制文件，拒绝读取');
      if (nativeRead?.status === 'too-large') {
        return fail(`文件超过 2MiB（${nativeRead.size} 字节），拒绝读取`);
      }
      if (nativeRead?.status === 'not-file') return fail('不是普通文件');
      const buffer = readFileSync(resolved.path);
      if (isBinary(buffer)) return fail('二进制文件，拒绝读取');
      const { slice, total, start, end } = clampLines(
        buffer.toString('utf8'),
        input?.offset,
        input?.limit,
      );
      const numbered = slice.map((line, index) => `${String(start + index).padStart(4, ' ')}  ${line}`);
      return { ok: true, output: `${resolved.rel} (${start}-${end}/${total})\n${numbered.join('\n')}` };
    }

    case 'write_file': {
      const resolved = safePath(workspace, pickArg(input, PATH_KEYS), { allowMissing: true });
      if (!resolved.ok) return resolved;
      const content = String(pickArg(input, ['content', 'contents', 'text', 'body', 'data']) ?? '');
      if (Buffer.byteLength(content) > WRITE_LIMIT) return fail('内容超过 2MiB，拒绝写入');
      if (!parentStaysInside(workspace, resolved.path)) {
        return fail('父目录解析后位于工作区之外（疑似符号链接），拒绝写入');
      }
      const before = existsSync(resolved.path) ? readFileSync(resolved.path, 'utf8') : '';
      // 原生 diff（LCS 在常驻子进程里跑）；二进制缺失 / 失败回落 JS
      const change = (await diffNative(before, content, resolved.rel)) ?? computeChange(before, content, resolved.rel);
      const denied = await checkPermission('write_file', ctx, {
        command: `write_file ${resolved.rel}`,
        ...describeWrite('write_file', resolved.rel, change),
      });
      if (denied) return denied;
      mkdirSync(dirname(resolved.path), { recursive: true });
      writeFileSync(resolved.path, content, 'utf8');
      recordWrite(ctx, {
        rel: resolved.rel, absPath: resolved.path,
        before, after: content, change, tool: 'write_file',
      });
      return {
        ok: true,
        output: `已写入 ${resolved.rel}（+${change.additions} −${change.deletions}）`,
        meta: { path: resolved.rel, additions: change.additions, deletions: change.deletions, diff: change.diff },
      };
    }

    case 'edit_file': {
      const resolved = safePath(workspace, pickArg(input, PATH_KEYS));
      if (!resolved.ok) return resolved;
      const before = readFileSync(resolved.path, 'utf8');
      const oldText = String(
        pickArg(input, ['old', 'old_string', 'oldString', 'old_text', 'oldText', 'search', 'find']) ?? '',
      );
      if (!oldText) return fail('old 不能为空');
      const hits = before.split(oldText).length - 1;
      if (hits === 0) return fail('未找到要替换的原文');
      if (hits > 1) return fail(`原文命中 ${hits} 处，需要更精确的片段`);
      const after = before.replace(
        oldText,
        String(pickArg(input, ['new', 'new_string', 'newString', 'new_text', 'newText', 'replace', 'replacement']) ?? ''),
      );
      const change = (await diffNative(before, after, resolved.rel)) ?? computeChange(before, after, resolved.rel);
      const denied = await checkPermission('edit_file', ctx, {
        command: `edit_file ${resolved.rel}`,
        ...describeWrite('edit_file', resolved.rel, change),
      });
      if (denied) return denied;
      writeFileSync(resolved.path, after, 'utf8');
      recordWrite(ctx, {
        rel: resolved.rel, absPath: resolved.path,
        before, after, change, tool: 'edit_file',
      });
      return {
        ok: true,
        output: `已修改 ${resolved.rel}（+${change.additions} −${change.deletions}）`,
        meta: { path: resolved.rel, additions: change.additions, deletions: change.deletions, diff: change.diff },
      };
    }

    case 'list_dir': {
      const resolved = safePath(workspace, pickArg(input, [...PATH_KEYS, 'dir', 'directory']) ?? '.');
      if (!resolved.ok) return resolved;
      const entries = readdirSync(resolved.path, { withFileTypes: true })
        .filter((entry) => !SKIP_DIRS.has(entry.name))
        .slice(0, 200)
        .map((entry) => `${entry.isDirectory() ? 'dir ' : 'file'} ${entry.name}`);
      return { ok: true, output: `${resolved.rel}\n${entries.join('\n')}` };
    }

    case 'glob_files': {
      const globPattern = String(pickArg(input, ['pattern', 'glob', 'query']) ?? '**/*');
      // 先试原生遍历（不读文件内容，且是异步的，不阻塞主进程）
      const native = await globViaNative(resolve(workspace), globPattern, 200);
      if (native) return native;
      const regex = globToRegExp(globPattern);
      const files = [];
      walk(resolve(workspace), resolve(workspace), 0, files, 4000);
      const matched = files.filter((file) => regex.test(file)).slice(0, 200);
      return {
        ok: true,
        output: matched.length ? matched.join('\n') : '（无匹配）',
        meta: { count: matched.length },
      };
    }

    case 'grep_files': {
      const grepPattern = String(pickArg(input, ['pattern', 'query', 'regex']) ?? '');
      let regex;
      try {
        regex = new RegExp(grepPattern, 'i');
      } catch (error) {
        return fail(`正则无效：${String(error)}`);
      }
      const limit = Number(input?.limit ?? 50);
      // 先试原生扫描器；不可用/正则不兼容时静默回落（下方 JS 路径语义完全一致）
      const native = await grepViaNative(resolve(workspace), grepPattern, limit);
      if (native) return native;
      const files = [];
      walk(resolve(workspace), resolve(workspace), 0, files, 4000);
      const hits = [];
      for (const file of files) {
        if (hits.length >= limit) break;
        const full = join(workspace, file);
        let stat;
        try {
          stat = statSync(full);
        } catch {
          continue;
        }
        if (stat.size > 512 * 1024) continue;
        let text;
        try {
          text = readFileSync(full, 'utf8');
        } catch {
          continue;
        }
        const lines = text.split('\n');
        for (let i = 0; i < lines.length && hits.length < limit; i += 1) {
          if (regex.test(lines[i])) hits.push(`${file}:${i + 1}: ${lines[i].slice(0, 200)}`);
        }
      }
      return { ok: true, output: hits.length ? hits.join('\n') : '（无匹配）', meta: { count: hits.length } };
    }

    case 'run_command': {
      const command = String(pickArg(input, ['command', 'cmd']) ?? '').trim();
      if (!command) return fail('命令为空');
      const danger = checkDangerousCommand(command);
      if (danger) return fail(`已拒绝执行：${danger.reason}`);
      const denied = await checkPermission('run_command', ctx, {
        command,
        summary: '执行命令',
      });
      if (denied) return denied;
      const timeoutMs = Number(input?.timeout_ms ?? DEFAULT_TIMEOUT);
      // 有线程上下文时优先走给 AI 用的持久 shell（cd/export 跨调用保留）；
      // ai-shell 不可用/未配置返回 null，或缺 threadId（如老测试直接调 runTool）时回落旧链路。
      if (ctx.threadId) {
        const stateful = await runAiShellCommand({
          threadId: ctx.threadId,
          workspace,
          command,
          timeoutMs,
          signal: ctx.signal,
        });
        if (stateful) return formatAiShellResult(stateful, { command, timeoutMs, signal: ctx.signal });
      }
      return runCommand(command, workspace, timeoutMs, ctx.signal);
    }

    default:
      return fail(`未知工具：${name}`);
  }
}


/**
 * 把持久 shell（ai-shell）的执行结果格式化成模型可读文本 + 结构化 meta。
 * 状态头拼在 truncate 之后的最终输出最前面，避免长输出把状态头截掉。
 */
function formatAiShellResult(result, { command, timeoutMs, signal }) {
  const timedOut = Boolean(result.timedOut);
  const rawExit = Number(result.exitCode);
  const elapsedMs = Number(result.elapsedMs ?? 0);
  const aborted =
    !timedOut &&
    (Boolean(signal?.aborted) ||
      rawExit === 130 ||
      String(result.error ?? '').includes('中止'));
  const exitCode = timedOut ? 124 : aborted ? 130 : Number.isFinite(rawExit) ? rawExit : result.ok ? 0 : -1;
  const ok = exitCode === 0 && !timedOut && !aborted;
  const cwd = result.cwd || '';
  const timeoutLabel = timeoutMs > 0 ? timeoutMs : elapsedMs;
  const header = timedOut
    ? `[timeout · ${timeoutLabel}ms · exit 124 · cwd=${cwd}]`
    : aborted
      ? `[aborted · exit 130 · cwd=${cwd}]`
      : `[exit ${exitCode} · ${elapsedMs}ms · cwd=${cwd}]`;
  const combined = `${result.stdout ?? ''}${result.stderr ?? ''}`.trim() || '(无输出)';
  const output = `${header}\n${truncate(combined)}`;
  const error = timedOut
    ? `命令超时（${timeoutLabel}ms）`
    : aborted
      ? '已中止'
      : exitCode === 0
        ? undefined
        : `退出码 ${exitCode}`;
  return {
    ok,
    output,
    meta: { exitCode, command, timedOut, elapsedMs, cwd, shell: 'agentshell', stateful: true },
    error,
  };
}

function sanitizedEnv() {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (/key|token|secret|password/i.test(key)) continue;
    env[key] = value;
  }
  // Windows 需要 COMSPEC 才能跑 cmd 内建命令
  return env;
}

/**
 * 原生 shell 执行（一次性）。返回 null 表示「请走系统 shell 兜底」。
 */
function runCommandViaShell(command, cwd, timeoutMs, signal) {
  if (!shellBinary) return Promise.resolve(null);
  return new Promise((resolvePromise) => {
    execFile(
      shellBinary,
      ['-c', command, '--cwd', cwd, '--timeout-ms', String(timeoutMs)],
      {
        timeout: timeoutMs + 5000,
        windowsHide: true,
        maxBuffer: 16 * 1024 * 1024,
        env: sanitizedEnv(),
      },
      (error, stdout) => {
        if (signal?.aborted) {
          resolvePromise({ ok: false, error: '已中止', output: '' });
          return;
        }
        const line = String(stdout ?? '').trim().split('\n').pop() ?? '';
        let payload = null;
        try {
          payload = JSON.parse(line);
        } catch {
          payload = null;
        }
        if (!payload || typeof payload !== 'object') {
          resolvePromise(null); // 原生没跑起来：交给系统 shell
          return;
        }
        if (payload.ok === false) {
          resolvePromise({ ok: false, error: String(payload.error ?? '内置 shell 执行失败'), output: '' });
          return;
        }
        const combined = `${payload.stdout ?? ''}${payload.stderr ?? ''}`.trim() || '(无输出)';
        const exitCode = Number(payload.exitCode ?? 1);
        const timedOut = Boolean(payload.timedOut);
        const output = truncate(
          timedOut ? `${combined}\n命令超时（${timeoutMs}ms）` : combined,
        );
        resolvePromise({
          ok: exitCode === 0 && !timedOut,
          output,
          meta: { exitCode, command, timedOut, elapsedMs: payload.elapsedMs ?? 0, shell: 'agentshell' },
          error: timedOut ? `命令超时（${timeoutMs}ms）` : exitCode === 0 ? undefined : `退出码 ${exitCode}`,
        });
      },
    );
  });
}

async function runCommand(command, cwd, timeoutMs, signal) {
  const native = await runCommandViaShell(command, cwd, timeoutMs, signal);
  if (native) return native;
  return runCommandSystem(command, cwd, timeoutMs, signal);
}

function runCommandSystem(command, cwd, timeoutMs, signal) {
  return new Promise((resolvePromise) => {
    const isWindows = process.platform === 'win32';
    const shell = isWindows ? process.env.COMSPEC ?? 'cmd.exe' : '/bin/sh';
    const args = isWindows ? ['/d', '/s', '/c', command] : ['-c', command];
    const child = spawn(shell, args, { cwd, env: sanitizedEnv(), windowsHide: true });

    let stdout = '';
    let stderr = '';
    let done = false;
    const finish = (result) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolvePromise(result);
    };

    const timer = setTimeout(() => {
      child.kill();
      finish({ ok: false, error: `命令超时（${timeoutMs}ms）`, output: truncate(stdout + stderr) });
    }, timeoutMs);

    const onAbort = () => {
      child.kill();
      finish({ ok: false, error: '已中止', output: truncate(stdout + stderr) });
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    child.stdout.on('data', (chunk) => {
      if (stdout.length < OUTPUT_LIMIT) stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk) => {
      if (stderr.length < OUTPUT_LIMIT) stderr += chunk.toString('utf8');
    });
    child.on('error', (error) => finish({ ok: false, error: String(error) }));
    child.on('close', (code) => {
      signal?.removeEventListener('abort', onAbort);
      finish({
        ok: code === 0,
        output: truncate(`${stdout}${stderr}`.trim() || '(无输出)'),
        meta: { exitCode: code ?? -1, command },
        error: code === 0 ? undefined : `退出码 ${code}`,
      });
    });
  });
}

function truncate(text) {
  if (text.length <= OUTPUT_LIMIT) return text;
  return `${text.slice(0, OUTPUT_LIMIT)}\n…（已截断，共 ${text.length} 字符）`;
}

/** 目录树（供右栏「文件」页签使用）。 */
export function workspaceTree(workspace, maxDepth = 3, budget = 400) {
  const root = resolve(workspace);
  if (!existsSync(root)) return null;
  const out = [];
  const walkNode = (dir, depth) => {
    if (out.length >= budget || depth > maxDepth) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (out.length >= budget) return;
      if (SKIP_DIRS.has(entry.name)) continue;
      const full = join(dir, entry.name);
      const rel = relative(root, full).split(sep).join('/');
      out.push({ path: rel, name: entry.name, dir: entry.isDirectory(), depth });
      if (entry.isDirectory()) walkNode(full, depth + 1);
    }
  };
  walkNode(root, 0);
  return out;
}

/**
 * 原生工作区树（agentscan tree）：与 workspaceTree 输出逐条一致，但遍历在子进程里做。
 *
 * 为什么需要：workspaceTree 用的是同步 readdirSync，跑在 Electron 主进程上，
 * 大目录（depth 6 / budget 3000，比如 node_modules）会把主进程卡住 30-260ms，
 * 期间所有 IPC 都得排队。走 sidecar 后主进程只等一个 Promise，UI 不卡。
 * 二进制缺失 / 失败返回 null，调用方回落同步 JS 版本。
 */
export async function workspaceTreeNative(workspace, maxDepth = 3, budget = 400) {
  if (!scanBinary) return null;
  const root = resolve(workspace);
  if (!existsSync(root)) return null;
  const payload = await runScanJson([
    'tree',
    '--root',
    root,
    '--max-depth',
    String(maxDepth),
    '--budget',
    String(budget),
  ]);
  if (!payload || !Array.isArray(payload.nodes)) return null;
  return payload.nodes;
}

export { READ_LIMIT, WRITE_LIMIT };
