/**
 * 原生计算核心（native/agentcore）的常驻客户端。
 *
 * 为什么是常驻进程而不是每次 spawn：
 *   - 主进程剩下的 CPU 热点是 diff（LCS 动态规划）与大文件读（二进制探测 + 行裁剪 +
 *     行号格式化）。它们的数据量大、调用频繁，但在 Windows 上
 *     每起一个进程就要 ~10ms —— 单次 spawn 会把 Rust 省下来的时间全吃回去；
 *   - 所以 agentcore 提供 `--serve`：stdin 逐请求读取（一行 JSON 头 + 头里声明的原始
 *     字节负载，不做 JSON 转义），stdout 每条一行 JSON 并立即 flush。单次调用只剩 IPC
 *     往返（亚毫秒级）。
 *
 * 可靠性约定（与 ai-shell / agentscan 一致）：
 *   - 二进制未配置 / 不存在 → 所有函数立刻返回 null，调用方回落纯 JS 实现；
 *   - 进程崩溃 / 启动失败 / 请求超时（15s）→ 当前请求返回 null，杀掉常驻进程，下一次
 *     请求自动重启；同进程内请求严格串行（裸字节负载不能交错）；
 *   - 绝不 reject：调用方只需要 `?? 回落JS`。
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';

const REQUEST_TIMEOUT_MS = 15000;

let binary = null;
let worker = null;
let seq = 0;
/** 串行队列：agentcore 一次只处理一个请求（负载是裸字节流） */
let queue = Promise.resolve();

export function configureNativeCore(path) {
  binary = path && existsSync(path) ? path : null;
  if (!binary) stopWorker();
}

export function closeNativeCore() {
  stopWorker();
}

/** 供回归脚本判断当前是否走原生路径。 */
export function nativeCoreConfigured() {
  return Boolean(binary);
}

function stopWorker() {
  const current = worker;
  worker = null;
  if (!current) return;
  for (const waiter of current.pending.values()) waiter.finish(null);
  current.pending.clear();
  try {
    current.child.stdin?.end();
    current.child.kill();
  } catch {
    /* 已退出 */
  }
}

function ensureWorker() {
  if (!binary) return null;
  if (worker && !worker.child.killed && worker.child.exitCode === null) return worker;
  let child;
  try {
    child = spawn(binary, ['--serve'], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  } catch {
    return null;
  }
  const session = { child, pending: new Map(), buffer: '', stderr: '' };
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    session.buffer += chunk;
    let index;
    while ((index = session.buffer.indexOf('\n')) >= 0) {
      const line = session.buffer.slice(0, index).trim();
      session.buffer = session.buffer.slice(index + 1);
      if (!line) continue;
      let payload = null;
      try {
        payload = JSON.parse(line);
      } catch {
        continue;
      }
      const waiter = session.pending.get(payload?.id);
      if (!waiter) continue;
      session.pending.delete(payload.id);
      waiter.finish(payload.ok === true ? (payload.result ?? null) : null);
    }
  });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => {
    session.stderr = `${session.stderr}${chunk}`.slice(-2000);
  });
  const failAll = () => {
    if (worker === session) worker = null;
    const waiters = [...session.pending.values()];
    session.pending.clear();
    for (const waiter of waiters) waiter.finish(null);
  };
  child.on('error', failAll);
  child.on('close', failAll);
  worker = session;
  return session;
}

/**
 * 发送一个请求。`build(id)` 返回 `{ header, payload }`，header 会与 `{ id, op }` 合并成
 * 一行 JSON，随后写入 payload（Buffer 或 null）。返回 `result | null`。
 */
function request(op, build) {
  const task = () =>
    new Promise((resolvePromise) => {
      const session = ensureWorker();
      if (!session) {
        resolvePromise(null);
        return;
      }
      const id = ++seq;
      let settled = false;
      let timer = null;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        resolvePromise(value);
      };
      timer = setTimeout(() => {
        // 单条请求卡住：杀掉常驻进程（下次请求自动重启），本次回落 JS
        if (worker === session) stopWorker();
        finish(null);
      }, REQUEST_TIMEOUT_MS);
      session.pending.set(id, { finish });
      try {
        const { header, payload } = build(id);
        session.child.stdin.write(`${JSON.stringify({ id, op, ...header })}\n`);
        if (payload && payload.length) session.child.stdin.write(payload);
      } catch {
        session.pending.delete(id);
        finish(null);
      }
    });
  const next = queue.then(task, task);
  queue = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

/**
 * 原生 diff：返回与 `computeChange(before, after, path)` 逐字段一致的对象，失败返回 null。
 */
export function diffNative(before, after, path = '') {
  if (!binary) return Promise.resolve(null);
  const beforeBuf = Buffer.from(String(before ?? ''), 'utf8');
  const afterBuf = Buffer.from(String(after ?? ''), 'utf8');
  return request('diff', () => ({
    header: { path: String(path ?? ''), beforeLen: beforeBuf.length, afterLen: afterBuf.length },
    payload: Buffer.concat([beforeBuf, afterBuf]),
  }));
}

/**
 * 原生 read：读文件 + 二进制探测 + 行裁剪 + 行号格式化。
 * 返回 `{ status: 'ok', total, start, end, output } | { status: 'binary' } |
 * { status: 'too-large', size } | { status: 'not-file' } | { status: 'missing' }`，失败返回 null。
 */
export function readNative(absPath, offset, limit) {
  if (!binary) return Promise.resolve(null);
  const rawOffset = Number(offset);
  const rawLimit = Number(limit);
  const header = {
    path: String(absPath ?? ''),
    offset: offset === undefined || offset === null || !Number.isFinite(rawOffset) ? 1 : rawOffset,
    limit: limit === undefined || limit === null || !Number.isFinite(rawLimit) ? 200 : rawLimit,
  };
  return request('read', () => ({ header, payload: null }));
}
