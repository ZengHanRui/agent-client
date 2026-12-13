import { z } from 'zod';
import { ErrorCodeSchema } from './errors.js';

/** 本阶段设置：单个供应商三要素 + 协议类型 + 研究模式。 */
export const SettingsDtoSchema = z.object({
  baseUrl: z.string(),
  kind: z.enum(['openai-compatible', 'anthropic', 'ollama']),
  model: z.string(),
  hasApiKey: z.boolean(),
  keyTail: z.string().nullable(),
  /** 研究模式：为授权安全研究建立上下文，让合法逆向/取证任务不被误判为恶意 */
  researchMode: z.boolean(),
  updatedAt: z.string().nullable(),
});
export type SettingsDto = z.infer<typeof SettingsDtoSchema>;

/** apiKey 省略 = 不修改；传空字符串 = 清除（保留明文存储口径）。 */
export const UpdateSettingsRequestSchema = z.object({
  baseUrl: z.string().url().max(2048),
  kind: z.enum(['openai-compatible', 'anthropic', 'ollama']).default('openai-compatible'),
  apiKey: z.string().max(4096).optional(),
  model: z.string().min(1).max(120),
  /** 省略 = 保持原值 */
  researchMode: z.boolean().optional(),
});
export type UpdateSettingsRequest = z.infer<
  typeof UpdateSettingsRequestSchema
>;

export const TestConnectionResponseSchema = z.object({
  ok: z.boolean(),
  code: ErrorCodeSchema.optional(),
  message: z.string(),
  model: z.string().optional(),
});
export type TestConnectionResponse = z.infer<
  typeof TestConnectionResponseSchema
>;

export const ModelsResponseSchema = z.object({
  models: z.array(z.string()),
  source: z.enum(['remote', 'static']),
  message: z.string().optional(),
});
export type ModelsResponse = z.infer<typeof ModelsResponseSchema>;


/** 团队会话的成员：每个成员有独立角色与系统提示词，共用同一段群聊历史。 */
export const TeamMemberSchema = z.object({
  id: z.string().min(1).max(32),
  name: z.string().min(1).max(24),
  role: z.string().min(1).max(32),
  emoji: z.string().min(1).max(8),
  /** 该成员的角色设定；与工作区/技能提示词一起组成 system prompt */
  systemPrompt: z.string().min(1).max(4000),
  isLead: z.boolean().default(false),
});
export type TeamMember = z.infer<typeof TeamMemberSchema>;

export const TeamSchema = z.object({
  name: z.string().min(1).max(40),
  members: z.array(TeamMemberSchema).min(1).max(6),
});
export type Team = z.infer<typeof TeamSchema>;

/** 消息作者（仅团队会话的助手消息有值；用户消息为 null）。 */
export const MessageAuthorSchema = TeamMemberSchema.pick({
  id: true,
  name: true,
  role: true,
  emoji: true,
});
export type MessageAuthor = z.infer<typeof MessageAuthorSchema>;

/** 最小闭环的会话 DTO。 */
export const SimpleSessionSchema = z.object({
  id: z.string().uuid(),
  title: z.string(),
  agentConfigId: z.string().uuid().nullable(),
  /** 置顶到侧栏顶部；不参与 updated_at 排序 */
  pinned: z.boolean(),
  messageCount: z.number().int(),
  createdAt: z.string(),
  updatedAt: z.string(),
  /** solo=普通单 Agent 会话；team=群聊式团队会话 */
  kind: z.enum(['solo', 'team']).default('solo'),
  /** 团队配置；solo 会话为 null */
  team: TeamSchema.nullable().default(null),
  /** 本会话的项目目录（绝对路径）；null 表示使用服务端默认工作区 */
  workspaceDir: z.string().nullable().default(null),
});
export type SimpleSession = z.infer<typeof SimpleSessionSchema>;

export const CreateSessionRequestSchema = z.object({
  title: z.string().min(1).max(120).optional(),
  /** 传 team 则创建群聊式团队会话 */
  team: TeamSchema.optional(),
  /** 项目目录绝对路径；省略或空串表示使用默认工作区 */
  workspaceDir: z.string().max(1024).optional(),
});
export type CreateSessionRequest = z.infer<
  typeof CreateSessionRequestSchema
>;

/** 设置会话的项目目录；null 表示恢复默认工作区。 */
export const SetSessionWorkspaceRequestSchema = z.object({
  workspaceDir: z.string().max(1024).nullable(),
});
export type SetSessionWorkspaceRequest = z.infer<
  typeof SetSessionWorkspaceRequestSchema
>;

export const RenameSessionRequestSchema = z.object({
  title: z.string().min(1).max(120),
});

export const PinSessionRequestSchema = z.object({
  pinned: z.boolean(),
});
export type PinSessionRequest = z.infer<typeof PinSessionRequestSchema>;

export type RenameSessionRequest = z.infer<
  typeof RenameSessionRequestSchema
>;

/** 最小闭环的消息 DTO。 */
/** 单条助手消息的真实 token 用量。 */
export const MessageUsageSchema = z.object({
  promptTokens: z.number().int(),
  completionTokens: z.number().int(),
  /** 思考阶段耗时（毫秒）；非推理模型或历史数据没有该字段 */
  reasoningMs: z.number().int().nonnegative().optional(),
});
export type MessageUsage = z.infer<typeof MessageUsageSchema>;

export const SimpleMessageSchema = z.object({
  id: z.string().uuid(),
  sessionId: z.string().uuid(),
  seq: z.number().int(),
  role: z.enum(['user', 'assistant']),
  content: z.string(),
  status: z.enum(['streaming', 'complete', 'interrupted', 'error']),
  errorCode: z.string().nullable(),
  fileIds: z.array(z.string().uuid()),
  createdAt: z.string(),
  /** 助手消息的真实思考全文（可折叠回看）；非推理模型为空 */
  reasoning: z.string().optional(),
  /** 助手消息的真实 token 用量 */
  usage: MessageUsageSchema.optional(),
  /** 团队会话里这条回复的发言人；solo 会话为 null */
  author: MessageAuthorSchema.nullable().optional(),
});
export type SimpleMessage = z.infer<typeof SimpleMessageSchema>;

/** 对话回退：删除锚点消息（含/不含）及其之后的全部历史。 */
export const RewindSessionRequestSchema = z.object({
  messageId: z.string().uuid(),
  /** true=连锚点一起删（编辑重发）；false=保留锚点，只删它之后的（保留到此） */
  includeAnchor: z.boolean().default(false),
});
export type RewindSessionRequest = z.infer<typeof RewindSessionRequestSchema>;

export const RewindSessionResponseSchema = z.object({
  ok: z.boolean(),
  sessionId: z.string().uuid(),
  removedMessages: z.number().int(),
  removedToolCalls: z.number().int(),
  /** 回退后的完整消息列表，前端无需再拉一次 */
  messages: z.array(SimpleMessageSchema),
});
export type RewindSessionResponse = z.infer<typeof RewindSessionResponseSchema>;

/** SSE 帧 payload。 */
/** 上下文占用的分段统计；前端用它画堆叠条与占比列表。 */
export const ContextSegmentSchema = z.object({
  key: z.enum(['system', 'skills', 'files', 'tools', 'mcp', 'messages']),
  label: z.string(),
  tokens: z.number().int().nonnegative(),
});
export type ContextSegment = z.infer<typeof ContextSegmentSchema>;

export const ContextUsageSchema = z.object({
  /** 全部注入项之和（系统提示词 + 工具 + 消息 …），不是某一项 */
  total: z.number().int().nonnegative(),
  budget: z.number().int().positive(),
  /** total / budget，保留一位小数；超预算时可大于 100 */
  percent: z.number().min(0).max(1000),
  segments: z.array(ContextSegmentSchema),
  messageCount: z.number().int().nonnegative(),
  toolCount: z.number().int().nonnegative(),
  /** 本轮被裁剪掉的消息条数 */
  trimmedCount: z.number().int().nonnegative(),
});
export type ContextUsage = z.infer<typeof ContextUsageSchema>;

/** 上下文窗口的可选档位，前后端共用同一份。 */
export const CONTEXT_BUDGET_PRESETS = [32_000, 128_000, 200_000, 1_000_000] as const;
export type ContextBudgetPreset = (typeof CONTEXT_BUDGET_PRESETS)[number];

export const SetContextBudgetRequestSchema = z.object({
  contextTokens: z.number().int().min(2_000).max(2_000_000),
});
export type SetContextBudgetRequest = z.infer<
  typeof SetContextBudgetRequestSchema
>;

export const SimpleMetaSchema = z.object({
  messageId: z.string().uuid(),
  model: z.string(),
  providerKind: z.enum(['openai-compatible', 'anthropic', 'ollama']),
  round: z.number().int(),
  contextTokens: z.number().int().optional(),
  contextBudget: z.number().int().optional(),
  contextUsage: ContextUsageSchema.optional(),
  /** 团队会话的发言人 */
  author: MessageAuthorSchema.optional(),
});
export type SimpleMeta = z.infer<typeof SimpleMetaSchema>;

export const SimpleDeltaSchema = z.object({
  text: z.string(),
});
export type SimpleDelta = z.infer<typeof SimpleDeltaSchema>;

/** 实时思考片段（与正文 delta 分离，前端可独立折叠/缩放）。 */
export const SimpleReasoningSchema = z.object({
  text: z.string(),
});
export type SimpleReasoning = z.infer<typeof SimpleReasoningSchema>;

/** 模型用量帧：本轮增量 + 会话累计，服务端按轮累加后下发。 */
export const SimpleUsageSchema = z.object({
  promptTokens: z.number().int(),
  completionTokens: z.number().int(),
  /** 本轮（本次用户提问，含多轮工具往返）累计，服务端累加。 */
  totalPromptTokens: z.number().int().optional(),
  totalCompletionTokens: z.number().int().optional(),
});
export type SimpleUsage = z.infer<typeof SimpleUsageSchema>;

export const SimpleToolSchema = z.object({
  toolCallId: z.string().uuid(),
  phase: z.enum(['start', 'args', 'result', 'error']),
  toolName: z.string(),
  round: z.number().int(),
  arguments: z.record(z.unknown()).optional(),
  result: z.unknown().optional(),
  error: z.string().optional(),
  durationMs: z.number().int().optional(),
});
export type SimpleTool = z.infer<typeof SimpleToolSchema>;

export const SimpleTodoSchema = z.object({
  id: z.string(),
  content: z.string(),
  status: z.enum(['pending', 'in_progress', 'completed']),
});
export type SimpleTodo = z.infer<typeof SimpleTodoSchema>;

export const SimpleTodoPayloadSchema = z.object({
  items: z.array(SimpleTodoSchema),
});
export type SimpleTodoPayload = z.infer<typeof SimpleTodoPayloadSchema>;

export const SimpleApprovalSchema = z.object({
  approvalId: z.string(),
  toolName: z.string(),
  arguments: z.record(z.unknown()),
  expiresAt: z.string(),
});
export type SimpleApproval = z.infer<typeof SimpleApprovalSchema>;

export const SimpleDoneSchema = z.object({
  messageId: z.string().uuid(),
  status: z.enum(['complete', 'interrupted', 'error']),
  finishReason: z.enum(['stop', 'aborted', 'error', 'tool_limit', 'cache_hit']),
  /** 整轮真实 token 汇总（服务端累加），作为 UI 最终统计口径。 */
  promptTokens: z.number().int().optional(),
  completionTokens: z.number().int().optional(),
});
export type SimpleDone = z.infer<typeof SimpleDoneSchema>;

export const SimpleErrorSchema = z.object({
  code: ErrorCodeSchema,
  message: z.string(),
  retryable: z.boolean(),
});
export type SimpleError = z.infer<typeof SimpleErrorSchema>;

/** ───────── Agent 配置 ───────── */
export const ReasoningEffortSchema = z.enum(['off', 'low', 'medium', 'high']);
export type ReasoningEffort = z.infer<typeof ReasoningEffortSchema>;

export const AgentConfigSchema = z.object({
  id: z.string().uuid(),
  name: z.string(),
  systemPrompt: z.string(),
  model: z.string().nullable(),
  temperature: z.number().min(0).max(2),
  maxRounds: z.number().int().min(1).max(32),
  enabledTools: z.array(z.string()),
  /** 思考强度：off 不发送该参数；其余透传给支持 reasoning 的模型 */
  reasoningEffort: ReasoningEffortSchema,
  isDefault: z.boolean(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type AgentConfig = z.infer<typeof AgentConfigSchema>;

export const UpdateAgentConfigBodySchema = z.object({
  name: z.string().min(1).max(80).optional(),
  systemPrompt: z.string().max(20000).optional(),
  model: z.string().max(120).nullable().optional(),
  temperature: z.number().min(0).max(2).optional(),
  maxRounds: z.number().int().min(1).max(32).optional(),
  enabledTools: z.array(z.string()).optional(),
  reasoningEffort: ReasoningEffortSchema.optional(),
});
export type UpdateAgentConfigBody = z.infer<
  typeof UpdateAgentConfigBodySchema
>;

/** ───────── 工具调用 ───────── */
export const SimpleToolCallSchema = z.object({
  id: z.string().uuid(),
  messageId: z.string().uuid(),
  sessionId: z.string().uuid(),
  toolName: z.string(),
  arguments: z.record(z.unknown()),
  result: z.unknown().nullable(),
  status: z.enum(['pending', 'running', 'success', 'error']),
  error: z.string().nullable(),
  round: z.number().int(),
  durationMs: z.number().int().nullable(),
  startedAt: z.string(),
  finishedAt: z.string().nullable(),
});
export type SimpleToolCall = z.infer<typeof SimpleToolCallSchema>;

/** ───────── 文件上传（JSON + Base64，避免引入 multipart 依赖）───────── */
export const UploadFileRequestSchema = z.object({
  name: z.string().min(1).max(255),
  mimeType: z.string().min(1).max(200),
  dataBase64: z.string().min(1),
  sessionId: z.string().uuid().nullable().optional(),
});
export type UploadFileRequest = z.infer<typeof UploadFileRequestSchema>;

export const SimpleFileSchema = z.object({
  id: z.string().uuid(),
  sessionId: z.string().uuid().nullable(),
  name: z.string(),
  mimeType: z.string(),
  size: z.number().int(),
  status: z.enum(['ready', 'failed']),
  hasExtractedText: z.boolean(),
  createdAt: z.string(),
});
export type SimpleFile = z.infer<typeof SimpleFileSchema>;
