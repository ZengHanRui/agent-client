#!/usr/bin/env node
/**
 * Electron 启动器 —— 绕开两个真实踩到过的 Windows 环境坑。
 *
 * 坑 1：父进程若带着 ELECTRON_RUN_AS_NODE=1（本机 shell 里就残留过这个变量），
 *        electron.exe 会退化成纯 Node，主进程 `import { app, BrowserWindow } from 'electron'`
 *        直接抛 "does not provide an export named 'BrowserWindow'"，窗口永远起不来。
 *        这个变量一旦继承，任何启动方式（npm run start / smoke / dev）都会中招，
 *        所以必须在这一层删掉——主进程里再判断已经来不及，模块解析阶段就炸了。
 *
 * 坑 2：无 GPU 的会话（远程桌面 / 服务会话 / 显卡驱动缺失）下 Chromium 的 GPU 进程
 *       以 exit_code=5 反复退出，最终 FATAL "GPU process isn't usable. Goodbye."。
 *        对 --smoke 或设置了 DESKTOP_SOFTWARE_GPU=1 的场景补软件渲染开关。
 *        --no-sandbox 只在这条降级路径上追加，交互式启动保持默认沙箱。
 *
 * 用法：
 *   node scripts/launch.mjs                # 等价 electron .
 *   node scripts/launch.mjs --smoke        # 冒烟截图（自动走软件渲染）
 *   DESKTOP_SOFTWARE_GPU=1 npm start       # 交互式也强制软件渲染
 *
 * 打包态没有父进程传参，主进程 electron/main.mjs 读同一个变量 / --software-gpu
 * 做等价兜底，所以打包后的 exe 也能用 DESKTOP_SOFTWARE_GPU=1 或 --software-gpu 启动。
 */
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const electronBin = require('electron');

const passthrough = process.argv.slice(2);
const entryIndex = passthrough.findIndex((arg) => !arg.startsWith('--'));
const entry = entryIndex >= 0 ? passthrough[entryIndex] : '.';
const rest = passthrough.filter((_, index) => index !== entryIndex);

const wantsSoftwareGpu =
  rest.includes('--smoke') ||
  rest.includes('--software-gpu') ||
  process.env.DESKTOP_SOFTWARE_GPU === '1';

const gpuFlags = ['--no-sandbox', '--in-process-gpu', '--disable-gpu-sandbox'];
const cleaned = rest.filter((arg) => arg !== '--software-gpu');
const extra = wantsSoftwareGpu ? gpuFlags.filter((flag) => !cleaned.includes(flag)) : [];
const args = [entry, ...cleaned, ...extra];

const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
// 让主进程里的软件渲染兜底也生效（打包态没有父进程传参，靠这个变量统一）
if (wantsSoftwareGpu) env.DESKTOP_SOFTWARE_GPU = '1';

const child = spawn(electronBin, args, { cwd: ROOT, stdio: 'inherit', env });

const shutdown = () => child.kill();
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

child.on('exit', (code, signal) => {
  if (signal) process.kill(process.pid, signal);
  else process.exit(code ?? 0);
});
