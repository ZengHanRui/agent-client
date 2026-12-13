import type { ContextSegment, ContextUsage } from '@agent/shared';
import type { LlmMessage, ToolDefinition } from '../providers/types.js';
import { env } from '../config/env.js';
import { getMeta, setMeta } from '../db/repositories/appMeta.js';
import { SYSTEM_PROMPT_MAX_CHARS, type SystemPromptParts } from './context.js';
import { estimateMessageTokens, estimateTokens } from './tokens.js';

/**
 * 上下文用量计量。
 *
 * 与供应商实际收到的内容对齐：系统提示词（含工作区 / AGENTS.md）、Skill 元数据、
 * 引用文件、工具 schema、历史消息。工具按名字前缀归类：
 *   mcp__*   → 连接器及MCP
 *   dsh__*   → 连接器及MCP（插件声明同样以工具形式下发）
 *   agent__* → 工具及子智能体
 * 其余内置工具 → 工具及子智能体
 *
 * 估算而非分词（见 tokens.ts 的取舍），用途是「让用户看清钱花在哪」，不做精确计费。
 */

const BUDGET_KEY = 'context_tokens';

const LABEL: Record<ContextSegment['key'], string> = {
  system: '系统提示词',
  skills: '技能',
  files: '引用文件',
  tools: '工具及子智能体',
  mcp: '连接器及MCP',
  messages: '对话消息',
};

/** 本机保存的上下文窗口；未设置时回落到 CONTEXT_TOKENS。 */
export function getContextBudget(): number {
  const raw = getMeta(BUDGET_KEY);
  if (raw !== null) {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed >= 2000 && parsed <= 2_000_000) {
      return Math.round(parsed);
    }
  }
  return env.contextTokens;
}

export function setContextBudget(value: number): number {
  const budget = Math.round(value);
  setMeta(BUDGET_KEY, String(budget));
  return budget;
}

function partTokens(text: string, scale: number): number {
  if (text.trim().length === 0) return 0;
  return Math.round(estimateTokens(text) * scale);
}

function toolBucket(name: string): 'tools' | 'mcp' {
  return name.startsWith('mcp__') || name.startsWith('dsh__') ? 'mcp' : 'tools';
}

function toolTokens(tool: ToolDefinition): number {
  // 下发的是 JSON schema，按序列化后的文本估算更接近真实占用
  return estimateTokens(
    JSON.stringify({
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
    }),
  );
}

export function measureContext(input: {
  parts: SystemPromptParts;
  tools: ToolDefinition[];
  messages: LlmMessage[];
  budget: number;
  trimmedCount?: number;
}): ContextUsage {
  const { parts, tools, messages, budget } = input;

  // 系统提示词有 20k 字符上限；被截断时按比例缩放各段，避免占比虚高
  const ordered = [parts.base, parts.workspace, parts.skills, parts.files].filter(
    (part) => part.trim().length > 0,
  );
  const joinedChars =
    ordered.reduce((sum, part) => sum + part.length, 0) +
    Math.max(0, ordered.length - 1) * 2;
  const scale =
    joinedChars > SYSTEM_PROMPT_MAX_CHARS
      ? SYSTEM_PROMPT_MAX_CHARS / joinedChars
      : 1;

  let toolsTokens = 0;
  let mcpTokens = 0;
  for (const tool of tools) {
    const cost = toolTokens(tool);
    if (toolBucket(tool.name) === 'mcp') mcpTokens += cost;
    else toolsTokens += cost;
  }

  const messageTokens = messages.reduce(
    (sum, message) => sum + estimateMessageTokens(message),
    0,
  );

  const allSegments: ContextSegment[] = [
    {
      key: 'system',
      label: LABEL.system,
      tokens:
        partTokens(parts.base, scale) + partTokens(parts.workspace, scale),
    },
    { key: 'skills', label: LABEL.skills, tokens: partTokens(parts.skills, scale) },
    { key: 'files', label: LABEL.files, tokens: partTokens(parts.files, scale) },
    { key: 'tools', label: LABEL.tools, tokens: toolsTokens },
    { key: 'mcp', label: LABEL.mcp, tokens: mcpTokens },
    { key: 'messages', label: LABEL.messages, tokens: messageTokens },
  ];
  // 0 值的段不展示，避免弹窗里出现一堆 0.0%
  const segments = allSegments.filter((segment) => segment.tokens > 0);

  const total = segments.reduce((sum, segment) => sum + segment.tokens, 0);
  const percent = budget > 0 ? Math.round((total / budget) * 1000) / 10 : 0;

  return {
    total,
    budget,
    percent,
    segments,
    messageCount: messages.length,
    toolCount: tools.length,
    trimmedCount: input.trimmedCount ?? 0,
  };
}
