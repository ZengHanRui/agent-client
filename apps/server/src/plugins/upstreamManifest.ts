import type { PluginMarketEntry } from '@agent/shared';

/**
 * 社区源安装时的「声明补全」。
 *
 * 市场 feed 只有描述与热度，落盘清单里 tools 为空、也没有真实插件的
 * dsh{} / engines / bin 等字段，导致装完判不出代际、工具一个都挂不上。
 * 这里按需读取上游 **package.json 的元数据**（npm CDN 或 GitHub raw），
 * 只挑白名单字段合并进声明，绝不下载 tarball、不执行任何插件代码。
 *
 * 网络失败/超时一律静默降级为原清单，安装流程不受影响。
 */

const TIMEOUT_MS = 3000;
const MAX_BYTES = 512 * 1024;

const obj = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

const str = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;

/** 只合并这些声明字段；id/name/description 等保留市场里的中文元信息。 */
const MERGE_KEYS = [
  'dsh',
  'bin',
  'engines',
  'peerDependencies',
  'capabilities',
  'contributes',
  'extensionPoints',
  'compatibility',
  'tools',
  'mcp',
  'apiVersion',
  'api_version',
  'dshVersion',
  'harnessVersion',
  'testedReleases',
  'compatibleReleases',
] as const;

function candidateUrls(
  entry: PluginMarketEntry,
  manifest: Record<string, unknown>,
): string[] {
  const urls: string[] = [];
  const awesome = obj(manifest['x-awesome']);
  const npmName = str(awesome.npm);
  if (npmName) {
    urls.push(`https://cdn.jsdelivr.net/npm/${encodeURIComponent(npmName)}/package.json`);
  }
  const homepage = str(entry.homepage);
  const gh = homepage && /^https?:\/\/github\.com\//i.exec(homepage);
  if (gh && homepage) {
    // https://github.com/owner/repo[/tree/branch/path...]
    const parts = homepage.replace(/^https?:\/\/github\.com\//i, '').split('/');
    const owner = parts[0];
    const repo = parts[1];
    if (owner && repo) {
      const subPath = parts[2] === 'tree' && parts.length > 4
        ? `/${parts.slice(4).join('/')}`
        : '';
      for (const branch of ['main', 'master']) {
        urls.push(
          `https://raw.githubusercontent.com/${owner}/${repo}/${branch}${subPath}${subPath ? '/' : ''}package.json`,
        );
      }
    }
  }
  return urls;
}

async function fetchJson(url: string): Promise<Record<string, unknown> | null> {
  try {
    const response = await fetch(url, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!response.ok) return null;
    const text = await response.text();
    if (text.length > MAX_BYTES) return null;
    const parsed: unknown = JSON.parse(text);
    return obj(parsed);
  } catch {
    return null;
  }
}

export interface ManifestEnrichment {
  manifest: Record<string, unknown>;
  source: string | null;
}

/**
 * 返回补全后的声明。没有可用上游信息时原样返回（source=null）。
 */
export async function enrichManifest(
  entry: PluginMarketEntry,
  manifest: Record<string, unknown>,
): Promise<ManifestEnrichment> {
  if (entry.registry !== 'awesome-dsh') return { manifest, source: null };

  for (const url of candidateUrls(entry, manifest)) {
    const upstream = await fetchJson(url);
    if (!upstream) continue;
    const merged: Record<string, unknown> = { ...manifest };
    for (const key of MERGE_KEYS) {
      const value = upstream[key];
      if (value === undefined) continue;
      if (key === 'tools') {
        // 上游没声明工具时不要覆盖占位（保持空数组）
        if (Array.isArray(value) && value.length > 0) merged.tools = value;
        continue;
      }
      merged[key] = value;
    }
    const awesome = obj(merged['x-awesome']);
    merged['x-awesome'] = { ...awesome, manifestSource: url };
    return { manifest: merged, source: url };
  }
  return { manifest, source: null };
}
