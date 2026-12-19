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
const OUT_DIR = join(ROOT, 'native', 'bin');
// 三个原生 crate：agentscan（grep/glob/tree 常驻扫描）、agentshell（内置完整 shell）、agentcore（diff/read 常驻计算）
const CRATES = ['agentscan', 'agentshell', 'agentcore'];

const cargo = process.env.AGENT_CARGO || 'cargo';
console.log(`[native] cargo = ${cargo}`);

try {
  execFileSync(cargo, ['--version'], { stdio: 'pipe' });
} catch {
  console.error('[native] 找不到 cargo，跳过原生构建（客户端会回落到 JS / 系统 shell 实现）');
  process.exit(0);
}

mkdirSync(OUT_DIR, { recursive: true });
for (const name of CRATES) {
  const crateDir = join(ROOT, 'native', name);
  if (!existsSync(join(crateDir, 'Cargo.toml'))) {
    console.log(`[native] 跳过 ${name}：缺少 native/${name}/Cargo.toml`);
    continue;
  }
  console.log(`[native] cargo build --release（${name}）…`);
  execFileSync(cargo, ['build', '--release'], {
    cwd: crateDir,
    stdio: 'inherit',
    env: {
      ...process.env,
      CARGO_HOME: process.env.CARGO_HOME || undefined,
    },
  });
  const built = join(crateDir, 'target', 'release', `${name}.exe`);
  if (!existsSync(built)) {
    console.error(`[native] 构建产物缺失：${built}`);
    process.exit(1);
  }
  const out = join(OUT_DIR, `${name}.exe`);
  copyFileSync(built, out);
  console.log(`[native] 已就绪：${out}（${(statSync(out).size / 1024).toFixed(0)} KB）`);
}
