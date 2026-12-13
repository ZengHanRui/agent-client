/**
 * 直接驱动**打包后的 exe**（Chromium 远程调试），在真实产物上验证：
 *   1. preload 是否真的暴露了 model.selectProvider / selectSaved
 *   2. 点「启用」（或圆圈）后选中态是否迁移
 *   3. 模型菜单切换是否生效
 *
 * 目的：把「源码冒烟通过、用户机器上没反应」的差异钉死在产物层面。
 *
 * 用法：node scripts/drive-packaged.mjs [exe路径]
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const exe =
  process.argv[2] ??
  resolve(ROOT, 'release/AGENT-Client-win32-x64/AGENT-Client.exe');
if (!existsSync(exe)) {
  console.error('找不到 exe:', exe);
  process.exit(2);
}

const PORT = 9333;
const env = { ...process.env, DESKTOP_SOFTWARE_GPU: '1' };
delete env.ELECTRON_RUN_AS_NODE;
delete env.NODE_OPTIONS;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const child = spawn(exe, [`--remote-debugging-port=${PORT}`], {
  cwd: dirname(exe),
  env,
  stdio: 'ignore',
});
console.log('[drive] 已启动', exe, 'pid', child.pid);

let target = null;
for (let i = 0; i < 40; i += 1) {
  await sleep(500);
  try {
    const res = await fetch(`http://127.0.0.1:${PORT}/json/list`);
    const list = await res.json();
    target = list.find((item) => item.type === 'page' && item.webSocketDebuggerUrl);
    if (target) break;
  } catch {
    /* 还没起来 */
  }
}
if (!target) {
  console.error('[drive] 连不上调试端口');
  child.kill();
  process.exit(3);
}
console.log('[drive] 页面:', target.url);

const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((res, rej) => {
  ws.onopen = res;
  ws.onerror = rej;
});

let seq = 0;
const pending = new Map();
ws.onmessage = (event) => {
  const msg = JSON.parse(event.data);
  if (msg.id && pending.has(msg.id)) {
    pending.get(msg.id)(msg);
    pending.delete(msg.id);
  }
};
const send = (method, params) => {
  const id = ++seq;
  ws.send(JSON.stringify({ id, method, params }));
  return new Promise((resolve) => pending.set(id, resolve));
};

const evaluate = async (expression) => {
  const res = await send('Runtime.evaluate', {
    expression,
    awaitPromise: true,
    returnByValue: true,
  });
  if (res.result?.exceptionDetails) {
    return { error: res.result.exceptionDetails.text ?? 'evaluate 异常' };
  }
  return res.result?.result?.value;
};

// 等界面挂载
for (let i = 0; i < 30; i += 1) {
  const ready = await evaluate("Boolean(document.querySelector('[data-settings-trigger]'))");
  if (ready === true) break;
  await sleep(300);
}

const api = await evaluate(`(() => {
  const m = window.codexDesktop?.model;
  return { hasModel: Boolean(m), keys: m ? Object.keys(m) : [] };
})()`);
console.log('[drive] preload model API:', JSON.stringify(api));

// 直接调 IPC，绕过 UI：把「点了没反应」的真实报错拿出来
const ipcProbe = await evaluate(`(async () => {
  const api = window.codexDesktop.model;
  const state = await api.state();
  const target = (state.providers ?? []).find((p) => p.id !== state.activeProviderId);
  const out = {
    state: {
      activeProviderId: state.activeProviderId,
      activeModel: state.activeModel,
      realReady: state.realReady,
      hasKey: state.hasKey,
      providers: (state.providers ?? []).map((p) => ({
        id: p.id, name: p.name, hasKey: p.hasKey, keyTail: p.keyTail, modelCount: p.modelCount, active: p.active,
      })),
      catalog: (state.modelCatalog ?? []).map((m) => ({ key: m.key, visible: m.visible })),
    },
    targetId: target?.id ?? null,
    selectResult: null,
  };
  if (target) {
    try {
      out.selectResult = await api.selectProvider(target.id);
    } catch (error) {
      out.selectResult = { threw: String(error && error.message || error) };
    }
  }
  const after = await api.state();
  out.after = {
    activeProviderId: after.activeProviderId,
    activeModel: after.activeModel,
    realReady: after.realReady,
  };
  return out;
})()`);
console.log('[drive] IPC 直调:', JSON.stringify(ipcProbe, null, 1));

// 用已保存的密钥重新发现模型并写回目录（修复迁移时丢失的模型清单）
const repair = await evaluate(`(async () => {
  const api = window.codexDesktop.model;
  const state = await api.state();
  const results = [];
  for (const provider of state.providers ?? []) {
    if (!provider.hasKey) {
      results.push({ id: provider.id, skipped: 'no-key' });
      continue;
    }
    let res;
    try {
      res = await api.discover({ providerId: provider.id });
    } catch (error) {
      res = { threw: String((error && error.message) || error) };
    }
    results.push({
      id: provider.id,
      name: provider.name,
      ok: res.ok === true,
      count: (res.models ?? []).length,
      error: res.error ?? res.threw ?? null,
    });
  }
  const after = await api.state();
  return {
    results,
    after: {
      activeProviderId: after.activeProviderId,
      activeModel: after.activeModel,
      realReady: after.realReady,
      catalogCount: (after.modelCatalog ?? []).length,
      catalog: (after.modelCatalog ?? []).slice(0, 5).map((m) => m.key),
      providers: (after.providers ?? []).map((p) => ({ id: p.id, active: p.active, modelCount: p.modelCount })),
    },
  };
})()`);
console.log('[drive] 重新发现模型:', JSON.stringify(repair, null, 1));

// 切到「有模型」的提供商，再做 UI 断言：避免拿一个空目录的提供商当被测对象
const pickReady = await evaluate(`(async () => {
  const api = window.codexDesktop.model;
  const state = await api.state();
  const withModels = [...(state.providers ?? [])]
    .filter((p) => p.hasKey && p.modelCount > 0)
    .sort((a, b) => b.modelCount - a.modelCount)[0];
  if (!withModels) return { ok: false };
  const res = await api.selectProvider(withModels.id);
  return { ok: res.ok, id: withModels.id, activeModel: res.config?.activeModel ?? null };
})()`);
console.log('[drive] 选中可用提供商:', JSON.stringify(pickReady));

const providerResult = await evaluate(`(async () => {
  const trigger = document.querySelector('[data-settings-trigger]');
  if (!trigger) return { stage: 'no-settings-trigger' };
  trigger.click();
  for (let i = 0; i < 20; i += 1) {
    await new Promise((r) => setTimeout(r, 200));
    if (document.querySelector('[data-provider-panel]')) break;
  }
  const panel = document.querySelector('[data-provider-panel]');
  if (!panel) return { stage: 'no-provider-panel' };
  const rows = () => [...document.querySelectorAll('[data-provider-item]')];
  const activeId = () =>
    rows().find((el) => el.getAttribute('data-provider-active') === 'true')
      ?.getAttribute('data-provider-item') ?? null;
  const before = activeId();
  const beforeRows = rows().map((el) => ({
    id: el.getAttribute('data-provider-item'),
    active: el.getAttribute('data-provider-active'),
    text: el.textContent.trim().slice(0, 60),
  }));
  // 优先点圆圈（新版），没有就点「启用」（旧版）
  const radio = [...document.querySelectorAll('[data-provider-select]')].find((el) => el.getAttribute('data-provider-active') !== 'true');
  const useBtn = document.querySelector('[data-provider-use]');
  const clicked = radio ? 'radio' : useBtn ? 'use' : 'none';
  const targetId = radio
    ? radio.getAttribute('data-provider-select')
    : useBtn
      ? useBtn.getAttribute('data-provider-use')
      : null;
  (radio ?? useBtn)?.click();
  for (let i = 0; i < 25; i += 1) {
    await new Promise((r) => setTimeout(r, 200));
    if (activeId() === targetId) break;
  }
  const notice = document.querySelector('[data-provider-notice]');
  // 编辑区必须跟着当前提供商走，否则「切了但表单还是上一个」= 点保存改错对象
  const formName = document.querySelector('[data-provider-name]')?.value ?? null;
  const formBase = document.querySelector('[data-provider-base]')?.value ?? null;
  const activeRow = rows().find((el) => el.getAttribute('data-provider-active') === 'true');
  const activeBase = activeRow?.querySelector('.font-mono')?.textContent?.trim() ?? null;
  return {
    stage: 'ok',
    clicked,
    before,
    targetId,
    after: activeId(),
    switched: activeId() === targetId,
    notice: notice ? notice.textContent.trim() : null,
    formName,
    formBase,
    activeBase,
    formFollowsActive: Boolean(formBase && activeBase && formBase === activeBase),
    beforeRows,
  };
})()`);
console.log('[drive] 提供商切换(圆圈):', JSON.stringify(providerResult, null, 1));

// 点名称（整行）也必须同时切换「当前」与表单——用户两种点法都应该得到一致结果
const nameClickResult = await evaluate(`(async () => {
  const rows = () => [...document.querySelectorAll('[data-provider-item]')];
  const activeId = () =>
    rows().find((el) => el.getAttribute('data-provider-active') === 'true')
      ?.getAttribute('data-provider-item') ?? null;
  const before = activeId();
  const nameBtn = [...document.querySelectorAll('[data-provider-select]')].find(
    (el) => el.getAttribute('data-provider-select') !== before,
  );
  if (!nameBtn) return { found: false, before };
  const targetId = nameBtn.getAttribute('data-provider-select');
  nameBtn.click();
  for (let i = 0; i < 20; i += 1) {
    await new Promise((r) => setTimeout(r, 200));
    if (activeId() === targetId) break;
  }
  const formBase = document.querySelector('[data-provider-base]')?.value ?? null;
  const activeRow = rows().find((el) => el.getAttribute('data-provider-active') === 'true');
  const activeBase = activeRow?.querySelector('.font-mono')?.textContent?.trim() ?? null;
  return {
    found: true,
    before,
    targetId,
    after: activeId(),
    switched: activeId() === targetId,
    formBase,
    activeBase,
    formFollowsActive: Boolean(formBase && activeBase && formBase === activeBase),
  };
})()`);
console.log('[drive] 提供商切换(名称):', JSON.stringify(nameClickResult, null, 1));

const modelResult = await evaluate(`(async () => {
  const close = document.querySelector('[data-settings-close]');
  close?.click();
  await new Promise((r) => setTimeout(r, 400));
  const trigger = document.querySelector('[data-model-trigger]');
  if (!trigger) return { stage: 'no-model-trigger' };
  const labelBefore = trigger.textContent.trim();
  trigger.click();
  for (let i = 0; i < 15; i += 1) {
    await new Promise((r) => setTimeout(r, 200));
    if (document.querySelector('[data-model-saved]')) break;
  }
  const items = [...document.querySelectorAll('[data-model-saved]')];
  const pick = items.find((el) => !el.querySelector('svg'));
  const pickKey = pick?.getAttribute('data-model-saved') ?? null;
  if (pick) {
    pick.click();
    await new Promise((r) => setTimeout(r, 900));
  }
  const reopened = document.querySelector('[data-model-trigger]');
  return {
    stage: 'ok',
    labelBefore,
    itemCount: items.length,
    pickKey,
    labelAfter: reopened ? reopened.textContent.trim() : null,
    menuStillOpen: Boolean(document.querySelector('[data-model-menu]')),
  };
})()`);
console.log('[drive] 模型切换:', JSON.stringify(modelResult, null, 1));

const configPath = await evaluate("window.codexDesktop.platform");
console.log('[drive] platform:', configPath);

ws.close();
child.kill();
console.log('[drive] 已关闭');
process.exit(0);
