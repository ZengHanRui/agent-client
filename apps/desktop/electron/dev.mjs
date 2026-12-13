/**
 * 开发脚本：先起 Vite，再起 Electron，退出时一起回收。
 * 用法：npm run dev -w @agent/desktop
 */
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const require = createRequire(import.meta.url);
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DEV_URL = 'http://127.0.0.1:5183';

const vite = spawn(process.execPath, [require.resolve('vite/bin/vite.js'), '--port', '5183', '--strictPort'], {
  cwd: ROOT,
  stdio: 'inherit',
});

async function waitForServer(url, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url);
      if (response.ok) return true;
    } catch {
      /* 还没起来 */
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  return false;
}

let electron = null;
const ready = await waitForServer(DEV_URL);
if (!ready) {
  console.error('[desktop] Vite 未能在 20s 内就绪');
  vite.kill();
  process.exit(1);
}

electron = spawn(process.execPath, [resolve(ROOT, 'scripts', 'launch.mjs')], {
  cwd: ROOT,
  stdio: 'inherit',
  env: { ...process.env, DESKTOP_DEV_URL: DEV_URL },
});

const shutdown = () => {
  electron?.kill();
  vite.kill();
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
electron.on('exit', (code) => {
  vite.kill();
  process.exit(code ?? 0);
});
