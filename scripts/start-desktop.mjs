/**
 * 桌面端一键启动：缺构建产物就构建，缺 Electron 二进制就给出镜像安装命令。
 *
 *   npm start            # 根目录，等价于启动 GUI
 *
 * 为什么需要这一层：desktop 的 dist 是一次性产物（不入库），Electron 二进制
 * 也不在依赖快照里。直接 `electron .` 在干净环境下会得到白屏或
 * "Electron failed to install correctly"，排查成本远高于自动补一步。
 */
import { existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const CHECK_ONLY = process.argv.includes('--check');
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DESKTOP = join(ROOT, 'apps', 'desktop');
const entry = join(DESKTOP, 'dist', 'index.html');
const electronBinary = join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe');

if (!existsSync(join(DESKTOP, 'package.json'))) {
  console.error('[start] 缺少 apps/desktop，无法启动');
  process.exit(1);
}

if (!existsSync(electronBinary) && process.platform === 'win32') {
  console.error(
    [
      '[start] 未找到 Electron 运行时（约 100MB，不在依赖快照里）。先执行：',
      '',
      '  ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/ node node_modules/electron/install.js',
      '',
      '装好后重新运行 npm start。',
    ].join('\n'),
  );
  process.exit(1);
}

if (!existsSync(entry)) {
  console.log('[start] 未找到桌面端构建产物，先构建（约 20s）…');
  const build = spawnSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['run', 'build'], {
    cwd: DESKTOP,
    stdio: 'inherit',
    shell: process.platform === 'win32',
  });
  if (build.status !== 0) {
    console.error('[start] 构建失败，已中止');
    process.exit(build.status ?? 1);
  }
}

if (CHECK_ONLY) {
  console.log('[start] 自检通过：');
  console.log(`  · 桌面端源码   ${DESKTOP}`);
  console.log(`  · 构建产物     ${entry}`);
  console.log(`  · Electron     ${electronBinary}`);
  console.log('  · 未启动窗口（--check 只做检查）');
  process.exit(0);
}

const launch = spawnSync(process.execPath, [join(DESKTOP, 'scripts', 'launch.mjs')], {
  cwd: DESKTOP,
  stdio: 'inherit',
  env: process.env,
});
process.exit(launch.status ?? 0);
