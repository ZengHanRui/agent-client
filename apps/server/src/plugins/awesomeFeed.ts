import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { PluginMarketCategory, PluginMarketEntry } from '@agent/shared';
import { env } from '../config/env.js';

/**
 * Awesome DSH 社区源（awesome-dsh-plugin.com）适配器。
 *
 * 这个源的体量（11k+ 条目、~16MB JSON）和格式都和普通注册源不同，
 * 因此走独立通道，不套用通用注册源的 512KB / 500 条 / 8s 限制：
 *
 * - **磁盘缓存**：拉到的原始 JSON 落盘到 data/market-cache/awesome-dsh.json，
 *   6 小时内直接读盘；过期后先用旧缓存顶上去，后台慢慢刷新。
 * - **不阻塞市场接口**：首次没有缓存时返回空列表 + syncing=true，
 *   后台拉取完成后下次打开市场自然出现；绝不让 16MB 下载卡住 UI。
 * - **只取元信息**：社区条目是可执行插件（dsh CLI 安装），本客户端只落盘
 *   声明式 manifest（tools 为空），安装命令写进 requires 供用户参考。
 */

export const AWESOME_REGISTRY = {
  id: 'awesome-dsh',
  label: 'Awesome DSH 社区源',
  url: 'https://awesome-dsh-plugin.com/plugins.json',
} as const;

const FEED_TTL_MS = 6 * 60 * 60 * 1000;
const FETCH_TIMEOUT_MS = 480_000; // 源站较慢（实测 ~40KB/s），后台任务给足时间
const MAX_FEED_BYTES = 32 * 1024 * 1024;
const MAX_ENTRIES = 20_000;
const DESCRIPTION_MAX = 240;

export interface AwesomeItem {
  entry: Omit<
    PluginMarketEntry,
    'installed' | 'installedVersion' | 'updatable' | 'installable' | 'blockedReason'
  >;
  manifest: Record<string, unknown>;
}

interface CacheShape {
  fetchedAt: string;
  body: string;
}

interface MemCache {
  at: number;
  items: AwesomeItem[];
  error: string | null;
}

let mem: MemCache | null = null;
let refreshing = false;

function cachePath(): string {
  return join(env.dataDir, 'market-cache', 'awesome-dsh.json');
}

const obj = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

const str = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;

const num = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : null;

/** 该源的分类与共享契约枚举一一对应（dev / ui 复用）。 */
const FEED_CATEGORIES = new Set<string>([
  'agi',
  'ui',
  'usage',
  'theme',
  'model',
  'identity',
  'session',
  'memory',
  'tools',
  'workflow',
  'dev',
  'skill',
  'notify',
  'fun',
  'remote',
  'security',
  'browser',
  'docs',
  'vision',
  'git',
  'voice',
  'market',
  'wsl',
]);

/** 识别 awesome-dsh-plugin 的 feed 形态（count + categories + plugins[].owner/install）。 */
export function isAwesomeFeed(parsed: unknown): boolean {
  const root = obj(parsed);
  if (typeof root.count !== 'number' || !Array.isArray(root.plugins)) return false;
  const first = obj(root.plugins[0]);
  return typeof first.owner === 'string' && typeof first.install === 'string';
}

function pickDescription(raw: Record<string, unknown>): string {
  const desc = obj(raw.description);
  const text = str(desc.zh) ?? str(desc.en) ?? str(raw.description) ?? '';
  return text.length > DESCRIPTION_MAX ? `${text.slice(0, DESCRIPTION_MAX)}…` : text;
}

function mapItem(rawInput: unknown): AwesomeItem | null {
  const raw = obj(rawInput);
  const owner = str(raw.owner);
  const repo = str(raw.name);
  if (!owner || !repo) return null;

  const id = `${owner}/${repo}`;
  const homepage = str(raw.url) ?? null;
  const capabilities = Array.isArray(raw.capabilities)
    ? (raw.capabilities as unknown[]).flatMap((c) => (str(c) ? [str(c) as string] : []))
    : [];
  const redLines = Array.isArray(raw.capabilityRedLines)
    ? (raw.capabilityRedLines as unknown[]).flatMap((c) => (str(c) ? [str(c) as string] : []))
    : [];
  const npmName = str(raw.npm);
  const installCmd = str(raw.install);
  const icon = str(raw.icon);

  const requiresParts: string[] = [];
  if (installCmd) {
    requiresParts.push(`完整功能需经 DSH CLI 安装（${installCmd}）；本客户端只落盘声明与元信息`);
  }
  if (redLines.length > 0) {
    requiresParts.push(`能力红线：${redLines.join('；')}`);
  }

  const categoryRaw = str(raw.category)?.toLowerCase() ?? '';
  const category: PluginMarketCategory = FEED_CATEGORIES.has(categoryRaw)
    ? (categoryRaw as PluginMarketCategory)
    : 'dev';
  const description = pickDescription(raw);
  const version = str(raw.version) ?? '0.0.0';
  const tags = [...capabilities.slice(0, 8), ...(npmName ? [npmName] : [])];

  return {
    entry: {
      id,
      name: repo,
      version,
      apiVersion: 'unknown',
      category,
      description,
      author: owner,
      homepage,
      tags,
      tools: [],
      hostRanges: [],
      requires: requiresParts.length > 0 ? requiresParts.join('\n') : null,
      verified: false,
      registry: AWESOME_REGISTRY.id,
      stars: num(raw.stars),
      downloads: num(raw.downloads),
      icon: icon && /^https:\/\//.test(icon) ? icon : null,
    },
    manifest: {
      id,
      name: repo,
      version,
      apiVersion: 'v3',
      description,
      ...(homepage ? { author: owner, homepage } : { author: owner }),
      keywords: tags,
      tools: [],
      // 溯源信息：安装来源与 CLI 命令，normalize 会忽略未知字段
      'x-awesome': {
        registry: AWESOME_REGISTRY.url,
        ...(installCmd ? { install: installCmd } : {}),
        ...(npmName ? { npm: npmName } : {}),
        category: categoryRaw,
      },
    },
  };
}

function parseBody(body: string): AwesomeItem[] {
  const parsed: unknown = JSON.parse(body);
  if (!isAwesomeFeed(parsed)) {
    throw new Error('响应不是 awesome-dsh-plugin 的 feed 格式');
  }
  const items: AwesomeItem[] = [];
  const seen = new Set<string>();
  for (const raw of (obj(parsed).plugins as unknown[]).slice(0, MAX_ENTRIES)) {
    const item = mapItem(raw);
    if (!item || seen.has(item.entry.id)) continue;
    seen.add(item.entry.id);
    items.push(item);
  }
  return items;
}

function readDiskCache(): CacheShape | null {
  try {
    const raw = JSON.parse(readFileSync(cachePath(), 'utf8')) as Partial<CacheShape>;
    if (typeof raw.fetchedAt !== 'string' || typeof raw.body !== 'string') return null;
    return { fetchedAt: raw.fetchedAt, body: raw.body };
  } catch {
    return null;
  }
}

function writeDiskCache(body: string): void {
  mkdirSync(join(env.dataDir, 'market-cache'), { recursive: true });
  writeFileSync(
    cachePath(),
    `${JSON.stringify({ fetchedAt: new Date().toISOString(), body })}\n`,
    'utf8',
  );
}

async function refresh(): Promise<void> {
  if (refreshing) return;
  refreshing = true;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('FEED_TIMEOUT')), FETCH_TIMEOUT_MS);
  timer.unref?.();
  try {
    const response = await fetch(AWESOME_REGISTRY.url, {
      headers: { accept: 'application/json' },
      signal: controller.signal,
    });
    if (!response.ok) throw new Error(`社区源返回 HTTP ${response.status}`);
    const body = await response.text();
    if (body.length > MAX_FEED_BYTES) {
      throw new Error(`社区源响应超过 ${Math.round(MAX_FEED_BYTES / 1024 / 1024)}MB，已拒绝解析`);
    }
    const items = parseBody(body); // 先验证可解析，再落盘
    writeDiskCache(body);
    mem = { at: Date.now(), items, error: null };
  } catch (error) {
    const message =
      error instanceof Error && error.name === 'AbortError'
        ? `社区源在 ${Math.round(FETCH_TIMEOUT_MS / 60000)} 分钟内未响应`
        : error instanceof Error
          ? error.message
          : String(error);
    if (mem) {
      mem = { ...mem, error: message };
    } else {
      mem = { at: Date.now(), items: [], error: message };
    }
  } finally {
    clearTimeout(timer);
    refreshing = false;
  }
}

/**
 * 读取社区源条目：内存 → 磁盘 → 触发后台刷新。
 * 任何情况下都不做同步网络请求，保证 /api/plugins/market 毫秒级返回。
 */
export function awesomeFeedItems(): { items: AwesomeItem[]; syncing: boolean; error: string | null } {
  const now = Date.now();
  if (mem && now - mem.at < FEED_TTL_MS) {
    return { items: mem.items, syncing: refreshing, error: mem.error };
  }

  const disk = readDiskCache();
  if (disk) {
    try {
      const items = parseBody(disk.body);
      const fresh = now - new Date(disk.fetchedAt).getTime() < FEED_TTL_MS;
      mem = { at: fresh ? now : new Date(disk.fetchedAt).getTime(), items, error: null };
      if (!fresh) void refresh();
      return { items, syncing: refreshing || !fresh, error: null };
    } catch {
      // 磁盘缓存损坏：删掉重来
      mem = null;
    }
  }

  void refresh();
  return { items: mem?.items ?? [], syncing: true, error: mem?.error ?? null };
}

/** 服务启动后预热：有新鲜缓存则只读盘，否则后台拉取。 */
export function prefetchAwesomeFeed(): void {
  awesomeFeedItems();
}

/** 供测试/诊断使用：清空内存缓存（磁盘缓存保留）。 */
export function clearAwesomeFeedCache(): void {
  mem = null;
}

export function awesomeFeedCacheExists(): boolean {
  return existsSync(cachePath());
}
