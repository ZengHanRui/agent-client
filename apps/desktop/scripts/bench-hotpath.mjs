/**
 * 热点基线：把客户端里纯计算的部分单独跑一遍，拿到 JS 侧真实耗时。
 * 只在需要判断「Rust 化到底有没有收益」时使用，不参与打包。
 *
 * 用法：node scripts/bench-hotpath.mjs [根目录]
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { performance } from 'node:perf_hooks';
import { workspaceTree } from '../electron/agent/tools.mjs';
import { computeChange } from '../electron/agent/diff.mjs';

const ROOT = process.argv[2] ?? 'F:/AGENT-Client-Web-Source';
const SKIP = new Set(['node_modules', '.git', 'dist', 'build', '.next', '.cache', 'vendor', '__pycache__', 'release']);

function walk(dir, out, depth = 0) {
  if (depth > 6) return;
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (SKIP.has(entry.name)) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out, depth + 1);
    else out.push(full);
  }
}

const time = (label, fn, rounds = 3) => {
  const times = [];
  let last;
  for (let i = 0; i < rounds; i += 1) {
    const t0 = performance.now();
    last = fn();
    times.push(performance.now() - t0);
  }
  const best = Math.min(...times);
  console.log(`${label.padEnd(28)} best ${best.toFixed(1)} ms   (${times.map((t) => t.toFixed(0)).join('/')})  → ${last}`);
  return best;
};

const timeAsync = async (label, fn, rounds = 5) => {
  const times = [];
  let last;
  for (let i = 0; i < rounds; i += 1) {
    const t0 = performance.now();
    last = await fn();
    times.push(performance.now() - t0);
  }
  const best = Math.min(...times);
  console.log(
    `${label.padEnd(28)} best ${best.toFixed(2)} ms  (${times.map((t) => t.toFixed(1)).join('/')})  → ${Array.isArray(last) ? last.length : JSON.stringify(last)?.slice(0, 24)}`,
  );
  return best;
};

// 1) 工作区树（文件面板 / 工具层都用）
time('workspaceTree(3 层)', () => workspaceTree(ROOT, 3, 400).length);
time('workspaceTree(6 层)', () => workspaceTree(ROOT, 6, 3000).length);

// 1b) 原生 tree（agentscan）：与 JS 输出逐条一致，遍历在子进程里做、不阻塞主进程。
//     注意这里量的是「含进程启动」的端到端耗时；小目录会因为 ~10ms 启动开销略慢于 JS，
//     大目录才是持平或更快，真正的收益是主进程不再被 readdirSync 卡住。
{
  const { spawnSync } = await import('node:child_process');
  const bin = join(import.meta.dirname, '..', 'native', 'bin', 'agentscan.exe');
  if (existsSync(bin)) {
    for (const [depth, budget] of [
      [3, 400],
      [6, 3000],
    ]) {
      time(`agentscan tree(${depth} 层)`, () => {
        const out = spawnSync(
          bin,
          ['tree', '--root', ROOT, '--max-depth', String(depth), '--budget', String(budget)],
          { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 },
        );
        return JSON.parse(out.stdout).nodes.length;
      });
    }
  } else {
    console.log('agentscan 二进制缺失（npm run build:native 可重建），跳过原生 tree 基准');
  }
}

// 1c) 常驻扫描会话（agentscan --serve）：同一份二进制，省掉每次 ~10ms 进程启动
{
  const { setScanBinary, workspaceTreeNative } = await import('../electron/agent/tools.mjs');
  const { closeNativeScan } = await import('../electron/agent/native-scan.mjs');
  const bin = join(import.meta.dirname, '..', 'native', 'bin', 'agentscan.exe');
  if (existsSync(bin)) {
    setScanBinary(bin);
    for (const [depth, budget] of [
      [3, 400],
      [6, 3000],
    ]) {
      await timeAsync(`agentscan --serve tree(${depth} 层)`, () => workspaceTreeNative(ROOT, depth, budget));
    }
    closeNativeScan();
  }
}

// 2) grep：全仓正则扫描
const files = [];
walk(ROOT, files);
console.log(`扫描文件数：${files.length}`);

const grepNode = (pattern) => {
  const re = new RegExp(pattern);
  let hits = 0;
  for (const file of files) {
    let text;
    try {
      const stat = statSync(file);
      if (stat.size > 2 * 1024 * 1024) continue;
      text = readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    for (const line of text.split('\n')) {
      if (re.test(line)) hits += 1;
    }
  }
  return hits;
};
time('grep JS 基线(export const)', () => grepNode('export const'));
// 原生实现与端到端对比见 scripts/bench-grep.mjs（这里只量 JS 基线，避免误导成「工具耗时」）

// 3) diff：审阅页 computeChange —— JS vs 原生常驻（native/agentcore）
//    1200 行、3% 改动是走 LCS 动态规划的最大规模（>1500 行走整块替换，几乎不耗时）
const diffSource = readFileSync(join(import.meta.dirname, '..', 'electron', 'agent', 'tools.mjs'), 'utf8')
  .split('\n')
  .slice(0, 1200);
const diffEdited = [...diffSource];
for (let i = 50; i < diffEdited.length; i += 37) diffEdited[i] += ' // changed';
const diffBefore = diffSource.join('\n');
const diffAfter = diffEdited.join('\n');
time('computeChange JS(1200 行)', () => computeChange(diffBefore, diffAfter, 'tools.mjs').hunks.length);

const big = join(ROOT, 'HANDOFF.md');
let before = '';
try {
  before = readFileSync(big, 'utf8');
} catch {
  before = 'x\n'.repeat(60000);
}
const after = before.replace(/^/gm, '> ');
time('computeChange(大文本)', () => computeChange(before, after, 'HANDOFF.md').hunks.length, 3);

{
  const { configureNativeCore, diffNative, readNative, closeNativeCore } = await import(
    '../electron/agent/native-core.mjs'
  );
  const coreBin = join(import.meta.dirname, '..', 'native', 'bin', 'agentcore.exe');
  if (existsSync(coreBin)) {
    configureNativeCore(coreBin);
    // 预热常驻进程（首次请求含 spawn）
    await diffNative(diffBefore, diffAfter, 'tools.mjs');
    await timeAsync('agentcore diff(1200 行)', () => diffNative(diffBefore, diffAfter, 'tools.mjs'));
    // read：1.8MB 文件取 200 行 —— JS 路径（readFileSync + split + map + join）vs 原生
    const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const work = mkdtempSync(join(tmpdir(), 'bench-core-'));
    const filler = 'const someValue = computeSomething(index, payload, options); // filler line\n';
    const bigText = filler.repeat(Math.ceil((1.8 * 1024 * 1024) / filler.length));
    const bigPath = join(work, 'big.ts');
    writeFileSync(bigPath, bigText);
    const readJs = () => {
      const lines = readFileSync(bigPath, 'utf8').split('\n');
      const slice = lines.slice(0, 200);
      return slice.map((line, index) => `${String(1 + index).padStart(4, ' ')}  ${line}`).join('\n').length;
    };
    time('read_file JS(1.8MB/200行)', readJs, 3);
    await readNative(bigPath, 1, 200);
    await timeAsync('agentcore read(1.8MB)', () => readNative(bigPath, 1, 200).then((r) => r?.output ?? ''));
    closeNativeCore();
    rmSync(work, { recursive: true, force: true });
  } else {
    console.log('agentcore 二进制缺失（npm run build:native 可重建），跳过原生 diff/read 基准');
  }
}

// 4) JSON 持久化：agent-state.json 解析
const statePath = join(process.env.APPDATA ?? '.', '@agent', 'desktop', 'agent-state.json');
try {
  const raw = readFileSync(statePath, 'utf8');
  console.log(`agent-state.json ${(raw.length / 1024).toFixed(0)} KB`);
  time('JSON.parse(agent-state)', () => JSON.parse(raw).threads.length);
} catch {
  console.log('agent-state.json 不存在，跳过');
}
