/**
 * 构建原生扫描器（native/agentscan）。
 *
 * 二进制可选：构建失败或未构建时，客户端自动回落到纯 JS 实现，不会因此不可用。
 * cargo 位置优先取环境变量 AGENT_CARGO，其次 PATH 里的 cargo。
 *
 * 用法：
 *   node scripts/build-native.mjs            # 构建并拷贝到 native/agentscan.exe
 */
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CRATE = join(ROOT, 'native', 'agentscan');
const OUT = join(ROOT, 'native', 'bin', 'agentscan.exe');

const cargo = process.env.AGENT_CARGO || 'cargo';
console.log(`[native] cargo = ${cargo}`);

try {
  execFileSync(cargo, ['--version'], { stdio: 'pipe' });
} catch {
  console.error('[native] 找不到 cargo，跳过原生构建（客户端会回落到 JS 实现）');
  process.exit(0);
}

console.log('[native] cargo build --release（首次会拉 regex/rayon）…');
execFileSync(cargo, ['build', '--release'], {
  cwd: CRATE,
  stdio: 'inherit',
  env: {
    ...process.env,
    CARGO_HOME: process.env.CARGO_HOME || undefined,
  },
});

const built = join(CRATE, 'target', 'release', 'agentscan.exe');
if (!existsSync(built)) {
  console.error('[native] 构建产物缺失：', built);
  process.exit(1);
}
mkdirSync(dirname(OUT), { recursive: true });
copyFileSync(built, OUT);
console.log(
  `[native] 已就绪：${OUT}（${(statSync(OUT).size / 1024).toFixed(0)} KB）`,
);
