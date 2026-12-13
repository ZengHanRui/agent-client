/**
 * 把 release-next 提升为正式 release。
 *
 * 为什么要这一步：应用正在运行时 Windows 会锁住 release 目录（rename 报 EPERM），
 * 所以打包脚本支持 PACKAGE_OUT=release-next 输出到旁路目录。**关掉应用后**执行本脚本完成替换。
 *
 *   node scripts/promote-release.mjs
 */
import { existsSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const current = join(ROOT, 'release');
// 支持指定来源：node scripts/promote-release.mjs release-build
const sourceName = process.argv[2] && !process.argv[2].startsWith('--') ? process.argv[2] : 'release-next';
const next = join(ROOT, sourceName);
const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-');

if (!existsSync(next)) {
  console.error(`[promote] 没有 ${sourceName}，先运行 PACKAGE_OUT=${sourceName} node scripts/package-win.mjs`);
  process.exit(1);
}

try {
  // 只重命名、不删除：本机的安全删除策略会拦截对 366MB 目录的 trash 操作，
  // 删除交给用户显式确认（或 --prune 参数）。
  if (existsSync(current)) {
    const backup = join(ROOT, `release-${stamp}`);
    renameSync(current, backup);
    console.log(`[promote] 旧版本已移到 ${backup.split(/[\\/]/).pop()}`);
  }
  renameSync(next, current);
  console.log('[promote] 完成：release/AGENT-Client-win32-x64/AGENT-Client.exe 已是新版本');
  const leftovers = readdirSync(ROOT).filter(
    (name) => name.startsWith('release-') && name !== 'release-next' && name !== 'release',
  );
  if (leftovers.length > 0) {
    console.log(`[promote] 旧版本目录：${leftovers.join(', ')}（每个约 366MB，确认后可手动删除）`);
  }
  if (process.argv.includes('--prune')) {
    for (const name of leftovers) {
      rmSync(join(ROOT, name), { recursive: true, force: true });
      console.log(`[promote] 已删除 ${name}`);
    }
  }
} catch (error) {
  console.error(`[promote] 失败：${error.code} ${error.message}`);
  console.error('[promote] 通常是应用还在运行，先完全退出 AGENT-Client.exe 再试');
  process.exit(1);
}
