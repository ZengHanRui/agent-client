import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import type {
  AgentPreset,
  CapabilityToolDto,
  PermissionAction,
  SkillDto,
} from '@agent/shared';
import { env } from '../config/env.js';
import type { ToolDefinition } from '../providers/types.js';
import {
  allToolDefinitions,
  allToolNames,
  registerTool,
} from '../tools/registry.js';

/**
 * 能力层核心。
 *
 * 设计要点：
 *  - opencode 的 permission 语义：default + 有序 rules，「最后匹配的规则生效」；
 *    `ask` 由对话流里的内联审批卡片逐次确认，拒绝 / 超时 / 中止一律不执行。
 *    三档模式：Auto 全放行（含 bash）、Build 所有工具逐次确认、Plan 只读禁写禁 shell。
 *  - Agent Skills 采用三级渐进披露：系统提示只放 name+description，
 *    模型需要时调 `skill__load` 才把全文读进上下文。
 *  - 示例 Skill 随源码放在仓库 presets/skills/，启动时只读加载，不需要安装。
 */

export function presetsRoot(): string {
  return join(env.repoRoot, 'presets');
}

export function skillsDir(): string {
  return join(presetsRoot(), 'skills');
}

// ── opencode 风格 Agent 预设 ────────────────────────────────────────────

export const AGENT_PRESETS: AgentPreset[] = [
  {
    id: 'auto',
    name: 'Auto · 自动编排',
    mode: 'primary',
    description:
      '默认模式：所有工具（含 shell）直接执行、无需用户确认；先判断任务复杂度，一步能完成的直接做，多步任务先列 Todo 再逐步执行。',
    systemPrompt:
      '你是 Auto 自动编排代理。接到任务先判断复杂度：一步能完成就直接做；多步任务先用 todo_write 列出计划，再逐步执行，每完成一步就更新清单。修改文件前先 read_file 确认原文，改完说明改了哪些文件。不要在没有依据时猜测。',
    temperature: null,
    maxRounds: 16,
    defaultPermission: 'allow',
    // 用户选择 Auto 即表示授权全部工具，包括 bash，不再逐次打断
    rules: [{ pattern: '*', action: 'allow' }],
    canSpawnSubagent: true,
    canBePrimary: true,
  },
  {
    id: 'general',
    name: 'General · 通用多步',
    mode: 'subagent',
    description:
      '对应 opencode 的 General 子代理：研究复杂问题、执行多步骤任务、可并行跑多个工作单元。本客户端额外允许它直接作为主对话模式。',
    systemPrompt:
      '你是 General 通用代理。面对复杂任务先拆解步骤，按需调用工具、加载 Skill、派生子代理，逐步收敛后给出结论。不要一次输出未经验证的猜测。',
    temperature: null,
    maxRounds: 12,
    defaultPermission: 'allow',
    rules: [
      { pattern: '*', action: 'allow' },
      { pattern: 'agent__spawn', action: 'allow' },
      // shell 有副作用：一律走审批
      { pattern: 'bash', action: 'ask' },
    ],
    canSpawnSubagent: true,
    canBePrimary: true,
  },
  {
    id: 'build',
    name: 'Build · 逐步确认',
    mode: 'primary',
    description: '逐步确认开发：每个工具调用都先请用户批准后才执行，适合需要盯住每一步的改动。',
    systemPrompt:
      '你是 Build 开发代理。可以读写文件、执行命令、调用 MCP 与插件工具；每个工具调用都会先请用户确认。动手前确认目标，完成后说明改动。',
    temperature: null,
    maxRounds: 16,
    defaultPermission: 'ask',
    // 不是只有写操作 / shell：所有工具（含 read_file、todo_write）都逐次确认
    rules: [{ pattern: '*', action: 'ask' }],
    canSpawnSubagent: true,
    canBePrimary: true,
  },
  {
    id: 'plan',
    name: 'Plan · 只读规划',
    mode: 'primary',
    description: 'opencode 受限主代理：禁止写操作，只做分析、代码审查与方案设计。',
    systemPrompt:
      '你是 Plan 规划代理。只读分析，不修改任何文件、不执行有副作用的命令。输出结构化方案与风险点。',
    temperature: 0.2,
    maxRounds: 8,
    defaultPermission: 'allow',
    rules: [
      { pattern: '*', action: 'allow' },
      { pattern: 'mcp__*', action: 'ask' },
      { pattern: 'agent__*', action: 'deny' },
      // Plan 是只读规划：读取与检索放行，写操作显式拒绝
      { pattern: 'write_file', action: 'deny' },
      { pattern: 'edit_file', action: 'deny' },
      { pattern: 'bash', action: 'deny' },
    ],
    canSpawnSubagent: false,
    canBePrimary: true,
  },
  {
    id: 'explore',
    name: 'Explore · 快速只读',
    mode: 'subagent',
    description: 'opencode Explore 子代理：默认拒绝全部工具，只放行搜索与读取类。',
    systemPrompt: '你是 Explore 只读探索代理。快速定位信息，不修改任何东西。',
    temperature: 0.1,
    maxRounds: 6,
    defaultPermission: 'deny',
    rules: [
      { pattern: '*', action: 'deny' },
      { pattern: 'skill__*', action: 'allow' },
      { pattern: 'echo', action: 'allow' },
      // Explore 只读：文件读取与检索放行，写工具不在白名单内
      { pattern: 'read_file', action: 'allow' },
      { pattern: 'list_dir', action: 'allow' },
      { pattern: 'glob_files', action: 'allow' },
      { pattern: 'grep_files', action: 'allow' },
      { pattern: 'mcp__*read*', action: 'allow' },
      { pattern: 'dsh__*context*', action: 'allow' },
    ],
    canSpawnSubagent: false,
    canBePrimary: true,
  },
  {
    id: 'ask',
    name: 'Ask · 纯问答',
    mode: 'primary',
    description: '不暴露任何工具，纯对话；适合快速提问与命中已确认事实缓存。',
    systemPrompt: '',
    temperature: null,
    maxRounds: 1,
    defaultPermission: 'deny',
    rules: [{ pattern: '*', action: 'deny' }],
    canSpawnSubagent: false,
    canBePrimary: true,
  },
  {
    id: 'compaction',
    name: 'Compaction · 上下文压缩',
    mode: 'subagent',
    description: 'opencode 隐藏系统代理：把长上下文压成简短摘要。',
    systemPrompt:
      '你是上下文压缩代理。把输入历史压缩为保留关键决策、事实与待办事项的摘要，去掉寒暄与重复。',
    temperature: 0,
    maxRounds: 1,
    defaultPermission: 'deny',
    rules: [{ pattern: '*', action: 'deny' }],
    canSpawnSubagent: false,
    canBePrimary: true,
  },
];

export function getPreset(id: string | undefined | null): AgentPreset {
  const found = AGENT_PRESETS.find((p) => p.id === id);
  if (found) return found;
  const general = AGENT_PRESETS.find((p) => p.id === 'general');
  // AGENT_PRESETS 是常量数组，general 必然存在；这里仍给兜底，避免断言
  return general ?? {
    id: 'general',
    name: 'General',
    mode: 'subagent',
    description: '通用代理',
    systemPrompt: '',
    temperature: null,
    maxRounds: 8,
    defaultPermission: 'allow',
    rules: [],
    canSpawnSubagent: false,
    canBePrimary: true,
  };
}

function globToRegExp(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`^${escaped.replace(/\*/g, '.*').replace(/\?/g, '.')}$`);
}

/** opencode：最后一条匹配的规则生效。 */
export function permissionFor(preset: AgentPreset, toolName: string): {
  action: PermissionAction;
  reason: string;
} {
  let action = preset.defaultPermission;
  let matched = '默认规则';
  for (const rule of preset.rules) {
    if (globToRegExp(rule.pattern).test(toolName)) {
      action = rule.action;
      matched = rule.pattern;
    }
  }
  return { action, reason: `匹配 ${matched} → ${action}` };
}

// ── 能力开关持久化（单文件 JSON，不进仓库） ────────────────────────────

interface CapState {
  currentAgentId: string;
  disabledTools: string[];
  disabledSkills: string[];
}

function statePath(): string {
  return join(env.dataDir, 'capabilities-state.json');
}

function readState(): CapState {
  try {
    const raw = JSON.parse(readFileSync(statePath(), 'utf8')) as Partial<CapState>;
    return {
      currentAgentId: typeof raw.currentAgentId === 'string' ? raw.currentAgentId : 'auto',
      disabledTools: Array.isArray(raw.disabledTools) ? raw.disabledTools : [],
      disabledSkills: Array.isArray(raw.disabledSkills) ? raw.disabledSkills : [],
    };
  } catch {
    return { currentAgentId: 'auto', disabledTools: [], disabledSkills: [] };
  }
}

const state: CapState = readState();

function writeState(): void {
  try {
    mkdirSync(env.dataDir, { recursive: true });
    writeFileSync(statePath(), `${JSON.stringify(state, null, 2)}\n`, 'utf8');
  } catch { /* 只读环境下忽略，内存状态仍生效 */ }
}

export function currentAgentId(): string {
  return getPreset(state.currentAgentId).id;
}

export function setCurrentAgentId(id: string): AgentPreset {
  const preset = getPreset(id);
  if (!preset.canBePrimary) {
    // 保持宽容：subagent 也允许直接对话，但只在本客户端成立
  }
  state.currentAgentId = preset.id;
  writeState();
  return preset;
}

export function isToolEnabled(name: string): boolean {
  return !state.disabledTools.includes(name);
}

export function setToolEnabled(name: string, enabled: boolean): void {
  const set = new Set(state.disabledTools);
  if (enabled) set.delete(name);
  else set.add(name);
  state.disabledTools = [...set];
  writeState();
}

export function isSkillEnabled(name: string): boolean {
  return !state.disabledSkills.includes(name);
}

export function setSkillEnabled(name: string, enabled: boolean): void {
  const set = new Set(state.disabledSkills);
  if (enabled) set.delete(name);
  else set.add(name);
  state.disabledSkills = [...set];
  writeState();
}

export function toolSource(name: string): CapabilityToolDto['source'] {
  if (name.startsWith('mcp__')) return 'mcp';
  if (name.startsWith('dsh__')) return 'plugin';
  if (name.startsWith('skill__')) return 'skill';
  if (name.startsWith('agent__')) return 'subagent';
  return 'builtin';
}

export function toolOwner(name: string): string {
  if (name.startsWith('mcp__')) return (name.split('__')[1] ?? 'mcp');
  if (name.startsWith('dsh__')) return (name.split('__')[1] ?? 'plugin');
  if (name.startsWith('skill__')) return 'skills';
  if (name.startsWith('agent__')) return 'agents';
  return 'core';
}

/**
 * 按「Agent 预设 + 配置白名单 + 全局开关」裁剪真正暴露给模型的工具定义。
 * `allowList` 来自 agent_configs.enabled_tools；`['*']` 表示不二次过滤
 * （默认值，这样新增 MCP / 插件 / Skill 能力无需改配置即可用）。
 * 显式列出名字时才按白名单收紧，配置面板关掉工具能立即生效。
 */
export function agentToolDefinitions(
  agentId: string | undefined | null,
  allowList: string[] = ['*'],
): ToolDefinition[] {
  const preset = getPreset(agentId ?? currentAgentId());
  const wildcard = allowList.includes('*');
  const allowed = new Set(allowList);
  const chosen = new Map<string, ToolDefinition>();

  for (const definition of allToolDefinitions()) {
    const { action } = permissionFor(preset, definition.name);
    // allow 直接暴露；ask 也暴露（执行时再走审批），只有 deny 不下发
    if (action === 'deny') continue;
    if (!isToolEnabled(definition.name)) continue;
    if (!wildcard && !allowed.has(definition.name)) continue;
    chosen.set(definition.name, definition);
  }
  return [...chosen.values()];
}

export function capabilityToolDtos(agentId?: string | null): CapabilityToolDto[] {
  const preset = getPreset(agentId ?? currentAgentId());
  return allToolDefinitions().map((t) => {
    const { action, reason } = permissionFor(preset, t.name);
    const enabled = action !== 'deny' && isToolEnabled(t.name);
    return {
      name: t.name,
      description: t.description,
      source: toolSource(t.name),
      owner: toolOwner(t.name),
      enabled,
      permission: action,
      reason: isToolEnabled(t.name)
        ? reason
        : `${reason}；已被用户全局停用`,
    };
  });
}

/** executeToolCalls 用：允许执行的名字集合（preset + 白名单 + 全局开关）。 */
export function allowedToolNames(
  agentId?: string | null,
  allowList: string[] = ['*'],
): string[] {
  const preset = getPreset(agentId ?? currentAgentId());
  const wildcard = allowList.includes('*');
  const allowed = new Set(allowList);
  return allToolNames().filter((name) => {
    if (permissionFor(preset, name).action === 'deny') return false;
    if (!isToolEnabled(name)) return false;
    return wildcard || allowed.has(name);
  });
}

// ── Agent Skills：SKILL.md + 渐进披露 ───────────────────────────────────

export interface LoadedSkill {
  dto: SkillDto;
  body: string;
  resources: Map<string, string>;
  dir: string;
}

const loadedSkills = new Map<string, LoadedSkill>();

/** 极简 YAML frontmatter 解析：只取顶层 `key: value`，够 SKILL.md 规范用。 */
function parseFrontmatter(text: string): {
  meta: Record<string, string>;
  body: string;
} {
  const normalized = text.replace(/\r\n/g, '\n');
  if (!normalized.startsWith('---\n')) return { meta: {}, body: normalized };
  const end = normalized.indexOf('\n---', 4);
  if (end === -1) return { meta: {}, body: normalized };
  const meta: Record<string, string> = {};
  for (const line of normalized.slice(4, end).split('\n')) {
    const m = /^([A-Za-z][A-Za-z0-9_-]*):\s*(.*)$/.exec(line);
    if (!m) continue;
    let value = (m[2] ?? '').trim();
    if ((value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    meta[m[1]!] = value;
  }
  return { meta, body: normalized.slice(end + 4).replace(/^\n+/, '') };
}

export function reloadSkills(): { loaded: number; errors: number } {
  loadedSkills.clear();
  const root = skillsDir();
  let errors = 0;
  if (!existsSync(root)) {
    mkdirSync(root, { recursive: true });
    return { loaded: 0, errors: 0 };
  }
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
    const dir = join(root, entry.name);
    const skillFile = join(dir, 'SKILL.md');
    if (!existsSync(skillFile)) continue;
    try {
      const { meta, body } = parseFrontmatter(readFileSync(skillFile, 'utf8'));
      const name = meta.name ?? entry.name;
      if (!/^[a-z0-9][a-z0-9-]*$/.test(name) || name.length > 64) {
        throw new Error(`name 不合法（需小写连字符、≤64 字符）：${name}`);
      }
      const description = meta.description ?? '';
      if (!description || description.length > 1024) {
        throw new Error('description 必填且 ≤1024 字符');
      }
      const resources = new Map<string, string>();
      const collect = (d: string, prefix = ''): void => {
        if (!existsSync(d)) return;
        for (const f of readdirSync(d, { withFileTypes: true })) {
          const full = join(d, f.name);
          if (f.isDirectory()) collect(full, `${prefix}${f.name}/`);
          else if (f.isFile() && f.name !== 'SKILL.md') {
            resources.set(`${prefix}${f.name}`, readFileSync(full, 'utf8'));
          }
        }
      };
      collect(dir);
      loadedSkills.set(name, {
        dto: {
          name,
          description,
          version: meta.version ?? null,
          allowedTools: (meta['allowed-tools'] ?? '')
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean),
          bodyChars: body.length,
          resourceFiles: [...resources.keys()],
          enabled: true,
          source: 'builtin',
        },
        body,
        resources,
        dir,
      });
    } catch {
      errors += 1;
    }
  }
  return { loaded: loadedSkills.size, errors };
}

export function listSkills(): SkillDto[] {
  return [...loadedSkills.values()].map((s) => ({
    ...s.dto,
    enabled: isSkillEnabled(s.dto.name),
  }));
}

/** Level 1：系统提示里只放 name + description，几十 token 一个。 */
export function skillMetadataPrompt(): string {
  const active = listSkills().filter((s) => s.enabled);
  if (active.length === 0) return '';
  const lines = active
    .map((s) => `- \`${s.name}\`：${s.description}`)
    .join('\n');
  return [
    '## 可用 Agent Skills（渐进披露 · 仅元数据）',
    '下面的 Skill 只列出了名字与用途。当任务匹配某个描述时，调用 `skill__load` 工具读取它的完整指令；',
    '需要配套资料时再调用 `skill__resource`。不要把未加载的 Skill 内容凭空猜出来。',
    '',
    lines,
  ].join('\n');
}

/** Level 2：模型主动调用后才把 SKILL.md 正文放进上下文。 */
export function loadSkillBody(name: string): string | null {
  const skill = loadedSkills.get(name);
  if (!skill || !isSkillEnabled(name)) return null;
  // 资源很多的大技能（如 archify 的 158 个文件）不要把目录全量塞进上下文：
  // 只列前 60 条，其余靠 SKILL.md 里写明的路径按需读取。
  const files = skill.dto.resourceFiles;
  const shown = files.slice(0, 60);
  return [
    `# Skill: ${skill.dto.name}`,
    '',
    skill.body,
    ...(files.length > 0
      ? [
          '',
          '## 配套资源（用 `skill__resource` 按需读取）',
          ...shown.map((f) => `- ${f}`),
          ...(files.length > shown.length
            ? [`- …另有 ${files.length - shown.length} 个资源未列出，按 SKILL.md 中写明的路径直接读取`]
            : []),
        ]
      : []),
  ].join('\n');
}

/** Level 3：资源按需读取，不常驻上下文。 */
export function readSkillResource(name: string, file: string): string | null {
  const skill = loadedSkills.get(name);
  if (!skill || !isSkillEnabled(name)) return null;
  return skill.resources.get(file) ?? null;
}

export function registerSkillTools(): void {
  registerTool({
    name: 'skill__load',
    description:
      '读取指定 Agent Skill 的完整 SKILL.md 指令。当任务匹配某个 Skill 的用途描述时先调用本工具，再按其中步骤执行。',
    parameters: {
      type: 'object',
      properties: { name: { type: 'string', description: 'Skill 名称' } },
      required: ['name'],
    },
    execute(args: Record<string, unknown>): unknown {
      const name = typeof args.name === 'string' ? args.name : '';
      const body = loadSkillBody(name);
      return body
        ? { ok: true, name, body, note: 'Level 2：指令已进入上下文' }
        : {
            ok: false,
            name,
            error: 'Skill 不存在或已停用',
            available: listSkills().filter((s) => s.enabled).map((s) => s.name),
          };
    },
  });
  registerTool({
    name: 'skill__resource',
    description:
      '按需读取某个 Skill 的配套资源文件（references/、scripts/、templates/）。只在 SKILL.md 指向它时调用。',
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Skill 名称' },
        file: { type: 'string', description: '资源相对路径' },
      },
      required: ['name', 'file'],
    },
    execute(args: Record<string, unknown>): unknown {
      const name = typeof args.name === 'string' ? args.name : '';
      const file = typeof args.file === 'string' ? args.file : '';
      const content = readSkillResource(name, file);
      return content
        ? { ok: true, name, file, content, note: 'Level 3：资源按需加载' }
        : { ok: false, error: '资源不存在或 Skill 已停用' };
    },
  });
}

export function skillSummary(): { count: number; names: string[] } {
  const names = listSkills().filter((s) => s.enabled).map((s) => s.name);
  return { count: names.length, names };
}

export function readSkillFileForUi(name: string): string | null {
  return loadSkillBody(name);
}

export function safeSkillName(input: string): string {
  return basename(input).replace(/[^a-z0-9-]/g, '');
}
