/**
 * 给 AI 用的持久 shell 会话（native/agentshell --serve）。
 *
 * 为什么用常驻进程：AI 经常先 `cd` 再执行命令、先 `export` 再用变量，
 * 一次性进程每次都要重传 cwd/env，而且超时只能杀掉直接子进程、孙进程会残留。
 * 这里按 threadId 维护一个常驻 agentshell：命令串行排队、stdin 逐行写入、
 * stdout 按行解析 JSON；超时/中止时用 taskkill /T /F 杀整棵进程树并丢弃会话。
 * 二进制缺失或启动失败时返回 null / 可读错误，不向调用方抛异常。
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

let shellBinary = null;
const sessions = new Map(); // threadId -> session
const queues = new Map(); // threadId -> promise 链尾，保证同线程命令串行

/** 与 tools.mjs 同规则过滤敏感环境变量，避免把凭据带进 shell 子进程。 */
function sanitizedEnv() {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (/key|token|secret|password/i.test(key)) continue;
    env[key] = value;
  }
  return env;
}

function baseResult(overrides) {
  return {
    ok: false,
    exitCode: 1,
    stdout: '',
    stderr: '',
    timedOut: false,
    elapsedMs: 0,
    cwd: null,
    shell: 'agentshell',
    ...overrides,
  };
}

/** 传入 agentshell 路径；null 或文件不存在视为不可用。 */
export function configureAiShell(binary) {
  const next = binary && existsSync(binary) ? String(binary) : null;
  if (next === shellBinary) return;
  closeAllAiShells();
  shellBinary = next;
}

function killTree(child) {
  if (!child) return;
  try {
    if (process.platform === 'win32' && child.pid) {
      // Windows 上 child.kill 只杀直接子进程，必须用 taskkill /T 连孙进程一起收掉
      const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
      });
      killer.on('error', () => {});
      killer.unref?.();
    } else {
      child.kill('SIGKILL');
    }
  } catch {
    // 进程可能已经退出，忽略
  }
  try {
    child.stdin?.destroy();
  } catch {
    // 已关闭
  }
  try {
    child.unref?.();
  } catch {
    // 忽略
  }
}

/** 主动丢弃会话（超时/中止/关闭/换工作区）：杀掉进程树，并用给定结果结算等待中的命令。 */
function dropSession(session, pendingValue) {
  if (!session) return;
  const wasDead = session.dead;
  session.dead = true;
  if (sessions.get(session.threadId) === session) sessions.delete(session.threadId);
  if (!wasDead) killTree(session.child);
  const entry = session.pending;
  session.pending = null;
  if (entry) entry.resolve(pendingValue);
}

/** 子进程自己退出或启动失败时清理会话；正常退出时给上层 null 触发重拉重试。 */
function failSession(session, errorMessage) {
  if (session.dead) return;
  session.dead = true;
  if (sessions.get(session.threadId) === session) sessions.delete(session.threadId);
  const entry = session.pending;
  session.pending = null;
  if (!entry) return;
  if (errorMessage) {
    entry.resolve(baseResult({
      ok: false,
      exitCode: 1,
      elapsedMs: Date.now() - entry.startedAt,
      cwd: session.workspace,
      error: errorMessage,
    }));
  } else {
    entry.resolve(null);
  }
}

function normalizePayload(payload, fallbackCwd, startedAt) {
  const parsedOk = payload.ok !== false;
  const exitCode = Number.isFinite(payload.exitCode) ? payload.exitCode : parsedOk ? 0 : 1;
  const timedOut = payload.timedOut === true;
  const result = {
    ok: parsedOk && exitCode === 0 && !timedOut,
    exitCode,
    stdout: typeof payload.stdout === 'string' ? payload.stdout : '',
    stderr: typeof payload.stderr === 'string' ? payload.stderr : '',
    timedOut,
    elapsedMs: Number.isFinite(payload.elapsedMs) ? payload.elapsedMs : Date.now() - startedAt,
    cwd: typeof payload.cwd === 'string' && payload.cwd ? payload.cwd : fallbackCwd,
    shell: 'agentshell',
  };
  if (!parsedOk) {
    result.error = typeof payload.error === 'string' && payload.error ? payload.error : '命令执行失败';
  }
  return result;
}

function onData(session, chunk) {
  if (session.dead) return;
  session.buffer += chunk;
  let index = session.buffer.indexOf('\n');
  while (index >= 0) {
    const line = session.buffer.slice(0, index).trim();
    session.buffer = session.buffer.slice(index + 1);
    index = session.buffer.indexOf('\n');
    if (!line) continue;
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue; // 非协议行（杂散输出）忽略，等待下一条 JSON
    }
    if (!parsed || typeof parsed !== 'object') continue;
    const entry = session.pending;
    if (!entry) continue; // 超时后迟到的输出，丢弃
    session.pending = null;
    entry.resolve(normalizePayload(parsed, session.workspace, entry.startedAt));
  }
}

function createSession(threadId, workspace) {
  const child = spawn(shellBinary, ['--serve', '--cwd', workspace, '--timeout-ms', '0'], {
    cwd: workspace,
    env: sanitizedEnv(),
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const session = { threadId, workspace, child, buffer: '', pending: null, dead: false };
  sessions.set(threadId, session);
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => onData(session, chunk));
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', () => {}); // 必须消费，否则管道写满会卡住子进程
  child.stdin.on('error', () => {}); // 写失败交给 write 的 try/catch 与 close 处理，避免未捕获异常
  child.on('error', (err) => failSession(session, `shell 启动失败：${err?.message ?? err}`));
  child.on('close', () => failSession(session, null));
  return session;
}

function runOnce(session, workspace, command, timeoutMs, signal) {
  return new Promise((resolvePromise) => {
    if (session.dead) {
      resolvePromise(null);
      return;
    }
    let settled = false;
    const entry = { resolve: null, timer: null, signal, onAbort: null, startedAt: Date.now() };
    const finish = (value) => {
      if (settled) return;
      settled = true;
      if (entry.timer) clearTimeout(entry.timer);
      if (entry.onAbort && signal) signal.removeEventListener('abort', entry.onAbort);
      if (session.pending === entry) session.pending = null;
      resolvePromise(value);
    };
    entry.resolve = finish;
    session.pending = entry;

    if (timeoutMs > 0) {
      entry.timer = setTimeout(() => {
        if (settled) return;
        dropSession(session, baseResult({
          ok: false,
          exitCode: 124,
          timedOut: true,
          elapsedMs: Date.now() - entry.startedAt,
          cwd: workspace,
          error: `命令超时（${timeoutMs}ms）`,
        }));
      }, timeoutMs);
    }
    if (signal) {
      entry.onAbort = () => {
        if (settled) return;
        dropSession(session, baseResult({
          ok: false,
          exitCode: 130,
          elapsedMs: Date.now() - entry.startedAt,
          cwd: workspace,
          error: '已中止',
        }));
      };
      if (signal.aborted) {
        entry.onAbort();
        return;
      }
      signal.addEventListener('abort', entry.onAbort, { once: true });
    }
    try {
      session.child.stdin.write(`${command}\n`);
    } catch (err) {
      dropSession(session, baseResult({
        ok: false,
        exitCode: 1,
        elapsedMs: Date.now() - entry.startedAt,
        cwd: workspace,
        error: `写入 shell 失败：${err?.message ?? err}`,
      }));
    }
  });
}

async function execute(threadId, workspace, command, timeoutMs, signal) {
  const startedAt = Date.now();
  if (signal?.aborted) {
    return baseResult({ exitCode: 130, elapsedMs: 0, cwd: workspace, error: '已中止' });
  }
  // --serve 对空行与纯注释行不输出 JSON，直接当空操作返回，避免白白等到超时
  const meaningful = command.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (meaningful.length === 0 || meaningful.every((line) => line.startsWith('#'))) {
    return baseResult({ ok: true, exitCode: 0, elapsedMs: 0, cwd: workspace });
  }
  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (signal?.aborted) {
      return baseResult({ exitCode: 130, elapsedMs: Date.now() - startedAt, cwd: workspace, error: '已中止' });
    }
    let session = sessions.get(threadId);
    if (session && session.workspace !== workspace) {
      // 工作区变了：旧会话的 cwd/env 不再适用，关掉重建
      dropSession(session, null);
      session = null;
    }
    if (!session || session.dead) session = createSession(threadId, workspace);
    const result = await runOnce(session, workspace, command, timeoutMs, signal);
    if (result) return result;
    // null 表示 shell 进程在执行中退出（典型是执行了 exit）：重拉会话重试一次
  }
  return baseResult({
    ok: false,
    exitCode: 1,
    elapsedMs: Date.now() - startedAt,
    cwd: workspace,
    error: 'shell 进程已退出',
  });
}

/**
 * 在指定线程的常驻会话里执行一条命令。
 * 二进制未配置 / 不存在时返回 null，调用方据此回落旧的执行路径。
 */
export function runAiShellCommand({ threadId, workspace, command, timeoutMs = 30000, signal } = {}) {
  if (!shellBinary || !existsSync(shellBinary)) return Promise.resolve(null);
  const key = String(threadId ?? 'default');
  const cwd = workspace ? resolve(String(workspace)) : process.cwd();
  const limit = Number.isFinite(timeoutMs) ? timeoutMs : 30000;
  const cmd = String(command ?? '');
  const prev = queues.get(key) ?? Promise.resolve();
  const task = prev
    .then(
      () => execute(key, cwd, cmd, limit, signal),
      () => execute(key, cwd, cmd, limit, signal),
    )
    .catch((err) => baseResult({
      ok: false,
      exitCode: 1,
      cwd,
      error: `shell 执行失败：${err?.message ?? err}`,
    }));
  queues.set(key, task);
  task.then(() => {
    if (queues.get(key) === task) queues.delete(key);
  });
  return task;
}

/** 杀掉该线程的会话（删线程时调用）。 */
export function closeAiShell(threadId) {
  const key = String(threadId ?? 'default');
  const session = sessions.get(key);
  if (!session) return;
  dropSession(session, baseResult({
    ok: false,
    exitCode: 1,
    cwd: session.workspace,
    error: 'shell 会话已关闭',
  }));
}

/** 退出应用时调用：关闭全部会话。 */
export function closeAllAiShells() {
  for (const session of [...sessions.values()]) {
    dropSession(session, baseResult({
      ok: false,
      exitCode: 1,
      cwd: session.workspace,
      error: 'shell 会话已关闭',
    }));
  }
  sessions.clear();
}
