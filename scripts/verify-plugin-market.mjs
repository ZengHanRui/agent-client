/**
 * DSH 插件市场验证：内置目录 → 安装 → 工具注册 → 卸载 → 远程注册源 → 安全拦截。
 * 前置：后端 :3001 已运行（会读写 plugins/ 与 data/plugin-*.json，结束后清理）。
 */
import { createServer } from 'node:http';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const BASE = process.env.API_BASE ?? 'http://127.0.0.1:3001';
const REGISTRY_PORT = Number(process.env.REGISTRY_PORT ?? 3988);
const REGISTRY_URL = `http://127.0.0.1:${REGISTRY_PORT}/market.json`;
const ROOT = process.cwd();
// 只清理本次验证自己装/加的东西，绝不碰用户已安装的插件与注册源
const testInstalled = new Set();
const testRegistries = new Set();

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
const post = (path, body = {}) =>
  json(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

/** 测试用注册源：普通条目 + 带完整 manifest 的条目 + 恶意 id 条目。 */
const REGISTRY_BODY = JSON.stringify({
  name: 'test-dsh-market',
  plugins: [
    {
      id: 'acme-json-tools',
      name: 'ACME JSON 工具',
      version: '0.3.1',
      apiVersion: '3',
      category: 'data',
      description: '格式化与校验 JSON，用于验证远程注册源条目安装。',
      author: 'acme',
      engines: { dsh: '>=0.2.0 <0.4.0' },
      tools: [
        {
          name: 'json_format',
          description: '格式化 JSON 文本',
          parameters: {
            type: 'object',
            properties: { text: { type: 'string' } },
            required: ['text'],
          },
        },
      ],
    },
    {
      id: 'acme-nested',
      name: 'ACME 嵌套清单',
      version: '1.0.0',
      manifest: {
        id: 'acme-nested',
        name: 'ACME 嵌套清单',
        version: '1.0.0',
        apiVersion: 'v3',
        engines: { dsh: '>=0.2.0' },
        description: '注册源里直接给出完整 manifest，安装时应原样落盘。',
        tools: [
          {
            name: 'nested_ping',
            description: '调用桥接端点',
            parameters: { type: 'object', properties: {} },
            endpoint: `http://127.0.0.1:${REGISTRY_PORT}/tool`,
          },
        ],
      },
    },
    { id: '../escape', name: '恶意条目', version: '1.0.0', tools: [] },
  ],
});

const registryServer = createServer((req, res) => {
  if (req.method === 'GET' && req.url?.startsWith('/market.json')) {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(REGISTRY_BODY);
    return;
  }
  if (req.method === 'POST' && req.url === '/tool') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ pong: true, via: 'registry-bridge' }));
    return;
  }
  res.writeHead(404).end('not found');
});

async function cleanup() {
  const market = await json('/api/plugins/market');
  for (const entry of market.payload?.entries ?? []) {
    if (testInstalled.has(entry.id) && entry.installedVersion) {
      await post('/api/plugins/market/uninstall', { id: entry.id });
    }
  }
  for (const registry of market.payload?.registries ?? []) {
    if (testRegistries.has(registry.id) && registry.removable) {
      await json(`/api/plugins/market/registries/${registry.id}`, { method: 'DELETE' });
    }
  }
}

console.log('== DSH 插件市场 ==\n');

await new Promise((resolve) => registryServer.listen(REGISTRY_PORT, '127.0.0.1', resolve));
console.log(`[0] 测试注册源已启动 :${REGISTRY_PORT}\n`);

try {
  await cleanup();

  console.log('[1] 内置精选目录');
  let entries = [];
  {
    const market = await json('/api/plugins/market');
    check('GET /api/plugins/market 返回 200', market.status === 200, String(market.status));
    entries = market.payload?.entries ?? [];
    check('至少 12 个市场条目', entries.length >= 12, `实际 ${entries.length}`);

    const registries = market.payload?.registries ?? [];
    check('包含内置注册源', registries.some((item) => item.id === 'builtin'));
    check(
      '内置源状态为可用',
      registries.find((item) => item.id === 'builtin')?.ok === true,
    );

    // 预设的 Awesome DSH 社区源：不可移除；有缓存时立刻给出条目，否则后台同步
    const awesome = registries.find((item) => item.id === 'awesome-dsh');
    check('包含 Awesome DSH 社区源', Boolean(awesome));
    check('社区源不可移除', awesome?.removable === false);
    check(
      '社区源有条目或正在同步',
      (awesome?.count ?? 0) > 0 || awesome?.syncing === true,
      `count=${awesome?.count} syncing=${awesome?.syncing} error=${awesome?.error}`,
    );
    if ((awesome?.count ?? 0) > 0) {
      const sample = (market.payload?.entries ?? []).find(
        (entry) => entry.registry === 'awesome-dsh',
      );
      check('社区条目带 stars 字段', typeof sample?.stars === 'number');
      check(
        '社区条目分类在扩展枚举内',
        typeof sample?.category === 'string' && sample.category.length > 0,
      );
    }

    const r2 = entries.find((entry) => entry.id === 'dsh-r2-reverse');
    check('包含逆向插件 dsh-r2-reverse', Boolean(r2));
    check('逆向插件分类为 reverse', r2?.category === 'reverse');
    check('逆向插件标记为精选', r2?.verified === true);
    check(
      '逆向插件声明了 4 个工具',
      r2?.tools.length === 4,
      JSON.stringify(r2?.tools?.map((tool) => tool.name)),
    );
    // 本机可能已手工放入某些插件；找一个确实未安装的内置条目做状态断言
    const fresh = entries.find(
      (entry) => entry.registry === 'builtin' && entry.installed === false && entry.tools.length > 0,
    );
    check('存在未安装的内置条目', Boolean(fresh), JSON.stringify(entries.filter((e) => e.registry === 'builtin').map((e) => [e.id, e.installed])));
    check('未安装时 installed=false', fresh?.installed === false);
    check('未安装时可安装', fresh?.installable === true);
    check(
      '默认没有桥接端点',
      fresh?.tools.every((tool) => tool.bridged === false),
    );

    const ids = new Set(entries.map((entry) => entry.id));
    for (const id of [
      'dsh-web-search',
      'dsh-browser',
      'dsh-code-index',
      'dsh-sqlite-explorer',
      'dsh-pdf-extract',
      'dsh-kb-memory',
      'dsh-shell-sandbox',
    ]) {
      check(`包含 ${id}`, ids.has(id));
    }

    // DSH 生态精选：只做索引，不能真的安装（UI/宿主类插件在本客户端无效）
    const hostOnlyIds = [
      'dsh-desktop',
      'dsh-market',
      'dsh-tui',
      'dsh-context',
      'dsh-modlens',
      'dsh-modsearch',
      'dsh-agent-teams',
      'dsh-im',
      'dsh-cost-meter',
    ];
    for (const id of hostOnlyIds) {
      const entry = entries.find((item) => item.id === id);
      check(
        `生态条目 ${id} 不可安装且有原因`,
        Boolean(entry) && entry.installable === false && typeof entry.blockedReason === 'string',
        JSON.stringify(entry?.blockedReason),
      );
    }

    const blocked = await post('/api/plugins/market/install', { id: 'dsh-desktop' });
    check('安装宿主类条目被拒绝', blocked.status === 409, String(blocked.status));
  }

  console.log('\n[2] 安装内置插件');
  {
    const installed = await post('/api/plugins/market/install', { id: 'dsh-web-search' });
    testInstalled.add('dsh-web-search');
    check('安装返回 200', installed.status === 200, JSON.stringify(installed.payload));
    check('返回插件 id', installed.payload?.id === 'dsh-web-search');
    check('版本与目录一致', installed.payload?.version === '1.4.0');
    check(
      '注册了两个工具',
      Array.isArray(installed.payload?.tools) && installed.payload.tools.length === 2,
      JSON.stringify(installed.payload?.tools),
    );
    check(
      '工具名带 dsh__ 前缀',
      installed.payload?.tools?.includes('dsh__dsh-web-search__web_search'),
      JSON.stringify(installed.payload?.tools),
    );

    const manifestPath = join(ROOT, 'plugins', 'dsh-web-search', 'plugin.json');
    check('plugin.json 已落盘', existsSync(manifestPath));
    if (existsSync(manifestPath)) {
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
      check('落盘清单 id 正确', manifest.id === 'dsh-web-search');
      check('落盘清单含 engines.dsh', typeof manifest.engines?.dsh === 'string');
      check('落盘清单含工具定义', Array.isArray(manifest.tools) && manifest.tools.length === 2);
      check('落盘清单不含可执行字段', !('main' in manifest) && !('scripts' in manifest));
    }

    const repeat = await post('/api/plugins/market/install', { id: 'dsh-web-search' });
    check('重复安装幂等', repeat.payload?.replaced === false);
  }

  console.log('\n[3] 市场与已安装列表同步');
  {
    const market = await json('/api/plugins/market');
    const entry = (market.payload?.entries ?? []).find(
      (item) => item.id === 'dsh-web-search',
    );
    check('市场标记为已安装', entry?.installed === true);
    check('回显已安装版本', entry?.installedVersion === '1.4.0');
    check('同版本不可更新', entry?.updatable === false);

    const plugins = await json('/api/plugins');
    const dto = (plugins.payload?.plugins ?? []).find((item) => item.id === 'dsh-web-search');
    check('注册表包含该插件', Boolean(dto));
    check('兼容判定为 compatible', dto?.status === 'compatible', String(dto?.status));
    check('默认启用', dto?.enabled === true);
  }

  console.log('\n[4] 远程注册源');
  {
    const added = await post('/api/plugins/market/registries', { url: REGISTRY_URL });
    if (added.payload?.id) testRegistries.add(added.payload.id);
    check('添加注册源返回 200', added.status === 200, JSON.stringify(added.payload));
    check('注册源可删除', added.payload?.removable === true);

    const market = await json('/api/plugins/market');
    const registry = (market.payload?.registries ?? []).find(
      (item) => item.url === REGISTRY_URL,
    );
    check('市场列出该注册源', Boolean(registry));
    check('注册源拉取成功', registry?.ok === true, String(registry?.error));
    check('拉到 3 个条目', registry?.count === 3, String(registry?.count));

    const remote = (market.payload?.entries ?? []).find(
      (item) => item.id === 'acme-nested',
    );
    check('远程条目进入市场', Boolean(remote));
    check('远程条目非精选', remote?.verified === false);
    check('远程条目识别为 v3', remote?.apiVersion === 'v3');
    check('远程条目声明了桥接', remote?.tools[0]?.bridged === true);

    const duplicate = await post('/api/plugins/market/registries', { url: REGISTRY_URL });
    check('重复添加注册源返回 409', duplicate.status === 409, String(duplicate.status));

    const badUrl = await post('/api/plugins/market/registries', { url: 'file:///etc/passwd' });
    check('非 http(s) 注册源被拒', badUrl.status === 400, String(badUrl.status));
  }

  console.log('\n[5] 安装远程插件并调用桥接');
  {
    const installed = await post('/api/plugins/market/install', { id: 'acme-nested' });
    testInstalled.add('acme-nested');
    check('远程插件安装成功', installed.status === 200, JSON.stringify(installed.payload));
    check(
      '工具已注册',
      installed.payload?.tools?.includes('dsh__acme-nested__nested_ping'),
      JSON.stringify(installed.payload?.tools),
    );

    const manifestPath = join(ROOT, 'plugins', 'acme-nested', 'plugin.json');
    const manifest = existsSync(manifestPath)
      ? JSON.parse(readFileSync(manifestPath, 'utf8'))
      : null;
    check('原样落盘远程 manifest', manifest?.name === 'ACME 嵌套清单');
    check(
      '保留桥接端点',
      String(manifest?.tools?.[0]?.endpoint ?? '').includes(`:${REGISTRY_PORT}/tool`),
    );

    const invoked = await post('/api/plugins/invoke', {
      id: 'acme-nested',
      toolName: 'nested_ping',
      arguments: {},
    });
    check('桥接调用成功', invoked.payload?.ok === true, JSON.stringify(invoked.payload));
    check('桥接返回真实响应', invoked.payload?.result?.pong === true);
  }

  console.log('\n[6] 安全拦截');
  {
    const market = await json('/api/plugins/market');
    const evil = (market.payload?.entries ?? []).find((item) => item.id === '../escape');
    check('恶意条目出现在市场（可见但不可装）', Boolean(evil));
    check('恶意条目被标记不可安装', evil?.installable === false);
    check('给出阻止原因', String(evil?.blockedReason ?? '').includes('非法字符'));

    const attempt = await post('/api/plugins/market/install', { id: '../escape' });
    check('安装恶意条目返回 409', attempt.status === 409, String(attempt.status));

    const unknown = await post('/api/plugins/market/install', { id: 'not-in-market' });
    check('未知插件返回 404', unknown.status === 404, String(unknown.status));

    const foreign = await post('/api/plugins/market/uninstall', { id: 'dsh-echo-legacy' });
    check('非市场安装的插件拒绝卸载', foreign.status === 409, String(foreign.status));
    check(
      '手放插件目录仍在',
      existsSync(join(ROOT, 'plugins', 'dsh-echo-legacy', 'plugin.json')),
    );
  }

  console.log('\n[7] 卸载与注册源移除');
  {
    testInstalled.delete('dsh-web-search');
    const removed = await post('/api/plugins/market/uninstall', { id: 'dsh-web-search' });
    check('卸载返回 200', removed.status === 200, JSON.stringify(removed.payload));
    check('目录已删除', !existsSync(join(ROOT, 'plugins', 'dsh-web-search')));

    const market = await json('/api/plugins/market');
    const entry = (market.payload?.entries ?? []).find(
      (item) => item.id === 'dsh-web-search',
    );
    check('市场回到未安装', entry?.installed === false);

    const plugins = await json('/api/plugins');
    check(
      '注册表不再包含该插件',
      !(plugins.payload?.plugins ?? []).some((item) => item.id === 'dsh-web-search'),
    );

    const again = await post('/api/plugins/market/uninstall', { id: 'dsh-web-search' });
    check('重复卸载返回 409', again.status === 409, String(again.status));

    const registry = (market.payload?.registries ?? []).find(
      (item) => item.url === REGISTRY_URL,
    );
    const removedRegistry = await json(`/api/plugins/market/registries/${registry.id}`, {
      method: 'DELETE',
    });
    testRegistries.delete(registry.id);
    check('删除注册源成功', removedRegistry.payload?.ok === true);

    const after = await json('/api/plugins/market');
    check(
      '注册源已从列表移除',
      !(after.payload?.registries ?? []).some((item) => item.url === REGISTRY_URL),
    );
    check(
      '远程条目已从市场消失',
      !(after.payload?.entries ?? []).some((item) => item.id === 'acme-json-tools'),
    );
    check(
      '已安装的远程插件不受影响',
      (after.payload?.entries ?? []).some(
        (item) => item.id === 'acme-nested' && item.installed === true,
      ),
    );
  }
} finally {
  await cleanup();
  registryServer.close();
}

console.log(`\n== 结果：${passed} 通过 / ${failed} 失败 ==`);
if (failed > 0) process.exitCode = 1;
