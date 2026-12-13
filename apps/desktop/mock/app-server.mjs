#!/usr/bin/env node
/**
 * Mock Codex app-server：newline-delimited JSON-RPC over stdio。
 *
 * 启动：node mock/app-server.mjs
 * stdout 只输出协议帧，日志走 stderr，避免污染事件流。
 *
 * 方法：
 *   initialize          握手
 *   thread/list         线程列表
 *   thread/read         读取线程历史
 *   thread/start        新建线程
 *   turn/start          发起一轮（立即返回，后续以通知流式下发）
 *   turn/interrupt      中断当前回合
 *
 * 通知：
 *   turn/started / item/started / item/delta / item/completed
 *   turn/completed / thread/tokenUsage/updated
 */
import { createInterface } from 'node:readline';
import {
  createThread,
  getThread,
  listThreads,
  nextId,
  readThread,
  runTurn,
} from '../shared/mock-engine.mjs';

const SPEED = Number(process.env.MOCK_SPEED ?? 1);

const activeTurns = new Map();

function send(payload) {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

function notify(method, params) {
  send({ jsonrpc: '2.0', method, params });
}

function reply(id, result) {
  send({ jsonrpc: '2.0', id, result });
}

function fail(id, code, message) {
  send({ jsonrpc: '2.0', id, error: { code, message } });
}

async function handle(method, params) {
  switch (method) {
    case 'initialize':
      return {
        serverInfo: { name: 'mock-codex-app-server', version: '0.1.0' },
        capabilities: { threads: true, turns: true, streaming: true, workbench: true },
      };
    case 'thread/list':
      return { threads: listThreads() };
    case 'thread/read':
      return readThread(params?.threadId);
    case 'thread/start': {
      const thread = createThread({ projectId: params?.projectId, title: params?.title });
      notify('thread/started', { thread });
      return { thread };
    }
    case 'turn/start': {
      const threadId = String(params?.threadId ?? '');
      const thread = getThread(threadId);
      if (!thread) throw Object.assign(new Error('thread not found'), { code: -32004 });
      if (activeTurns.has(threadId)) {
        throw Object.assign(new Error('turn already running'), { code: -32010 });
      }
      const prompt = String(params?.prompt ?? '').trim() || '继续';
      const turnId = nextId('turn');
      let aborted = false;
      activeTurns.set(threadId, { turnId, abort: () => (aborted = true) });
      const emit = (event, payload) => notify(event, payload);
      void runTurn({
        threadId,
        turnId,
        prompt,
        emit,
        speed: SPEED,
        shouldAbort: () => aborted,
      })
        .catch((error) => {
          process.stderr.write(`[mock-app-server] turn failed: ${error?.stack ?? error}\n`);
          notify('turn/completed', {
            threadId,
            turn: { id: turnId, status: 'failed', error: String(error?.message ?? error) },
          });
        })
        .finally(() => activeTurns.delete(threadId));
      return { turn: { id: turnId, status: 'in_progress' } };
    }
    case 'turn/interrupt': {
      const threadId = String(params?.threadId ?? '');
      const active = activeTurns.get(threadId);
      if (active) active.abort();
      return { ok: Boolean(active) };
    }
    default:
      throw Object.assign(new Error(`unknown method: ${method}`), { code: -32601 });
  }
}

const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const text = line.trim();
  if (!text) return;
  let frame;
  try {
    frame = JSON.parse(text);
  } catch {
    process.stderr.write('[mock-app-server] invalid json line\n');
    return;
  }
  const { id, method, params } = frame;
  if (!method) return;
  handle(method, params)
    .then((result) => reply(id, result))
    .catch((error) => fail(id, error?.code ?? -32000, error?.message ?? 'internal error'));
});

process.stderr.write(`[mock-app-server] ready (speed=${SPEED})\n`);
