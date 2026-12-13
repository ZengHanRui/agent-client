import { z } from 'zod';

/**
 * 统一能力体系：MCP server、Agent Skills、opencode 风格 Agent 预设。
 * 四类能力（内置 / DSH 插件 / MCP / Skill / 子 Agent）最终都注册成同一个
 * ToolHandler 表里的工具，由 Agent 预设的 permission 规则统一裁剪。
 */

export const PermissionActionSchema = z.enum(['allow', 'ask', 'deny']);
export type PermissionAction = z.infer<typeof PermissionActionSchema>;

export const PermissionRuleSchema = z.object({
  pattern: z.string().min(1),
  action: PermissionActionSchema,
});
export type PermissionRule = z.infer<typeof PermissionRuleSchema>;

/** 对齐 opencode：primary 直接对话，subagent 由主 Agent 派生或 @ 提及。 */
export const AgentModeSchema = z.enum(['primary', 'subagent']);
export type AgentMode = z.infer<typeof AgentModeSchema>;

export const AgentPresetSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  mode: AgentModeSchema,
  description: z.string(),
  systemPrompt: z.string(),
  temperature: z.number().min(0).max(2).nullable(),
  maxRounds: z.number().int().min(1).max(32),
  /** 默认权限，之后按 rules 顺序匹配，最后一条生效（opencode 语义）。 */
  defaultPermission: PermissionActionSchema,
  rules: z.array(PermissionRuleSchema),
  /** 能否派生子 Agent；子 Agent 自身永远为 false，防止递归。 */
  canSpawnSubagent: z.boolean(),
  /** 是否可直接作为主对话模式（本客户端对 general 做了扩展）。 */
  canBePrimary: z.boolean(),
});
export type AgentPreset = z.infer<typeof AgentPresetSchema>;

export const McpTransportSchema = z.enum(['stdio', 'http']);
export type McpTransport = z.infer<typeof McpTransportSchema>;

export const McpServerConfigSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  transport: McpTransportSchema,
  /** stdio：可执行命令（如 npx / python）；http：完整 URL。 */
  command: z.string().optional(),
  args: z.array(z.string()).default([]),
  url: z.string().optional(),
  headers: z.record(z.string()).default({}),
  enabled: z.boolean().default(true),
});
export type McpServerConfig = z.infer<typeof McpServerConfigSchema>;

export const McpServerDtoSchema = McpServerConfigSchema.extend({
  status: z.enum(['disconnected', 'connecting', 'connected', 'error']),
  toolNames: z.array(z.string()),
  error: z.string().nullable(),
  protocolVersion: z.string().nullable(),
  connectedAt: z.string().nullable(),
  /** 接口永不回显 headers 里的凭证值。 */
  hasHeaders: z.boolean(),
});
export type McpServerDto = z.infer<typeof McpServerDtoSchema>;

export const UpsertMcpServerRequestSchema = McpServerConfigSchema.omit({
  id: true,
}).extend({ id: z.string().min(1).optional() });
export type UpsertMcpServerRequest = z.infer<
  typeof UpsertMcpServerRequestSchema
>;

/** 内置连接器目录：开箱可见、一键添加，但不会自动 spawn。 */
export const McpCatalogCategorySchema = z.enum([
  'reverse',
  'dev',
  'data',
  'automation',
]);
export type McpCatalogCategory = z.infer<typeof McpCatalogCategorySchema>;

export const McpCatalogEntrySchema = z.object({
  id: z.string(),
  name: z.string(),
  category: McpCatalogCategorySchema,
  description: z.string(),
  transport: McpTransportSchema,
  command: z.string().nullable(),
  args: z.array(z.string()),
  url: z.string().nullable(),
  /** 额外依赖说明；为空表示开箱可用 */
  requires: z.string().nullable(),
  docs: z.string().nullable(),
  installed: z.boolean(),
  installedId: z.string().nullable(),
});
export type McpCatalogEntry = z.infer<typeof McpCatalogEntrySchema>;

export const McpCatalogResponseSchema = z.object({
  entries: z.array(McpCatalogEntrySchema),
});
export type McpCatalogResponse = z.infer<typeof McpCatalogResponseSchema>;

export const SkillDtoSchema = z.object({
  name: z.string().min(1),
  description: z.string(),
  version: z.string().nullable(),
  allowedTools: z.array(z.string()),
  bodyChars: z.number().int(),
  resourceFiles: z.array(z.string()),
  enabled: z.boolean(),
  source: z.enum(['builtin', 'user']),
});
export type SkillDto = z.infer<typeof SkillDtoSchema>;

export const CapabilityToolDtoSchema = z.object({
  name: z.string(),
  description: z.string(),
  source: z.enum(['builtin', 'plugin', 'mcp', 'skill', 'subagent']),
  owner: z.string(),
  enabled: z.boolean(),
  permission: PermissionActionSchema,
  reason: z.string(),
});
export type CapabilityToolDto = z.infer<typeof CapabilityToolDtoSchema>;

export const CapabilitiesOverviewSchema = z.object({
  agents: z.array(AgentPresetSchema),
  currentAgentId: z.string(),
  tools: z.array(CapabilityToolDtoSchema),
  mcpServers: z.array(McpServerDtoSchema),
  skills: z.array(SkillDtoSchema),
  plugins: z.array(z.unknown()),
  hostVersion: z.string(),
});
export type CapabilitiesOverview = z.infer<
  typeof CapabilitiesOverviewSchema
>;

export const SetAgentRequestSchema = z.object({
  agentId: z.string().min(1),
});
export type SetAgentRequest = z.infer<typeof SetAgentRequestSchema>;

export const ToggleToolRequestSchema = z.object({
  name: z.string().min(1),
  enabled: z.boolean(),
});
export type ToggleToolRequest = z.infer<typeof ToggleToolRequestSchema>;

export const ToggleSkillRequestSchema = z.object({
  name: z.string().min(1),
  enabled: z.boolean(),
});
export type ToggleSkillRequest = z.infer<typeof ToggleSkillRequestSchema>;

export const SpawnSubagentRequestSchema = z.object({
  task: z.string().min(1),
  agentId: z.string().min(1).optional(),
});
export type SpawnSubagentRequest = z.infer<
  typeof SpawnSubagentRequestSchema
>;
