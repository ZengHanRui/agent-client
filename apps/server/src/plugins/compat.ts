import type {
  PluginApiVersion,
  PluginCompatStatus,
  PluginManifest,
} from '@agent/shared';

/** 本客户端声明自己兼容的 DSH host 版本（可在设置里覆盖）。 */
export const HOST_VERSION = '0.2.2';
export const SUPPORTED_API_VERSIONS: PluginApiVersion[] = [
  'legacy',
  'v1',
  'v2',
  'v3',
  'unknown',
];

export interface CompatDecision {
  status: PluginCompatStatus;
  reason: string;
}

/** 拆出主版本号与预发布标号；DSH 的版本形如 0.2.2-rc.1 / 0.2.2-alpha.3。 */
function parseVersion(input: string): [number, number, number, string] | null {
  const m = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/.exec(input.trim());
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3]), m[4] ?? ''];
}

function compare(a: string, b: string): number {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  if (!pa || !pb) return 0;
  for (let i = 0; i < 3; i += 1) {
    if ((pa[i] as number) !== (pb[i] as number)) {
      return (pa[i] as number) - (pb[i] as number);
    }
  }
  // 有预发布标号的版本排在正式版之前
  if (pa[3] === pb[3]) return 0;
  if (!pa[3]) return 1;
  if (!pb[3]) return -1;
  return pa[3] < pb[3] ? -1 : 1;
}

/**
 * 极简 semver range 判定：支持 `*`、`>=x`、`>x`、`<=x`、`<x`、
 * `^x.y.z`（同 major）、`~x.y.z`（同 minor）、`x - y`、精确版本。
 * 不引入新依赖；解析不了的范围返回 null 交给调用方降级为 unverified。
 */
export function rangeIncludes(range: string, version: string): boolean | null {
  const r = range.trim();
  if (r === '' || r === '*' || r === 'latest' || r === 'any') return true;

  // 真实插件会用 `>=0.2.0 <0.3.0 || >=0.4.0` 这种并集
  if (r.includes('||')) {
    const parts = r.split(/\s*\|\|\s*/).filter(Boolean);
    const results = parts.map((part) => rangeIncludes(part, version));
    if (results.some((item) => item === true)) return true;
    if (results.some((item) => item === null)) return null;
    return false;
  }

  const interval = /^(.+?)\s+-\s+(.+)$/.exec(r);
  if (interval) {
    const lo = interval[1] ?? '';
    const hi = interval[2] ?? '';
    if (!parseVersion(lo) || !parseVersion(hi)) return null;
    return compare(version, lo) >= 0 && compare(version, hi) <= 0;
  }

  const clauses = r.split(/\s+/).filter(Boolean);
  let sawValid = false;
  for (const clause of clauses) {
    const m = /^(\^|~|>=|<=|>|<|=)?\s*(v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/.exec(
      clause,
    );
    if (!m) return null;
    sawValid = true;
    const op = m[1] ?? '=';
    const target = m[2] ?? '';
    const cmp = compare(version, target);
    const p = parseVersion(target);
    const pv = parseVersion(version);
    let ok = false;
    switch (op) {
      case '>=': ok = cmp >= 0; break;
      case '>': ok = cmp > 0; break;
      case '<=': ok = cmp <= 0; break;
      case '<': ok = cmp < 0; break;
      case '=': ok = cmp === 0; break;
      case '^':
        // 0.x 的 ^ 按同 minor 处理（DSH 仍在 0.x 预发布线）
        ok = pv && p
          ? (p[0] === 0
              ? pv[0] === p[0] && pv[1] === p[1] && cmp >= 0
              : pv[0] === p[0] && cmp >= 0)
          : false;
        break;
      case '~':
        ok = pv && p ? pv[0] === p[0] && pv[1] === p[1] && cmp >= 0 : false;
        break;
    }
    if (!ok) return false;
  }
  return sawValid ? true : null;
}

/**
 * 版本协商核心规则：
 *  1. 未声明任何 host 范围 → unverified（照常登记、隔离运行，绝不拒绝加载）
 *  2. 声明范围内命中 HOST_VERSION → compatible
 *  3. 声明明确冲突 → incompatible（禁用该插件的工具，但保留清单与诊断，可精确豁免）
 *  4. 范围解析不了 → unverified，不把语法问题当成不兼容
 *  5. 用户精确豁免 → exempted，优先级最高
 */
export function decideCompat(
  manifest: PluginManifest,
  options: { exempted: boolean; hostVersion?: string; permissive?: boolean } = {
    exempted: false,
  },
): CompatDecision {
  if (options.exempted) {
    return {
      status: 'exempted',
      reason: `用户已对 host ${options.hostVersion ?? HOST_VERSION} 做精确版本豁免`,
    };
  }

  const host = options.hostVersion ?? HOST_VERSION;
  const ranges = manifest.declaredHostRanges;
  if (ranges.length === 0) {
    return {
      status: 'unverified',
      reason: `未声明 host 版本范围（代际 ${manifest.apiVersion}），按隔离兼容模式登记`,
    };
  }

  const results = ranges.map((r) => rangeIncludes(r, host));
  if (results.some((r) => r === true)) {
    return {
      status: 'compatible',
      reason: `声明范围命中 host ${host}（共 ${ranges.length} 条声明）`,
    };
  }
  if (results.some((r) => r === null) && !results.some((r) => r === false)) {
    return {
      status: 'unverified',
      reason: `范围写法无法解析，按隔离兼容模式登记：${ranges.join(' / ')}`,
    };
  }
  if (options.permissive) {
    return {
      status: 'unverified',
      reason: `声明范围与 host ${host} 不完全匹配（${ranges.join(' / ')}）；宽松兼容模式已放行工具`,
    };
  }
  return {
    status: 'incompatible',
    reason: `声明范围与 host ${host} 冲突（${ranges.join(' / ')}）；工具已禁用，可在面板做精确豁免或开启宽松兼容`,
  };
}

/** 只有 compatible / unverified / exempted 允许把工具挂进注册表。 */
export function toolsAllowed(status: PluginCompatStatus): boolean {
  return status === 'compatible' || status === 'unverified' || status === 'exempted';
}
