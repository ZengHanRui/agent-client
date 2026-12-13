import type {
  McpCatalogCategory,
  McpCatalogEntry,
  McpServerDto,
  McpTransport,
} from '@agent/shared';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { env } from '../config/env.js';
import { connectMcpServer, listMcpServers, upsertMcpServer } from './mcp.js';

/**
 * 内置 MCP 连接器目录。
 *
 * 设计取舍：目录只做「模板 + 一键添加」，不在启动时自动 spawn。
 * 原因：npx 首次运行要下载包、r2mcp 依赖本机 radare2，自动拉起会拖慢启动并制造
 * 一堆无法工作的红叉；用户点「添加」后才写入配置，再显式点「连接」。
 */
interface CatalogTemplate {
  id: string;
  /** 落库后的 server id；默认 mcp-catalog-<id>，内置工具可用短名让工具前缀更干净 */
  serverId?: string;
  name: string;
  category: McpCatalogCategory;
  description: string;
  transport: McpTransport;
  command?: string;
  args?: string[];
  url?: string;
  requires?: string;
  docs?: string;
}

const TEMPLATES: CatalogTemplate[] = [
  {
    id: 'rea',
    serverId: 'rea',
    name: 'REA 逆向工程（中文版）',
    category: 'reverse',
    description:
      '内置 REA 中文版：207 个 MCP 工具，覆盖 EXE/DLL/SO/APK/IPA/ASAR/固件与网页运行时；配套内置 rea 技能提供目标路由、证据纪律与命令索引。',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', 'rea-agents@6.5.0', 'mcp'],
    requires:
      'Node 22.19+ / 24.11+；首次连接下载运行时（解包约 25MB）；原生反编译需 Ghidra/Hopper/IDA，APK 需 JADX + JDK 17；连接后会注入 207 个工具，用完建议断开',
    docs: 'https://github.com/greatworks/REA-zh',
  },
  {
    id: 'radare2',
    name: 'radare2 逆向',
    category: 'reverse',
    description:
      '反汇编、函数与字符串列表、交叉引用、二进制信息；把 radare2 的分析能力交给 Agent。',
    transport: 'stdio',
    command: 'r2mcp',
    args: [],
    requires: '需先安装 radare2，并执行 r2pm -ci r2mcp 安装 MCP 适配器',
    docs: 'https://github.com/radareorg/radare2-mcp',
  },
  {
    id: 'filesystem',
    name: '文件系统（受限）',
    category: 'dev',
    description:
      '官方 filesystem server：在指定目录内读写、列目录、搜索。默认限定到工作区根目录。',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-filesystem', '{workspace}'],
    requires: '需要 Node 18+，首次运行会下载 npm 包',
    docs: 'https://github.com/modelcontextprotocol/servers/tree/main/src/filesystem',
  },
  {
    id: 'git',
    name: 'Git 仓库',
    category: 'dev',
    description:
      '查看提交历史、分支状态、文件 diff；默认指向工作区仓库。',
    transport: 'stdio',
    command: 'npx',
    args: [
      '-y',
      '@modelcontextprotocol/server-git',
      '--repository',
      '{workspace}',
    ],
    requires: '需要 Node 18+，且工作区本身是 git 仓库',
    docs: 'https://github.com/modelcontextprotocol/servers/tree/main/src/git',
  },
  {
    id: 'sqlite',
    name: 'SQLite 数据库',
    category: 'data',
    description:
      '列出表结构、执行只读查询。默认指向工作区下的 mcp.sqlite（需先创建）。',
    transport: 'stdio',
    command: 'npx',
    args: [
      '-y',
      '@modelcontextprotocol/server-sqlite',
      '--db-path',
      '{workspace}/mcp.sqlite',
    ],
    requires: '需要 Node 18+；目标 .sqlite 文件需已存在',
    docs: 'https://github.com/modelcontextprotocol/servers/tree/main/src/sqlite',
  },
  {
    id: 'playwright',
    name: 'Playwright 浏览器',
    category: 'automation',
    description:
      '驱动真实浏览器：打开页面、点击、填表、截图，用于前端调试与端到端验证。',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@playwright/mcp@latest'],
    requires: '首次使用需执行 npx playwright install chromium',
    docs: 'https://github.com/microsoft/playwright-mcp',
  },
  {
    id: 'memory',
    name: '记忆图谱',
    category: 'data',
    description:
      '以实体-关系图持久化跨会话知识，适合长期项目的上下文积累。',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-memory'],
    requires: '需要 Node 18+',
    docs: 'https://github.com/modelcontextprotocol/servers/tree/main/src/memory',
  },
  {
    id: 'sequential-thinking',
    name: '结构化推理',
    category: 'dev',
    description:
      '把复杂问题拆成可回溯的思考步骤，减少长链推理跑偏。',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-sequential-thinking'],
    requires: '需要 Node 18+',
    docs:
      'https://github.com/modelcontextprotocol/servers/tree/main/src/sequentialthinking',
  },
];

function serverIdFor(template: CatalogTemplate): string {
  return template.serverId ?? `mcp-catalog-${template.id}`;
}

function resolveArgs(args: string[] = []): string[] {
  return args.map((arg) =>
    arg
      .replaceAll('{workspace}', env.workspaceRoot)
      .replaceAll('{dataDir}', env.dataDir),
  );
}

/**
 * REA 若已本地安装，优先用「绝对 node + 本地脚本」而非 npx。
 * 原因：npx 依赖 PATH / npm 缓存 / 网络，任一缺失都会让子进程秒退（表现为
 * 「MCP 连接已关闭」）；直接跑本地脚本则完全确定性。
 */
function localReaEntry(): { command: string; args: string[] } | null {
  // 优先仓库内置的自包含全量包（vendor/rea），其次退回普通 node_modules 安装。
  const candidates = [
    join(env.repoRoot, 'vendor', 'rea', 'node_modules', 'rea-agents', 'scripts', 'rea.mjs'),
    join(env.repoRoot, 'node_modules', 'rea-agents', 'scripts', 'rea.mjs'),
  ];
  const script = candidates.find((p) => existsSync(p));
  if (!script) return null;
  return { command: process.execPath, args: [script, 'mcp'] };
}

export function listMcpCatalog(): McpCatalogEntry[] {
  const servers = listMcpServers();
  return TEMPLATES.map((template) => {
    const installedId = serverIdFor(template);
    const existing = servers.find((server) => server.id === installedId);
    return {
      id: template.id,
      name: template.name,
      category: template.category,
      description: template.description,
      transport: template.transport,
      command: template.command ?? null,
      args: resolveArgs(template.args),
      url: template.url ?? null,
      requires: template.requires ?? null,
      docs: template.docs ?? null,
      installed: Boolean(existing),
      installedId: existing?.id ?? null,
    };
  });
}

/** 幂等安装：重复点击返回同一条配置，不会产生重复 server。 */
export async function installMcpFromCatalog(catalogId: string): Promise<McpServerDto> {
  const template = TEMPLATES.find((item) => item.id === catalogId);
  if (!template) throw new Error(`未知的内置连接器: ${catalogId}`);

  const id = serverIdFor(template);
  const existing = listMcpServers().find((server) => server.id === id);
  if (existing) return existing;

  const local = catalogId === 'rea' ? localReaEntry() : null;
  upsertMcpServer({
    id,
    name: template.name,
    transport: template.transport,
    command: local?.command ?? template.command,
    args: local ? local.args : resolveArgs(template.args),
    url: template.url,
    headers: {},
    // 安装即启用：落配置后立刻尝试连接，无需再手动点「连接」
    enabled: true,
  });

  // 自动启用：连接失败只体现为 dto.status='error'，不抛出、不阻断安装
  return connectMcpServer(id);
}
