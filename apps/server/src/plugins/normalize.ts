import type { PluginApiVersion, PluginManifest } from '@agent/shared';
import { PluginManifestSchema } from '@agent/shared';

/**
 * 把 DSH 各代插件清单归一化成唯一形状。
 * 只读取 JSON 声明，绝不 require / eval 插件目录里的任何代码。
 */
const MANIFEST_FILES = [
  'plugin.json',
  'manifest.json',
  'dsh-plugin.json',
  'package.json',
];

export interface RawPlugin {
  sourceDir: string;
  manifestFile: string;
  raw: Record<string, unknown>;
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim().length > 0 ? v.trim() : undefined;
}

function obj(v: unknown): Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : {};
}

function firstString(
  raw: Record<string, unknown>,
  paths: string[][],
): { value: string; path: string } | undefined {
  for (const path of paths) {
    let cur: unknown = raw;
    for (const key of path) cur = obj(cur)[key];
    const value = str(cur);
    if (value) return { value, path: path.join('.') };
  }
  return undefined;
}

/** 收集所有声明过的 host 版本范围原文（可能来自多个字段）。 */
function collectHostRanges(raw: Record<string, unknown>): string[] {
  const out = new Set<string>();
  const push = (v: unknown): void => {
    if (typeof v === 'string' && v.trim()) out.add(v.trim());
    if (Array.isArray(v)) {
      for (const item of v) if (typeof item === 'string' && item.trim()) out.add(item.trim());
    }
  };

  // apiVersion / api_version 是「协议代际」，不是 host 版本范围。
  // 早期把它们收进来后 rangeIncludes("v3") 解析不了，会把明确声明
  // apiVersion:"v3" 的插件整份误判为 unverified。
  push(raw.dshVersion);
  push(raw.harnessVersion);
  push(raw.compatible);
  push(raw.compatibleWith);
  push(raw.compatibleReleases);
  push(raw.testedReleases);
  push(obj(raw.compatibility).dsh);
  push(obj(raw.compatibility).harness);
  push(obj(raw.engines).dsh);
  push(obj(raw.engines)['@deepseek-ai/dsh']);
  push(obj(raw.peerDependencies)['@deepseek-ai/dsh']);
  push(obj(raw.peerDependencies)['@deepseek-ai/dsh-tools']);

  // 真实 npm 布局：package.json 里的 dsh 字段
  const dsh = obj(raw.dsh);
  push(obj(dsh.engines).dsh);
  push(obj(dsh.engines)['@deepseek-ai/dsh']);
  push(dsh.hostRange);

  // dsh.compatibility.dshReleases 形如 { "0.2.2-rc.1": "compatible" }，
  // 是「测过哪些 host」而不是范围表达式。转成 >= 最低测试版，
  // 否则 host 正式版 0.2.2 会被精确比较误判成冲突。
  const releases =
    obj(dsh.compatibility).dshReleases ?? obj(raw.compatibility).dshReleases;
  if (releases && typeof releases === 'object' && !Array.isArray(releases)) {
    const versions = Object.entries(releases)
      .filter(([, state]) => state === 'compatible' || state === true)
      .map(([version]) => version.trim())
      .filter((version) => /^v?\d+\.\d+\.\d+/.test(version))
      .sort();
    if (versions.length > 0) out.add(`>=${versions[0]}`);
  }
  return [...out];
}

function inferApiVersion(
  raw: Record<string, unknown>,
  ranges: string[],
): PluginApiVersion {
  // 显式声明优先：v3 / 3 / 0.3、v2 / 2、v1 / 1、legacy
  const explicit = str(raw.apiVersion) ?? str(raw.api_version);
  if (explicit) {
    const v = explicit.toLowerCase().replace(/^v/, '');
    if (['3', '0.3', '0.3.0'].includes(v)) return 'v3';
    if (['2', '0.2', '0.2.0'].includes(v)) return 'v2';
    if (['1', '0.1', '0.1.0'].includes(v)) return 'v1';
    if (v === 'legacy') return 'legacy';
    const m = /^(\d+)(?:\.(\d+))?/.exec(v);
    if (m) {
      const major = Number(m[1]);
      const minor = Number(m[2] ?? 0);
      if (major === 0 && minor >= 3) return 'v3';
      if (major === 0 && minor === 2) return 'v2';
      if (major === 0 && minor === 1) return 'v1';
      if (major >= 3) return 'v3';
    }
  }

  // 真实 npm 布局用 dsh{}：有 engines / capabilities / bundle / client 即 v3
  const dsh = obj(raw.dsh);
  if (Object.keys(dsh).length > 0) {
    if (dsh.engines || dsh.capabilities || dsh.bundle || dsh.client || dsh.compatibility) {
      return 'v3';
    }
    return 'v2';
  }

  const has = (key: string): boolean => key in raw && raw[key] !== undefined;
  if (
    (has('engines') || has('capabilities')) &&
    (has('extensionPoints') || has('capabilities'))
  ) {
    return 'v3';
  }
  if (has('apiVersion') || has('peerDependencies') || has('engines')) return 'v2';
  if (
    has('api_version') ||
    has('dshVersion') ||
    has('harnessVersion') ||
    has('compatibleReleases')
  ) {
    return 'v1';
  }
  if (has('version')) return 'legacy';
  return ranges.length > 0 ? 'unknown' : 'unknown';
}

function normalizeTools(raw: Record<string, unknown>): PluginManifest['tools'] {
  const candidates: Record<string, unknown>[] = [];
  const collect = (v: unknown): void => {
    if (Array.isArray(v)) {
      for (const item of v) candidates.push(obj(item));
      return;
    }
    if (v && typeof v === 'object') {
      // 也接受对象形式：{ "tool_name": { description, parameters } }
      for (const [name, def] of Object.entries(v as Record<string, unknown>)) {
        candidates.push({ name, ...obj(def) });
      }
    }
  };
  collect(raw.tools);
  collect(obj(raw.capabilities).tools);
  collect(obj(raw.contributes).tools);
  collect(obj(raw.dsh).tools);
  collect(obj(obj(raw.dsh).capabilities).tools);
  collect(obj(raw.mcp).tools);

  const tools: PluginManifest['tools'] = [];
  for (const t of candidates) {
    const name = str(t.name) ?? str(t.id);
    if (!name) continue;
    const parameters = obj(
      t.parameters ?? t.inputSchema ?? t.input_schema ?? t.schema ?? t.arguments ?? {},
    );
    const endpoint =
      str(t.endpoint) ??
      str(t.url) ??
      str(obj(t.bridge).endpoint) ??
      str(obj(t.bridge).url);
    tools.push({
      name,
      description: str(t.description) ?? str(t.summary) ?? '',
      parameters,
      ...(endpoint ? { endpoint } : {}),
    });
  }
  // 同名工具只保留第一条，防止清单重复把注册表撑爆
  const seen = new Set<string>();
  return tools.filter((t) => (seen.has(t.name) ? false : (seen.add(t.name), true)));
}

function normalizeExtensionPoints(raw: Record<string, unknown>): string[] {
  const out = new Set<string>();
  const push = (v: unknown): void => {
    if (typeof v === 'string') out.add(v);
    if (Array.isArray(v)) for (const item of v) if (typeof item === 'string') out.add(item);
  };
  push(raw.extensionPoints);
  push(raw.taps);
  push(raw.hooks);
  push(obj(raw.capabilities).extensionPoints);
  const dsh = obj(raw.dsh);
  push(dsh.extensionPoints);
  push(obj(dsh.capabilities).extensionPoints);
  return [...out];
}

/** 真实 DSH npm 包的集成线索：stdio MCP server / cordis patch / client 注入。 */
function collectIntegrations(raw: Record<string, unknown>): string[] {
  const out = new Set<string>();
  for (const [name, path] of Object.entries(obj(raw.bin))) {
    if (/mcp/i.test(name) && typeof path === 'string') {
      out.add(`mcp:stdio:${name}=${path}`);
    }
  }
  const dsh = obj(raw.dsh);
  const patch = str(obj(dsh.bundle).patch) ?? str(obj(dsh.bundle).file);
  if (patch) out.add(`bundle:patch:${patch}`);
  const inject = obj(dsh.client).inject;
  if (Array.isArray(inject)) {
    for (const item of inject) {
      const name = str(item);
      if (name) out.add(`client:inject:${name}`);
    }
  }
  return [...out];
}

export function normalizePlugin(
  sourceDir: string,
  manifestFile: string,
  rawInput: unknown,
): PluginManifest {
  const raw = obj(rawInput);
  const trace: string[] = [];

  const idHit = firstString(raw, [['id'], ['pluginId'], ['cordis', 'id'], ['name']]);
  const nameHit = firstString(raw, [
    ['displayName'],
    ['title'],
    ['name'],
    ['label'],
    ['id'],
  ]);
  const versionHit = firstString(raw, [
    ['pluginVersion'],
    ['plugin_version'],
    ['version'],
  ]);

  if (idHit) trace.push(`id ← ${idHit.path}`);
  if (nameHit) trace.push(`name ← ${nameHit.path}`);
  if (versionHit) trace.push(`version ← ${versionHit.path}`);

  const ranges = collectHostRanges(raw);
  if (ranges.length > 0) trace.push(`hostRanges ← ${ranges.length} 处声明`);
  const integrations = collectIntegrations(raw);
  if (integrations.length > 0) trace.push(`integrations ← ${integrations.length} 条`);

  const id = idHit?.value ?? 'unnamed-plugin';
  const manifest = {
    id,
    name: nameHit?.value ?? id,
    version: versionHit?.value ?? '0.0.0',
    apiVersion: inferApiVersion(raw, ranges),
    declaredHostRanges: ranges,
    fieldTrace: trace,
    integrations,
    description: str(raw.description) ?? str(obj(raw.meta).description) ?? '',
    tools: normalizeTools(raw),
    extensionPoints: normalizeExtensionPoints(raw),
    sourceDir,
  };
  return PluginManifestSchema.parse(manifest);
}

export { MANIFEST_FILES };
