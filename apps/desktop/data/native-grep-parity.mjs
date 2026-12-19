/**
 * 原生扫描器与 JS 参考实现的**命中集合一致性**回归。
 *
 * 为什么需要它：`native/agentscan` 做了字节级匹配、整文件预筛、BFS 并行遍历等改写，
 * 任何一处语义漂移都会让「有原生就走原生、没有就回落 JS」的两条路径给出不同结果——
 * 用户会看到「同一句话有时搜得到、有时搜不到」。这里逐条比对集合，不比对顺序
 * （原生按路径排序、JS 按遍历顺序取前 N 条，顺序本来就不同）。
 *
 * 用法：node data/native-grep-parity.mjs [根目录]
 */
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const DESKTOP = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const ROOT = process.argv[2] ?? resolve(DESKTOP, '..', '..');
const BIN = join(DESKTOP, 'native', 'bin', 'agentscan.exe');

const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'build',
  '.next',
  '.cache',
  'vendor',
  '__pycache__',
  'release',
]);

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

/** JS 参考实现：逐字复刻 tools.mjs 里 grep_files 的回落路径。 */
function walk(root, dir, depth, out, budget) {
  if (out.length >= budget) return;
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (out.length >= budget) return;
    if (entry.name.startsWith('.') && depth > 0) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      walk(root, full, depth + 1, out, budget);
    } else if (entry.isFile()) {
      out.push(relative(root, full).split(sep).join('/'));
    }
  }
}

/** 按码点截断（与 Rust 侧 chars().take(200) 对齐）。 */
function clip(text) {
  return [...text].slice(0, 200).join('');
}

function jsGrep(root, pattern, limit) {
  const regex = new RegExp(pattern, 'i');
  const files = [];
  walk(root, root, 0, files, 4000);
  const hits = [];
  for (const file of files) {
    if (hits.length >= limit) break;
    const full = join(root, file);
    let stat;
    try {
      stat = statSync(full);
    } catch {
      continue;
    }
    if (stat.size > 512 * 1024) continue;
    let text;
    try {
      text = readFileSync(full, 'utf8');
    } catch {
      continue;
    }
    const lines = text.split('\n');
    for (let i = 0; i < lines.length && hits.length < limit; i += 1) {
      if (regex.test(lines[i])) hits.push(`${file}:${i + 1}: ${clip(lines[i])}`);
    }
  }
  return hits;
}

function nativeGrep(root, pattern, limit) {
  const out = spawnSync(
    BIN,
    ['grep', '--root', root, '--pattern', pattern, '--limit', String(limit)],
    { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
  );
  if (out.error) return { error: String(out.error) };
  let payload;
  try {
    payload = JSON.parse(String(out.stdout ?? '').trim());
  } catch (error) {
    return { error: `JSON 解析失败：${String(error)}` };
  }
  if (!payload?.ok) return { error: payload?.error ?? 'ok=false', fallback: payload?.fallback };
  return {
    hits: (payload.hits ?? []).map((hit) => `${hit.file}:${hit.line}: ${hit.text}`),
    files: payload.files,
    status: out.status,
  };
}

console.log(`根目录：${ROOT}`);
console.log(`二进制：${existsSync(BIN) ? BIN : '（缺失）'}\n`);

check('原生二进制存在', existsSync(BIN), BIN);
if (!existsSync(BIN)) {
  console.log(`\n${pass} 通过 / ${failures.length} 失败`);
  process.exit(1);
}

// 覆盖：普通字面量、行首断言、行尾断言、双断言、交替、大小写混合、中文、转义正则
const PATTERNS = [
  'export const',
  'function walk',
  '^import',
  'return;$',
  '^const .*=$',
  'node_modules|SKIP_DIRS',
  'SkIp_DiRs',
  '工作区',
  '\\bexecFileSync\\b',
  'a{2,}',
];

const LIMIT = 10_000;
for (const pattern of PATTERNS) {
  const js = jsGrep(ROOT, pattern, LIMIT);
  const native = nativeGrep(ROOT, pattern, LIMIT);
  if (native.error) {
    check(`模式 ${JSON.stringify(pattern)} 原生执行成功`, false, native.error);
    continue;
  }
  const left = [...js].sort();
  const right = [...native.hits].sort();
  const same = left.length === right.length && left.every((value, index) => value === right[index]);
  if (same) {
    check(`模式 ${JSON.stringify(pattern)} 命中集合一致（${left.length} 条）`, true);
    continue;
  }
  const onlyJs = left.filter((value) => !right.includes(value)).slice(0, 3);
  const onlyNative = right.filter((value) => !left.includes(value)).slice(0, 3);
  check(
    `模式 ${JSON.stringify(pattern)} 命中集合一致`,
    false,
    `JS ${left.length} / 原生 ${right.length}；仅 JS：${JSON.stringify(onlyJs)}；仅原生：${JSON.stringify(onlyNative)}`,
  );
}

// 行内超长文本必须同样按 200 码点截断
{
  const pattern = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const js = jsGrep(ROOT, pattern, LIMIT);
  const native = nativeGrep(ROOT, pattern, LIMIT);
  if (native.error) {
    check('超长行截断：原生执行成功', false, native.error);
  } else {
    const left = [...js].sort();
    const right = [...native.hits].sort();
    check(
      '超长行按 200 码点截断后一致',
      left.length === right.length && left.every((value, index) => value === right[index]),
      `JS ${left.length} / 原生 ${right.length}`,
    );
  }
}

// limit 截断：原生必须严格不超限，且是排序后的前 N 条
{
  const native = nativeGrep(ROOT, 'export const', 7);
  check(
    'limit=7 时原生返回不超过 7 条',
    !native.error && native.hits.length <= 7 && native.hits.length > 0,
    native.error ?? `实际 ${native.hits?.length}`,
  );
  const sorted = [...(native.hits ?? [])].sort();
  check(
    'limit 截断后仍按 (路径, 行号) 稳定排序',
    JSON.stringify(native.hits) === JSON.stringify(sorted),
    JSON.stringify(native.hits?.slice(0, 2)),
  );
}

// 不支持的语法（lookaround）必须退出码 3 + fallback:true，让调用方回落 JS
{
  const out = spawnSync(
    BIN,
    ['grep', '--root', ROOT, '--pattern', '(?<=a)b', '--limit', '5'],
    { encoding: 'utf8' },
  );
  let payload = null;
  try {
    payload = JSON.parse(String(out.stdout ?? '').trim());
  } catch {
    /* 保持 null */
  }
  check(
    'lookaround 走 fallback 退出码 3',
    out.status === 3 && payload?.fallback === true && payload?.ok === false,
    `status=${out.status} payload=${JSON.stringify(payload)?.slice(0, 120)}`,
  );
}

// 参数错误必须退出码 2
{
  const out = spawnSync(BIN, ['grep', '--root', ROOT], { encoding: 'utf8' });
  check('缺少 --pattern 退出码 2', out.status === 2, `status=${out.status}`);
}

// ── glob 子命令：与 JS 的 globToRegExp 命中集合一致 ───────────────────────────
/** 逐字复刻 tools.mjs 的 globToRegExp。 */
function globToRegExp(pattern) {
  let out = '';
  const normalized = pattern.split('\\').join('/');
  for (let i = 0; i < normalized.length; i += 1) {
    const ch = normalized[i];
    if (ch === '*' && normalized[i + 1] === '*') {
      if (normalized[i + 2] === '/') {
        out += '(?:.*/)?';
        i += 2;
      } else {
        out += '.*';
        i += 1;
      }
    } else if (ch === '*') {
      out += '[^/]*';
    } else if (ch === '?') {
      out += '[^/]';
    } else if ('\\^$+.()|{}[]'.includes(ch)) {
      out += `\\${ch}`;
    } else {
      out += ch;
    }
  }
  return new RegExp(`^${out}$`);
}

function jsGlob(root, pattern, limit) {
  const regex = globToRegExp(pattern);
  const files = [];
  walk(root, root, 0, files, 4000);
  return files.filter((file) => regex.test(file)).slice(0, limit);
}

function nativeGlob(root, pattern, limit) {
  const out = spawnSync(
    BIN,
    ['glob', '--root', root, '--pattern', pattern, '--limit', String(limit)],
    { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
  );
  if (out.error) return { error: String(out.error) };
  let payload;
  try {
    payload = JSON.parse(String(out.stdout ?? '').trim());
  } catch (error) {
    return { error: `JSON 解析失败：${String(error)}` };
  }
  if (!payload?.ok) return { error: payload?.error ?? 'ok=false' };
  return { matches: payload.matches ?? [], files: payload.files };
}

const GLOBS = [
  '**/*.mjs',
  '**/*.ts',
  '**/*.{ts,tsx}', // 花括号是字面量（与 JS 实现一致，不是 brace 展开）
  'apps/desktop/**/*.mjs',
  '**/package.json',
  '**/*.m?js',
  '*.json',
  '**/*',
];

for (const glob of GLOBS) {
  // 用足够大的 limit 比「完整集合」：截断顺序本来就不同（JS 遍历顺序 vs 原生排序），
  // 只比集合才能验证语义；截断行为单独断言。
  const js = [...jsGlob(ROOT, glob, 10_000)].sort();
  const native = nativeGlob(ROOT, glob, 10_000);
  if (native.error) {
    check(`glob ${JSON.stringify(glob)} 原生执行成功`, false, native.error);
    continue;
  }
  const right = [...native.matches].sort();
  const same = js.length === right.length && js.every((value, index) => value === right[index]);
  check(
    `glob ${JSON.stringify(glob)} 命中集合一致（${js.length} 条）`,
    same,
    same
      ? ''
      : `JS ${js.length} / 原生 ${right.length}；仅 JS：${JSON.stringify(
          js.filter((v) => !right.includes(v)).slice(0, 3),
        )}；仅原生：${JSON.stringify(right.filter((v) => !js.includes(v)).slice(0, 3))}`,
  );
}

// 未知子命令必须拒绝，避免以后加错分派时静默通过
{
  const out = spawnSync(BIN, ['frobnicate', '--root', ROOT], { encoding: 'utf8' });
  check('未知子命令退出码 2', out.status === 2, `status=${out.status}`);
}

// tree 子命令：输出必须与 JS workspaceTree 逐条一致（顺序、深度、截断点都一致）
{
  const { workspaceTree } = await import('../electron/agent/tools.mjs');
  for (const [maxDepth, budget] of [
    [3, 400],
    [6, 3000],
    [1, 50],
    [0, 100],
  ]) {
    const js = workspaceTree(ROOT, maxDepth, budget) ?? [];
    const out = spawnSync(
      BIN,
      ['tree', '--root', ROOT, '--max-depth', String(maxDepth), '--budget', String(budget)],
      { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
    );
    let payload = null;
    try {
      payload = JSON.parse(String(out.stdout ?? '').trim());
    } catch {
      /* 保持 null */
    }
    const nodes = payload?.nodes ?? [];
    const same =
      js.length === nodes.length &&
      js.every(
        (node, index) =>
          node.path === nodes[index].path &&
          node.name === nodes[index].name &&
          node.dir === nodes[index].dir &&
          node.depth === nodes[index].depth,
      );
    check(
      `tree depth=${maxDepth} budget=${budget} 与 JS 逐条一致（${js.length} 个节点）`,
      same,
      same
        ? ''
        : `JS ${js.length} / 原生 ${nodes.length}；首处差异：${JSON.stringify(
            js.find((node, index) => node.path !== nodes[index]?.path) ?? null,
          )} vs ${JSON.stringify(nodes.find((node, index) => node.path !== js[index]?.path) ?? null)}`,
    );
  }
  // 缺 --root 必须报错退出 2
  const bad = spawnSync(BIN, ['tree'], { encoding: 'utf8' });
  check('tree 缺 --root 退出码 2', bad.status === 2, `status=${bad.status}`);
}

// glob 的 limit 截断：默认 200 条上限，且截断后仍按路径稳定排序
{
  const out = spawnSync(BIN, ['glob', '--root', ROOT, '--pattern', '**/*'], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  let payload = null;
  try {
    payload = JSON.parse(String(out.stdout ?? '').trim());
  } catch {
    /* 保持 null */
  }
  const matches = payload?.matches ?? [];
  check(
    'glob 默认 limit 200 生效',
    matches.length === 200,
    `实际 ${matches.length}`,
  );
  check(
    'glob 截断后按路径稳定排序',
    JSON.stringify(matches) === JSON.stringify([...matches].sort()),
    JSON.stringify(matches.slice(0, 2)),
  );
}

console.log(`\n${pass} 通过 / ${failures.length} 失败`);
if (failures.length) {
  for (const item of failures) console.log(`  - ${item}`);
  process.exit(1);
}
console.log('NATIVE_GREP_PARITY_OK');
