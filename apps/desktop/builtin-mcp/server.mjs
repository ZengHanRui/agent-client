#!/usr/bin/env node
/**
 * 内置 MCP 服务器（stdio，按行 JSON-RPC 2.0）。
 *
 * 同一个脚本按 `--module <time|web|memory>` 提供三组「适合 AI 直接用」的工具，
 * 由 electron/mcp/manager.mjs 自动写入配置、自动连接，模型每轮都能直接调用：
 *   time   : now                                  当前本地时间/UTC/时间戳/时区
 *   web    : fetch_url                            抓取网页或 HTTP 接口正文（HTML 去标签）
 *   memory : remember / recall / list / forget    跨会话长期记忆（落盘到 userData/mcp-memory.json）
 *
 * 只依赖 Node 内置模块；stdout 只输出协议行，错误信息走 tools/call 的 isError 文本。
 * 打包态脚本放在 resources/builtin-mcp/（extraResource），开发态在 apps/desktop/builtin-mcp/。
 */
import { createInterface } from 'node:readline';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const argv = process.argv.slice(2);
const moduleFlag = argv.indexOf('--module');
const MODULE = moduleFlag >= 0 ? String(argv[moduleFlag + 1] ?? '') : '';
const DATA_DIR = process.env.AGENT_MCP_DATA_DIR || process.cwd();
const MEMORY_FILE = join(DATA_DIR, 'mcp-memory.json');
const FETCH_DEFAULT_CHARS = 4000;
const FETCH_TIMEOUT_MS = 15000;

const send = (payload) => process.stdout.write(`${JSON.stringify(payload)}\n`);
const reply = (id, result) => send({ jsonrpc: '2.0', id, result });
const replyError = (id, message) => send({ jsonrpc: '2.0', id, error: { code: -32000, message } });

// ── time ────────────────────────────────────────────────────────────────────
function nowText() {
  const date = new Date();
  const pad = (value) => String(value).padStart(2, '0');
  const weekdays = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
  const offsetMinutes = -date.getTimezoneOffset();
  const sign = offsetMinutes >= 0 ? '+' : '-';
  const tz = `UTC${sign}${pad(Math.floor(Math.abs(offsetMinutes) / 60))}:${pad(Math.abs(offsetMinutes) % 60)}`;
  let tzName = '';
  try {
    tzName = Intl.DateTimeFormat().resolvedOptions().timeZone || '';
  } catch {
    tzName = '';
  }
  return [
    `本地时间: ${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())} ${weekdays[date.getDay()]}（${tz}${tzName ? ` · ${tzName}` : ''}）`,
    `ISO(UTC): ${date.toISOString()}`,
    `Unix 毫秒: ${date.getTime()}`,
  ].join('\n');
}

// ── web ─────────────────────────────────────────────────────────────────────
function decodeEntities(text) {
  return text
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      try {
        return String.fromCodePoint(Number.parseInt(hex, 16));
      } catch {
        return ' ';
      }
    })
    .replace(/&#(\d+);/g, (_, dec) => {
      try {
        return String.fromCodePoint(Number(dec));
      } catch {
        return ' ';
      }
    });
}

function htmlToText(html) {
  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  const title = titleMatch ? decodeEntities(titleMatch[1]).replace(/\s+/g, ' ').trim() : '';
  const body = html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(?:br|\/p|\/div|\/li|\/h[1-6]|\/tr|\/section|\/article)[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ');
  const text = decodeEntities(body)
    .replace(/[ \t\f\v]+/g, ' ')
    .replace(/\n[ \t]+/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return { title, text };
}

async function fetchUrl(args) {
  const raw = String(args?.url ?? '').trim();
  if (!raw) throw new Error('缺少 url 参数');
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`不是合法 URL：${raw}`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('只支持 http / https 链接');
  }
  const requested = Number(args?.maxChars);
  const maxChars = Number.isFinite(requested)
    ? Math.min(Math.max(Math.floor(requested), 500), 20000)
    : FETCH_DEFAULT_CHARS;
  const response = await fetch(url, {
    redirect: 'follow',
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    headers: {
      'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AgentClient/0.1',
      accept: 'text/html,application/json,text/plain;q=0.9,*/*;q=0.8',
    },
  });
  const contentType = String(response.headers.get('content-type') ?? '').toLowerCase();
  const rawBody = await response.text();
  if (!response.ok) {
    throw new Error(`HTTP ${response.status} ${response.statusText}：${rawBody.slice(0, 200)}`);
  }
  let title = '';
  let text = rawBody;
  if (contentType.includes('html') || /^\s*(?:<!doctype html|<html)/i.test(rawBody)) {
    const parsed = htmlToText(rawBody);
    title = parsed.title;
    text = parsed.text;
  }
  const total = text.length;
  const truncated = total > maxChars;
  if (truncated) text = text.slice(0, maxChars);
  return [
    `URL: ${response.url || url.href}`,
    `状态: ${response.status}${title ? ` · 标题: ${title}` : ''} · 类型: ${contentType || 'unknown'}`,
    truncated ? `（正文已截断到 ${maxChars} 字符，总长 ${total}）` : '',
    '',
    text || '（无正文）',
  ]
    .filter((line, index) => line !== '' || index >= 3)
    .join('\n');
}

// ── memory ──────────────────────────────────────────────────────────────────
function loadMemory() {
  try {
    const raw = JSON.parse(readFileSync(MEMORY_FILE, 'utf8'));
    return raw && typeof raw.entries === 'object' && raw.entries ? raw.entries : {};
  } catch {
    return {};
  }
}

function saveMemory(entries) {
  mkdirSync(DATA_DIR, { recursive: true });
  writeFileSync(MEMORY_FILE, `${JSON.stringify({ entries }, null, 2)}\n`, 'utf8');
}

function remember(args) {
  const key = String(args?.key ?? '').trim();
  const content = String(args?.content ?? '').trim();
  if (!key) throw new Error('缺少 key');
  if (!content) throw new Error('缺少 content');
  const entries = loadMemory();
  entries[key] = { content, updatedAt: new Date().toISOString() };
  saveMemory(entries);
  return `已记住「${key}」（${content.length} 字符）。`;
}

function recall(args) {
  const key = String(args?.key ?? '').trim();
  if (!key) throw new Error('缺少 key');
  const entry = loadMemory()[key];
  if (!entry) return `没有找到记忆：${key}`;
  return `「${key}」（更新于 ${entry.updatedAt}）：\n${entry.content}`;
}

function listMemory() {
  const entries = loadMemory();
  const keys = Object.keys(entries);
  if (keys.length === 0) return '（还没有任何长期记忆）';
  return keys
    .sort()
    .map((key) => `- ${key}：${String(entries[key].content).replace(/\s+/g, ' ').slice(0, 80)}（${entries[key].updatedAt}）`)
    .join('\n');
}

function forget(args) {
  const key = String(args?.key ?? '').trim();
  if (!key) throw new Error('缺少 key');
  const entries = loadMemory();
  if (!entries[key]) return `没有找到记忆：${key}`;
  delete entries[key];
  saveMemory(entries);
  return `已删除记忆：${key}`;
}

// ── 模块注册 ────────────────────────────────────────────────────────────────
const MODULES = {
  time: {
    tools: [
      {
        name: 'now',
        description:
          '获取当前本地时间、UTC 时间、Unix 毫秒时间戳与时区。需要知道现在几点、今天几号、计算时间差或写时间戳时使用。',
        inputSchema: { type: 'object', properties: {} },
      },
    ],
    handlers: { now: async () => nowText() },
  },
  web: {
    tools: [
      {
        name: 'fetch_url',
        description:
          '抓取 http/https 网页或 HTTP 接口并返回可读正文：HTML 自动去标签并提取标题，JSON/文本原样返回，过长截断。需要读在线文档、接口返回、网页内容时使用。',
        inputSchema: {
          type: 'object',
          properties: {
            url: { type: 'string', description: '要抓取的 http/https 地址' },
            maxChars: { type: 'number', description: '正文最多返回多少字符（默认 4000，范围 500–20000）' },
          },
          required: ['url'],
        },
      },
    ],
    handlers: { fetch_url: fetchUrl },
  },
  memory: {
    tools: [
      {
        name: 'remember',
        description:
          '把一条信息长期记住（跨会话持久化，重启后仍在），以后可用 recall 取回。适合记录用户偏好、项目约定、关键结论。key 用简短英文/拼音标识。',
        inputSchema: {
          type: 'object',
          properties: {
            key: { type: 'string', description: '记忆条目的短标识，如 user-prefers-ts' },
            content: { type: 'string', description: '要记住的完整内容' },
          },
          required: ['key', 'content'],
        },
      },
      {
        name: 'recall',
        description: '按 key 取回之前记住的信息。开始新任务或用户提到「之前说过的」时先用它查一下。',
        inputSchema: {
          type: 'object',
          properties: { key: { type: 'string', description: '记忆条目的短标识' } },
          required: ['key'],
        },
      },
      {
        name: 'list',
        description: '列出所有已记住的条目（key 与摘要），用于回忆有哪些长期记忆。',
        inputSchema: { type: 'object', properties: {} },
      },
      {
        name: 'forget',
        description: '删除一条长期记忆（用户要求忘记或信息已过期时使用）。',
        inputSchema: {
          type: 'object',
          properties: { key: { type: 'string', description: '要删除的记忆条目标识' } },
          required: ['key'],
        },
      },
    ],
    handlers: { remember, recall, list: async () => listMemory(), forget },
  },
};

const active = MODULES[MODULE] ?? { tools: [], handlers: {} };

async function handleLine(line) {
  const text = line.trim();
  if (!text) return;
  let frame;
  try {
    frame = JSON.parse(text);
  } catch {
    return;
  }
  if (frame.method === undefined) return;
  const { id, method, params } = frame;

  if (method === 'initialize') {
    reply(id, {
      protocolVersion: '2024-11-05',
      capabilities: { tools: {} },
      serverInfo: { name: `builtin-${MODULE || 'none'}`, version: '0.1.0' },
    });
    return;
  }
  if (method === 'notifications/initialized') return;
  if (method === 'tools/list') {
    reply(id, { tools: active.tools });
    return;
  }
  if (method === 'tools/call') {
    const name = String(params?.name ?? '');
    const handler = active.handlers[name];
    if (!handler) {
      replyError(id, `未知工具：${name}`);
      return;
    }
    try {
      const output = await handler(params?.arguments ?? {});
      reply(id, { content: [{ type: 'text', text: String(output ?? '') }], isError: false });
    } catch (error) {
      reply(id, {
        content: [{ type: 'text', text: String(error instanceof Error ? error.message : error) }],
        isError: true,
      });
    }
    return;
  }
  replyError(id, `未实现的方法：${method}`);
}

createInterface({ input: process.stdin }).on('line', (line) => {
  void handleLine(line);
});
