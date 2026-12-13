/**
 * 热点基线：把客户端里纯计算的部分单独跑一遍，拿到 JS 侧真实耗时。
 * 只在需要判断「Rust 化到底有没有收益」时使用，不参与打包。
 *
 * 用法：node scripts/bench-hotpath.mjs [根目录]
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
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

// 1) 工作区树（文件面板 / 工具层都用）
time('workspaceTree(3 层)', () => workspaceTree(ROOT, 3, 400).length);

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

// 3) diff：单文件 2MB 前后对比（审阅页 computeChange）
const big = join(ROOT, 'HANDOFF.md');
let before = '';
try {
  before = readFileSync(big, 'utf8');
} catch {
  before = 'x\n'.repeat(60000);
}
const after = before.replace(/^/gm, '> ');
time('computeChange(大文本)', () => computeChange(before, after, 'HANDOFF.md').hunks.length, 3);

// 4) JSON 持久化：agent-state.json 解析
const statePath = join(process.env.APPDATA ?? '.', '@agent', 'desktop', 'agent-state.json');
try {
  const raw = readFileSync(statePath, 'utf8');
  console.log(`agent-state.json ${(raw.length / 1024).toFixed(0)} KB`);
  time('JSON.parse(agent-state)', () => JSON.parse(raw).threads.length);
} catch {
  console.log('agent-state.json 不存在，跳过');
}
