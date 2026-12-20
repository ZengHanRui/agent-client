/**
 * MCP 客户端（stdio，JSON-RPC 2.0，按行分帧）。
 *
 * 只实现客户端需要的最小集：initialize → tools/list → tools/call。
 * 不做 resources/prompts（当前 Agent 循环用不到，先不加复杂度）。
 *
 * 生命周期：懒启动（第一次用到才拉起子进程），空闲 5 分钟自动退出，进程异常退出会标记为 error。
 */
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';

const APP_VERSION = String(createRequire(import.meta.url)('../../package.json').version ?? '0.0.0');

const PROTOCOL_VERSION = '2024-11-05';
const IDLE_MS = 5 * 60 * 1000;
const CALL_TIMEOUT_MS = 60000;

export class McpClient {
  constructor(config) {
    this.config = config;
    this.child = null;
    this.nextId = 0;
    this.pending = new Map();
    this.buffer = '';
    this.status = 'idle';
    this.error = null;
    this.tools = [];
    this.idleTimer = null;
  }

  async ensureStarted() {
    if (this.status === 'ready' && this.child) return;
    if (this.status === 'starting') {
      await new Promise((resolve) => {
        const timer = setInterval(() => {
          if (this.status !== 'starting') {
            clearInterval(timer);
            resolve();
          }
        }, 100);
      });
      if (this.status !== 'ready') throw new Error(this.error ?? 'MCP 启动失败');
      return;
    }

    this.status = 'starting';
    this.error = null;

    const { command, args = [], env = {} } = this.config;
    const child = spawn(command, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, ...env },
      windowsHide: true,
    });
    this.child = child;

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => this.onData(chunk));
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      const text = String(chunk).trim();
      if (text) process.stderr.write(`[mcp:${this.config.name}] ${text.slice(0, 300)}\n`);
    });
    child.on('error', (error) => this.fail(String(error)));
    child.on('exit', (code) => {
      if (this.status === 'ready') this.fail(`进程退出（code ${code}）`);
      this.child = null;
    });

    try {
      await this.request('initialize', {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: { tools: {} },
        clientInfo: { name: 'agent-client-desktop', version: APP_VERSION },
      });
      this.notify('notifications/initialized', {});
      const listed = await this.request('tools/list', {});
      this.tools = Array.isArray(listed?.tools) ? listed.tools : [];
      this.status = 'ready';
      this.resetIdle();
    } catch (error) {
      this.fail(String(error instanceof Error ? error.message : error));
      throw error;
    }
  }

  onData(chunk) {
    this.buffer += chunk;
    let index = this.buffer.indexOf('\n');
    while (index >= 0) {
      const line = this.buffer.slice(0, index).trim();
      this.buffer = this.buffer.slice(index + 1);
      if (line.startsWith('{')) {
        try {
          this.onMessage(JSON.parse(line));
        } catch {
          /* 忽略非 JSON 行（有些服务器会打日志到 stdout） */
        }
      }
      index = this.buffer.indexOf('\n');
    }
  }

  onMessage(message) {
    if (message.id === undefined) return; // 服务器主动通知，忽略
    const entry = this.pending.get(message.id);
    if (!entry) return;
    this.pending.delete(message.id);
    clearTimeout(entry.timer);
    if (message.error) entry.reject(new Error(message.error.message ?? 'MCP 调用失败'));
    else entry.resolve(message.result);
  }

  write(payload) {
    if (!this.child?.stdin.writable) throw new Error('MCP 进程未就绪');
    this.child.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  request(method, params, timeoutMs = CALL_TIMEOUT_MS) {
    const id = (this.nextId += 1);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP 请求超时：${method}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.write({ jsonrpc: '2.0', id, method, params });
      } catch (error) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(error);
      }
    });
  }

  notify(method, params) {
    try {
      this.write({ jsonrpc: '2.0', method, params });
    } catch {
      /* 通知失败不致命 */
    }
  }

  async callTool(name, input) {
    await this.ensureStarted();
    this.resetIdle();
    const result = await this.request('tools/call', { name, arguments: input ?? {} });
    const parts = Array.isArray(result?.content) ? result.content : [];
    const text = parts
      .map((part) => {
        if (part?.type === 'text') return part.text ?? '';
        if (part?.type === 'resource') return `[resource] ${part.resource?.uri ?? ''}`;
        return `[${part?.type ?? 'unknown'}]`;
      })
      .filter(Boolean)
      .join('\n');
    return { ok: !result?.isError, output: text || '（无输出）' };
  }

  resetIdle() {
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => this.close(), IDLE_MS);
    this.idleTimer.unref?.();
  }

  fail(reason) {
    this.status = 'error';
    this.error = reason;
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(new Error(reason));
    }
    this.pending.clear();
  }

  close() {
    clearTimeout(this.idleTimer);
    try {
      this.child?.kill();
    } catch {
      /* 忽略 */
    }
    this.child = null;
    this.status = 'idle';
  }

  snapshot() {
    return {
      id: this.config.id,
      name: this.config.name,
      status: this.status,
      error: this.error,
      tools: this.tools.map((tool) => ({
        name: String(tool.name),
        description: String(tool.description ?? ''),
      })),
    };
  }
}
