#!/usr/bin/env node
/**
 * 跨平台统一检查入口（纯 Node，Windows / macOS / Linux 通用）。
 *
 * 用法：
 *   npm run check                 # 全部检查（含 Electron GUI 截图）
 *   npm run check -- --no-gui     # 跳过需要显示器的 GUI 检查（CI 无头环境用）
 *
 * 逐条运行下列检查，全部通过退出码 0，任一失败退出码 1：
 *   1. apps/desktop/data/highlight-check.mjs
 *   2. apps/desktop/data/cursor-shape-check.mjs          （GUI，--no-gui 时跳过）
 *   3. apps/desktop/data/browser-capture-check.mjs
 *   4. apps/desktop/data/browser-human-fingerprint-check.mjs
 *   5. apps/desktop/data/external-url-guard-check.mjs
 *   6. apps/desktop/data/project-switch-check.mjs        （node --import tsx）
 *   7. apps/desktop/data/shell-check.mjs                 （内置 Rust shell 回归）
 *   8. apps/desktop/data/ai-shell-check.mjs              （给 AI 的持久 shell 回归）
 *   9. apps/desktop/data/native-core-check.mjs           （原生 diff/read/扫描会话一致性回归）
 *  10. apps/desktop/data/history-trim-check.mjs          （发模型前的历史裁剪回归）
 *  11. apps/desktop/data/thread-tools.test.mjs
 *
 * 未纳入的检查及原因：
 *   - apps/desktop/data/native-grep-parity.mjs：依赖已构建的 Rust 二进制
 *     apps/desktop/native/bin/agentscan.exe（未入库，需要 `npm run build:native`
 *     与 Rust 工具链），二进制缺失时脚本直接判失败，无法在干净检出/CI 中稳定通过。
 *   - apps/desktop/data/provider-multi.test.mjs：`import { app } from 'electron'`，
 *     必须用 Electron 主进程运行（真实 safeStorage），纯 Node 下会报命名导出错误。
 */
import { spawnSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const DESKTOP = join(ROOT, 'apps', 'desktop');
const noGui = process.argv.includes('--no-gui');

const checks = [
  { name: 'highlight-check', file: 'data/highlight-check.mjs' },
  {
    name: 'cursor-shape-check',
    file: 'data/cursor-shape-check.mjs',
    gui: true,
    env: { DESKTOP_SOFTWARE_GPU: '1' },
  },
  { name: 'browser-capture-check', file: 'data/browser-capture-check.mjs' },
  { name: 'browser-human-fingerprint-check', file: 'data/browser-human-fingerprint-check.mjs' },
  { name: 'external-url-guard-check', file: 'data/external-url-guard-check.mjs' },
  { name: 'shell-check', file: 'data/shell-check.mjs' },
  { name: 'ai-shell-check', file: 'data/ai-shell-check.mjs' },
  { name: 'native-core-check', file: 'data/native-core-check.mjs' },
  { name: 'file-tools-check', file: 'data/file-tools-check.mjs' },
  { name: 'persist-revive-check', file: 'data/persist-revive-check.mjs' },
  { name: 'history-trim-check', file: 'data/history-trim-check.mjs' },
  { name: 'provider-retry-check', file: 'data/provider-retry-check.mjs' },
  { name: 'mcp-builtin-check', file: 'data/mcp-builtin-check.mjs' },
  { name: 'project-switch-check', file: 'data/project-switch-check.mjs', nodeArgs: ['--import', 'tsx'] },
  { name: 'thread-tools.test', file: 'data/thread-tools.test.mjs' },
];

let failed = 0;
for (const check of checks) {
  if (check.gui && noGui) {
    console.log(`- 跳过 ${check.name}（--no-gui）`);
    continue;
  }
  const result = spawnSync(process.execPath, [...(check.nodeArgs ?? []), check.file], {
    cwd: DESKTOP,
    env: { ...process.env, ...(check.env ?? {}) },
    encoding: 'utf8',
  });
  if (result.status === 0) {
    console.log(`✓ ${check.name}`);
  } else {
    failed += 1;
    console.log(`✗ ${check.name}`);
    const output = `${result.stdout ?? ''}${result.stderr ?? ''}`.trim();
    if (output) console.log(output);
    if (result.error) console.log(String(result.error));
  }
}

if (failed > 0) {
  console.error(`\n${failed} 项检查失败`);
  process.exit(1);
}
console.log('\n全部检查通过');
