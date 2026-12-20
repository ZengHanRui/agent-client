/**
 * 打包 Windows 可执行程序（免安装目录版）。
 *
 *   npm run dist:win -w @agent/desktop      # 构建 + 打包
 *   node scripts/package-win.mjs            # 只打包（dist 已存在时）
 *
 * 产物：apps/desktop/release/AGENT-Client-win32-x64/AGENT-Client.exe
 *
 * 为什么用 @electron/packager 而不是 electron-builder：
 *   electron-builder 打 NSIS 安装包时要去 GitHub 拉 nsis / winCodeSign，国内经常卡死；
 *   packager 只做「electron 运行时 + asar 应用」的目录组装，唯一的下载是 electron 压缩包，
 *   走 ELECTRON_MIRROR 镜像即可（本脚本已默认设置）。
 */
import { packager } from '@electron/packager';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

process.env.ELECTRON_MIRROR ??= 'https://npmmirror.com/mirrors/electron/';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
// 允许输出到别的目录：应用正在运行时无法覆盖原 release
const OUT = process.env.PACKAGE_OUT ? resolve(ROOT, process.env.PACKAGE_OUT) : join(ROOT, 'release');
const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));

if (!existsSync(join(ROOT, 'dist', 'index.html'))) {
  console.log('[package] 缺少 dist，先构建…');
  const build = spawnSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['run', 'build'], {
    cwd: ROOT,
    stdio: 'inherit',
    shell: process.platform === 'win32',
  });
  if (build.status !== 0) process.exit(build.status ?? 1);
}

if (!existsSync(join(ROOT, 'build', 'icon.ico'))) {
  console.log('[package] 缺少图标，重新生成…');
  spawnSync(process.execPath, [join(ROOT, 'build', 'make-icon.mjs')], { stdio: 'inherit' });
}

console.log('[package] 开始打包（首次会下载 electron 压缩包，走 npmmirror）…');

const [appPath] = await packager({
  dir: ROOT,
  out: OUT,
  name: 'AGENT-Client',
  platform: 'win32',
  arch: 'x64',
  asar: true,
  // mock 子进程需要真实文件路径（cwd 与脚本都不能落在 asar 内）。
  // packager 的 asar.unpack 在本版本不生成 unpacked 目录，改用 extraResource：
  // 直接把 mock/ 与 shared/ 拷进 resources/，运行时从 process.resourcesPath 启动。
  // native/bin 是 Rust 扫描器，同样必须是真实文件（不能被塞进 asar）。
  // plugins/ 是 DSH 插件声明目录：主进程按 resources/plugins 扫描，放进 asar 会读不到目录结构。
  extraResource: [
    join(ROOT, 'mock'),
    join(ROOT, 'shared'),
    join(ROOT, 'native', 'bin'),
    join(ROOT, 'builtin-mcp'),
    join(ROOT, '..', '..', 'plugins'),
  ],
  overwrite: true,
  prune: false,
  icon: join(ROOT, 'build', 'icon.ico'),
  appVersion: pkg.version,
  appCopyright: 'Local single-user build',
  win32metadata: {
    CompanyName: 'AGENT Client',
    FileDescription: 'AGENT 客户端 · 桌面版',
    ProductName: 'AGENT Client',
    InternalName: 'AGENT-Client',
    OriginalFilename: 'AGENT-Client.exe',
  },
  // 只保留运行时真正需要的东西：asar 里是 dist + electron 主进程 + mock + shared
  ignore: [
    // 必须匹配所有 release* 目录：曾经只写 /release/，结果 release-next / release-prev
    // 被打进了新包，体积从 366MB 涨到 1.3GB（旧构建套娃）
    /^\/release[^/]*($|\/)/,
    /^\/src($|\/)/,
    /^\/scripts($|\/)/,
    /^\/build($|\/)/,
    /^\/node_modules($|\/)/,
    /^\/(vite|tailwind|postcss)\.config\.(ts|js)$/,
    /^\/tsconfig\.json$/,
    /^\/index\.html$/,
    /^\/data($|\/)/,
    // native/ 只保留 native/bin/agentscan.exe，且它是 extraResource 拷贝到 resources/bin 的；
    // 源码与 cargo target/ 绝不能进 asar（target 会把包体从 367MB 撑到 419MB）
    /^\/native($|\/)/,
    /^\/builtin-mcp($|\/)/,
    /^\/electron\/dev\.mjs$/,
  ],
});

const exe = join(appPath, 'AGENT-Client.exe');
if (!existsSync(exe)) {
  console.error(`[package] 未找到产物 exe：${exe}`);
  process.exit(1);
}

/** 目录总大小（MB，保留一位） */
function dirSize(dir) {
  let total = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    total += entry.isDirectory() ? dirSize(full) : statSync(full).size;
  }
  return total;
}

const sizeMb = (dirSize(appPath) / 1048576).toFixed(1);
writeFileSync(
  join(appPath, '使用说明.txt'),
  [
    'AGENT 客户端 · 桌面版',
    '',
    '双击 AGENT-Client.exe 启动。',
    '首次启动若杀软拦截，请放行本目录（未做代码签名）。',
    '界面只有黑白两套主题，顶栏 ☀/☾ 切换。',
    '当前数据来自内置 Mock app-server，不需要 API Key。',
    '',
  ].join('\r\n'),
  'utf8',
);

console.log('');
console.log(`[package] 完成：${exe}`);
console.log(`[package] 目录大小：${sizeMb} MB（electron 运行时占绝大部分）`);
