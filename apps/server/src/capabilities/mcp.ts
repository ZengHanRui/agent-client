import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, dirname, delimiter } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { McpServerConfig, McpServerDto } from '@agent/shared';
import { env } from '../config/env.js';
import { registerTool, unregisterTool } from '../tools/registry.js';

/**
 * MCP（Model Context Protocol）客户端。
 *
 * 协议要点（见 modelcontextprotocol.io/specification/2025-11-25/server/tools）：
 *  - 全部消息是 JSON-RPC 2.0；本地 server 用 stdio（换行分隔），远程用 Streamable HTTP。
 *  - 经典流程 initialize → notifications/initialized → tools/list → tools/call。
 *  - 2026-07-28 修订改为无握手 + server/discover；这里两个时代都试，谁通走谁。
 *
 * 安全边界：只有用户在能力中心显式配置的 server 才会被 spawn / 请求；
 * 工具名带 mcp__<server>__ 前缀，断开时回收，不留残留。
 */

const PROTOCOL_VERSION = '2025-06-18';

interface JsonRpcResponse {
  jsonrpc?: string;
  id?: number | string | null;
  result?: Record<string, unknown>;
  error?: { code?: number; message?: string; data?: unknown };
  method?: string;
}

interface Pending {
  resolve: (value: Record<string, unknown>) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface Transport {
  request(method: string, params: Record<string, unknown>): Promise<Record<string, unknown>>;
  notify(method: string, params: Record<string, unknown>): void;
  close(): void;
}

function asObject(v: unknown): Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : {};
}

/**
 * 子进程环境：把 node.exe 所在目录补进 PATH。
 * 服务可能由全路径的 node.exe 启动（该目录不在 PATH），此时 shell 找不到
 * npx/npm.cmd，子进程立即退出，表现为「MCP 连接已关闭」。补上即可稳定解析。
 */
function childEnv(): NodeJS.ProcessEnv {
  const next: NodeJS.ProcessEnv = { ...process.env };
  const nodeDir = dirname(process.execPath);
  const pathKey =
    Object.keys(next).find((key) => key.toUpperCase() === 'PATH') ?? 'PATH';
  const current = next[pathKey] ?? '';
  const parts = current.split(delimiter).filter(Boolean);
  const already = parts.some(
    (part) => part.toLowerCase() === nodeDir.toLowerCase(),
  );
  if (!already) next[pathKey] = [nodeDir, ...parts].join(delimiter);
  return next;
}

class StdioTransport implements Transport {
  private child: ChildProcessWithoutNullStreams;
  private buffer = '';
  private pending = new Map<number, Pending>();
  private nextId = 1;
  private stderrTail = '';
  private closed = false;

  constructor(private readonly cfg: McpServerConfig) {
    const command = cfg.command ?? '';
    if (!command) throw new Error('stdio 传输需要 command');
    this.child = spawn(command, cfg.args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      // Windows 下 npx / .cmd 需要 shell；命令由用户显式填写，UI 已有风险提示
      shell: process.platform === 'win32',
      env: childEnv(),
      windowsHide: true,
    });
    this.child.stdout.setEncoding('utf8');
    this.child.stdout.on('data', (chunk: string) => this.onData(chunk));
    this.child.stderr.setEncoding('utf8');
    this.child.stderr.on('data', (chunk: string) => {
      this.stderrTail = (this.stderrTail + chunk).slice(-2000);
    });
    this.child.on('exit', (code) => {
      this.closed = true;
      for (const [, p] of this.pending) {
        clearTimeout(p.timer);
        p.reject(new Error(`MCP 进程退出 (code=${String(code)})：${this.stderrTail.slice(-200)}`));
      }
      this.pending.clear();
    });
  }

  private onData(chunk: string): void {
    this.buffer += chunk;
    let idx = this.buffer.indexOf('\n');
    while (idx !== -1) {
      const line = this.buffer.slice(0, idx).trim();
      this.buffer = this.buffer.slice(idx + 1);
      if (line) this.onLine(line);
      idx = this.buffer.indexOf('\n');
    }
  }

  private onLine(line: string): void {
    let msg: JsonRpcResponse;
    try {
      msg = JSON.parse(line) as JsonRpcResponse;
    } catch {
      return; // 服务端往 stdout 打了非协议日志，忽略
    }
    if (typeof msg.id === 'number' && this.pending.has(msg.id)) {
      const p = this.pending.get(msg.id);
      if (!p) return;
      clearTimeout(p.timer);
      this.pending.delete(msg.id);
      if (msg.error) {
        p.reject(new Error(msg.error.message ?? `JSON-RPC 错误 ${String(msg.error.code ?? '')}`));
      } else {
        p.resolve(asObject(msg.result));
      }
    }
  }

  request(method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (this.closed) return Promise.reject(new Error('MCP 连接已关闭'));
    const id = this.nextId++;
    const payload = JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n';
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP 请求超时: ${method}`));
      }, 20_000);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer });
      this.child.stdin.write(payload);
    });
  }

  notify(method: string, params: Record<string, unknown>): void {
    if (this.closed) return;
    this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
  }

  close(): void {
    this.closed = true;
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new Error('MCP 连接已关闭'));
    }
    this.pending.clear();
    try { this.child.kill(); } catch { /* 已退出 */ }
  }
}

class HttpTransport implements Transport {
  private nextId = 1;
  private sessionId: string | null = null;
  private protocolVersion = PROTOCOL_VERSION;

  constructor(private readonly cfg: McpServerConfig) {
    if (!cfg.url) throw new Error('HTTP 传输需要 url');
  }

  async request(method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const id = this.nextId++;
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': this.protocolVersion,
      ...this.cfg.headers,
    };
    if (this.sessionId) headers['mcp-session-id'] = this.sessionId;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('MCP_TIMEOUT')), 20_000);
    timer.unref?.();
    let response: Response;
    try {
      response = await fetch(this.cfg.url ?? '', {
        method: 'POST',
        headers,
        body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }
    const sid = response.headers.get('mcp-session-id');
    if (sid) this.sessionId = sid;
    const text = await response.text();
    const contentType = response.headers.get('content-type') ?? '';
    let msg: JsonRpcResponse;
    if (contentType.includes('text/event-stream') || text.includes('data:')) {
      const dataLines = text
        .split('\n')
        .filter((l) => l.startsWith('data:'))
        .map((l) => l.slice(5).trim());
      msg = JSON.parse(dataLines.join('\n') || '{}') as JsonRpcResponse;
    } else {
      msg = JSON.parse(text || '{}') as JsonRpcResponse;
    }
    if (msg.error) throw new Error(msg.error.message ?? `HTTP ${response.status}`);
    if (!response.ok) throw new Error(`MCP HTTP ${response.status}`);
    return asObject(msg.result);
  }

  notify(method: string, params: Record<string, unknown>): void {
    // Streamable HTTP 允许把通知作为单向 POST；失败不影响主流程
    void this.request(method, params).catch(() => undefined);
  }

  close(): void {
    this.sessionId = null;
  }
}

interface Connection {
  cfg: McpServerConfig;
  dto: McpServerDto;
  transport: Transport | null;
  toolNames: string[];
}

const connections = new Map<string, Connection>();

function configPath(): string {
  return join(env.dataDir, 'mcp-servers.json');
}

function readConfigs(): McpServerConfig[] {
  try {
    const raw = JSON.parse(readFileSync(configPath(), 'utf8')) as unknown;
    if (!Array.isArray(raw)) return [];
    return raw.filter((x): x is McpServerConfig => {
      const o = asObject(x);
      return typeof o.id === 'string' && typeof o.name === 'string';
    });
  } catch {
    return [];
  }
}

function writeConfigs(list: McpServerConfig[]): void {
  mkdirSync(env.dataDir, { recursive: true });
  const safe = list.map((c) => ({
    ...c,
    // headers 可能含凭证：落盘保留（用户显式配置），但接口永不回显值
    headers: c.headers,
  }));
  writeFileSync(configPath(), `${JSON.stringify(safe, null, 2)}\n`, 'utf8');
}

function makeDto(cfg: McpServerConfig): McpServerDto {
  return {
    ...cfg,
    status: 'disconnected',
    toolNames: [],
    error: null,
    protocolVersion: null,
    connectedAt: null,
    hasHeaders: Object.keys(cfg.headers).length > 0,
  };
}

export function listMcpServers(): McpServerDto[] {
  for (const cfg of readConfigs()) {
    if (!connections.has(cfg.id)) {
      connections.set(cfg.id, { cfg, dto: makeDto(cfg), transport: null, toolNames: [] });
    }
  }
  return [...connections.values()].map((c) => ({ ...c.dto, hasHeaders: Object.keys(c.cfg.headers).length > 0 }));
}

export function upsertMcpServer(input: McpServerConfig): McpServerDto {
  const id = input.id || `mcp-${randomUUID().slice(0, 8)}`;
  const cfg: McpServerConfig = { ...input, id };
  const existing = connections.get(id);
  if (existing?.transport) {
    detachTools(existing);
    existing.transport.close();
  }
  const conn: Connection = {
    cfg,
    dto: makeDto(cfg),
    transport: null,
    toolNames: [],
  };
  connections.set(id, conn);
  const all = readConfigs().filter((c) => c.id !== id);
  all.push(cfg);
  writeConfigs(all);
  return conn.dto;
}

export function removeMcpServer(id: string): boolean {
  const conn = connections.get(id);
  if (!conn) return false;
  detachTools(conn);
  conn.transport?.close();
  connections.delete(id);
  writeConfigs(readConfigs().filter((c) => c.id !== id));
  return true;
}

function sanitize(input: string): string {
  return input.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 40);
}

/** 把一个 MCP server 的 tools/list 结果注册成 host 工具。 */
function attachTools(conn: Connection, tools: Array<Record<string, unknown>>): void {
  detachTools(conn);
  for (const raw of tools) {
    const name = typeof raw.name === 'string' ? raw.name : '';
    if (!name) continue;
    const hostName = `mcp__${sanitize(conn.cfg.id)}__${sanitize(name)}`;
    const description =
      (typeof raw.description === 'string' ? raw.description : '') ||
      `[MCP ${conn.cfg.name}] ${name}`;
    const parameters = asObject(raw.inputSchema ?? raw.parameters ?? { type: 'object' });
    const serverId = conn.cfg.id;
    registerTool({
      name: hostName,
      description,
      parameters,
      async execute(args: Record<string, unknown>): Promise<unknown> {
        const current = connections.get(serverId);
        if (!current?.transport) return { ok: false, error: 'MCP server 未连接' };
        const result = await current.transport.request('tools/call', {
          name,
          arguments: args,
        });
        const content = Array.isArray(result.content) ? result.content : [];
        const text = content
          .map((item) => {
            const o = asObject(item);
            return typeof o.text === 'string' ? o.text : JSON.stringify(o);
          })
          .join('\n');
        return {
          ok: result.isError !== true,
          mcpServer: current.cfg.name,
          tool: name,
          content: text || result,
          structuredContent: result.structuredContent ?? null,
        };
      },
    });
    conn.toolNames.push(hostName);
  }
}

function detachTools(conn: Connection): void {
  for (const name of conn.toolNames) unregisterTool(name);
  conn.toolNames = [];
}

/** 连接并握手：先经典 initialize，失败再试 2026 修订的 server/discover。 */
export async function connectMcpServer(id: string): Promise<McpServerDto> {
  const conn = connections.get(id) ?? (() => {
    const cfg = readConfigs().find((c) => c.id === id);
    if (!cfg) throw new Error(`MCP server 不存在: ${id}`);
    const c: Connection = { cfg, dto: makeDto(cfg), transport: null, toolNames: [] };
    connections.set(id, c);
    return c;
  })();

  detachTools(conn);
  conn.transport?.close();
  conn.dto.status = 'connecting';
  conn.dto.error = null;

  try {
    const transport: Transport =
      conn.cfg.transport === 'stdio'
        ? new StdioTransport(conn.cfg)
        : new HttpTransport(conn.cfg);
    conn.transport = transport;

    let protocol = PROTOCOL_VERSION;
    try {
      const init = await transport.request('initialize', {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: { tools: {}, resources: {}, prompts: {} },
        clientInfo: { name: 'agent-client', version: '1.0.0' },
      });
      if (typeof init.protocolVersion === 'string') protocol = init.protocolVersion;
      transport.notify('notifications/initialized', {});
    } catch {
      // 新版无握手：用 server/discover 探测；两时代都失败才真报错
      const discovered = await transport.request('server/discover', {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: { tools: {} },
        clientInfo: { name: 'agent-client', version: '1.0.0' },
      });
      if (!discovered || Object.keys(discovered).length === 0) {
        throw new Error('两个协议时代的握手都未成功');
      }
      protocol = '2026-07-28';
    }

    const listed = await transport.request('tools/list', {});
    const tools = (Array.isArray(listed.tools) ? listed.tools : [])
      .map((t) => asObject(t));
    attachTools(conn, tools);

    conn.dto.status = 'connected';
    conn.dto.toolNames = [...conn.toolNames];
    conn.dto.protocolVersion = protocol;
    conn.dto.connectedAt = new Date().toISOString();
    conn.dto.error = null;
  } catch (error) {
    conn.dto.status = 'error';
    conn.dto.error = error instanceof Error ? error.message : String(error);
    conn.dto.toolNames = [];
    detachTools(conn);
    conn.transport?.close();
    conn.transport = null;
  }
  return conn.dto;
}

export function disconnectMcpServer(id: string): McpServerDto | null {
  const conn = connections.get(id);
  if (!conn) return null;
  detachTools(conn);
  conn.transport?.close();
  conn.transport = null;
  conn.dto.status = 'disconnected';
  conn.dto.toolNames = [];
  conn.dto.connectedAt = null;
  conn.dto.error = null;
  return conn.dto;
}

export async function callMcpTool(
  serverId: string,
  toolName: string,
  args: Record<string, unknown>,
): Promise<unknown> {
  const conn = connections.get(serverId);
  if (!conn?.transport) return { ok: false, error: 'MCP server 未连接' };
  return conn.transport.request('tools/call', { name: toolName, arguments: args });
}

export function closeAllMcpServers(): void {
  for (const conn of connections.values()) {
    detachTools(conn);
    conn.transport?.close();
  }
}

export function mcpConfigExists(): boolean {
  return existsSync(configPath());
}
