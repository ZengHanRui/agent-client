import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { env } from '../config/env.js';

/**
 * 插件运行时配置（持久化在 data/plugin-runtime.json）。
 *
 * 两件事：
 *  - permissiveCompat：版本范围冲突时不再禁用工具，改登记为「隔离兼容」。
 *    声明式插件不可能因为 host 小版本变化就真的失效，默认严格模式保留诊断，
 *    用户可一键让所有代际都能挂载工具。
 *  - bridgeBaseUrl：插件工具没有单独声明 endpoint 时，统一转发到的桥接服务基址。
 *    只发 HTTP、不在 host 进程里执行插件代码。
 */
export interface PluginRuntimeConfig {
  bridgeBaseUrl: string;
  permissiveCompat: boolean;
}

const DEFAULT: PluginRuntimeConfig = {
  bridgeBaseUrl: '',
  // 默认宽松：声明式插件不会因 host 小版本差异真的失效，
  // 范围冲突时登记为「隔离兼容」并照常挂工具；需要严格诊断可在面板关掉。
  permissiveCompat: true,
};

function statePath(): string {
  return join(env.dataDir, 'plugin-runtime.json');
}

function fromEnv(): Partial<PluginRuntimeConfig> {
  const out: Partial<PluginRuntimeConfig> = {};
  if (process.env.AGENT_PLUGIN_BRIDGE_URL) {
    out.bridgeBaseUrl = process.env.AGENT_PLUGIN_BRIDGE_URL.trim();
  }
  if (process.env.AGENT_PLUGIN_PERMISSIVE_COMPAT === '1') {
    out.permissiveCompat = true;
  }
  return out;
}

let state: PluginRuntimeConfig | null = null;

function read(): PluginRuntimeConfig {
  if (state) return state;
  let disk: Partial<PluginRuntimeConfig> = {};
  try {
    const parsed: unknown = JSON.parse(readFileSync(statePath(), 'utf8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      disk = parsed as Partial<PluginRuntimeConfig>;
    }
  } catch {
    // 文件不存在或损坏：用默认值
  }
  state = {
    bridgeBaseUrl:
      typeof disk.bridgeBaseUrl === 'string' ? disk.bridgeBaseUrl.trim() : DEFAULT.bridgeBaseUrl,
    permissiveCompat:
      typeof disk.permissiveCompat === 'boolean'
        ? disk.permissiveCompat
        : DEFAULT.permissiveCompat,
    ...fromEnv(),
  };
  return state;
}

export function getPluginRuntime(): PluginRuntimeConfig {
  return { ...read() };
}

export function setPluginRuntime(
  input: Partial<PluginRuntimeConfig>,
): PluginRuntimeConfig {
  const current = read();
  let bridgeBaseUrl = current.bridgeBaseUrl;
  if (typeof input.bridgeBaseUrl === 'string') {
    const value = input.bridgeBaseUrl.trim();
    if (value.length > 0) {
      const parsed = new URL(value);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new Error('桥接地址只能是 http(s)');
      }
    }
    bridgeBaseUrl = value.replace(/\/+$/, '');
  }
  const next: PluginRuntimeConfig = {
    bridgeBaseUrl,
    permissiveCompat:
      typeof input.permissiveCompat === 'boolean'
        ? input.permissiveCompat
        : current.permissiveCompat,
  };
  state = next;
  mkdirSync(env.dataDir, { recursive: true });
  writeFileSync(statePath(), `${JSON.stringify(next, null, 2)}\n`, 'utf8');
  return { ...next };
}

/**
 * 解析一次工具调用真正要打的 URL。
 *  - 工具自己声明了绝对 endpoint → 用它
 *  - 声明了相对 endpoint（/tools/x）且配了全局基址 → 拼接
 *  - 都没有但配了全局基址 → `${base}/${pluginId}/${toolName}`
 *  - 否则 null（调用方返回结构化占位）
 */
export function resolveBridgeEndpoint(input: {
  pluginId: string;
  toolName: string;
  endpoint?: string;
}): string | null {
  const { pluginId, toolName, endpoint } = input;
  const base = read().bridgeBaseUrl;
  if (endpoint && /^https?:\/\//i.test(endpoint)) return endpoint;
  if (endpoint && base) {
    return `${base}/${endpoint.replace(/^\/+/, '')}`;
  }
  if (base) {
    const path = `${encodeURIComponent(pluginId)}/${encodeURIComponent(toolName)}`;
    return `${base}/${path}`;
  }
  return null;
}

/** 供诊断使用：当前是否已启用桥接。 */
export function bridgeConfigured(): boolean {
  return read().bridgeBaseUrl.length > 0 || existsSync(statePath());
}
