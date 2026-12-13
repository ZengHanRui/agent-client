import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { PluginDto, PluginInvokeResponse, PluginManifest } from '@agent/shared';
import { env } from '../config/env.js';
import { registerTool, unregisterTool } from '../tools/registry.js';
import { decideCompat, HOST_VERSION, SUPPORTED_API_VERSIONS, toolsAllowed } from './compat.js';
import { getPluginRuntime, resolveBridgeEndpoint } from './config.js';
import { MANIFEST_FILES, normalizePlugin } from './normalize.js';

/**
 * 插件注册表。
 *
 * 安全边界（对齐 DSH 社区已知风险）：插件与 host 同进程同权限运行风险极高，
 * 因此本客户端**只解析 JSON 声明**，绝不 require / eval / spawn 插件目录里的代码。
 * 工具执行统一走 HTTP 桥接端点；未配置端点时返回结构化占位结果。
 * 单个插件解析失败只把它自己标成 load_error，不影响其余插件与主程序启动。
 */

interface PluginRecord {
  manifest: PluginManifest;
  status: PluginDto['status'];
  reason: string;
  enabled: boolean;
  exempted: boolean;
  loadedAt: string | null;
  error: string | null;
  toolNames: string[];
}

interface PersistedState {
  disabled: string[];
  exempted: string[];
}

const records = new Map<string, PluginRecord>();
let lastError: string | null = null;

export function pluginsDir(): string {
  if (process.env.AGENT_PLUGIN_DIR) return resolve(process.env.AGENT_PLUGIN_DIR);
  // 示例插件与用户插件都放在仓库 plugins/ 目录，可用 AGENT_PLUGIN_DIR 覆盖
  return join(env.repoRoot, 'plugins');
}

function statePath(): string {
  return join(env.dataDir, 'plugins-state.json');
}

function readState(): PersistedState {
  try {
    const raw = readFileSync(statePath(), 'utf8');
    const parsed = JSON.parse(raw) as Partial<PersistedState>;
    return {
      disabled: Array.isArray(parsed.disabled) ? parsed.disabled : [],
      exempted: Array.isArray(parsed.exempted) ? parsed.exempted : [],
    };
  } catch {
    return { disabled: [], exempted: [] };
  }
}

function writeState(): void {
  const state: PersistedState = {
    disabled: [...records.values()].filter((r) => !r.enabled).map((r) => r.manifest.id),
    exempted: [...records.values()].filter((r) => r.exempted).map((r) => r.manifest.id),
  };
  try {
    mkdirSync(env.dataDir, { recursive: true });
    writeFileSync(statePath(), `${JSON.stringify(state, null, 2)}\n`, 'utf8');
  } catch (error) {
    lastError = error instanceof Error ? error.message : String(error);
  }
}

function sanitize(input: string): string {
  return input.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 48);
}

export function pluginToolName(pluginId: string, toolName: string): string {
  return `dsh__${sanitize(pluginId)}__${sanitize(toolName)}`;
}

function readManifest(dir: string): { file: string; raw: unknown } | null {
  for (const file of MANIFEST_FILES) {
    const path = join(dir, file);
    if (!existsSync(path)) continue;
    try {
      return { file, raw: JSON.parse(readFileSync(path, 'utf8')) as unknown };
    } catch (error) {
      throw new Error(
        `${file} 不是合法 JSON: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  return null;
}

function detachTools(record: PluginRecord): void {
  for (const name of record.toolNames) unregisterTool(name);
  record.toolNames = [];
}

function attachTools(record: PluginRecord): void {
  detachTools(record);
  if (!record.enabled || !toolsAllowed(record.status)) return;

  for (const tool of record.manifest.tools) {
    const name = pluginToolName(record.manifest.id, tool.name);
    const pluginId = record.manifest.id;
    const originalName = tool.name;
    const endpoint = tool.endpoint;
    registerTool({
      name,
      description: `[插件 ${pluginId}] ${tool.description || originalName}`,
      parameters: tool.parameters,
      async execute(args: Record<string, unknown>): Promise<unknown> {
        return invokeBridge({ pluginId, toolName: originalName, endpoint, args });
      },
    });
    record.toolNames.push(name);
  }
}

/** 工具执行：只在声明了 endpoint 时发 HTTP，未配置返回结构化占位，绝不本地执行插件代码。 */
async function invokeBridge(options: {
  pluginId: string;
  toolName: string;
  endpoint?: string;
  args: Record<string, unknown>;
}): Promise<PluginInvokeResponse> {
  const { pluginId, toolName, endpoint, args } = options;
  const target = resolveBridgeEndpoint({ pluginId, toolName, endpoint });
  if (!target) {
    return {
      ok: true,
      bridged: false,
      result: {
        bridge: 'unconfigured',
        pluginId,
        toolName,
        arguments: args,
        note: '插件工具已注册但未配置 HTTP 桥接端点；出于安全策略不在 host 进程内执行第三方代码',
      },
    };
  }
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('BRIDGE_TIMEOUT')), 8000);
    timer.unref?.();
    const response = await fetch(target, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ pluginId, toolName, arguments: args }),
      signal: controller.signal,
    });
    clearTimeout(timer);
    const text = await response.text();
    let result: unknown = text;
    try { result = JSON.parse(text); } catch { /* 保留原始文本 */ }
    return {
      ok: response.ok,
      bridged: true,
      ...(response.ok ? { result } : { error: `桥接端点返回 HTTP ${response.status}` }),
    };
  } catch (error) {
    return {
      ok: false,
      bridged: true,
      error: `桥接调用失败: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

/** 扫描 plugins/ 目录并重建注册表。任何单个插件异常都被隔离。 */
export function reloadPlugins(): { loaded: number; errors: number } {
  for (const record of records.values()) detachTools(record);
  records.clear();
  lastError = null;

  const dir = pluginsDir();
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
    return { loaded: 0, errors: 0 };
  }

  const state = readState();
  let loaded = 0;
  let errors = 0;

  const entries = readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && !e.name.startsWith('.') && e.name !== 'node_modules')
    .map((e) => e.name)
    .sort();

  for (const entry of entries) {
    const sourceDir = join(dir, entry);
    try {
      const found = readManifest(sourceDir);
      if (!found) {
        throw new Error(`未找到清单文件（支持 ${MANIFEST_FILES.join(' / ')}）`);
      }
      const manifest = normalizePlugin(sourceDir, found.file, found.raw);
      const exempted = state.exempted.includes(manifest.id);
      const decision = decideCompat(manifest, {
        exempted,
        permissive: getPluginRuntime().permissiveCompat,
      });
      const record: PluginRecord = {
        manifest,
        status: decision.status,
        reason: decision.reason,
        enabled: !state.disabled.includes(manifest.id),
        exempted,
        loadedAt: new Date().toISOString(),
        error: null,
        toolNames: [],
      };
      records.set(manifest.id, record);
      attachTools(record);
      loaded += 1;
    } catch (error) {
      errors += 1;
      const message = error instanceof Error ? error.message : String(error);
      const id = `broken__${sanitize(entry)}`;
      records.set(id, {
        manifest: {
          id,
          name: entry,
          version: '0.0.0',
          apiVersion: 'unknown',
          declaredHostRanges: [],
          fieldTrace: [],
          integrations: [],
          description: '',
          tools: [],
          extensionPoints: [],
          sourceDir,
        },
        status: 'load_error',
        reason: `单插件解析失败，已隔离：${message}`,
        enabled: false,
        exempted: false,
        loadedAt: null,
        error: message,
        toolNames: [],
      });
      lastError = message;
    }
  }

  writeState();
  return { loaded, errors };
}

function toDto(record: PluginRecord): PluginDto {
  return {
    ...record.manifest,
    status: record.enabled ? record.status : 'disabled',
    reason: record.enabled
      ? record.reason
      : `用户已停用（原始判定：${record.status}）`,
    enabled: record.enabled,
    exempted: record.exempted,
    loadedAt: record.loadedAt,
    error: record.error,
  };
}

export function listPlugins(): PluginDto[] {
  return [...records.values()].map(toDto);
}

export function pluginDiagnostics(): {
  hostVersion: string;
  supportedApiVersions: typeof SUPPORTED_API_VERSIONS;
  plugins: PluginDto[];
  lastError: string | null;
} {
  return {
    hostVersion: HOST_VERSION,
    supportedApiVersions: SUPPORTED_API_VERSIONS,
    plugins: listPlugins(),
    lastError,
  };
}

export function setPluginEnabled(id: string, enabled: boolean): PluginDto | null {
  const record = records.get(id);
  if (!record) return null;
  if (record.status === 'load_error' && enabled) {
    return toDto(record); // 解析失败的插件不允许启用，避免假可用
  }
  record.enabled = enabled;
  attachTools(record);
  writeState();
  return toDto(record);
}

export function setPluginExempt(id: string, exempt: boolean): PluginDto | null {
  const record = records.get(id);
  if (!record) return null;
  record.exempted = exempt;
  const decision = decideCompat(record.manifest, {
    exempted: exempt,
    permissive: getPluginRuntime().permissiveCompat,
  });
  record.status = decision.status;
  record.reason = decision.reason;
  attachTools(record);
  writeState();
  return toDto(record);
}

export function getPlugin(id: string): PluginRecord | undefined {
  return records.get(id);
}

export async function invokePluginTool(
  id: string,
  toolName: string,
  args: Record<string, unknown>,
): Promise<PluginInvokeResponse | null> {
  const record = records.get(id);
  if (!record) return null;
  const tool = record.manifest.tools.find((t) => t.name === toolName);
  if (!tool) return { ok: false, bridged: false, error: `插件 ${id} 未声明工具 ${toolName}` };
  if (!record.enabled || !toolsAllowed(record.status)) {
    return { ok: false, bridged: false, error: `插件工具当前不可用（状态 ${record.status}）` };
  }
  return invokeBridge({
    pluginId: id,
    toolName,
    ...(tool.endpoint ? { endpoint: tool.endpoint } : {}),
    args,
  });
}
