/**
 * 零联网还原依赖。不需要 npm install、不需要全局 pnpm、不需要网络。
 *
 *   node scripts/restore-deps.mjs            # 解压快照到项目根
 *   node scripts/restore-deps.mjs --check    # 只校验快照完整性，不改动文件
 *   node scripts/restore-deps.mjs --verify   # 还原后自动跑 typecheck / lint / build
 *   node scripts/restore-deps.mjs --list     # 列出 vendor 内所有归档内容
 *
 * 还原目标可用 DEPS_TARGET 覆盖（默认项目根）。
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const vendor = join(root, 'vendor');
const target = process.env.DEPS_TARGET ?? root;
const args = new Set(process.argv.slice(2));

const KEY_PACKAGES = [
  'fastify',
  'sql.js',
  'tsx',
  'vite',
  'react',
  'react-dom',
  'zustand',
  'zod',
  'typescript',
  'concurrently',
];

function fail(message) {
  console.error(`[restore-deps] ✗ ${message}`);
  process.exit(1);
}

function ok(message) {
  console.log(`[restore-deps] ✓ ${message}`);
}

function sha256(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

function run(cmd, cmdArgs, opts = {}) {
  return execFileSync(cmd, cmdArgs, {
    encoding: 'utf8',
    stdio: opts.inherit ? 'inherit' : 'pipe',
    cwd: opts.cwd ?? root,
  });
}

/**
 * 传给 tar 的路径一律用「相对 cwd + 正斜杠」。
 * Windows 上 join() 产出的是 C:\...，GNU tar（Git Bash 自带）会把冒号解析成
 * rsh 远程主机前缀并报 "Cannot connect to C: resolve failed"，离线还原第一步就挂。
 * 相对路径对 GNU tar 与 Windows 自带 bsdtar 都成立，也避开盘符与编码页差异。
 */
function tarPath(p, cwd = root) {
  const rel = relative(cwd, p);
  if (isAbsolute(rel)) {
    fail(`tar 无法使用跨盘绝对路径：${p}\n请把 DEPS_TARGET 设在项目所在的同一磁盘。`);
  }
  const posix = (rel || '.').split(sep).join('/');
  return posix.startsWith('.') ? posix : `./${posix}`;
}

/** npm workspaces 在 node_modules/@agent 下建的是符号链接，跨平台解压后可能失效。 */
const WORKSPACE_LINKS = [
  { name: 'shared', source: 'packages/shared' },
  { name: 'server', source: 'apps/server' },
  { name: 'desktop', source: 'apps/desktop' },
];

function ensureWorkspaceLinks(base) {
  const scopeDir = join(base, 'node_modules', '@agent');
  mkdirSync(scopeDir, { recursive: true });
  for (const { name, source } of WORKSPACE_LINKS) {
    const linkPath = join(scopeDir, name);
    const sourcePath = join(base, source);
    if (existsSync(join(linkPath, 'package.json'))) continue;
    if (!existsSync(join(sourcePath, 'package.json'))) {
      fail(`workspace 源目录缺失：${source}`);
    }
    try {
      rmSync(linkPath, { recursive: true, force: true });
    } catch {
      /* 坏链或占位文件清不掉时，下面用复制兜底 */
    }
    if (existsSync(join(linkPath, 'package.json'))) continue;
    try {
      // Windows 上 junction 不需要管理员权限，dir 类型是 Unix 目录链接
      symlinkSync(sourcePath, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
    } catch {
      // 无权限时退化为真实目录副本，功能等价
      cpSync(sourcePath, linkPath, { recursive: true });
    }
  }
  ok('workspace 链接可用（@agent/shared · server · desktop）');
}

/**
 * 平台提示：快照是在 linux-x64 上生成的，里面的 esbuild / rollup 原生二进制
 * 只有 Linux 版。Windows 原生模式必须让 npm 按当前平台补装一次。
 */
function warnIfPlatformMismatch() {
  if (process.platform !== 'win32') return;
  const winEsbuild = join(target, 'node_modules', '@esbuild', 'win32-x64');
  if (existsSync(winEsbuild)) return;
  console.log('');
  console.log('[restore-deps] ⚠ 检测到 Windows，但快照里是 linux-x64 的原生二进制');
  console.log('  esbuild / rollup 在 Windows 上无法直接运行。请改用：');
  console.log('    npm install          （首次联网一次，npm 会按 win32-x64 补齐）');
  console.log('  之后即可完全离线使用；或在 WSL（Linux 环境）中走纯离线快照。');
  console.log('  详见 README.md「常见问题」与 HANDOFF.md 第 6 节。');
  console.log('');
}

// ── 参数分支 ──────────────────────────────────────────────────────────
if (args.has('--list')) {
  const archive = join(vendor, 'tarballs.tar.gz');
  if (!existsSync(archive)) fail(`缺少 ${archive}`);
  const listing = run('tar', ['-tzf', tarPath(archive)]);
  const files = listing.split('\n').filter((line) => line.endsWith('.tgz'));
  console.log(`[restore-deps] vendor/tarballs.tar.gz 含 ${files.length} 个安装包：`);
  for (const file of files.slice(0, 20)) console.log(`  ${file}`);
  if (files.length > 20) console.log(`  … 其余 ${files.length - 20} 个`);
  process.exit(0);
}

// ── 1. 校验归档在位且未被破坏 ─────────────────────────────────────────
const archive = join(vendor, 'node_modules.tar.gz');
const manifestPath = join(vendor, 'manifest.json');
const lockPath = join(vendor, 'package-lock.json');

if (!existsSync(archive)) {
  fail(
    `缺少 ${archive}\n请先在有网络的机器上执行一次 npm install，再运行 node scripts/build-vendor.mjs 生成快照。`,
  );
}
if (!existsSync(lockPath)) fail(`缺少 ${lockPath}`);

let manifest = null;
if (existsSync(manifestPath)) {
  manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  const expected = manifest.files?.['node_modules.tar.gz']?.sha256;
  if (expected) {
    const actual = sha256(archive);
    if (actual !== expected) {
      fail(`快照 sha256 不匹配\n  期望 ${expected}\n  实际 ${actual}`);
    }
    ok(`快照校验通过 (sha256 ${actual.slice(0, 16)}…)`);
  }
  ok(
    `归档生成于 ${manifest.generatedAt} · Node ${manifest.node} · ${manifest.packageCount} 个包`,
  );
} else {
  console.log('[restore-deps] ! 无 manifest.json，跳过校验和核对');
}

if (args.has('--check')) {
  ok('--check 完成，未改动任何文件');
  process.exit(0);
}

// ── 2. 清理旧的/半残的依赖树 ─────────────────────────────────────────
const targetNm = join(target, 'node_modules');
if (existsSync(targetNm)) {
  if (process.env.SKIP_CLEAN === '1') {
    fail(
      `SKIP_CLEAN=1 要求目标干净，但 ${targetNm} 已存在；请先手工移走，或去掉该变量让脚本自动清理`,
    );
  }
  console.log(`[restore-deps] 清理已有 ${targetNm} …`);
  try {
    rmSync(targetNm, { recursive: true, force: true });
  } catch (error) {
    fail(
      `清理失败：${error instanceof Error ? error.message : String(error)}\n` +
        `某些 overlay / 网络盘删除海量小文件会报 "Too many open files"。\n` +
        `可先手工移走 ${targetNm}，再执行 SKIP_CLEAN=1 node scripts/restore-deps.mjs`,
    );
  }
}

// ── 3. 解压快照（一次顺序写，不做几万次小文件单独创建） ────────────────
console.log(`[restore-deps] 解压快照到 ${target} …`);
try {
  run('tar', ['-xzf', tarPath(archive), '-C', tarPath(target)], { inherit: false });
} catch (error) {
  // Windows 的 bsdtar 遇到归档里的符号链接可能报非致命错误，
  // 但普通文件通常已释放。只要关键包齐全就继续，链接交给下一步重建。
  const usable = KEY_PACKAGES.every((pkg) =>
    existsSync(join(targetNm, pkg, 'package.json')),
  );
  if (!usable) {
    fail(
      `解压失败：${error instanceof Error ? error.message : String(error)}\n` +
        'Windows 请确认系统自带 tar（bsdtar）可用，或在 WSL / Git Bash 中执行。',
    );
  }
  console.log('[restore-deps] ! tar 报了非致命警告（多为符号链接），已按关键包校验继续');
}

// ── 3.5 重建 workspace 链接（跨平台解压后符号链接可能失效） ─────────────
ensureWorkspaceLinks(target);
warnIfPlatformMismatch();

// ── 4. 锁文件与安装记录 ───────────────────────────────────────────────
mkdirSync(target, { recursive: true });
writeFileSync(join(target, 'package-lock.json'), readFileSync(lockPath));
const record = {
  restoredAt: new Date().toISOString(),
  from: 'vendor/node_modules.tar.gz',
  sha256: manifest?.files?.['node_modules.tar.gz']?.sha256 ?? null,
  node: process.version,
};
writeFileSync(
  join(target, '.deps-restored.json'),
  `${JSON.stringify(record, null, 2)}\n`,
);

// ── 5. 完整性断言：关键包 + .bin 都要在 ────────────────────────────────
const bins = join(targetNm, '.bin');
if (!existsSync(bins)) fail('还原后缺少 node_modules/.bin');
const missing = KEY_PACKAGES.filter(
  (pkg) => !existsSync(join(targetNm, pkg, 'package.json')),
);
if (missing.length > 0) fail(`还原后缺少关键包：${missing.join(', ')}`);
ok(`关键包齐全（${KEY_PACKAGES.length} 个），.bin 存在`);
ok(`依赖树大小 ${(statSync(archive).size / 1048576).toFixed(1)} MiB（压缩后）`);

// ── 6. 可选：直接跑质量门禁 ───────────────────────────────────────────
if (args.has('--verify')) {
  for (const [label, cmd, cmdArgs] of [
    ['typecheck', 'npm', ['run', 'typecheck']],
    ['lint', 'npm', ['run', 'lint']],
    ['build', 'npm', ['run', 'build']],
  ]) {
    console.log(`[restore-deps] 运行 ${label} …`);
    try {
      run(cmd, cmdArgs, { inherit: true });
      ok(`${label} 通过`);
    } catch {
      fail(`${label} 未通过`);
    }
  }
}

console.log(
  process.platform === 'win32'
    ? '[restore-deps] ✓ 还原完成（本次未联网）；Windows 首次请先执行 npm install 补齐原生二进制'
    : '[restore-deps] ✓ 还原完成，可直接 npm run dev（全程未联网）',
);
