/**
 * 启动耗时测量探针（临时/基准用）。
 * 用法：node scripts/probes/probe-startup.mjs <exe> [profileDir]
 */
import { spawn, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';

const EXE = process.argv[2];
if (!EXE) {
  console.error('缺少 exe 路径');
  process.exit(2);
}
const PORT = 9491 + Math.floor(Math.random() * 50);
const profile = mkdtempSync(join(tmpdir(), 'startup-bench-'));
const src = process.argv[3] ?? join(process.env.APPDATA ?? '', '@agent', 'desktop');
for (const name of ['model-config.json', 'Local State', 'agent-state.json', 'Preferences']) {
  if (existsSync(join(src, name))) copyFileSync(join(src, name), join(profile, name));
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const env = { ...process.env, DESKTOP_USER_DATA: profile };
delete env.ELECTRON_RUN_AS_NODE;

const t0 = performance.now();
const child = spawn(EXE, [`--remote-debugging-port=${PORT}`], { env, stdio: 'ignore' });

let target = null;
let tCdp = null;
for (let i = 0; i < 400; i += 1) {
  try {
    const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
    target = list.find((item) => item.type === 'page' && item.webSocketDebuggerUrl);
    if (target) {
      tCdp = performance.now() - t0;
      break;
    }
  } catch {
    /* 还没起来 */
  }
  await sleep(25);
}
if (!target) {
  console.error('未等到 CDP 目标');
  spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
  process.exit(1);
}

const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((resolve, reject) => {
  ws.onopen = resolve;
  ws.onerror = reject;
});
let seq = 0;
const waiting = new Map();
ws.onmessage = (event) => {
  const frame = JSON.parse(event.data);
  const waiter = waiting.get(frame.id);
  if (!waiter) return;
  waiting.delete(frame.id);
  if (frame.error) waiter.reject(new Error(frame.error.message));
  else waiter.resolve(frame.result);
};
const send = (method, params = {}) =>
  new Promise((resolve, reject) => {
    const id = ++seq;
    waiting.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
const evaluate = async (expression) => {
  const result = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  return result.exceptionDetails ? null : result.result.value;
};

await send('Runtime.enable');
let tEval = null;
let pageNow = 0;
for (let i = 0; i < 400; i += 1) {
  const value = await evaluate('performance.now()');
  if (typeof value === 'number') {
    tEval = performance.now() - t0;
    pageNow = value;
    break;
  }
  await sleep(15);
}
const navStartWall = tEval - pageNow;

const metrics = await evaluate(`(() => {
  const nav = performance.getEntriesByType('navigation')[0];
  const paints = performance.getEntriesByType('paint').map((entry) => ({ name: entry.name, start: entry.startTime }));
  return {
    nav: nav ? { responseEnd: nav.responseEnd, domInteractive: nav.domInteractive, domContentLoaded: nav.domContentLoadedEventEnd, load: nav.loadEventEnd } : null,
    paints,
    resources: performance.getEntriesByType('resource').length,
  };
})()`);

const milestones = [
  ['sidebar', "Boolean(document.querySelector('[data-new-thread]'))"],
  ['composer', "Boolean(document.querySelector('textarea'))"],
  ['threads', "document.querySelectorAll('[data-thread-id]').length > 0"],
  ['turns', "document.querySelectorAll('[data-turn-id]').length > 0 || document.body.innerText.includes('你好')"],
];
const reached = {};
const deadline = performance.now() + 20000;
while (performance.now() < deadline && Object.keys(reached).length < milestones.length) {
  for (const [name, expr] of milestones) {
    if (reached[name] !== undefined) continue;
    if (await evaluate(expr)) reached[name] = Math.round(performance.now() - t0);
  }
  await sleep(15);
}

console.log(
  JSON.stringify(
    {
      exe: EXE.split(/[\\/]/).pop(),
      cdpTargetMs: Math.round(tCdp),
      evaluateMs: Math.round(tEval),
      navigationStartMs: Math.round(navStartWall),
      paint: metrics?.paints?.map((p) => `${p.name}@${Math.round(navStartWall + p.start)}ms`) ?? [],
      nav: metrics?.nav
        ? {
            responseEnd: Math.round(navStartWall + metrics.nav.responseEnd),
            domInteractive: Math.round(navStartWall + metrics.nav.domInteractive),
            domContentLoaded: Math.round(navStartWall + metrics.nav.domContentLoaded),
            load: Math.round(navStartWall + metrics.nav.load),
          }
        : null,
      milestones: reached,
    },
    null,
    1,
  ),
);

ws.close();
await new Promise((resolve) => {
  const timer = setTimeout(() => resolve(), 5000);
  child.once('exit', () => {
    clearTimeout(timer);
    resolve();
  });
  spawnSync('taskkill', ['/PID', String(child.pid)], { stdio: 'ignore' });
});
if (child.exitCode === null) spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
