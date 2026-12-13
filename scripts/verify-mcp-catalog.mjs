/**
 * 内置 MCP 连接器目录验证：目录内容、幂等安装、列表同步、删除。
 * 前置：后端 :3001 已运行。
 */
const BASE = process.env.API_BASE ?? 'http://127.0.0.1:3001';

let passed = 0;
let failed = 0;
function check(label, ok, detail = '') {
  if (ok) {
    passed += 1;
    console.log(`  ✓ ${label}`);
  } else {
    failed += 1;
    console.error(`  ✗ ${label} ${detail}`);
  }
}

async function json(path, init) {
  const response = await fetch(`${BASE}${path}`, init);
  const text = await response.text();
  let payload;
  try {
    payload = JSON.parse(text);
  } catch {
    payload = text;
  }
  return { status: response.status, payload };
}
const post = (path) =>
  json(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  });

console.log('== 内置 MCP 连接器目录 ==\n');

console.log('[1] 目录内容');
let entries = [];
{
  const catalog = await json('/api/mcp/catalog');
  check('GET /api/mcp/catalog 返回 200', catalog.status === 200);
  entries = catalog.payload?.entries ?? [];
  check('至少 7 个内置条目', entries.length >= 7, `实际 ${entries.length}`);

  const radare2 = entries.find((entry) => entry.id === 'radare2');
  check('包含 radare2 逆向', Boolean(radare2));
  check('radare2 分类为 reverse', radare2?.category === 'reverse');
  check('radare2 命令为 r2mcp', radare2?.command === 'r2mcp');
  check('radare2 标注了额外依赖', typeof radare2?.requires === 'string');

  const rea = entries.find((entry) => entry.id === 'rea');
  check('包含内置 REA 逆向（中文版）', Boolean(rea));
  check('REA 分类为 reverse', rea?.category === 'reverse');
  check('REA 通过 npx 启动 MCP', rea?.command === 'npx', String(rea?.command));
  check(
    'REA 版本已钉死且子命令为 mcp',
    Array.isArray(rea?.args) &&
      rea.args.includes('rea-agents@6.5.0') &&
      rea.args.includes('mcp'),
    JSON.stringify(rea?.args),
  );
  check(
    'REA 标注 Node 与引擎依赖',
    typeof rea?.requires === 'string' && rea.requires.includes('Node 22.19'),
    String(rea?.requires),
  );

  const capabilities = await json('/api/capabilities');
  const skills = capabilities.payload?.skills ?? [];
  const reaSkill = skills.find((skill) => skill.name === 'rea');
  check('内置 rea 技能随启动加载', Boolean(reaSkill));
  check(
    'rea 技能带参考资料与脚本',
    Array.isArray(reaSkill?.resourceFiles) &&
      reaSkill.resourceFiles.includes('references/target-routing.md') &&
      reaSkill.resourceFiles.includes('scripts/rea-doctor.mjs'),
    JSON.stringify(reaSkill?.resourceFiles?.slice(0, 6)),
  );

  const skillNames = new Set(skills.map((skill) => skill.name));
  check('内置技能至少 10 个', skills.length >= 10, `实际 ${skills.length}`);
  for (const name of ['archify', 'mattpocock', 'last30days', 'modsearch', 'modlens', 'dsh-ecosystem']) {
    check(`包含内置技能 ${name}`, skillNames.has(name));
  }

  const fs = entries.find((entry) => entry.id === 'filesystem');
  check('包含 filesystem', Boolean(fs));
  check(
    'filesystem 参数解析了工作区路径',
    Array.isArray(fs?.args) && fs.args.some((arg) => !arg.includes('{workspace}')),
    JSON.stringify(fs?.args),
  );

  check('包含 git', entries.some((entry) => entry.id === 'git'));
  check('包含 sqlite', entries.some((entry) => entry.id === 'sqlite'));
  check('包含 playwright', entries.some((entry) => entry.id === 'playwright'));
}

const target = 'radare2';

console.log('[2] 安装（幂等）');
{
  const first = await post(`/api/mcp/catalog/${target}/install`);
  check('POST install 返回 200', first.status === 200, JSON.stringify(first.payload));
  check('返回固定 id', first.payload?.id === `mcp-catalog-${target}`, JSON.stringify(first.payload?.id));
  check('enabled=false（不自动启动）', first.payload?.enabled === false);
  check('transport=stdio', first.payload?.transport === 'stdio');

  const second = await post(`/api/mcp/catalog/${target}/install`);
  check('重复安装返回同一条', second.payload?.id === first.payload?.id);
}

console.log('[3] 目录与列表同步');
{
  const catalog = await json('/api/mcp/catalog');
  const entry = (catalog.payload?.entries ?? []).find((item) => item.id === target);
  check('目录标记为已添加', entry?.installed === true);
  check('installedId 对应配置 id', entry?.installedId === `mcp-catalog-${target}`);

  const servers = await json('/api/mcp');
  const list = servers.payload?.servers ?? [];
  check(
    'MCP 列表包含新配置',
    list.some((server) => server.id === `mcp-catalog-${target}`),
  );
  check(
    '未自动连接（状态不是 connected）',
    list.find((server) => server.id === `mcp-catalog-${target}`)?.status !== 'connected',
  );
}

console.log('[4] 未知条目');
{
  const bad = await post('/api/mcp/catalog/not-exist/install');
  check('未知 id 返回 404', bad.status === 404, JSON.stringify(bad.payload));
}

console.log('[5] 删除后目录复位');
{
  const removed = await json(`/api/mcp/mcp-catalog-${target}`, { method: 'DELETE' });
  check('删除配置成功', removed.payload?.ok === true);
  const catalog = await json('/api/mcp/catalog');
  const entry = (catalog.payload?.entries ?? []).find((item) => item.id === target);
  check('目录回到未添加', entry?.installed === false);
}

console.log(`\n== 结果：${passed} 通过 / ${failed} 失败 ==`);
if (failed > 0) process.exitCode = 1;
