/**
 * 侧栏/设置改动的一次性验收探针（开发态 dist + CDP）。
 *
 * 覆盖四件事：
 *   1. 侧栏「能力」入口能直接打开设置对应分区（MCP / 插件）
 *   2. DSH 插件列表真的扫到了仓库 plugins/ 下的声明
 *   3. 对话拖拽：行带 draggable + select-none，且 thread/move 真的改顺序并落盘
 *   4. 对话区顶部横栏已移除（原来那条「N 个回合 / 事件流接收中」）
 *
 * 用法：
 *   node scripts/probe-ui.mjs                     # 开发态（dist + electron .）
 *   node scripts/probe-ui.mjs <exe 路径>          # 打包产物（CDP 直连 exe）
 * 隔离：userData 指向临时目录（DESKTOP_USER_DATA），不碰真实会话与密钥。
 */
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 9444;
const profile = mkdtempSync(join(tmpdir(), 'agent-ui-probe-'));
const packagedExe = process.argv[2] ? resolve(process.argv[2]) : null;

const env = { ...process.env, DESKTOP_SOFTWARE_GPU: '1', DESKTOP_USER_DATA: profile };
delete env.ELECTRON_RUN_AS_NODE;
delete env.NODE_OPTIONS;

const child = packagedExe
  ? spawn(packagedExe, [`--remote-debugging-port=${PORT}`], {
      cwd: dirname(packagedExe),
      env,
      stdio: 'ignore',
    })
  : spawn(require('electron'), ['.', `--remote-debugging-port=${PORT}`], {
      cwd: ROOT,
      env,
      stdio: 'ignore',
    });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let target = null;
for (let i = 0; i < 60; i += 1) {
  await sleep(500);
  try {
    const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
    target = list.find((item) => item.type === 'page' && item.webSocketDebuggerUrl);
    if (target) break;
  } catch {
    /* 还没起来 */
  }
}
if (!target) {
  console.error('PROBE_FAILED 连不上调试端口');
  child.kill();
  process.exit(3);
}

const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((ok, bad) => {
  ws.onopen = ok;
  ws.onerror = bad;
});

let seq = 0;
const waiting = new Map();
ws.onmessage = (event) => {
  const frame = JSON.parse(event.data);
  const entry = waiting.get(frame.id);
  if (!entry) return;
  waiting.delete(frame.id);
  if (frame.error) entry.reject(new Error(frame.error.message));
  else entry.resolve(frame.result);
};

function send(method, params = {}) {
  const id = (seq += 1);
  return new Promise((resolvePromise, rejectPromise) => {
    waiting.set(id, { resolve: resolvePromise, reject: rejectPromise });
    ws.send(JSON.stringify({ id, method, params }));
  });
}

async function evaluate(expression) {
  const result = await send('Runtime.evaluate', {
    expression,
    awaitPromise: true,
    returnByValue: true,
  });
  if (result.exceptionDetails) {
    throw new Error(result.exceptionDetails.exception?.description ?? 'eval failed');
  }
  return result.result.value;
}

const checks = [];
const check = (name, ok, detail) => {
  checks.push({ name, ok });
  console.log(`[${ok ? 'OK' : 'FAIL'}] ${name}${detail === undefined ? '' : ' ' + JSON.stringify(detail)}`);
};

// 等首屏就绪（线程列表渲染出来）
for (let i = 0; i < 40; i += 1) {
  const ready = await evaluate("Boolean(document.querySelector('[data-thread-search]'))");
  if (ready) break;
  await sleep(400);
}

// 1) 对话区顶部横栏已移除
const bar = await evaluate(`(() => {
  const main = document.querySelector('main');
  const first = main?.firstElementChild;
  return {
    hasRoundBar: document.body.innerText.includes('个回合'),
    hasStreamLabel: document.body.innerText.includes('事件流接收中'),
    firstChildClass: first?.className ?? '',
    mainTop: main?.getBoundingClientRect().top ?? -1,
  };
})()`);
check('顶部「N 个回合」横栏已移除', bar.hasRoundBar === false, bar);
check('对话区不再有「事件流接收中」文案', bar.hasStreamLabel === false);

// 2) 侧栏能力入口 → 打开设置对应分区
const pluginsEntry = await evaluate(`(() => {
  const el = document.querySelector('[data-capability="plugins"]');
  return { found: Boolean(el), text: el?.innerText ?? '' };
})()`);
check('侧栏有「插件 · DSH」入口', pluginsEntry.found, pluginsEntry);

const pluginPanel = await evaluate(`(async () => {
  document.querySelector('[data-capability="plugins"]')?.click();
  await new Promise((r) => setTimeout(r, 500));
  const dialog = document.querySelector('[data-settings-dialog]');
  const activeSection = document.querySelector('[data-settings-section="plugins"]');
  const rows = [...document.querySelectorAll('[data-plugin]')];
  return {
    dialogOpen: Boolean(dialog),
    sectionActivated: Boolean(activeSection),
    count: rows.length,
    first: rows[0]
      ? {
          id: rows[0].getAttribute('data-plugin'),
          enabled: rows[0].getAttribute('data-plugin-enabled'),
          hasToggle: Boolean(rows[0].querySelector('[data-plugin-toggle]')),
          hasConnect: Boolean(rows[0].querySelector('[data-plugin-connect]')),
        }
      : null,
  };
})()`);
check('点入口直接打开「插件」分区', pluginPanel.dialogOpen && pluginPanel.sectionActivated, {
  dialogOpen: pluginPanel.dialogOpen,
  sectionActivated: pluginPanel.sectionActivated,
});
check('扫到 DSH 插件声明（>= 10）', pluginPanel.count >= 10, { count: pluginPanel.count });
check('插件行有启用/接入控件', Boolean(pluginPanel.first?.hasToggle && pluginPanel.first?.hasConnect), pluginPanel.first);

// 3) MCP 入口
const mcpPanel = await evaluate(`(async () => {
  document.querySelector('[data-settings-close]')?.click();
  await new Promise((r) => setTimeout(r, 200));
  document.querySelector('[data-capability="mcp"]')?.click();
  await new Promise((r) => setTimeout(r, 500));
  return {
    sectionActivated: Boolean(document.querySelector('[data-settings-section="mcp"]')),
    hasMcpSection: Boolean(document.querySelector('[data-mcp-section]')),
  };
})()`);
check('点 MCP 入口打开「MCP 服务器」分区', mcpPanel.sectionActivated && mcpPanel.hasMcpSection, mcpPanel);

await evaluate("document.querySelector('[data-settings-close]')?.click(); true");

// 4) 拖拽排序：DOM 属性 + IPC 真改顺序
const dragDom = await evaluate(`(() => {
  const row = document.querySelector('[data-thread-id]');
  if (!row) return { found: false };
  return {
    found: true,
    draggable: row.getAttribute('draggable'),
    selectNone: row.className.includes('select-none'),
  };
})()`);
check('线程行可拖拽且禁选文本', dragDom.found && dragDom.draggable === 'true' && dragDom.selectNone, dragDom);

const reorder = await evaluate(`(async () => {
  const api = window.codexDesktop;
  // 必须先让 isRealReady() 成立，thread/* 才会走本地持久化；
  // 否则请求被转发给 Mock 子进程，那些线程不在 agent-state.json 里，move 必然失败。
  const saved = await api.model.saveProvider({
    name: 'probe-provider',
    kind: 'openai-compatible',
    baseUrl: 'http://127.0.0.1:9/v1',
    apiKey: 'sk-probe',
  });
  if (!saved.ok) return { setupError: saved.error ?? 'provider save failed' };
  const picked = await api.model.selectSaved({ providerId: saved.providerId, model: 'probe-model' });
  if (!picked.ok) return { setupError: picked.error ?? 'model select failed' };

  const created = [];
  for (const title of ['探针 A', '探针 B', '探针 C']) {
    const res = await api.request('thread/start', { title });
    created.push(res.thread.id);
  }
  const before = (await api.request('thread/list')).threads.map((t) => t.id);
  // 把最早那条（created[0]）移到列表最前，顺序必须真的变化
  const moved = await api.threads.move(created[0], before[0]);
  const after = (await api.request('thread/list')).threads.map((t) => t.id);
  return {
    created,
    movedOk: moved.ok,
    reason: moved.reason ?? null,
    before: before.slice(0, 3),
    after: after.slice(0, 3),
    reordered: JSON.stringify(before) !== JSON.stringify(after),
    targetAtFront: after[0] === created[0],
  };
})()`);
check(
  'thread/move 真的改变持久化顺序',
  reorder.movedOk && reorder.reordered && reorder.targetAtFront,
  reorder,
);

// 5) 真实拖拽手势：合成 dragstart -> dragover -> drop，看列表顺序是否变化
// 只拖「本地持久化」的线程：Mock 线程不在 agent-state.json 里，move 会被正确拒绝
const dragGesture = await evaluate(`(async () => {
  const rows = () => [...document.querySelectorAll('[data-thread-id]')];
  const byId = (id) => rows().find((row) => row.getAttribute('data-thread-id') === id) ?? null;
  const ids = ${JSON.stringify(reorder.created ?? [])};
  const src = byId(ids[0]);
  const dst = byId(ids[2] ?? ids[1]);
  if (!src || !dst) return { skipped: true, reason: '找不到持久化线程行', ids };
  const before = rows().map((row) => row.getAttribute('data-thread-id'));
  const dt = new DataTransfer();
  const fire = (el, type) =>
    el.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: dt }));
  fire(src, 'dragstart');
  await new Promise((r) => setTimeout(r, 90));
  const draggingAttr = [...document.querySelectorAll('[data-thread-dragging="true"]')].map((el) =>
    el.getAttribute('data-thread-id'),
  );
  fire(dst, 'dragover');
  await new Promise((r) => setTimeout(r, 60));
  const dropBeforeAttr = [...document.querySelectorAll('[data-thread-drop-before="true"]')].map((el) =>
    el.getAttribute('data-thread-id'),
  );
  fire(dst, 'drop');
  fire(src, 'dragend');
  await new Promise((r) => setTimeout(r, 800));
  const after = rows().map((row) => row.getAttribute('data-thread-id'));
  return {
    before: before.slice(0, 4),
    after: after.slice(0, 4),
    draggingAttr,
    dropBeforeAttr,
    changed: JSON.stringify(before) !== JSON.stringify(after),
    srcMovedDown: after.indexOf(ids[0]) > before.indexOf(ids[0]),
  };
})()`);
check('拖拽手势真的改变列表顺序', dragGesture.changed === true, dragGesture);

console.log(checks.every((item) => item.ok) ? 'UI_PROBE_OK' : 'UI_PROBE_FAILED');

ws.close();
child.kill();
await sleep(600);
try {
  rmSync(profile, { recursive: true, force: true });
} catch {
  /* 临时目录留给系统清理 */
}
process.exit(checks.every((item) => item.ok) ? 0 : 1);
