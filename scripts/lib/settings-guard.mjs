/**
 * 验证脚本的 provider 配置护栏。
 *
 * 背景（事故 E52）：/api/settings 只回显 keyTail，不返回明文 apiKey。
 * 历史上有多个 verify 脚本为了跑通「设置保存成功」而 PUT 一个假 Key，
 * 结果把用户真实 Key 永久覆盖，且无法从 API 还原。
 *
 * 本模块提供两件事：
 *   1. runWithSettingsGuard(main)：执行前快照 baseUrl/model/kind，执行后（含抛异常）还原，
 *      不再把 mock 配置留在用户环境里；
 *   2. 执行期间拦截任何 PUT /api/settings 且 body 含 apiKey 的请求，直接抛错。
 *      Key 的正确测法是「不带 apiKey 更新，验证 hasApiKey/keyTail 未被改写」。
 */
const BASE = process.env.API_BASE ?? 'http://127.0.0.1:3001';

export async function readSettings() {
  try {
    const response = await fetch(`${BASE}/api/settings`, { signal: AbortSignal.timeout(3000) });
    if (!response.ok) return null;
    return await response.json();
  } catch {
    return null;
  }
}

/** 只还原 provider 指向，不触碰 apiKey（本来也没被改过）。 */
async function restoreSettings(snapshot) {
  const body = { kind: snapshot.kind ?? 'openai-compatible' };
  if (snapshot.baseUrl) body.baseUrl = snapshot.baseUrl;
  if (snapshot.model) body.model = snapshot.model;
  await fetch(`${BASE}/api/settings`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

function guardFetch() {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : (input?.url ?? String(input));
    const method = String(
      init?.method ?? (typeof input === 'object' && input?.method ? input.method : 'GET'),
    ).toUpperCase();
    if (method === 'PUT' && url.endsWith('/api/settings')) {
      const body = typeof init?.body === 'string' ? init.body : '';
      if (/"apiKey"\s*:/.test(body)) {
        throw new Error(
          '[settings-guard] 禁止验证脚本写入 apiKey：API 不返回明文，写入即不可逆地覆盖用户真实 Key。' +
            '请改为「不带 apiKey 更新 + 断言 hasApiKey/keyTail 未变」。',
        );
      }
    }
    return realFetch(input, init);
  };
  return () => {
    globalThis.fetch = realFetch;
  };
}

/**
 * @param {() => Promise<void>} main
 */
export async function runWithSettingsGuard(main) {
  const snapshot = await readSettings();
  const unguard = guardFetch();
  try {
    await main();
  } finally {
    unguard();
    if (snapshot) {
      await restoreSettings(snapshot).catch((error) => {
        console.error(`[settings-guard] 配置还原失败：${error?.message ?? error}`);
      });
    }
  }
}

/**
 * 给「没有 main() 包裹、直接用顶层 await」的脚本用的兜底还原：
 * 返回一个幂等的 restore()，正常路径手动调用；脚本异常退出时由 beforeExit 兜底。
 * @param {object | null} snapshot
 */
export function restoreOnExit(snapshot) {
  let done = false;
  const restore = async () => {
    if (done || !snapshot) return;
    done = true;
    await restoreSettings(snapshot).catch((error) => {
      console.error(`[settings-guard] 配置还原失败：${error?.message ?? error}`);
    });
  };
  process.once('beforeExit', () => {
    void restore();
  });
  return restore;
}
