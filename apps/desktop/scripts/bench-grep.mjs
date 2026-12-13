/**
 * grep 路径对比：JS 串行 / agentscan.exe / runTool 端到端。
 * 用法：node scripts/bench-grep.mjs [根目录] [pattern]
 */
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { spawnSync } from 'node:child_process';
import { runTool, setScanBinary } from '../electron/agent/tools.mjs';

const ROOT = process.argv[2] ?? 'F:/AGENT-Client-Web-Source';
const PATTERN = process.argv[3] ?? 'export const';
const BIN = join(process.cwd(), 'native', 'bin', 'agentscan.exe');
setScanBinary(BIN);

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

const files = [];
walk(ROOT, files);

const best = (label, fn, rounds = 5) => {
  const times = [];
  let last;
  for (let i = 0; i < rounds; i += 1) {
    const t0 = performance.now();
    last = fn();
    times.push(performance.now() - t0);
  }
  const min = Math.min(...times);
  console.log(`${label.padEnd(30)} best ${min.toFixed(1).padStart(7)} ms   (${times.map((t) => t.toFixed(0)).join('/')})  → ${last}`);
  return min;
};

const bestAsync = async (label, fn, rounds = 5) => {
  const times = [];
  let last;
  for (let i = 0; i < rounds; i += 1) {
    const t0 = performance.now();
    last = await fn();
    times.push(performance.now() - t0);
  }
  const min = Math.min(...times);
  console.log(`${label.padEnd(30)} best ${min.toFixed(1).padStart(7)} ms   (${times.map((t) => t.toFixed(0)).join('/')})  → ${last}`);
  return min;
};

console.log(`根目录：${ROOT}`);
console.log(`文件数：${files.length}   模式：${PATTERN}`);
console.log(`原生二进制：${existsSync(BIN) ? BIN : '（缺失，会走 JS 兜底）'}\n`);

const jsTime = best('JS 串行（逐文件 read+split）', () => {
  const re = new RegExp(PATTERN, 'i');
  let hits = 0;
  for (const file of files) {
    let text;
    try {
      if (statSync(file).size > 512 * 1024) continue;
      text = readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    for (const line of text.split('\n')) if (re.test(line)) hits += 1;
  }
  return hits;
});

const nativeTime = best('agentscan.exe 直接调用', () => {
  const out = spawnSync(BIN, ['grep', '--root', ROOT, '--pattern', PATTERN, '--limit', '50'], {
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
  const payload = JSON.parse(out.stdout);
  return `${payload.hits.length} 命中 / 扫 ${payload.files} 文件`;
});

const toolTime = await bestAsync('runTool(grep_files) 端到端', async () => {
  const result = await runTool('grep_files', { pattern: PATTERN, limit: 50 }, { workspace: ROOT });
  return `${result.meta?.count ?? 0} 命中 native=${result.meta?.native ?? false}`;
});

const GLOB = '**/*.mjs';
// JS 侧基线必须每次重走一遍遍历：tools.mjs 的 glob_files 每次调用都重新 walk，
// 复用上面那份 files 数组会把 80ms 的遍历成本抹掉，得出「原生更慢」的假结论。
const globJsTime = best('glob JS（每次重新 walk+过滤）', () => {
  const listed = [];
  walk(ROOT, listed);
  const re = /^.*\.mjs$/;
  let hits = 0;
  for (const file of listed) {
    const rel = file.slice(ROOT.length + 1).replace(/\\/g, '/');
    if (re.test(rel)) hits += 1;
  }
  return hits;
});

const globNativeTime = best('agentscan.exe glob 直接调用', () => {
  const out = spawnSync(BIN, ['glob', '--root', ROOT, '--pattern', GLOB, '--limit', '200'], {
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
  const payload = JSON.parse(out.stdout);
  return `${payload.matches.length} 命中 / 扫 ${payload.files} 文件`;
});

const globToolTime = await bestAsync('runTool(glob_files) 端到端', async () => {
  const result = await runTool('glob_files', { pattern: GLOB }, { workspace: ROOT });
  return `${result.meta?.count ?? 0} 命中 native=${result.meta?.native ?? false}`;
});

console.log(`\n加速比：原生 ${(jsTime / nativeTime).toFixed(2)}× ／ 端到端 ${(jsTime / toolTime).toFixed(2)}×`);
console.log(
  `glob 加速比：原生 ${(globJsTime / globNativeTime).toFixed(2)}× ／ 端到端 ${(globJsTime / globToolTime).toFixed(2)}×（JS 侧只算遍历，不读内容）`,
);

