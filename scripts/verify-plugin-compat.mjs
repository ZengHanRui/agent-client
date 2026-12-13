/**
 * DSH 插件全代际兼容 + 生效验证。
 * 前置：后端 :3001 已运行。会往 plugins/ 写临时清单，结束后全部删除并热重载。
 * 用法：npm run verify:plugin-compat
 */
import { createServer } from 'node:http';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const BASE = process.env.API_BASE ?? 'http://127.0.0.1:3001';
const ROOT = process.cwd();
const PLUGINS = join(ROOT, 'plugins');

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
const put = (path, body = {}) =>
  json(path, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

/** 每个 fixture 是 plugins/<FIXTURES>/<name>/plugin.json，registry 只扫一层目录。 */
function writeFixture(name, manifest) {
  const dir = join(PLUGINS, FIXTURES, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'plugin.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
}

const TOOL = (name) => ({
  name,
  description: `tool ${name}`,
  parameters: { type: 'object', properties: { text: { type: 'string' } } },
});

// 注意：registry 只扫描 plugins/ 下一级目录，所以所有 fixture 得是独立一级目录
const PREFIX = 'verify-compat-';
const FIXTURE_DIRS = [
  'verify-compat-legacy',
  'verify-compat-v1',
  'verify-compat-v2',
  'verify-compat-v3-explicit',
  'verify-compat-v3-caps',
  'verify-compat-npm',
  'verify-compat-tools',
  'verify-compat-union',
];

const FIXTURES_DEF = {
  'verify-compat-legacy': {
    id: 'verify-compat-legacy',
    version: '0.0.4',
    tools: [TOOL('legacy_echo')],
  },
  'verify-compat-v1': {
    id: 'verify-compat-v1',
    displayName: 'v1 布局',
    plugin_version: '1.3.2',
    api_version: '1',
    dshVersion: '0.1.9',
    compatibleReleases: ['0.1.0-rc.5 - 0.1.0-rc.6'],
    tools: [TOOL('v1_lookup')],
    hooks: ['session/start'],
  },
  'verify-compat-v2': {
    id: 'verify-compat-v2',
    version: '2.1.0',
    apiVersion: '2',
    peerDependencies: { '@deepseek-ai/dsh': '>=0.2.1-rc.1 <0.3.0' },
    testedReleases: ['0.2.1-rc.2', '0.2.2-rc.1'],
    tools: [TOOL('v2_search')],
  },
  'verify-compat-v3-explicit': {
    id: 'verify-compat-v3-explicit',
    name: '显式 v3',
    version: '3.0.0',
    apiVersion: 'v3',
    tools: [TOOL('v3_ping')],
  },
  'verify-compat-v3-caps': {
    id: 'verify-compat-v3-caps',
    version: '3.0.0',
    apiVersion: '3',
    engines: { dsh: '>=0.2.2 <0.4.0' },
    capabilities: {
      extensionPoints: ['context/inspect'],
      tools: [{ name: 'v3_stats', inputSchema: { type: 'object', properties: {} } }],
    },
    tools: [],
  },
  // 真实 npm 布局：package.json 里的 dsh{} / bin / compatibility.dshReleases
  'verify-compat-npm': {
    id: 'verify-compat-npm',
    name: 'dsh-free-search-like',
    version: '0.9.50',
    description: '真实 DSH npm 包布局',
    dsh: {
      engines: { dsh: '>=0.2.1-rc.2 <0.4.0-0' },
      compatibility: {
        dshReleases: {
          '0.2.1-rc.2': 'compatible',
          '0.2.2-rc.1': 'compatible',
          '0.2.2-rc.2': 'compatible',
        },
      },
      bundle: { patch: 'cordis.patch.yml' },
      client: { inject: ['@deepseek-ai/dsh-client-ui-commands'], platform: 'web' },
    },
    bin: { 'dsh-free-search-mcp': 'bin/mcp.js' },
    tools: [TOOL('web_search')],
  },
  // 工具对象形式 + endpoint / bridge 别名 + input_schema
  'verify-compat-tools': {
    id: 'verify-compat-tools',
    version: '1.0.0',
    apiVersion: 'v3',
    tools: {
      mapped_tool: {
        description: '对象形式声明的工具',
        input_schema: { type: 'object', properties: { q: { type: 'string' } } },
      },
      relative_tool: {
        description: '相对端点',
        parameters: { type: 'object' },
        endpoint: '/tools/relative',
      },
      bridged_tool: {
        description: 'bridge 字段',
        parameters: { type: 'object' },
        bridge: { endpoint: 'http://127.0.0.1:1/unused' },
      },
    },
  },
  'verify-compat-union': {
    id: 'verify-compat-union',
    version: '1.0.0',
    apiVersion: 'v3',
    engines: { dsh: '>=0.1.0 <0.2.0 || >=0.2.2 <0.5.0' },
    tools: [TOOL('union_tool')],
  },
};

console.log('== DSH 插件全代际兼容 / 生效 ==\n');

const originalRuntime = await json('/api/plugins/runtime');
let bridgeServer = null;

try {
  // 矩阵断言针对严格模式；脚本结束时恢复调用方原来的配置
  await put('/api/plugins/runtime', { permissiveCompat: false, bridgeBaseUrl: '' });
  // 清理上次残留
  for (const name of FIXTURE_DIRS) {
    const dir = join(PLUGINS, name);
    if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
  }
  for (const [name, manifest] of Object.entries(FIXTURES_DEF)) {
    const dir = join(PLUGINS, name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'plugin.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  }

  await post('/api/plugins/reload');
  const list = (await json('/api/plugins')).payload?.plugins ?? [];
  const byId = (id) => list.find((p) => p.id === id);

  console.log('[1] 全代际归一化');
  check('legacy 识别为 legacy', byId('verify-compat-legacy')?.apiVersion === 'legacy',
    String(byId('verify-compat-legacy')?.apiVersion));
  check('legacy 工具照常登记', byId('verify-compat-legacy')?.tools.length === 1);
  check('v1 识别为 v1', byId('verify-compat-v1')?.apiVersion === 'v1',
    String(byId('verify-compat-v1')?.apiVersion));
  check('v1 范围冲突判 incompatible', byId('verify-compat-v1')?.status === 'incompatible',
    String(byId('verify-compat-v1')?.status));
  check('v2 识别为 v2', byId('verify-compat-v2')?.apiVersion === 'v2',
    String(byId('verify-compat-v2')?.apiVersion));
  check('v2 命中范围判 compatible', byId('verify-compat-v2')?.status === 'compatible',
    String(byId('verify-compat-v2')?.status));
  check('显式 apiVersion:v3 不再被误判 v2',
    byId('verify-compat-v3-explicit')?.apiVersion === 'v3',
    String(byId('verify-compat-v3-explicit')?.apiVersion));
  check('显式 v3 无范围时登记为 unverified（而非解析失败）',
    byId('verify-compat-v3-explicit')?.status === 'unverified',
    String(byId('verify-compat-v3-explicit')?.status));
  check('v3 capabilities.tools 提升为顶层工具',
    byId('verify-compat-v3-caps')?.tools.length === 1,
    String(byId('verify-compat-v3-caps')?.tools.length));
  check('v3 engines 命中判 compatible',
    byId('verify-compat-v3-caps')?.status === 'compatible',
    String(byId('verify-compat-v3-caps')?.status));

  console.log('[2] 真实 npm / dsh{} 布局');
  const npm = byId('verify-compat-npm');
  check('dsh{} 布局识别为 v3', npm?.apiVersion === 'v3', String(npm?.apiVersion));
  check('dsh.engines.dsh 命中判 compatible', npm?.status === 'compatible', String(npm?.status));
  check('dsh.compatibility.dshReleases 被收集',
    (npm?.declaredHostRanges ?? []).some((r) => r.includes('0.2.1-rc.2') || r.startsWith('>=')),
    JSON.stringify(npm?.declaredHostRanges));
  check('识别出 stdio MCP 入口',
    (npm?.integrations ?? []).some((i) => i.startsWith('mcp:stdio:')),
    JSON.stringify(npm?.integrations));
  check('识别出 cordis patch',
    (npm?.integrations ?? []).some((i) => i.includes('cordis.patch.yml')),
    JSON.stringify(npm?.integrations));
  check('识别出 client inject',
    (npm?.integrations ?? []).some((i) => i.startsWith('client:inject:')),
    JSON.stringify(npm?.integrations));

  console.log('[3] 工具声明变体');
  const tools = byId('verify-compat-tools');
  check('对象形式 tools 被解析', (tools?.tools ?? []).length === 3,
    String(tools?.tools?.length));
  check('input_schema 归一为 parameters',
    Object.keys(tools?.tools?.find((t) => t.name === 'mapped_tool')?.parameters ?? {}).length > 0);
  check('相对 endpoint 保留',
    tools?.tools?.find((t) => t.name === 'relative_tool')?.endpoint === '/tools/relative');
  check('bridge.endpoint 别名被识别',
    typeof tools?.tools?.find((t) => t.name === 'bridged_tool')?.endpoint === 'string');
  check('|| 并集范围命中',
    byId('verify-compat-union')?.status === 'compatible',
    String(byId('verify-compat-union')?.status));

  console.log('[4] 宽松兼容模式');
  {
    const putResult = await put('/api/plugins/runtime', { permissiveCompat: true });
    check('写入宽松模式返回 200', putResult.status === 200, JSON.stringify(putResult.payload));
    const after = (await json('/api/plugins')).payload?.plugins ?? [];
    const v1 = after.find((p) => p.id === 'verify-compat-v1');
    check('范围冲突插件改为 unverified 放行', v1?.status === 'unverified', String(v1?.status));
    check('宽松模式下工具仍登记', v1?.tools.length === 1);
    check('apiVersion:"v3" 不再混入 hostRanges',
      !(after.find((p) => p.id === 'verify-compat-v3-explicit')?.declaredHostRanges ?? [])
        .some((r) => /^v?3$/.test(r)),
      JSON.stringify(after.find((p) => p.id === 'verify-compat-v3-explicit')?.declaredHostRanges));
    await put('/api/plugins/runtime', { permissiveCompat: false });
    const restored = (await json('/api/plugins')).payload?.plugins ?? [];
    check('关闭宽松模式恢复 incompatible',
      restored.find((p) => p.id === 'verify-compat-v1')?.status === 'incompatible');
  }

  console.log('[5] 桥接端到端生效');
  {
    const received = [];
    bridgeServer = createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        received.push({ url: req.url, body });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, via: 'plugin-bridge', url: req.url }));
      });
    });
    await new Promise((resolve) => bridgeServer.listen(0, '127.0.0.1', resolve));
    const port = bridgeServer.address().port;
    const configured = await put('/api/plugins/runtime', {
      bridgeBaseUrl: `http://127.0.0.1:${port}`,
    });
    check('配置桥接基址返回 200', configured.status === 200, JSON.stringify(configured.payload));

    const invoked = await post('/api/plugins/invoke', {
      id: 'verify-compat-v3-caps',
      toolName: 'v3_stats',
      arguments: { detail: true },
    });
    check('工具调用返回 200', invoked.status === 200, JSON.stringify(invoked.payload));
    check('bridged=true（不再返回占位）', invoked.payload?.bridged === true,
      JSON.stringify(invoked.payload));
    check('拿到桥接服务真实响应', invoked.payload?.result?.via === 'plugin-bridge',
      JSON.stringify(invoked.payload?.result));
    check('请求路径含 pluginId/toolName',
      (received[0]?.url ?? '').includes('verify-compat-v3-caps') &&
        (received[0]?.url ?? '').includes('v3_stats'),
      String(received[0]?.url));
    check('请求体含参数', String(received[0]?.body ?? '').includes('"detail":true'),
      String(received[0]?.body));

    const relative = await post('/api/plugins/invoke', {
      id: 'verify-compat-tools',
      toolName: 'relative_tool',
      arguments: {},
    });
    check('相对 endpoint 与基址拼接',
      relative.payload?.result?.url === '/tools/relative',
      JSON.stringify(relative.payload?.result));
  }

  console.log('[6] 配置校验');
  {
    const badUrl = await put('/api/plugins/runtime', { bridgeBaseUrl: 'ftp://x' });
    check('非 http(s) 桥接地址返回 400', badUrl.status === 400, String(badUrl.status));
    const badType = await put('/api/plugins/runtime', { permissiveCompat: 'yes' });
    check('错误类型返回 400', badType.status === 400, String(badType.status));
  }

  console.log('[7] 插件声明 → stdio MCP 真正生效');
  {
    // 固定 fixture：最小 JSON-RPC 2.0 stdio MCP server
    const serverPath = join(ROOT, 'scripts', 'fixtures', 'verify-mcp-server.mjs');

    const configured = await put('/api/mcp', {
      id: 'verify-plugin-mcp',
      name: '验证用 MCP',
      transport: 'stdio',
      command: process.execPath,
      args: [serverPath],
      enabled: true,
    });
    check('创建 stdio MCP 配置', configured.status === 200, JSON.stringify(configured.payload));
    const connected = await post('/api/mcp/verify-plugin-mcp/connect');
    check('MCP 连接成功', connected.payload?.status === 'connected',
      JSON.stringify(connected.payload));
    check('tools/list 工具被注册',
      (connected.payload?.toolNames ?? []).some((n) => n.includes('verify_echo')),
      JSON.stringify(connected.payload?.toolNames));
    const called = await post('/api/mcp/verify-plugin-mcp/call', {
      toolName: 'verify_echo',
      arguments: { text: 'hello' },
    });
    check('MCP 工具拿到真实结果',
      JSON.stringify(called.payload ?? {}).includes('MCP_OK:hello'),
      JSON.stringify(called.payload));
    const registered = (await json('/api/tools')).payload?.tools ?? [];
    check('MCP 工具进入 Agent 工具表',
      registered.some((name) => name.includes('verify_echo')),
      JSON.stringify(registered.filter((n) => n.includes('verify_echo'))));
  }

  console.log('[8] 从插件声明生成 MCP 配置');
  {
    const plan = await post('/api/plugins/verify-compat-npm/mcp', { connect: false });
    check('生成配置返回 200', plan.status === 200, JSON.stringify(plan.payload));
    check('未自动启动进程', plan.payload?.connected === false);
    check('配置为 stdio', plan.payload?.transport === 'stdio');
    check('给出运行方式说明', typeof plan.payload?.note === 'string' && plan.payload.note.length > 0);
    const noMcp = await post('/api/plugins/verify-compat-legacy/mcp', { connect: false });
    check('无 MCP 入口的插件返回 400', noMcp.status === 400, String(noMcp.status));
  }
} finally {
  await put('/api/plugins/runtime', {
    bridgeBaseUrl: originalRuntime.payload?.bridgeBaseUrl ?? '',
    permissiveCompat: originalRuntime.payload?.permissiveCompat ?? false,
  }).catch(() => undefined);
  await post('/api/mcp/verify-plugin-mcp/disconnect').catch(() => undefined);
  await json('/api/mcp/verify-plugin-mcp', { method: 'DELETE' }).catch(() => undefined);
  await json('/api/mcp/mcp-plugin-verify-compat-npm', { method: 'DELETE' }).catch(() => undefined);
  if (bridgeServer) await new Promise((resolve) => bridgeServer.close(resolve));
  for (const name of FIXTURE_DIRS) {
    const dir = join(PLUGINS, name);
    if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
  }
  await post('/api/plugins/reload').catch(() => undefined);
  console.log('\n[7] 清理完成');
}

console.log(`\n== 结果：${passed} 通过 / ${failed} 失败 ==`);
if (failed > 0) process.exitCode = 1;
