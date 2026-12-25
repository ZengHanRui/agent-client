/**
 * MCP 服务器管理：配置持久化 + 客户端池 + 工具暴露。
 *
 * 配置文件：`userData/mcp-servers.json`，形如
 *   [{ id, name, command, args, env, enabled }]
 *
 * 工具命名空间：`mcp__<serverId>__<toolName>`，避免与内置工具撞名；
 * 暴露给模型时描述里带上服务器名，模型能判断该调用谁。
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { McpClient } from './client.mjs';

let configPath = null;
let servers = [];
let builtinDir = null;
let dataDir = '';
const clients = new Map();

/**
 * 内置 MCP 服务器：随客户端分发、默认启用、自动连接，模型每轮都能直接调用。
 * 配置里只存 id/name/module/enabled/builtin，真正的启动命令在 clientFor() 里按当前
 * 安装路径动态拼（避免应用目录变动后命令失效）。
 */
const BUILTIN_MODULES = [
  { id: 'builtin-time', name: '内置 · 时间', module: 'time', description: '当前时间 / 时区 / 时间戳' },
  { id: 'builtin-web', name: '内置 · 网页抓取', module: 'web', description: '抓取网页与 HTTP 接口正文' },
  { id: 'builtin-memory', name: '内置 · 长期记忆', module: 'memory', description: '跨会话记住与回忆关键信息' },
];

export function initMcp(userDataDir, options = {}) {
  configPath = join(userDataDir, 'mcp-servers.json');
  dataDir = userDataDir;
  builtinDir = options.builtinDir ? String(options.builtinDir) : null;
  try {
    const raw = JSON.parse(readFileSync(configPath, 'utf8'));
    servers = Array.isArray(raw?.servers) ? raw.servers : [];
  } catch {
    servers = [];
  }
  // 内置服务器：缺了就补进配置（enabled 默认 true），用户可停用；已存在的不覆盖用户设置
  if (builtinDir) {
    let changed = false;
    for (const builtin of BUILTIN_MODULES) {
      if (servers.some((server) => server.id === builtin.id)) continue;
      servers.push({
        id: builtin.id,
        name: builtin.name,
        description: builtin.description,
        module: builtin.module,
        builtin: true,
        enabled: true,
        createdAt: new Date().toISOString(),
      });
      changed = true;
    }
    if (changed) persist();
  }
  return servers;
}

function persist() {
  if (!configPath) return;
  writeFileSync(configPath, `${JSON.stringify({ servers }, null, 2)}\n`, 'utf8');
}

function slug(value) {
  return String(value ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
}

export function listServers() {
  return servers.map((server) => ({
    ...server,
    runtime: clients.get(server.id)?.snapshot() ?? { status: 'idle', tools: [], error: null },
  }));
}

export function addServer(input) {
  const command = String(input?.command ?? '').trim();
  if (!command) throw new Error('缺少启动命令');
  const name = String(input?.name ?? '').trim() || command;
  const id = slug(name) || `mcp-${Date.now().toString(36)}`;
  if (servers.some((server) => server.id === id)) throw new Error(`已存在同名服务器：${name}`);

  const server = {
    id,
    name,
    command,
    args: Array.isArray(input?.args) ? input.args.map(String) : String(input?.args ?? '')
      .split(/\s+/)
      .filter(Boolean),
    env: input?.env && typeof input.env === 'object' ? input.env : {},
    enabled: input?.enabled !== false,
    createdAt: new Date().toISOString(),
  };
  servers.push(server);
  persist();
  // 默认启动：新添加的服务器立即拉起，不等用户点「连接」
  if (server.enabled) void connect(server.id).catch(() => {});
  return server;
}

export function removeServer(id) {
  clients.get(id)?.close();
  clients.delete(id);
  servers = servers.filter((server) => server.id !== id);
  persist();
}

export function setEnabled(id, enabled) {
  const server = servers.find((item) => item.id === id);
  if (!server) throw new Error('服务器不存在');
  server.enabled = Boolean(enabled);
  if (!server.enabled) {
    clients.get(id)?.close();
    clients.delete(id);
  } else {
    // 默认启动：重新启用即拉起，不等下一轮对话或手动点「连接」
    void connect(id).catch(() => {});
  }
  persist();
}

/** 内置服务器的实际启动配置：当前 Electron 可执行文件 + builtin-mcp/server.mjs（ELECTRON_RUN_AS_NODE）。 */
function runtimeConfig(server) {
  if (!server.builtin || !builtinDir) return server;
  return {
    ...server,
    command: process.execPath,
    args: [join(builtinDir, 'server.mjs'), '--module', String(server.module ?? '')],
    env: {
      ...(server.env && typeof server.env === 'object' ? server.env : {}),
      ELECTRON_RUN_AS_NODE: '1',
      AGENT_MCP_DATA_DIR: dataDir,
    },
  };
}

function clientFor(server) {
  let client = clients.get(server.id);
  if (!client) {
    client = new McpClient(runtimeConfig(server));
    clients.set(server.id, client);
  }
  return client;
}

/** 连接（或复用）某个服务器，返回其工具列表。 */
export async function connect(id) {
  const server = servers.find((item) => item.id === id);
  if (!server) throw new Error('服务器不存在');
  if (!server.enabled) throw new Error('服务器已停用');
  const client = clientFor(server);
  await client.ensureStarted();
  return client.snapshot();
}

/**
 * 默认启动：应用启动时把所有已启用的服务器并行拉起。
 * 单个失败不影响其它，返回值用于日志。
 */
export async function startAll() {
  const targets = servers.filter((server) => server.enabled);
  const settled = await Promise.allSettled(targets.map((server) => connect(server.id)));
  return settled.map((result, index) => ({
    id: targets[index].id,
    name: targets[index].name,
    ok: result.status === 'fulfilled',
    error:
      result.status === 'rejected'
        ? String(result.reason instanceof Error ? result.reason.message : result.reason)
        : null,
  }));
}

/** 汇总所有启用服务器的工具，转成 OpenAI function calling 形状。 */
export async function collectToolDefs() {
  const defs = [];
  for (const server of servers) {
    if (!server.enabled) continue;
    try {
      const client = clientFor(server);
      await client.ensureStarted();
      for (const tool of client.tools) {
        const name = `mcp__${server.id}__${tool.name}`;
        defs.push({
          name,
          description: `[MCP:${server.name}] ${tool.description ?? ''}`.trim().slice(0, 500),
          mcpServer: server.name,
          parameters:
            tool.inputSchema && typeof tool.inputSchema === 'object'
              ? tool.inputSchema
              : { type: 'object', properties: {} },
          mcp: { serverId: server.id, tool: String(tool.name) },
        });
      }
    } catch (error) {
      process.stderr.write(`[mcp] ${server.name} 工具加载失败：${String(error).slice(0, 200)}\n`);
    }
  }
  return defs;
}

/** 执行 mcp__<server>__<tool>；不是 MCP 工具则返回 null 交给内置工具处理。 */
export async function callMcpTool(fullName, input) {
  if (!fullName.startsWith('mcp__')) return null;
  const [, serverId, ...rest] = fullName.split('__');
  const toolName = rest.join('__');
  const server = servers.find((item) => item.id === serverId);
  if (!server) return { ok: false, error: `MCP 服务器不存在：${serverId}` };
  try {
    const client = clientFor(server);
    await client.ensureStarted();
    return await client.callTool(toolName, input);
  } catch (error) {
    return { ok: false, error: String(error instanceof Error ? error.message : error) };
  }
}

/** 连通性自检：起进程、initialize、列工具、退出。 */
export async function probe(input) {
  const server = {
    id: 'probe',
    name: String(input?.name ?? 'probe'),
    command: String(input?.command ?? ''),
    args: Array.isArray(input?.args) ? input.args.map(String) : [],
    env: input?.env && typeof input.env === 'object' ? input.env : {},
  };
  if (!server.command) throw new Error('缺少启动命令');
  const client = new McpClient(server);
  try {
    await client.ensureStarted();
    const snapshot = client.snapshot();
    return { ok: true, tools: snapshot.tools };
  } finally {
    client.close();
  }
}

export function closeAll() {
  for (const client of clients.values()) client.close();
  clients.clear();
}
