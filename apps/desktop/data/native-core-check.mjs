/**
 * 原生计算核心（native/agentcore）与常驻扫描会话（native/agentscan --serve）回归。
 *
 * 为什么需要它：原生路径与 JS 回落路径必须给出**完全相同**的结果 —— diff 的 hunk 切分 /
 * 上下文行数 / 平局编辑脚本 / 截断文案、read_file 的行号与裁剪、grep/glob/tree 的命中集合。
 * 任何一处漂移都会让「有原生走原生、没原生走 JS」两条路径行为不同（审阅页逐 hunk 决策错位、
 * 同一句话有时搜得到有时搜不到）。这里逐字段比对，并验证常驻进程崩溃/缺失时的回落与自愈。
 *
 * 用法：node data/native-core-check.mjs
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  closeNativeCore,
  configureNativeCore,
  diffNative,
  readNative,
} from '../electron/agent/native-core.mjs';
import { closeNativeScan, configureNativeScan, scanRequest } from '../electron/agent/native-scan.mjs';
import { computeChange } from '../electron/agent/diff.mjs';
import { runTool, setScanBinary, workspaceTree, workspaceTreeNative } from '../electron/agent/tools.mjs';

const DESKTOP = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CORE_BIN = join(DESKTOP, 'native', 'bin', 'agentcore.exe');
const SCAN_BIN = join(DESKTOP, 'native', 'bin', 'agentscan.exe');

let pass = 0;
const failures = [];
function check(name, ok, detail = '') {
  if (ok) {
    pass += 1;
    console.log(`  ok   ${name}`);
  } else {
    failures.push(`${name}${detail ? ` — ${detail}` : ''}`);
    console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

if (!existsSync(CORE_BIN)) {
  console.log(`跳过：缺少 ${CORE_BIN}（npm run build:native 可重建）`);
  process.exit(0);
}

const work = mkdtempSync(join(tmpdir(), 'native-core-check-'));
const cleanup = () => {
  closeNativeCore();
  closeNativeScan();
  try {
    rmSync(work, { recursive: true, force: true });
  } catch {
    /* 清理失败不影响结论 */
  }
};

try {
  // ── 1) 未配置 / 非法二进制：返回 null，绝不抛异常 ──────────────────────
  configureNativeCore(null);
  check('未配置时 diffNative 返回 null', (await diffNative('a\n', 'b\n', 'x')) === null);
  check('未配置时 readNative 返回 null', (await readNative(join(work, 'x'), 1, 10)) === null);
  configureNativeCore(join(DESKTOP, 'package.json'));
  const bogusDiff = await diffNative('a\n', 'b\n', 'x');
  check('二进制不可执行时优雅回落 null', bogusDiff === null, JSON.stringify(bogusDiff));

  configureNativeCore(CORE_BIN);
  check('配置有效二进制后可用', (await diffNative('a\n', 'b\n', 'x')) !== null);

  // ── 2) diff：与 computeChange 逐字段一致 ────────────────────────────────
  const realSource = readFileSync(join(DESKTOP, 'electron', 'agent', 'tools.mjs'), 'utf8').split('\n');
  const lines1200 = realSource.slice(0, 1200);
  const edited1200 = [...lines1200];
  for (let i = 50; i < edited1200.length; i += 37) edited1200[i] += ' // changed';
  const hugeBefore = Array.from({ length: 1501 }, (_, i) => `before line ${i} padding padding padding`);
  const hugeAfter = hugeBefore.map((line, i) => (i % 7 === 0 ? `${line} changed` : line));
  const longBefore = Array.from({ length: 1501 }, (_, i) => `b${i} `.repeat(8));
  const longAfter = Array.from({ length: 1501 }, (_, i) => `a${i} `.repeat(8));

  const diffCases = [
    ['完全相同', 'a\nb\nc\n', 'a\nb\nc\n', 'same.txt'],
    ['空 → 非空', '', 'a\nb\n', 'add.txt'],
    ['非空 → 空', 'a\nb\n', '', 'del.txt'],
    ['单行修改 + 上下文', '1\n2\n3\n4\n5\n6\n7\n8\n9\n10\n', '1\n2\n3\n4\nFIVE\n6\n7\n8\n9\n10\n', 'one.txt'],
    [
      '远距离两处修改（多 hunk）',
      `${Array.from({ length: 40 }, (_, i) => `line ${i}`).join('\n')}\n`,
      `${Array.from({ length: 40 }, (_, i) => (i === 2 ? 'changed 2' : i === 30 ? 'changed 30' : `line ${i}`)).join('\n')}\n`,
      'multi.txt',
    ],
    ['平局编辑脚本（a,b → b,a）', 'a\nb\n', 'b\na\n', 'tie.txt'],
    ['重复行', 'a\na\na\nb\na\n', 'a\na\nb\na\na\n', 'dup.txt'],
    ['CRLF 换行', 'a\r\nb\r\nc\r\n', 'a\r\nB\r\nc\r\n', 'crlf.txt'],
    ['无末尾换行', 'a\nb', 'a\nB', 'nonewline.txt'],
    ['末尾换行标记变化', 'a\nb', 'a\nb\n', 'newline-flag.txt'],
    ['Unicode / emoji', '你好\n世界\n😀 表情\n', '你好\n世界!\n😀 表情\n新增\n', 'uni.txt'],
    ['空行增删', 'a\n\n\nb\n', 'a\n\nb\n\n\nc\n', 'blank.txt'],
    ['1200 行 3% 改动', lines1200.join('\n'), edited1200.join('\n'), 'tools.mjs'],
    ['超过 1500 行（整块替换）', `${hugeBefore.join('\n')}\n`, `${hugeAfter.join('\n')}\n`, 'big.txt'],
    ['超长渲染截断（20000 字符）', `${longBefore.join('\n')}\n`, `${longAfter.join('\n')}\n`, 'long.txt'],
  ];
  for (const [label, before, after, path] of diffCases) {
    const js = computeChange(before, after, path);
    const native = await diffNative(before, after, path);
    const same = JSON.stringify(js) === JSON.stringify(native);
    let detail = '';
    if (!same) {
      const key = Object.keys(js).find((k) => JSON.stringify(js[k]) !== JSON.stringify(native?.[k]));
      detail = key
        ? `首个差异字段 ${key}：js=${JSON.stringify(js[key]).slice(0, 120)} native=${JSON.stringify(native?.[key]).slice(0, 120)}`
        : '字段顺序/结构不同';
    }
    check(`diff 一致：${label}`, same, detail);
  }

  // 常驻进程重启：close 之后下一次请求自动拉起新进程
  closeNativeCore();
  const afterRestart = await diffNative('a\n', 'a\nb\n', 'restart.txt');
  check('closeNativeCore 后自动重启并可用', afterRestart?.additions === 1, JSON.stringify(afterRestart));

  // ── 3) read：与 JS 回落路径输出一致 ─────────────────────────────────────
  const sample = Array.from({ length: 30 }, (_, i) => `row ${i + 1}`).join('\n') + '\n';
  writeFileSync(join(work, 'sample.txt'), sample);
  writeFileSync(join(work, 'bin.dat'), Buffer.from([0, 1, 2, 3, 65]));
  writeFileSync(join(work, 'big.txt'), 'x'.repeat(2 * 1024 * 1024 + 10));
  const toolCtx = { workspace: work, permissionMode: 'auto', threadId: 'native-check', approve: async () => ({ verdict: 'allow' }) };
  const readCases = [
    ['默认读取', { path: 'sample.txt' }],
    ['offset 5 limit 3', { path: 'sample.txt', offset: 5, limit: 3 }],
    ['offset 超出末尾', { path: 'sample.txt', offset: 99, limit: 10 }],
    ['limit 1', { path: 'sample.txt', limit: 1 }],
    ['二进制文件拒绝', { path: 'bin.dat' }],
    ['超过 2MiB 拒绝', { path: 'big.txt' }],
  ];
  for (const [label, input] of readCases) {
    configureNativeCore(CORE_BIN);
    const nativeResult = await runTool('read_file', input, toolCtx);
    closeNativeCore();
    configureNativeCore(null);
    const jsResult = await runTool('read_file', input, toolCtx);
    const same = JSON.stringify(nativeResult) === JSON.stringify(jsResult);
    check(`read 一致：${label}`, same, `native=${JSON.stringify(nativeResult).slice(0, 160)} js=${JSON.stringify(jsResult).slice(0, 160)}`);
  }
  // readNative 状态枚举
  configureNativeCore(CORE_BIN);
  check('readNative binary 状态', (await readNative(join(work, 'bin.dat'), 1, 10))?.status === 'binary');
  check('readNative not-file 状态', (await readNative(work, 1, 10))?.status === 'not-file');
  check('readNative missing 状态', (await readNative(join(work, 'nope.txt'), 1, 10))?.status === 'missing');

  // ── 4) write_file / edit_file：原生 diff 接入后结果与 JS 一致 ───────────
  const writeResult = await runTool('write_file', { path: 'edit-me.txt', content: 'one\ntwo\nthree\nfour\n' }, toolCtx);
  const editResult = await runTool('edit_file', { path: 'edit-me.txt', old: 'two', new: 'TWO' }, toolCtx);
  const jsChange = computeChange('one\ntwo\nthree\nfour\n', 'one\nTWO\nthree\nfour\n', 'edit-me.txt');
  check(
    'write_file 成功且元数据正确',
    writeResult.ok && writeResult.meta.additions === 4 && writeResult.meta.deletions === 0,
    JSON.stringify(writeResult).slice(0, 160),
  );
  check(
    'edit_file 的 diff 与 JS computeChange 一致',
    editResult.ok && editResult.meta.diff === jsChange.diff && editResult.meta.additions === 1 && editResult.meta.deletions === 1,
    JSON.stringify(editResult.meta).slice(0, 200),
  );
  check('edit_file 落盘内容正确', readFileSync(join(work, 'edit-me.txt'), 'utf8') === 'one\nTWO\nthree\nfour\n');

  // ── 5) 常驻扫描会话（agentscan --serve）─────────────────────────────────
  if (existsSync(SCAN_BIN)) {
    configureNativeScan(SCAN_BIN);
    const oneShot = (args) => {
      const out = spawnSync(SCAN_BIN, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, windowsHide: true });
      try {
        return JSON.parse(String(out.stdout ?? '').trim());
      } catch {
        return null;
      }
    };
    const scanCases = [
      [{ cmd: 'tree', root: DESKTOP, maxDepth: 3, budget: 400 }, ['tree', '--root', DESKTOP, '--max-depth', '3', '--budget', '400'], 'nodes'],
      [{ cmd: 'tree', root: DESKTOP, maxDepth: 6, budget: 3000 }, ['tree', '--root', DESKTOP, '--max-depth', '6', '--budget', '3000'], 'nodes'],
      [{ cmd: 'glob', root: DESKTOP, pattern: '**/*.mjs', limit: 50 }, ['glob', '--root', DESKTOP, '--pattern', '**/*.mjs', '--limit', '50'], 'matches'],
      [{ cmd: 'grep', root: DESKTOP, pattern: 'export function runTool', limit: 10 }, ['grep', '--root', DESKTOP, '--pattern', 'export function runTool', '--limit', '10'], 'hits'],
    ];
    for (const [params, args, key] of scanCases) {
      const persistent = await scanRequest(params);
      const direct = oneShot(args);
      const same = JSON.stringify(persistent?.[key]) === JSON.stringify(direct?.[key]);
      check(`扫描会话一致：${params.cmd} ${JSON.stringify(params.pattern ?? `${params.maxDepth}层`)}`, same, `persistent=${JSON.stringify(persistent?.[key])?.slice(0, 100)} direct=${JSON.stringify(direct?.[key])?.slice(0, 100)}`);
    }
    const fallback = await scanRequest({ cmd: 'grep', root: DESKTOP, pattern: '(?=lookahead)export', limit: 5 });
    check('Rust 不支持的正则标记 fallback', fallback?.fallback === true, JSON.stringify(fallback));
    const badRoot = await scanRequest({ cmd: 'tree', root: join(work, 'no-such-dir'), maxDepth: 1, budget: 10 });
    check('根目录不存在返回 null（交回落路径）', badRoot === null, JSON.stringify(badRoot));

    // 扫描会话重启：close 后下一次请求自动拉起
    closeNativeScan();
    const restarted = await scanRequest({ cmd: 'tree', root: DESKTOP, maxDepth: 1, budget: 5 });
    check('closeNativeScan 后自动重启并可用', Array.isArray(restarted?.nodes) && restarted.nodes.length > 0);

    // 工具层：grep_files / glob_files 走原生（native:true）
    setScanBinary(SCAN_BIN);
    const grepTool = await runTool('grep_files', { pattern: 'export function runTool', limit: 5 }, { workspace: DESKTOP, permissionMode: 'auto' });
    const globTool = await runTool('glob_files', { pattern: '**/*.mjs', limit: 20 }, { workspace: DESKTOP, permissionMode: 'auto' });
    check('grep_files 走常驻原生扫描', grepTool.ok && grepTool.meta?.native === true && grepTool.meta.count > 0, JSON.stringify(grepTool.meta));
    check('glob_files 走常驻原生扫描', globTool.ok && globTool.meta?.native === true && globTool.meta.count > 0, JSON.stringify(globTool.meta));

    // workspaceTreeNative 与 JS 逐条一致（tree 走常驻会话）
    for (const [depth, budget] of [
      [3, 400],
      [6, 3000],
    ]) {
      const nativeTree = await workspaceTreeNative(DESKTOP, depth, budget);
      const jsTree = workspaceTree(DESKTOP, depth, budget);
      check(
        `workspaceTreeNative(${depth}, ${budget}) 与 JS 逐条一致`,
        JSON.stringify(nativeTree) === JSON.stringify(jsTree),
        `native=${nativeTree?.length} js=${jsTree?.length}`,
      );
    }
  } else {
    console.log('  --   跳过扫描会话检查（缺少 native/bin/agentscan.exe）');
  }
} finally {
  cleanup();
}

console.log(`\n${pass} 通过 / ${failures.length} 失败`);
if (failures.length) {
  for (const item of failures) console.log(`  - ${item}`);
  process.exit(1);
}
console.log('NATIVE_CORE_OK');
