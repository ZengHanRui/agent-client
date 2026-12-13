/**
 * 从「已经装好的依赖树」生成离线 vendor 快照。可反复执行。
 *
 *   node scripts/build-vendor.mjs
 *   DEPS_SOURCE=/path/to/other/project node scripts/build-vendor.mjs
 *
 * 产物（全部落在项目内 vendor/，不依赖 /tmp 持久性）：
 *   vendor/node_modules.tar.gz  完整依赖树快照，解压即用
 *   vendor/tarballs.tar.gz      本次所有依赖的原始 .tgz 安装包归档
 *   vendor/package-lock.json    精确版本 + integrity 清单
 *   vendor/manifest.json        生成环境、包数、各文件 sha256
 *
 * 零第三方依赖，只用 Node 内置模块与系统 tar。
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import { basename, isAbsolute, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const source = process.env.DEPS_SOURCE ?? root;
const vendor = join(root, 'vendor');
const cacheDir =
  process.env.NPM_CACHE_DIR ?? join(os.homedir(), '.npm', '_cacache');

function run(cmd, args) {
  return execFileSync(cmd, args, { encoding: 'utf8', stdio: 'pipe', cwd: root });
}

/** 同 restore-deps.mjs：避免 Windows 盘符被 GNU tar 当成远程主机前缀。 */
function tarPath(p, cwd = root) {
  const rel = relative(cwd, p);
  assert(!isAbsolute(rel), `tar 无法使用跨盘路径：${p}；请把 DEPS_SOURCE 设在项目所在磁盘`);
  const posix = (rel || '.').split(sep).join('/');
  return posix.startsWith('.') ? posix : `./${posix}`;
}

function sha256(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

function assert(condition, message) {
  if (!condition) {
    console.error(`[build-vendor] ✗ ${message}`);
    process.exit(1);
  }
}

mkdirSync(vendor, { recursive: true });

// ── 1. 校验来源依赖树完整 ────────────────────────────────────────────
// SKIP_ARCHIVE=1：快照已由外部生成并校验过，本轮只补 tarballs / lock / manifest，
// 不再依赖 /tmp 里随时可能被清空的 node_modules。
const skipArchive = process.env.SKIP_ARCHIVE === '1';
const sourceNm = join(source, 'node_modules');
const sourceLock = join(source, 'package-lock.json');
const nmArchive = join(vendor, 'node_modules.tar.gz');

if (!skipArchive) {
  assert(existsSync(sourceNm), `来源依赖树不存在：${sourceNm}`);
  assert(existsSync(join(sourceNm, '.bin')), '来源依赖树缺少 .bin，可能是一次失败的安装');
  assert(existsSync(sourceLock), `来源缺少 package-lock.json：${sourceLock}`);
  for (const pkg of ['fastify', 'sql.js', 'tsx', 'vite', 'react', 'zustand']) {
    assert(
      existsSync(join(sourceNm, pkg, 'package.json')),
      `来源依赖树缺少关键包 ${pkg}`,
    );
  }
} else {
  assert(existsSync(nmArchive), `SKIP_ARCHIVE=1 但快照不存在：${nmArchive}`);
  // 读一遍归档尾部，确认不是被中断的半截文件
  run('tar', ['-tzf', tarPath(nmArchive)]);
  console.log('[build-vendor] 复用并校验已有 node_modules 快照');
}

// ── 2. 锁文件落两份：项目根（npm ci 用）+ vendor（归档） ──────────────
const lockBytes = readFileSync(skipArchive ? join(root, 'package-lock.json') : sourceLock);
if (source !== root) {
  writeFileSync(join(root, 'package-lock.json'), lockBytes);
}
writeFileSync(join(vendor, 'package-lock.json'), lockBytes);
const lock = JSON.parse(lockBytes.toString('utf8'));
const packageCount = Object.keys(lock.packages ?? {}).length;

// ── 3. 完整依赖树快照（单个大文件，规避慢盘上的海量小文件写入） ────────
if (!skipArchive) {
  console.log('[build-vendor] 打包 node_modules 快照 …');
  run('tar', ['-czf', tarPath(nmArchive), '-C', tarPath(source), 'node_modules']);
}
assert(statSync(nmArchive).size > 1_000_000, 'node_modules 快照异常过小');

// ── 4. 从 npm 内容寻址缓存提取所有原始 .tgz 安装包 ────────────────────
console.log('[build-vendor] 提取原始安装包 tarball …');
// 放在项目内而非 os.tmpdir()：头部承诺「不依赖 /tmp 持久性」，也避免跨盘绝对路径
const tarballTmp = join(vendor, `.tarballs-tmp-${process.pid}`);
rmSync(tarballTmp, { recursive: true, force: true });
mkdirSync(tarballTmp, { recursive: true });

let tarballCount = 0;
const missing = [];
for (const [pkgPath, meta] of Object.entries(lock.packages ?? {})) {
  if (!meta.resolved || !meta.integrity) continue;
  const match = /^(sha512|sha1|sha256)-(.+)$/.exec(meta.integrity);
  if (!match) continue;
  // 正则捕获组本身已是 "sha512" / "sha1" / "sha256"，不要再拼前缀
  const algo = match[1];
  const hex = Buffer.from(match[2], 'base64').toString('hex');
  const cached = join(
    cacheDir,
    'content-v2',
    algo,
    hex.slice(0, 2),
    hex.slice(2, 4),
    hex.slice(4),
  );
  if (!existsSync(cached)) {
    missing.push(pkgPath || 'root');
    continue;
  }
  // 用完整包路径（而不是末段包名）命名，避免嵌套依赖如
  // node_modules/@babel/core/node_modules/semver 覆盖顶层 semver
  const rawName = pkgPath.replace(/^node_modules\//, '') || 'root';
  const safeName = rawName.replace(/\//g, '+').replace(/[^A-Za-z0-9@+._-]/g, '_');
  const version = meta.version ?? '0.0.0';
  const fileName = `${safeName}@${version}.tgz`;
  copyFileSync(cached, join(tarballTmp, fileName));
  tarballCount += 1;
}

console.log('[build-vendor] 打包 tarballs 归档 …');
const tarballArchive = join(vendor, 'tarballs.tar.gz');
run('tar', ['-czf', tarPath(tarballArchive), '-C', tarPath(tarballTmp), '.']);
rmSync(tarballTmp, { recursive: true, force: true });

// ── 5. manifest（含校验和，restore 时核对） ──────────────────────────
let npmVersion = 'unknown';
try {
  npmVersion = run('npm', ['-v']).trim();
} catch {
  /* 允许在无 npm 的环境生成，仅记录 */
}
const manifest = {
  generatedAt: new Date().toISOString(),
  node: process.version,
  npm: npmVersion,
  platform: `${process.platform}-${process.arch}`,
  source: source === root ? 'project-root' : 'DEPS_SOURCE',
  packageCount,
  tarballCount,
  missingTarballCount: missing.length,
  missingTarballs: missing.slice(0, 20),
  files: {
    'node_modules.tar.gz': {
      bytes: statSync(nmArchive).size,
      sha256: sha256(nmArchive),
    },
    'tarballs.tar.gz': {
      bytes: statSync(tarballArchive).size,
      sha256: sha256(tarballArchive),
    },
    'package-lock.json': {
      bytes: lockBytes.length,
      sha256: createHash('sha256').update(lockBytes).digest('hex'),
    },
  },
};
writeFileSync(
  join(vendor, 'manifest.json'),
  `${JSON.stringify(manifest, null, 2)}\n`,
);

console.log('[build-vendor] ✓ 完成');
console.log(`  快照      ${basename(nmArchive)}  ${(manifest.files['node_modules.tar.gz'].bytes / 1048576).toFixed(1)} MiB`);
console.log(`  安装包    ${basename(tarballArchive)}  ${(manifest.files['tarballs.tar.gz'].bytes / 1048576).toFixed(1)} MiB  (${tarballCount} 个)`);
console.log(`  包总数    ${packageCount}`);
if (missing.length > 0) {
  console.log(`  缓存缺失  ${missing.length} 个（不影响快照还原）：${missing.slice(0, 5).join(', ')}`);
}
