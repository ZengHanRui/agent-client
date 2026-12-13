import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { randomUUID } from 'node:crypto';
import type {
  InstallPluginResponse,
  PluginApiVersion,
  PluginMarketCategory,
  PluginMarketEntry,
  PluginMarketResponse,
  PluginRegistryStatus,
} from '@agent/shared';
import { env } from '../config/env.js';
import { AWESOME_REGISTRY, awesomeFeedItems } from './awesomeFeed.js';
import { enrichManifest } from './upstreamManifest.js';
import { getPlugin, listPlugins, pluginsDir, reloadPlugins } from './registry.js';

/**
 * DSH（DeepSeek Harness）插件市场。
 *
 * 市场只做两件事：给出**声明清单**、把清单**落盘**到 plugins/<id>/plugin.json。
 * 安装不等于执行——host 仍然只解析 JSON，第三方代码永远不会在本进程里跑。
 * 插件要真正干活，需要在清单里声明 tools[].endpoint（HTTP 桥接）。
 *
 * 不自动安装、不自动联网：远程注册源只在打开市场时拉取，失败只降级为该源不可用。
 */

export class MarketError extends Error {
  readonly code: 'INVALID_REQUEST' | 'NOT_FOUND' | 'IN_USE';
  readonly httpStatus: number;

  constructor(
    message: string,
    options: { code?: 'INVALID_REQUEST' | 'NOT_FOUND' | 'IN_USE'; httpStatus?: number } = {},
  ) {
    super(message);
    this.name = 'MarketError';
    this.code = options.code ?? 'INVALID_REQUEST';
    this.httpStatus = options.httpStatus ?? 400;
  }
}

interface CatalogTool {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  endpoint?: string;
}

interface CatalogPlugin {
  id: string;
  name: string;
  version: string;
  apiVersion: PluginApiVersion;
  category: PluginMarketCategory;
  description: string;
  author: string;
  homepage?: string;
  tags: string[];
  hostRanges: string[];
  /** 仅 DSH 宿主可用的条目：给出不可安装的原因，只做生态索引 */
  hostOnly?: string;
  requires?: string;
  tools: CatalogTool[];
}

const obj = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

const str = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;

/** 内置精选目录：开箱可见，离线可用。安装只写声明，不拉任何二进制。 */
const CATALOG: CatalogPlugin[] = [
  {
    id: 'dsh-web-search',
    name: '联网检索',
    version: '1.4.0',
    apiVersion: 'v3',
    category: 'search',
    description:
      '把网页搜索与新闻检索交给 Agent，返回标题、摘要与来源链接，适合查文档、查版本、查报错。',
    author: 'dsh-community',
    homepage: 'https://github.com/deepseek-ai/dsh-plugins',
    tags: ['search', 'web', 'news'],
    hostRanges: ['>=0.2.0 <0.4.0'],
    requires: '需要一个可用的搜索后端；在 plugin.json 里给 tools[].endpoint 填桥接地址后才会真正联网',
    tools: [
      {
        name: 'web_search',
        description: '搜索网页并返回标题、摘要与链接',
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string', description: '检索词' },
            limit: { type: 'number', description: '返回条数，默认 5' },
          },
          required: ['query'],
        },
      },
      {
        name: 'news_search',
        description: '按时间范围检索新闻',
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string' },
            freshness: {
              type: 'string',
              enum: ['day', 'week', 'month'],
              description: '时间范围',
            },
          },
          required: ['query'],
        },
      },
    ],
  },
  {
    id: 'dsh-web-fetch',
    name: '网页抓取',
    version: '1.2.1',
    apiVersion: 'v3',
    category: 'search',
    description:
      '抓取页面正文并转成 Markdown，或只抽取页面里的链接；比检索更适合读单篇文档。',
    author: 'dsh-community',
    tags: ['fetch', 'markdown', 'crawler'],
    hostRanges: ['>=0.2.0 <0.4.0'],
    requires: '需要桥接端点做正文抽取（去广告、正文识别）',
    tools: [
      {
        name: 'fetch_page',
        description: '抓取页面并返回 Markdown 正文',
        parameters: {
          type: 'object',
          properties: {
            url: { type: 'string', description: '完整 URL' },
            format: { type: 'string', enum: ['markdown', 'text'], description: '输出格式' },
          },
          required: ['url'],
        },
      },
      {
        name: 'extract_links',
        description: '抽取页面内的链接',
        parameters: {
          type: 'object',
          properties: {
            url: { type: 'string' },
            sameOrigin: { type: 'boolean', description: '只保留同源链接' },
          },
          required: ['url'],
        },
      },
    ],
  },
  {
    id: 'dsh-browser',
    name: '浏览器自动化',
    version: '2.0.3',
    apiVersion: 'v3',
    category: 'automation',
    description:
      '打开页面、点击、填表、截图，用于前端联调与端到端验证；也能处理需要登录态的后台。',
    author: 'dsh-community',
    tags: ['browser', 'e2e', 'screenshot'],
    hostRanges: ['>=0.2.0 <0.4.0'],
    requires: '需要桥接端点驱动 Chromium（本机需装浏览器内核）',
    tools: [
      {
        name: 'browser_open',
        description: '打开页面并等待加载完成',
        parameters: {
          type: 'object',
          properties: {
            url: { type: 'string' },
            waitUntil: { type: 'string', enum: ['load', 'domcontentloaded', 'networkidle'] },
          },
          required: ['url'],
        },
      },
      {
        name: 'browser_click',
        description: '按选择器点击元素',
        parameters: {
          type: 'object',
          properties: {
            selector: { type: 'string' },
            timeoutMs: { type: 'number' },
          },
          required: ['selector'],
        },
      },
      {
        name: 'browser_screenshot',
        description: '截图并保存到工作区',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: '相对工作区的输出路径' },
            fullPage: { type: 'boolean' },
          },
          required: ['path'],
        },
      },
    ],
  },
  {
    id: 'dsh-code-index',
    name: '代码索引',
    version: '1.8.0',
    apiVersion: 'v3',
    category: 'dev',
    description:
      '为仓库建符号索引，支持按名查找定义、查调用链；大仓库里比全文 grep 更省上下文。',
    author: 'dsh-community',
    tags: ['code', 'index', 'symbol'],
    hostRanges: ['>=0.2.0 <0.4.0'],
    requires: '需要桥接端点做 AST 解析与索引持久化',
    tools: [
      {
        name: 'index_repo',
        description: '为指定目录建立或增量更新索引',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: '相对工作区的目录，默认 .' },
            include: { type: 'string', description: 'glob，例如 src/**/*.ts' },
          },
        },
      },
      {
        name: 'find_symbol',
        description: '按符号名查找定义位置',
        parameters: {
          type: 'object',
          properties: {
            name: { type: 'string' },
            kind: { type: 'string', enum: ['function', 'class', 'type', 'all'] },
          },
          required: ['name'],
        },
      },
      {
        name: 'call_graph',
        description: '查看某个符号的调用方/被调用方',
        parameters: {
          type: 'object',
          properties: {
            symbol: { type: 'string' },
            direction: { type: 'string', enum: ['callers', 'callees', 'both'] },
          },
          required: ['symbol'],
        },
      },
    ],
  },
  {
    id: 'dsh-git-review',
    name: 'Git 审查',
    version: '1.1.2',
    apiVersion: 'v3',
    category: 'dev',
    description:
      '按 diff 生成审查要点：风险改动、缺失的测试、可疑的空值与异常分支；支持逐行 blame。',
    author: 'dsh-community',
    tags: ['git', 'review', 'diff'],
    hostRanges: ['>=0.2.0 <0.4.0'],
    tools: [
      {
        name: 'git_diff',
        description: '取两个引用之间的 diff',
        parameters: {
          type: 'object',
          properties: {
            base: { type: 'string', description: '基线，例如 origin/main' },
            head: { type: 'string', description: '目标，默认 HEAD' },
            paths: { type: 'string', description: '限定路径，逗号分隔' },
          },
        },
      },
      {
        name: 'git_blame',
        description: '查看某行/某段的提交归属',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string' },
            line: { type: 'number' },
          },
          required: ['path'],
        },
      },
    ],
  },
  {
    id: 'dsh-sqlite-explorer',
    name: 'SQLite 浏览',
    version: '1.0.5',
    apiVersion: 'v3',
    category: 'data',
    description:
      '列出表结构、抽样数据、执行只读查询；直接对着本地 .db 排查数据结构问题。',
    author: 'dsh-community',
    tags: ['sqlite', 'database', 'sql'],
    hostRanges: ['>=0.2.0 <0.4.0'],
    requires: '需要桥接端点或 sqlite CLI；写操作默认被拒绝',
    tools: [
      {
        name: 'list_tables',
        description: '列出所有表与行数',
        parameters: {
          type: 'object',
          properties: { db: { type: 'string', description: '数据库文件路径' } },
          required: ['db'],
        },
      },
      {
        name: 'describe_table',
        description: '查看表结构与索引',
        parameters: {
          type: 'object',
          properties: { db: { type: 'string' }, table: { type: 'string' } },
          required: ['db', 'table'],
        },
      },
      {
        name: 'query',
        description: '执行只读 SQL（仅 SELECT / PRAGMA）',
        parameters: {
          type: 'object',
          properties: {
            db: { type: 'string' },
            sql: { type: 'string' },
            limit: { type: 'number' },
          },
          required: ['db', 'sql'],
        },
      },
    ],
  },
  {
    id: 'dsh-pdf-extract',
    name: 'PDF 提取',
    version: '1.3.0',
    apiVersion: 'v3',
    category: 'data',
    description:
      '按页提取 PDF 文本与表格，保留页码以便溯源；适合读合同、论文、扫描件。',
    author: 'dsh-community',
    tags: ['pdf', 'extract', 'table'],
    hostRanges: ['>=0.2.0 <0.4.0'],
    requires: '需要桥接端点（含 OCR 时更明显）',
    tools: [
      {
        name: 'pdf_text',
        description: '提取指定页范围的文本',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string' },
            pages: { type: 'string', description: '例如 1-5 或 3' },
          },
          required: ['path'],
        },
      },
      {
        name: 'pdf_tables',
        description: '提取表格并转成 Markdown',
        parameters: {
          type: 'object',
          properties: { path: { type: 'string' }, pages: { type: 'string' } },
          required: ['path'],
        },
      },
    ],
  },
  {
    id: 'dsh-r2-reverse',
    name: 'radare2 逆向',
    version: '0.9.4',
    apiVersion: 'v3',
    category: 'reverse',
    description:
      '二进制信息、函数列表、反汇编、字符串与交叉引用；把 r2 的分析能力接进对话，适合排查可疑样本与协议解析。',
    author: 'dsh-community',
    homepage: 'https://github.com/radareorg/radare2-mcp',
    tags: ['reverse', 'radare2', 'binary', 'disasm'],
    hostRanges: ['>=0.2.0 <0.4.0'],
    requires: '本机需安装 radare2 与 r2mcp，并把桥接端点指向它；仅分析你有权分析的样本',
    tools: [
      {
        name: 'binary_info',
        description: '读取架构、位数、入口点、导入表',
        parameters: {
          type: 'object',
          properties: { path: { type: 'string' } },
          required: ['path'],
        },
      },
      {
        name: 'list_functions',
        description: '列出识别到的函数',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string' },
            limit: { type: 'number' },
          },
          required: ['path'],
        },
      },
      {
        name: 'disassemble',
        description: '反汇编指定函数或地址',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string' },
            target: { type: 'string', description: '函数名或 0x 地址' },
          },
          required: ['path', 'target'],
        },
      },
      {
        name: 'list_strings',
        description: '提取字符串并过滤',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string' },
            minLength: { type: 'number' },
          },
          required: ['path'],
        },
      },
    ],
  },
  {
    id: 'dsh-kb-memory',
    name: '记忆图谱',
    version: '1.6.2',
    apiVersion: 'v3',
    category: 'knowledge',
    description:
      '以实体-关系图沉淀跨会话知识：记住项目约定、踩过的坑、接口约束，下次直接召回。',
    author: 'dsh-community',
    tags: ['memory', 'graph', 'knowledge'],
    hostRanges: ['>=0.2.0 <0.4.0'],
    tools: [
      {
        name: 'remember',
        description: '写入一条实体与事实',
        parameters: {
          type: 'object',
          properties: {
            entity: { type: 'string' },
            facts: { type: 'array', items: { type: 'string' } },
            relations: { type: 'array', items: { type: 'object' } },
          },
          required: ['entity'],
        },
      },
      {
        name: 'recall',
        description: '按关键词召回相关实体与关系',
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string' },
            depth: { type: 'number' },
          },
          required: ['query'],
        },
      },
    ],
  },
  {
    id: 'dsh-api-client',
    name: '接口调试',
    version: '1.5.1',
    apiVersion: 'v3',
    category: 'dev',
    description:
      '发起 HTTP 请求、导入 OpenAPI 生成可调用工具；联调第三方服务时不用手写 curl。',
    author: 'dsh-community',
    tags: ['http', 'openapi', 'api'],
    hostRanges: ['>=0.2.0 <0.4.0'],
    requires: '需要桥接端点；敏感 header 建议只在桥接侧注入，不要写进对话',
    tools: [
      {
        name: 'http_request',
        description: '发起一次 HTTP 请求',
        parameters: {
          type: 'object',
          properties: {
            method: { type: 'string', enum: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] },
            url: { type: 'string' },
            headers: { type: 'object' },
            body: { type: 'string' },
          },
          required: ['method', 'url'],
        },
      },
      {
        name: 'openapi_import',
        description: '导入 OpenAPI 文档并生成工具清单',
        parameters: {
          type: 'object',
          properties: {
            url: { type: 'string' },
            baseUrl: { type: 'string' },
          },
          required: ['url'],
        },
      },
    ],
  },
  {
    id: 'dsh-shell-sandbox',
    name: '沙箱执行',
    version: '0.8.0',
    apiVersion: 'v3',
    category: 'automation',
    description:
      '把命令丢进一次性容器执行，返回 stdout / stderr / 退出码；与本机 shell 隔离，用完即销毁。',
    author: 'dsh-community',
    tags: ['sandbox', 'docker', 'exec'],
    hostRanges: ['>=0.2.0 <0.4.0'],
    requires: '需要桥接端点且本机已装 Docker；未配置时不会执行任何命令',
    tools: [
      {
        name: 'sandbox_exec',
        description: '在一次性容器里执行命令',
        parameters: {
          type: 'object',
          properties: {
            command: { type: 'string' },
            image: { type: 'string', description: '默认 alpine:3.20' },
            timeoutMs: { type: 'number' },
          },
          required: ['command'],
        },
      },
      {
        name: 'sandbox_status',
        description: '查看沙箱后端可用性与镜像列表',
        parameters: { type: 'object', properties: {} },
      },
    ],
  },
  {
    id: 'dsh-theme-studio',
    name: '主题工坊',
    version: '1.0.0',
    apiVersion: 'v3',
    category: 'ui',
    description:
      '批量生成/切换界面主题变量（背景、正文、边框、强调色），把配色改动一次推到全部组件。',
    author: 'dsh-community',
    tags: ['theme', 'tokens', 'ui'],
    hostRanges: ['>=0.2.0 <0.4.0'],
    tools: [
      {
        name: 'list_themes',
        description: '列出可用主题',
        parameters: { type: 'object', properties: {} },
      },
      {
        name: 'apply_theme',
        description: '应用主题并写入 design tokens',
        parameters: {
          type: 'object',
          properties: {
            name: { type: 'string' },
            tokens: { type: 'object', description: '覆盖变量，例如 { accent: "#2fd3a8" }' },
          },
          required: ['name'],
        },
      },
    ],
  },
  // ── DSH 生态精选：仅作索引，不伪造「可安装」──
  {
    id: 'dsh-desktop',
    name: 'DSH Desktop（社区桌面端）',
    version: '0.0.0',
    apiVersion: 'unknown',
    category: 'ui',
    description: '社区最火的 DSH 桌面客户端，把插件生态做成独立桌面应用。',
    author: 'anywhere-labs',
    homepage: 'https://github.com/anywhere-labs/dsh-desktop',
    tags: ['dsh', 'desktop', 'host'],
    hostRanges: [],
    tools: [],
    hostOnly: '这是完整的 DSH 桌面宿主，不是插件；本客户端本身就是 Web/桌面形态，无法内嵌另一个宿主。',
  },
  {
    id: 'dsh-market',
    name: 'DSH Market（插件市场）',
    version: '0.0.0',
    apiVersion: 'unknown',
    category: 'ui',
    description: 'DSH 内的可视化插件市场：浏览、搜索、一键安装。',
    author: 'dsh-market',
    homepage: 'https://github.com/dsh-market/dsh-market',
    tags: ['dsh', 'market', 'ui'],
    hostRanges: [],
    tools: [],
    hostOnly: '依赖 DSH Web 宿主的 UI；本客户端已有插件市场（内置精选 + 社区源 + 远程注册源）。',
  },
  {
    id: 'dsh-tui',
    name: 'DSH TUI（终端界面）',
    version: '0.0.0',
    apiVersion: 'unknown',
    category: 'ui',
    description: '高性能终端界面（TUI），npm 一键安装。',
    author: 'ccch1mneyyy',
    homepage: 'https://github.com/ccch1mneyyy/dsh-TUI',
    tags: ['dsh', 'tui', 'host'],
    hostRanges: [],
    tools: [],
    hostOnly: '独立 TUI 宿主，不是可装载插件；本客户端不提供终端宿主环境。',
  },
  {
    id: 'dsh-context',
    name: 'DSH Context（上下文仪表盘）',
    version: '0.0.0',
    apiVersion: 'unknown',
    category: 'ui',
    description: '上下文洞察与管理，带上下文仪表盘。',
    author: 'bowenliang123',
    homepage: 'https://github.com/bowenliang123/dsh-context',
    tags: ['dsh', 'context', 'ui'],
    hostRanges: [],
    tools: [],
    hostOnly: '通过 DSH 客户端注入 UI 实现；本客户端已有原生上下文仪表盘（百分比 + 分段构成 + 窗口切换）。',
  },
  {
    id: 'dsh-modlens',
    name: 'modlens（视觉桥）',
    version: '0.0.0',
    apiVersion: 'unknown',
    category: 'ui',
    description: '让纯文本模型也能看图：OCR、版面区域与语义 JSON。',
    author: 'liustack',
    homepage: 'https://github.com/liustack/modlens',
    tags: ['dsh', 'vision', 'ui'],
    hostRanges: [],
    tools: [],
    hostOnly: 'DSH UI 部分不可用；其 CLI 能力已内置为 modlens Skill，可直接使用。',
  },
  {
    id: 'dsh-modsearch',
    name: 'modsearch（联网搜索）',
    version: '0.0.0',
    apiVersion: 'unknown',
    category: 'automation',
    description: '免费联网搜索插件，无需 API Key；支持网页抓取与 X 检索。',
    author: 'liustack',
    homepage: 'https://github.com/liustack/modsearch',
    tags: ['dsh', 'search', 'ui'],
    hostRanges: [],
    tools: [],
    hostOnly: 'DSH 原生 web_search 桥不可用；其 CLI 能力已内置为 modsearch Skill，可直接使用。',
  },
  {
    id: 'dsh-agent-teams',
    name: 'DSH Agent Teams（多 Agent 组队）',
    version: '0.0.0',
    apiVersion: 'unknown',
    category: 'automation',
    description: '多个 Agent 组队分工、并行协作。',
    author: 'NanmiCoder',
    homepage: 'https://github.com/NanmiCoder/dsh-agent-teams',
    tags: ['dsh', 'agents', 'orchestration'],
    hostRanges: [],
    tools: [],
    hostOnly: '宿主级编排插件；本客户端已有 agent__spawn 子代理与外部团队协作，不通过该插件实现。',
  },
  {
    id: 'dsh-im',
    name: 'DSH IM（机器人接入）',
    version: '0.0.0',
    apiVersion: 'unknown',
    category: 'automation',
    description: '把飞书、微信、钉钉、企业微信、QQ、Telegram 机器人接入 DSH。',
    author: 'xmanrui',
    homepage: 'https://github.com/xmanrui/dsh-im',
    tags: ['dsh', 'im', 'gateway'],
    hostRanges: [],
    tools: [],
    hostOnly: '需要各平台机器人凭据与常驻网关，不属于本机单用户客户端的插件层。',
  },
  {
    id: 'dsh-cost-meter',
    name: 'DSH Cost Meter（花费统计）',
    version: '0.0.0',
    apiVersion: 'unknown',
    category: 'ui',
    description: '按会话、按模型统计 DSH 的花费与 Token。',
    author: 'Han-1413141',
    homepage: 'https://github.com/Han-1413141/dsh-cost-meter',
    tags: ['dsh', 'cost', 'ui'],
    hostRanges: [],
    tools: [],
    hostOnly: 'DSH UI 仪表盘；本客户端已有底部状态条（tok/s、会话 Tokens、Diff），按模型计价需另接价格表。',
  },
];

/* ───────── 远程注册源 ───────── */

interface RegistryRecord {
  id: string;
  label: string;
  url: string;
}

const MARKET_TIMEOUT_MS = 8000;
const MARKET_MAX_BYTES = 512 * 1024;
const MARKET_CACHE_TTL_MS = 60_000;
const MAX_REMOTE_ENTRIES = 500;

interface CachedRegistry {
  at: number;
  entries: MarketItem[];
  error: string | null;
}

const cache = new Map<string, CachedRegistry>();

interface MarketItem {
  entry: Omit<PluginMarketEntry, 'installed' | 'installedVersion' | 'updatable' | 'installable' | 'blockedReason'>;
  /** 安装时原样落盘的清单；内置条目由 catalog 生成 */
  manifest: Record<string, unknown>;
}

function registryStatePath(): string {
  return join(env.dataDir, 'plugin-registries.json');
}

function readRegistries(): RegistryRecord[] {
  try {
    const parsed = JSON.parse(readFileSync(registryStatePath(), 'utf8')) as {
      registries?: unknown;
    };
    const list = Array.isArray(parsed.registries) ? parsed.registries : [];
    return list.flatMap((item) => {
      const raw = obj(item);
      const url = str(raw.url);
      if (!url) return [];
      return [
        {
          id: str(raw.id) ?? `reg-${randomUUID().slice(0, 8)}`,
          label: str(raw.label) ?? hostOf(url),
          url,
        },
      ];
    });
  } catch {
    return [];
  }
}

function writeRegistries(list: RegistryRecord[]): void {
  mkdirSync(env.dataDir, { recursive: true });
  writeFileSync(
    registryStatePath(),
    `${JSON.stringify({ registries: list }, null, 2)}\n`,
    'utf8',
  );
}

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url.slice(0, 40);
  }
}

function isHttpUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

/** 环境变量里的注册源（只读，不可在 UI 删除）。 */
function envRegistries(): RegistryRecord[] {
  return env.pluginRegistryUrls.map((url, index) => ({
    id: `env-${index + 1}`,
    label: hostOf(url),
    url,
  }));
}

/** 远程 JSON 兼容三种常见形态：{plugins:[...]} / [...] / {items:[...]}。 */
function extractArray(raw: unknown): unknown[] {
  if (Array.isArray(raw)) return raw;
  const record = obj(raw);
  for (const key of ['plugins', 'items', 'entries', 'packages']) {
    if (Array.isArray(record[key])) return record[key] as unknown[];
  }
  return [];
}

function collectRanges(raw: Record<string, unknown>): string[] {
  const out = new Set<string>();
  const push = (value: unknown): void => {
    if (typeof value === 'string' && value.trim()) out.add(value.trim());
    if (Array.isArray(value)) {
      for (const item of value) if (typeof item === 'string' && item.trim()) out.add(item.trim());
    }
  };
  push(raw.hostRanges);
  push(raw.dshVersion);
  // api_version 是协议代际，不是 host 版本范围，不要混进 hostRanges
  push(obj(raw.engines).dsh);
  push(obj(raw.engines)['@deepseek-ai/dsh']);
  push(obj(raw.peerDependencies)['@deepseek-ai/dsh']);
  push(obj(raw.compatibility).dsh);
  return [...out];
}

function inferApiVersion(raw: Record<string, unknown>): PluginApiVersion {
  const value = str(raw.apiVersion) ?? str(raw.api_version);
  if (value) {
    const normalized = value.toLowerCase().replace(/^v/, '');
    if (normalized === '1' || normalized === '0.1') return 'v1';
    if (normalized === '2' || normalized === '0.2') return 'v2';
    if (normalized === '3') return 'v3';
    if (normalized === 'legacy') return 'legacy';
  }
  if (raw.engines || raw.capabilities) return 'v3';
  if (raw.peerDependencies) return 'v2';
  if (raw.dshVersion) return 'v1';
  return raw.version ? 'legacy' : 'unknown';
}

const CATEGORIES: PluginMarketCategory[] = [
  'search',
  'reverse',
  'dev',
  'data',
  'automation',
  'knowledge',
  'ui',
];

function toCategory(value: unknown): PluginMarketCategory {
  const raw = str(value)?.toLowerCase();
  return CATEGORIES.find((item) => item === raw) ?? 'dev';
}

function remoteTools(raw: Record<string, unknown>): CatalogTool[] {
  const candidates: unknown[] = [];
  const collect = (value: unknown): void => {
    if (Array.isArray(value)) candidates.push(...value);
  };
  collect(raw.tools);
  collect(obj(raw.capabilities).tools);
  collect(obj(raw.contributes).tools);

  const tools: CatalogTool[] = [];
  const seen = new Set<string>();
  for (const item of candidates) {
    const tool = obj(item);
    const name = str(tool.name) ?? str(tool.id);
    if (!name || seen.has(name)) continue;
    seen.add(name);
    tools.push({
      name,
      description: str(tool.description) ?? str(tool.summary) ?? '',
      parameters: obj(tool.parameters ?? tool.inputSchema ?? tool.schema ?? {}),
      ...(str(tool.endpoint) ? { endpoint: str(tool.endpoint) as string } : {}),
    });
  }
  return tools;
}

/** 远程条目 → 统一形状。解析不了的单条直接丢弃，不影响同源其它条目。 */
function mapRemoteItem(
  rawInput: unknown,
  registry: { id: string; label: string; url: string },
): { entry: MarketItem['entry']; rawManifest: Record<string, unknown> | null } | null {
  const raw = obj(rawInput);
  const nested = obj(raw.manifest);
  const source = Object.keys(nested).length > 0 ? nested : raw;

  const id = str(source.id) ?? str(source.pluginId) ?? str(raw.id) ?? str(raw.package);
  if (!id) return null;
  const name = str(source.displayName) ?? str(source.title) ?? str(source.name) ?? id;
  const version = str(source.version) ?? str(raw.version) ?? '0.0.0';
  const tools = remoteTools(source);
  const hostRanges = collectRanges(source);

  return {
    entry: {
      id,
      name,
      version,
      apiVersion: inferApiVersion(source),
      category: toCategory(source.category ?? raw.category),
      description: str(source.description) ?? str(source.summary) ?? '',
      author: str(source.author) ?? str(source.publisher) ?? str(obj(source.author).name) ?? null,
      homepage: str(source.homepage) ?? str(source.repository) ?? null,
      tags: Array.isArray(source.keywords)
        ? (source.keywords as unknown[]).flatMap((tag) => (str(tag) ? [str(tag) as string] : []))
        : [],
      tools: tools.map((tool) => ({
        name: tool.name,
        description: tool.description,
        bridged: Boolean(tool.endpoint),
      })),
      hostRanges,
      requires: str(source.requires) ?? str(source.requirements) ?? null,
      verified: false,
      registry: registry.id,
      stars: null,
      downloads: null,
      icon: null,
    },
    rawManifest: Object.keys(nested).length > 0 ? nested : null,
  };
}

async function fetchRegistry(registry: RegistryRecord): Promise<CachedRegistry> {
  const cached = cache.get(registry.url);
  if (cached && Date.now() - cached.at < MARKET_CACHE_TTL_MS) return cached;

  const fail = (error: string): CachedRegistry => {
    const result: CachedRegistry = { at: Date.now(), entries: [], error };
    cache.set(registry.url, result);
    return result;
  };

  if (!isHttpUrl(registry.url)) return fail('只支持 http / https 注册源');

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('MARKET_TIMEOUT')), MARKET_TIMEOUT_MS);
  timer.unref?.();
  try {
    const response = await fetch(registry.url, {
      headers: { accept: 'application/json' },
      signal: controller.signal,
    });
    if (!response.ok) return fail(`注册源返回 HTTP ${response.status}`);
    const text = await response.text();
    if (text.length > MARKET_MAX_BYTES) {
      return fail(`注册源响应超过 ${Math.round(MARKET_MAX_BYTES / 1024)} KB，已拒绝解析`);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return fail('注册源返回的不是合法 JSON');
    }
    const items: MarketItem[] = [];
    for (const rawItem of extractArray(parsed).slice(0, MAX_REMOTE_ENTRIES)) {
      const mapped = mapRemoteItem(rawItem, registry);
      if (!mapped) continue;
      const { entry, rawManifest } = mapped;
      const manifest =
        rawManifest ??
        buildManifest(
          {
            id: entry.id,
            name: entry.name,
            version: entry.version,
            apiVersion: entry.apiVersion,
            description: entry.description,
            author: entry.author,
            homepage: entry.homepage,
            hostRanges: entry.hostRanges,
          },
          remoteTools(obj(rawItem)),
        );
      items.push({ entry, manifest });
    }
    const result: CachedRegistry = { at: Date.now(), entries: items, error: null };
    cache.set(registry.url, result);
    return result;
  } catch (error) {
    const message =
      error instanceof Error && error.name === 'AbortError'
        ? `注册源在 ${MARKET_TIMEOUT_MS / 1000}s 内未响应`
        : error instanceof Error
          ? error.message
          : String(error);
    return fail(message);
  } finally {
    clearTimeout(timer);
  }
}

/* ───────── 安装状态 ───────── */

interface InstallRecord {
  id: string;
  version: string;
  dir: string;
  registry: string;
  installedAt: string;
}

function installStatePath(): string {
  return join(env.dataDir, 'plugin-installs.json');
}

function readInstalls(): Record<string, InstallRecord> {
  try {
    const parsed = JSON.parse(readFileSync(installStatePath(), 'utf8')) as {
      installs?: unknown;
    };
    return obj(parsed.installs) as Record<string, InstallRecord>;
  } catch {
    return {};
  }
}

function writeInstalls(installs: Record<string, InstallRecord>): void {
  mkdirSync(env.dataDir, { recursive: true });
  writeFileSync(
    installStatePath(),
    `${JSON.stringify({ installs }, null, 2)}\n`,
    'utf8',
  );
}

/* ───────── 清单生成 ───────── */

interface ManifestSource {
  id: string;
  name: string;
  version: string;
  apiVersion: PluginApiVersion;
  description: string;
  author: string | null;
  homepage: string | null;
  hostRanges: string[];
  tags?: string[];
}

function buildManifest(source: ManifestSource, tools: CatalogTool[]): Record<string, unknown> {
  const manifest: Record<string, unknown> = {
    id: source.id,
    name: source.name,
    version: source.version,
    // 写归一化代际名；registry 的 inferApiVersion 只判存在性，不解析具体值
    apiVersion: source.apiVersion === 'unknown' ? 'v3' : source.apiVersion,
    description: source.description,
    tools: tools.map((tool) => ({
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
      ...(tool.endpoint ? { endpoint: tool.endpoint } : {}),
    })),
  };
  if (source.hostRanges.length > 0) {
    manifest.engines = { dsh: source.hostRanges.join(' ') };
  }
  if (source.author) manifest.author = source.author;
  if (source.homepage) manifest.homepage = source.homepage;
  if (source.tags && source.tags.length > 0) manifest.keywords = source.tags;
  return manifest;
}

function catalogItems(): MarketItem[] {
  return CATALOG.map((plugin) => ({
    entry: {
      id: plugin.id,
      name: plugin.name,
      version: plugin.version,
      apiVersion: plugin.apiVersion,
      category: plugin.category,
      description: plugin.description,
      author: plugin.author,
      homepage: plugin.homepage ?? null,
      tags: plugin.tags,
      tools: plugin.tools.map((tool) => ({
        name: tool.name,
        description: tool.description,
        bridged: Boolean(tool.endpoint),
      })),
      hostRanges: plugin.hostRanges,
      requires: plugin.requires ?? null,
      verified: true,
      registry: 'builtin',
      stars: null,
      downloads: null,
      icon: null,
    },
    manifest: buildManifest(
      {
        id: plugin.id,
        name: plugin.name,
        version: plugin.version,
        apiVersion: plugin.apiVersion,
        description: plugin.description,
        author: plugin.author,
        homepage: plugin.homepage ?? null,
        hostRanges: plugin.hostRanges,
        tags: plugin.tags,
      },
      plugin.tools,
    ),
  }));
}

function safeDirName(id: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(id);
}

/**
 * 可安装的 id。
 * 社区源存在 owner/repo#subpath、中文名等形态，目录名会安全化，因此不再按字符集拦截；
 * 真正要防的是路径穿越（`..`、前导 `.`、反斜杠、空白与控制字符）——`../escape` 依然拒绝。
 */
function installableId(id: string): boolean {
  if (safeDirName(id)) return true;
  if (id.includes('..') || id.startsWith('.') || id.includes('\\')) return false;
  if (/\s/.test(id)) return false;
  // 控制字符：逐个码点判断，避免 no-control-regex
  return ![...id].some((ch) => (ch.codePointAt(0) ?? 0) < 0x20);
}

/**
 * 市场 id → plugins/ 下的目录名。
 * 非法字符折叠成下划线；安全化后字母数字太少（如纯中文名）时追加 id 哈希避免冲突。
 */
function installDirName(id: string): string {
  if (safeDirName(id)) return id;
  let cleaned = id
    .replace(/[^A-Za-z0-9._-]+/g, '_')
    .replace(/^[._]+/, '')
    .replace(/^_+|_+$/g, '')
    .slice(0, 64);
  if ((cleaned.match(/[A-Za-z0-9]/g) ?? []).length < 2) {
    const hash = createHash('sha1').update(id).digest('hex').slice(0, 8);
    cleaned = `${cleaned.length > 0 ? `${cleaned}-` : ''}p-${hash}`;
  }
  return cleaned.length > 0 ? cleaned : 'plugin';
}

/* ───────── 对外接口 ───────── */

export async function listMarket(): Promise<PluginMarketResponse> {
  const installs = readInstalls();
  const installedIds = new Set(listPlugins().map((plugin) => plugin.id));

  const registries: PluginRegistryStatus[] = [
    {
      id: 'builtin',
      label: '内置精选',
      url: null,
      kind: 'builtin',
      ok: true,
      count: CATALOG.length,
      error: null,
      removable: false,
    },
  ];

  const items: MarketItem[] = catalogItems();

  // 预设社区源：走磁盘缓存 + 后台刷新，这里绝不同步等网络
  const awesome = awesomeFeedItems();
  registries.push({
    id: AWESOME_REGISTRY.id,
    label: AWESOME_REGISTRY.label,
    url: AWESOME_REGISTRY.url,
    kind: 'remote',
    ok: awesome.error === null,
    count: awesome.items.length,
    error: awesome.error,
    removable: false,
    syncing: awesome.syncing,
  });
  {
    const existing = new Set(items.map((item) => item.entry.id));
    for (const item of awesome.items) {
      if (existing.has(item.entry.id)) continue;
      items.push(item);
    }
  }

  const remoteList = [...envRegistries(), ...readRegistries()];

  for (const registry of remoteList) {
    const result = await fetchRegistry(registry);
    registries.push({
      id: registry.id,
      label: registry.label,
      url: registry.url,
      kind: 'remote',
      ok: result.error === null,
      count: result.entries.length,
      error: result.error,
      removable: !registry.id.startsWith('env-'),
    });
    // 同 id 时内置精选优先，避免远程源覆盖已验证条目
    const existing = new Set(items.map((item) => item.entry.id));
    for (const item of result.entries) {
      if (existing.has(item.entry.id)) continue;
      items.push(item);
    }
  }

  const dir = pluginsDir();
  const dirOwner = new Map<string, string>();
  const entries: PluginMarketEntry[] = items.map(({ entry }) => {
    const install = installs[entry.id];
    const installed = Boolean(install) || installedIds.has(entry.id);
    const installedVersion = install?.version ?? null;
    const dirName = installDirName(entry.id);
    const dirTaken = existsSync(join(dir, dirName));
    const conflictWith = dirOwner.get(dirName);
    if (!conflictWith) dirOwner.set(dirName, entry.id);
    const hostReason = CATALOG.find((item) => item.id === entry.id)?.hostOnly ?? null;
    const blockedReason = hostReason !== null
      ? hostReason
      : !installableId(entry.id)
        ? '插件 id 含路径穿越或非法字符（不允许 ..、前导点、反斜杠与空白），已阻止安装'
      : conflictWith
        ? `目录名 plugins/${dirName} 与 ${conflictWith} 冲突；请先移除其中一个`
        : dirTaken && !install && !installedIds.has(entry.id)
          ? `plugins/${dirName} 已存在且不是市场安装；请先手动移开或改名`
          : null;
    return {
      ...entry,
      installed,
      installedVersion,
      updatable: installed && installedVersion !== null && installedVersion !== entry.version,
      installable: blockedReason === null,
      blockedReason,
    };
  });

  // 注册源被移除后，已安装插件会从来源列表里消失；这里回填一条「来源已移除」的条目，
  // 否则用户既看不到它、也没法在界面里卸载。
  const known = new Set(entries.map((entry) => entry.id));
  const installedDtos = listPlugins();
  for (const [id, record] of Object.entries(installs)) {
    if (known.has(id)) continue;
    const dto = installedDtos.find((plugin) => plugin.id === id);
    entries.push({
      id,
      name: dto?.name ?? id,
      version: record.version,
      apiVersion: dto?.apiVersion ?? 'unknown',
      category: 'dev',
      description: dto?.description ?? '该插件由已移除的注册源安装，仍保留在本地。',
      author: null,
      homepage: null,
      tags: [],
      tools: (dto?.tools ?? []).map((tool) => ({
        name: tool.name,
        description: tool.description,
        bridged: Boolean(tool.endpoint),
      })),
      hostRanges: dto?.declaredHostRanges ?? [],
      requires: null,
      verified: false,
      registry: record.registry,
      stars: null,
      downloads: null,
      icon: null,
      installed: true,
      installedVersion: record.version,
      updatable: false,
      installable: false,
      blockedReason: '来源注册源已移除；可卸载，或重新添加该注册源后再更新',
    });
  }

  entries.sort((a, b) => {
    if (a.installed !== b.installed) return a.installed ? -1 : 1;
    if (a.verified !== b.verified) return a.verified ? -1 : 1;
    const starsDiff = (b.stars ?? -1) - (a.stars ?? -1);
    if (starsDiff !== 0) return starsDiff;
    return a.name.localeCompare(b.name, 'zh-Hans-CN');
  });

  return { entries, registries };
}

export async function installFromMarket(
  id: string,
  options: { force?: boolean } = {},
): Promise<InstallPluginResponse> {
  const market = await listMarket();
  const entry = market.entries.find((item) => item.id === id);
  if (!entry) throw new MarketError(`市场里没有插件 ${id}`, { code: 'NOT_FOUND', httpStatus: 404 });
  if (!entry.installable && entry.blockedReason) {
    throw new MarketError(entry.blockedReason, { code: 'IN_USE', httpStatus: 409 });
  }

  const source = (await collectItems()).find((item) => item.entry.id === id);
  if (!source) throw new MarketError(`无法获取 ${id} 的清单`, { code: 'NOT_FOUND', httpStatus: 404 });

  const installs = readInstalls();
  const previous = installs[id];
  const dirName = installDirName(id);
  const dir = join(pluginsDir(), dirName);
  const trackedDir = previous ? resolve(pluginsDir(), previous.dir) : null;
  const replacing =
    previous !== undefined && (previous.version !== entry.version || options.force === true);

  if (previous && !replacing) {
    // 幂等：同版本重复点击不重复写盘
    const record = getPlugin(id);
    return {
      ok: true,
      id,
      name: entry.name,
      version: entry.version,
      dir,
      replaced: false,
      loaded: 0,
      errors: 0,
      tools: record?.toolNames ?? [],
    };
  }

  if (trackedDir && existsSync(trackedDir)) {
    assertInsidePlugins(trackedDir);
    rmSync(trackedDir, { recursive: true, force: true });
  }
  mkdirSync(dir, { recursive: true });
  // 社区源条目：尽力读上游 package.json 的声明字段（dsh / engines / bin / tools），
  // 网络失败静默降级；不下载代码、不执行插件。
  const enriched = await enrichManifest(entry, source.manifest);
  writeFileSync(join(dir, 'plugin.json'), `${JSON.stringify(enriched.manifest, null, 2)}\n`, 'utf8');

  installs[id] = {
    id,
    version: entry.version,
    dir: dirName,
    registry: entry.registry,
    installedAt: new Date().toISOString(),
  };
  writeInstalls(installs);

  const reload = reloadPlugins();
  const record = getPlugin(id);
  return {
    ok: true,
    id,
    name: entry.name,
    version: entry.version,
    dir,
    replaced: replacing,
    loaded: reload.loaded,
    errors: reload.errors,
    tools: record?.toolNames ?? [],
  };
}

/**
 * 重新补全已安装的社区源插件声明。
 * 早期安装的条目落盘时只有 feed 元信息（tools 为空、没有 dsh{}），
 * 这里按安装记录逐个回源读 package.json 并覆写声明，最后热重载。
 * 网络失败只跳过该插件，不影响其它插件与本地文件。
 */
export async function enrichInstalledCommunityPlugins(): Promise<{
  scanned: number;
  enriched: number;
  skipped: string[];
}> {
  const installs = readInstalls();
  const market = await listMarket();
  const skipped: string[] = [];
  let scanned = 0;
  let enriched = 0;

  for (const [id, record] of Object.entries(installs)) {
    if (record.registry !== AWESOME_REGISTRY.id) continue;
    scanned += 1;
    const entry = market.entries.find((item) => item.id === id);
    const dir = resolve(pluginsDir(), record.dir);
    if (!entry || !dir.startsWith(`${resolve(pluginsDir())}${sep}`)) {
      skipped.push(id);
      continue;
    }
    const path = join(dir, 'plugin.json');
    let manifest: Record<string, unknown>;
    try {
      manifest = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
    } catch {
      skipped.push(id);
      continue;
    }
    const result = await enrichManifest(entry, manifest);
    if (!result.source) {
      skipped.push(id);
      continue;
    }
    writeFileSync(path, `${JSON.stringify(result.manifest, null, 2)}\n`, 'utf8');
    enriched += 1;
  }
  if (enriched > 0) reloadPlugins();
  return { scanned, enriched, skipped };
}

export function uninstallFromMarket(id: string): { ok: boolean; id: string; removedDir: string } {
  const installs = readInstalls();
  const record = installs[id];
  if (!record) {
    throw new MarketError(`${id} 不是通过插件市场安装的，拒绝删除`, {
      code: 'IN_USE',
      httpStatus: 409,
    });
  }
  const dir = resolve(pluginsDir(), record.dir);
  assertInsidePlugins(dir);
  if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
  delete installs[id];
  writeInstalls(installs);
  reloadPlugins();
  return { ok: true, id, removedDir: dir };
}

/** 只在 plugins/ 目录内操作，防止被污染的 installs.json 指向外部路径。 */
function assertInsidePlugins(target: string): void {
  const root = resolve(pluginsDir());
  if (target !== root && !target.startsWith(`${root}${sep}`)) {
    throw new MarketError(`拒绝操作 plugins 目录之外的路径: ${target}`, {
      code: 'INVALID_REQUEST',
      httpStatus: 400,
    });
  }
}

async function collectItems(): Promise<MarketItem[]> {
  const items = catalogItems();
  {
    const existing = new Set(items.map((item) => item.entry.id));
    for (const item of awesomeFeedItems().items) {
      if (existing.has(item.entry.id)) continue;
      items.push(item);
    }
  }
  const remoteList = [...envRegistries(), ...readRegistries()];
  for (const registry of remoteList) {
    const result = await fetchRegistry(registry);
    const existing = new Set(items.map((item) => item.entry.id));
    for (const item of result.entries) {
      if (existing.has(item.entry.id)) continue;
      items.push(item);
    }
  }
  return items;
}

export function addRegistry(input: { url: string; label?: string }): PluginRegistryStatus {
  if (!isHttpUrl(input.url)) {
    throw new MarketError('注册源必须是 http / https 地址');
  }
  const list = readRegistries();
  if (input.url === AWESOME_REGISTRY.url || list.some((item) => item.url === input.url)) {
    throw new MarketError('该注册源已存在', { code: 'IN_USE', httpStatus: 409 });
  }
  const record: RegistryRecord = {
    id: `reg-${randomUUID().slice(0, 8)}`,
    label: input.label?.trim() || hostOf(input.url),
    url: input.url,
  };
  list.push(record);
  writeRegistries(list);
  cache.delete(record.url);
  return {
    id: record.id,
    label: record.label,
    url: record.url,
    kind: 'remote',
    ok: true,
    count: 0,
    error: null,
    removable: true,
  };
}

export function removeRegistry(id: string): void {
  const list = readRegistries();
  const found = list.find((item) => item.id === id);
  if (!found) {
    throw new MarketError(`注册源不存在: ${id}`, { code: 'NOT_FOUND', httpStatus: 404 });
  }
  writeRegistries(list.filter((item) => item.id !== id));
  cache.delete(found.url);
}

/** 供测试/诊断使用：清空远程缓存。 */
export function clearMarketCache(): void {
  cache.clear();
}
