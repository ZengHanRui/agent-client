/**
 * 原生扫描器（native/agentscan）的常驻会话客户端。
 *
 * 为什么需要：agentscan 的 grep/glob/tree 每次调用都新起一个进程，Windows 上光进程启动
 * 就要 ~10ms —— tree（文件面板刷新，3 层 400 节点）算下来 19ms，比纯 JS 的 8ms 还慢，
 * 只是不阻塞主进程而已。改成 `--serve` 常驻后单次调用只剩 IPC 往返：tree ~1–2ms、
 * glob 省 ~10ms、grep 省 ~10ms，同时仍然不阻塞主进程。
 *
 * 约定与 native-core / ai-shell 一致：未配置或失败返回 null，调用方回落一次性 spawn
 * 或纯 JS；进程崩溃/超时自动重启；同进程内请求串行；绝不 reject。
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';

const REQUEST_TIMEOUT_MS = 20000;

let binary = null;
let worker = null;
let seq = 0;
let queue = Promise.resolve();

export function configureNativeScan(path) {
  binary = path && existsSync(path) ? path : null;
  if (!binary) stopWorker();
}

export function closeNativeScan() {
  stopWorker();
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
  const session = { child, pending: new Map(), buffer: '' };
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
      // ok:false 且 fallback:true 表示「正则不被 Rust 支持」，调用方应直接走 JS 实现；
      // 其余失败返回 null 让调用方回落一次性 spawn（可能是常驻进程本身出了问题）
      if (payload.ok === true) waiter.finish(payload.result ?? null);
      else if (payload.fallback === true) waiter.finish({ fallback: true });
      else waiter.finish(null);
    }
  });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', () => {
    /* 调试信息丢弃：stdout 才是协议通道 */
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
 * 发送一条扫描请求（`{ cmd: 'grep'|'glob'|'tree', root, pattern?, limit?, maxFiles?, maxDepth?, budget? }`）。
 * 返回 `result | { fallback: true } | null`。
 */
export function scanRequest(params) {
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
        if (worker === session) stopWorker();
        finish(null);
      }, REQUEST_TIMEOUT_MS);
      session.pending.set(id, { finish });
      try {
        session.child.stdin.write(`${JSON.stringify({ id, ...params })}\n`);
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
