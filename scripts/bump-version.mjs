#!/usr/bin/env node
/**
 * 发布前更新版本号（单一命令同步所有 package.json 与 package-lock）。
 *
 * 用法：
 *   npm run version:bump -- 0.2.0
 *
 * 版本号唯一来源是 apps/desktop/package.json（主进程 / 渲染层 / MCP client 都读它），
 * 这里把根 package.json、三个 workspace 与 package-lock 的 version 字段一起改成目标版本。
 * 之后按提示构建、打包、打新 tag、发新 Release（不要覆盖旧 tag / 旧 Release 资产）。
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const target = process.argv[2];
if (!/^\d+\.\d+\.\d+$/.test(target ?? '')) {
  console.error('用法：npm run version:bump -- <x.y.z>（例如 0.2.0）');
  process.exit(2);
}

const MANIFESTS = [
  'package.json',
  'apps/desktop/package.json',
  'apps/server/package.json',
  'packages/shared/package.json',
];
const root = process.cwd();

for (const file of MANIFESTS) {
  const full = join(root, file);
  const data = JSON.parse(readFileSync(full, 'utf8'));
  data.version = target;
  writeFileSync(full, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
}

const lockPath = join(root, 'package-lock.json');
const lock = JSON.parse(readFileSync(lockPath, 'utf8'));
lock.version = target;
if (lock.packages?.['']) lock.packages[''].version = target;
for (const workspace of ['apps/desktop', 'apps/server', 'packages/shared']) {
  if (lock.packages?.[workspace]) lock.packages[workspace].version = target;
}
writeFileSync(lockPath, `${JSON.stringify(lock, null, 2)}\n`, 'utf8');

console.log(`版本已更新为 ${target}`);
console.log('发布步骤：');
console.log('  1) npm run build && cd apps/desktop && npm run dist:win');
console.log('  2) 把 release/AGENT-Client-win32-x64 压成 apps/desktop/release/AGENT-Client-' + target + '-win32-x64.zip');
console.log(`  3) git tag -a v${target} -m "v${target}" && git push origin refs/tags/v${target}`);
console.log(`  4) 在 GitHub 创建新 Release v${target}（不要覆盖旧 tag）并上传 AGENT-Client-${target}-win32-x64.zip`);
