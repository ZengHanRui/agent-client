/**
 * DSH（DeepSeek Harness）插件声明发现与管理。
 *
 * 设计口径与 apps/server 的插件兼容层一致：**只读声明，不执行第三方代码**。
 *  - 目录里的 plugin.json / dsh-plugin.json / manifest.json / package.json 被归一化成统一视图
 *    （id / 名称 / 版本 / apiVersion / 工具名列表 / MCP 入口）。
 *  - 声明了 MCP stdio 入口（mcp.command）的插件可以一键注册成 MCP 服务器并连接，
 *    这时它的工具才会真正进入模型可用工具集，并沿用现有的权限档位与审批。
 *  - 没有入口的插件只作为声明展示（工具不会凭空可用），不假装能跑。
 *
 * 状态文件：`userData/dsh-plugins.json` = `{ disabled: string[] }`。
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { addServer, connect, listServers } from './mcp/manager.mjs';

/** 四种清单代际：legacy / v1 / v2 / v3 各自用过不同文件名。 */
const MANIFESTS = ['plugin.json', 'dsh-plugin.json', 'manifest.json', 'package.json'];

let roots = [];
let statePath = null;
let disabled = new Set();
let cache = [];

function readJson(file) {
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8'));
    return raw && typeof raw === 'object' ? raw : null;
  } catch {
    return null;
  }
}

function loadState() {
  if (!statePath) return;
  const raw = readJson(statePath);
  disabled = new Set(Array.isArray(raw?.disabled) ? raw.disabled.map(String) : []);
}

function persistState() {
  if (!statePath) return;
  try {
    mkdirSync(dirname(statePath), { recursive: true });
    writeFileSync(statePath, `${JSON.stringify({ disabled: [...disabled] }, null, 2)}\n`, 'utf8');
  } catch {
    /* 写不进去不影响本次会话 */
  }
}

/** 把一份任意代际的清单归一化成视图。 */
function normalize(dir, manifestName, raw) {
  const id = String(raw.id ?? raw.name ?? basename(dir));
  const tools = Array.isArray(raw.tools) ? raw.tools : [];
  const toolNames = tools
    .map((tool) => (typeof tool === 'string' ? tool : String(tool?.name ?? '')))
    .filter(Boolean);
  // MCP 入口：v3 用 mcp.command，部分插件用 bin.stdio / bridge.command
  const command =
    raw?.mcp?.command ?? raw?.bin?.stdio?.command ?? raw?.bridge?.command ?? null;
  const args =
    raw?.mcp?.args ?? raw?.bin?.stdio?.args ?? raw?.bridge?.args ?? [];
  const apiVersion =
    raw.apiVersion ?? raw.api_version ?? raw?.dsh?.engines?.dsh ?? raw?.engines?.dsh ?? null;
  const engines = raw?.dsh?.engines?.dsh ?? raw?.compatibleReleases ?? raw?.testedReleases ?? null;

  return {
    id,
    name: String(raw.name ?? raw.displayName ?? id),
    version: String(raw.version ?? raw.plugin_version ?? '—'),
    apiVersion: apiVersion === null ? '—' : String(apiVersion),
    description: String(raw.description ?? '').slice(0, 240),
    toolNames,
    toolCount: toolNames.length,
    manifest: manifestName,
    dir,
    mcp: command ? { command: String(command), args: Array.isArray(args) ? args.map(String) : [] } : null,
    engines: Array.isArray(engines) ? engines.map(String) : engines ? [String(engines)] : [],
    enabled: !disabled.has(id),
  };
}

/** 扫描所有根目录（按 id 去重，先出现的优先）。 */
function scan() {
  const seen = new Map();
  for (const root of roots) {
    if (!root || !existsSync(root)) continue;
    let entries = [];
    try {
      entries = readdirSync(root, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const dir = join(root, entry.name);
      for (const manifestName of MANIFESTS) {
        const file = join(dir, manifestName);
        if (!existsSync(file) || !statSync(file).isFile()) continue;
        const raw = readJson(file);
        if (!raw) continue;
        const view = normalize(dir, manifestName, raw);
        if (!seen.has(view.id)) seen.set(view.id, view);
        break;
      }
    }
  }
  cache = [...seen.values()].sort((a, b) => a.name.localeCompare(b.name, 'zh-Hans-CN'));
  return cache;
}

/**
 * @param {{ dirs: string[], userDataDir: string }} input
 *   dirs 为候选插件根目录（开发态是仓库 plugins/，打包态是 resources/plugins），
 *   不存在的目录直接跳过。
 */
export function initPlugins({ dirs = [], userDataDir }) {
  roots = dirs.filter(Boolean);
  statePath = userDataDir ? join(userDataDir, 'dsh-plugins.json') : null;
  loadState();
  return scan();
}

export function listPlugins() {
  // 每次读取重新扫描：插件目录是外部可变的，缓存只在单次调用内有效
  return scan().map((plugin) => ({ ...plugin }));
}

export function setPluginEnabled(id, enabled) {
  const plugin = scan().find((item) => item.id === id);
  if (!plugin) throw new Error('插件不存在');
  if (enabled) disabled.delete(id);
  else disabled.add(id);
  persistState();
  return listPlugins();
}

/**
 * 把声明了 MCP 入口的插件接成 MCP 服务器并连接。
 * 返回 { ok, tools } —— 工具数来自 MCP 的真实 tools/list，不是清单里写了几条。
 */
export async function connectPlugin(id) {
  const plugin = scan().find((item) => item.id === id);
  if (!plugin) return { ok: false, error: '插件不存在' };
  if (!plugin.enabled) return { ok: false, error: '插件已停用，先启用再连接' };
  if (!plugin.mcp) {
    return {
      ok: false,
      error: '该插件没有声明 MCP 入口（mcp.command），只能作为声明展示，工具不会凭空可用',
    };
  }

  const serverId = plugin.id.replace(/[^a-z0-9_-]+/gi, '-').slice(0, 32) || `plugin-${Date.now()}`;
  if (!listServers().some((server) => server.id === serverId)) {
    addServer({
      name: serverId,
      command: plugin.mcp.command,
      args: plugin.mcp.args,
      env: {},
    });
  }
  try {
    const snapshot = await connect(serverId);
    return { ok: true, tools: snapshot.tools?.length ?? 0, serverId, servers: listServers() };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
      servers: listServers(),
    };
  }
}
