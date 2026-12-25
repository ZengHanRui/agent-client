/**
 * 内置 MCP 服务器回归：自动写入配置、自动连接、工具可被模型直接调用。
 *
 * 覆盖：三个内置服务器（时间 / 网页抓取 / 长期记忆）首次初始化即启用；
 * collectToolDefs 自动拉起并暴露 mcp__builtin-* 工具；now / remember / recall / list / forget /
 * fetch_url 实际执行结果正确；停用后不再暴露；重复初始化不重复写配置。
 *
 * 用法：node data/mcp-builtin-check.mjs
 */
import { createServer } from 'node:http';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  callMcpTool,
  closeAll,
  collectToolDefs,
  initMcp,
  listServers,
  setEnabled,
  startAll,
} from '../electron/mcp/manager.mjs';

const DESKTOP = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const BUILTIN_DIR = join(DESKTOP, 'builtin-mcp');
const work = mkdtempSync(join(tmpdir(), 'mcp-builtin-check-'));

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

try {
  check('builtin-mcp/server.mjs 存在', existsSync(join(BUILTIN_DIR, 'server.mjs')));

  // ── 1) 首次初始化：自动补齐三个内置服务器并启用 ─────────────────────────
  initMcp(work, { builtinDir: BUILTIN_DIR });
  const servers = listServers();
  const ids = servers.map((server) => server.id);
  check(
    '首次初始化自动加入三个内置服务器',
    ['builtin-time', 'builtin-web', 'builtin-memory'].every((id) => ids.includes(id)),
    JSON.stringify(ids),
  );
  check(
    '内置服务器默认启用且带 builtin 标记',
    servers.filter((s) => s.builtin).every((s) => s.enabled === true && Boolean(s.description)),
  );
  check('内置配置已落盘', existsSync(join(work, 'mcp-servers.json')));

  // 重复初始化不重复追加
  initMcp(work, { builtinDir: BUILTIN_DIR });
  const configAfter = JSON.parse(readFileSync(join(work, 'mcp-servers.json'), 'utf8'));
  check(
    '重复初始化不重复写入内置服务器',
    configAfter.servers.filter((s) => s.id === 'builtin-time').length === 1,
    `count=${configAfter.servers.filter((s) => s.id === 'builtin-time').length}`,
  );

  // ── 1b) 默认启动：startAll 并行拉起所有已启用服务器 ─────────────────────
  const started = await startAll();
  check(
    'startAll 拉起全部内置服务器',
    started.length === 3 && started.every((item) => item.ok),
    JSON.stringify(started),
  );
  check(
    'startAll 后运行态均为 ready',
    listServers().filter((s) => s.builtin).every((s) => s.runtime?.status === 'ready'),
    JSON.stringify(listServers().map((s) => [s.id, s.runtime?.status])),
  );

  // ── 2) collectToolDefs 自动拉起并暴露工具（模型可自动调用） ───────────────
  const defs = await collectToolDefs();
  const names = defs.map((def) => def.name);
  const expected = [
    'mcp__builtin-time__now',
    'mcp__builtin-web__fetch_url',
    'mcp__builtin-memory__remember',
    'mcp__builtin-memory__recall',
    'mcp__builtin-memory__list',
    'mcp__builtin-memory__forget',
  ];
  check('collectToolDefs 自动连接并暴露全部内置工具', expected.every((name) => names.includes(name)), JSON.stringify(names));
  check(
    '内置工具描述带 [MCP:服务器名] 前缀（模型据此选择服务器）',
    defs.filter((def) => def.name.startsWith('mcp__builtin-')).every((def) => /^\[MCP:内置 · /.test(def.description)),
  );

  // ── 3) 时间工具 ───────────────────────────────────────────────────────────
  const now = await callMcpTool('mcp__builtin-time__now', {});
  check('now 返回本地时间/ISO/时间戳', now.ok && /本地时间: \d{4}-\d{2}-\d{2}/.test(now.output) && /Unix 毫秒: \d+/.test(now.output), now.output);

  // ── 4) 长期记忆：写 → 读 → 列 → 删，且真正落盘 ────────────────────────────
  const remembered = await callMcpTool('mcp__builtin-memory__remember', { key: 'user-pref', content: '偏好 TypeScript 与黑白主题' });
  check('remember 成功', remembered.ok && /已记住/.test(remembered.output), remembered.output);
  check('记忆文件已落盘', existsSync(join(work, 'mcp-memory.json')));
  const recalled = await callMcpTool('mcp__builtin-memory__recall', { key: 'user-pref' });
  check('recall 取回内容', recalled.ok && recalled.output.includes('偏好 TypeScript 与黑白主题'), recalled.output);
  const listed = await callMcpTool('mcp__builtin-memory__list', {});
  check('list 列出条目', listed.ok && listed.output.includes('user-pref'), listed.output);
  const missing = await callMcpTool('mcp__builtin-memory__recall', { key: 'nope' });
  check('recall 不存在 key 给出可读提示', missing.ok && /没有找到记忆/.test(missing.output), missing.output);
  const forgotten = await callMcpTool('mcp__builtin-memory__forget', { key: 'user-pref' });
  check('forget 删除条目', forgotten.ok && /已删除记忆/.test(forgotten.output), forgotten.output);
  const recalledAgain = await callMcpTool('mcp__builtin-memory__recall', { key: 'user-pref' });
  check('forget 之后取不到', /没有找到记忆/.test(recalledAgain.output), recalledAgain.output);

  // ── 5) 网页抓取：HTML 去标签 + 标题 + 实体解码 ─────────────────────────────
  const server = createServer((req, res) => {
    if (req.url === '/json') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, items: [1, 2, 3] }));
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<html><head><title>测试页 &amp; 标题</title><script>bad()</script></head><body><h1>Hello</h1><p>正文 &amp; 内容</p></body></html>');
  });
  await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  const { port } = server.address();
  const fetched = await callMcpTool('mcp__builtin-web__fetch_url', { url: `http://127.0.0.1:${port}/` });
  check(
    'fetch_url 抓取 HTML：标题 + 去标签正文',
    fetched.ok && fetched.output.includes('标题: 测试页 & 标题') && fetched.output.includes('Hello') && !fetched.output.includes('<h1>') && !fetched.output.includes('bad()'),
    fetched.output,
  );
  const jsonFetched = await callMcpTool('mcp__builtin-web__fetch_url', { url: `http://127.0.0.1:${port}/json` });
  check('fetch_url 抓取 JSON 原样返回', jsonFetched.ok && jsonFetched.output.includes('"ok":true'), jsonFetched.output);
  const rejected = await callMcpTool('mcp__builtin-web__fetch_url', { url: 'file:///C:/Windows/win.ini' });
  check('fetch_url 拒绝非 http(s)', rejected.ok === false && /只支持 http/.test(rejected.output), JSON.stringify(rejected));
  await new Promise((resolveClose) => server.close(resolveClose));

  // ── 6) 停用后不再暴露，重新启用恢复 ───────────────────────────────────────
  setEnabled('builtin-time', false);
  const defsAfterDisable = await collectToolDefs();
  check('停用后不再暴露该内置服务器工具', !defsAfterDisable.some((def) => def.name.startsWith('mcp__builtin-time__')));
  setEnabled('builtin-time', true);
  const defsAfterEnable = await collectToolDefs();
  check('重新启用后恢复暴露', defsAfterEnable.some((def) => def.name === 'mcp__builtin-time__now'));
} finally {
  closeAll();
  try {
    rmSync(work, { recursive: true, force: true });
  } catch {
    /* 清理失败不影响结论 */
  }
}

console.log(`\n${pass} 通过 / ${failures.length} 失败`);
if (failures.length) {
  for (const item of failures) console.log(`  - ${item}`);
  process.exit(1);
}
console.log('MCP_BUILTIN_OK');
