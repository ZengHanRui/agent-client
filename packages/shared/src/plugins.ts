import { z } from 'zod';

/**
 * DSH（DeepSeek Harness）插件兼容层契约。
 *
 * 背景：DSH「一切皆插件」，插件清单字段在不同 host 版本里叫法不一致
 * （version / api_version / apiVersion / engines.dsh / peerDependencies），
 * 且 0.1 / 0.2 迭代频繁、host 会以 incompatible-version 拒绝加载旧插件。
 * 本客户端的策略是：归一化 → 版本协商 → 适配器路由 → 未知版本隔离降级，
 * 永不因「版本不匹配」直接把主程序拖崩。
 */

/** 归一化后的协议代际。unknown 不等于拒绝，进入隔离兼容模式。 */
export const PluginApiVersionSchema = z.enum([
  'legacy', // 0.1.x 之前：只有 version 字段
  'v1', // 0.1.x：api_version / dshVersion
  'v2', // 0.2.x：apiVersion + peerRanges / engines.dsh
  'v3', // 后续版本：engines + capabilities + extensionPoints
  'unknown',
]);
export type PluginApiVersion = z.infer<typeof PluginApiVersionSchema>;

export const PluginCompatStatusSchema = z.enum([
  'compatible', // 明确落在兼容矩阵内
  'unverified', // 未声明 / 未知代际，隔离运行，功能可用但标记未验证
  'exempted', // 用户显式豁免的精确版本
  'incompatible', // 声明的 host 范围与当前 host 明确冲突（仍不拒绝加载，只禁用工具）
  'disabled', // 用户手动停用
  'load_error', // 单个插件解析/加载失败（隔离，不影响其它插件）
]);
export type PluginCompatStatus = z.infer<typeof PluginCompatStatusSchema>;

/** 归一化之后的清单，前端与服务端只认这一种形状。 */
export const PluginManifestSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  version: z.string().min(1),
  apiVersion: PluginApiVersionSchema,
  /** 声明的 host 版本范围原文（可能多条），保留用于诊断展示。 */
  declaredHostRanges: z.array(z.string()),
  /** 原始字段名 → 归一化字段名 的映射轨迹，便于排障。 */
  fieldTrace: z.array(z.string()),
  /** 真实 DSH 包的集成线索：stdio MCP / cordis patch / client inject */
  integrations: z.array(z.string()).default([]),
  description: z.string().default(''),
  tools: z
    .array(
      z.object({
        name: z.string().min(1),
        description: z.string().default(''),
        parameters: z.record(z.unknown()).default({}),
        /** 可选桥接端点；未配置时执行返回 bridge:unconfigured 结构化结果。 */
        endpoint: z.string().optional(),
      }),
    )
    .default([]),
  extensionPoints: z.array(z.string()).default([]),
  sourceDir: z.string(),
});
export type PluginManifest = z.infer<typeof PluginManifestSchema>;

export const PluginDtoSchema = PluginManifestSchema.extend({
  status: PluginCompatStatusSchema,
  reason: z.string(),
  enabled: z.boolean(),
  /** 是否命中显式豁免。 */
  exempted: z.boolean(),
  loadedAt: z.string().nullable(),
  error: z.string().nullable(),
});
export type PluginDto = z.infer<typeof PluginDtoSchema>;

export const PluginListResponseSchema = z.object({
  hostVersion: z.string(),
  supportedApiVersions: z.array(PluginApiVersionSchema),
  plugins: z.array(PluginDtoSchema),
});
export type PluginListResponse = z.infer<typeof PluginListResponseSchema>;

export const SetPluginEnabledRequestSchema = z.object({
  id: z.string().min(1),
  enabled: z.boolean(),
});
export type SetPluginEnabledRequest = z.infer<
  typeof SetPluginEnabledRequestSchema
>;

export const ExemptPluginRequestSchema = z.object({
  id: z.string().min(1),
  /** 精确豁免某个 host 版本，不做范围放行。 */
  exempt: z.boolean(),
});
export type ExemptPluginRequest = z.infer<typeof ExemptPluginRequestSchema>;

export const PluginInvokeRequestSchema = z.object({
  id: z.string().min(1),
  toolName: z.string().min(1),
  arguments: z.record(z.unknown()).default({}),
});
export type PluginInvokeRequest = z.infer<typeof PluginInvokeRequestSchema>;

export const PluginInvokeResponseSchema = z.object({
  ok: z.boolean(),
  result: z.unknown().optional(),
  error: z.string().optional(),
  bridged: z.boolean(),
});
export type PluginInvokeResponse = z.infer<
  typeof PluginInvokeResponseSchema
>;

/** ───────── 插件市场 ───────── */

export const PluginMarketCategorySchema = z.enum([
  // 内置精选目录使用的七类
  'search', // 检索与抓取
  'reverse', // 逆向与二进制
  'dev', // 代码 / Git / 接口
  'data', // 数据库 / 文档解析
  'automation', // 浏览器 / 沙箱执行
  'knowledge', // 记忆 / 知识库
  'ui', // 界面与主题
  // Awesome DSH 社区源的分类（awesome-dsh-plugin.com，dev/ui 与上面复用）
  'agi', // AGI 架构探索
  'usage', // 用量与计费
  'theme', // 主题与外观
  'model', // 模型与账号接入
  'identity', // 身份与通信
  'session', // 会话与消息
  'memory', // 记忆
  'tools', // 工具与能力
  'workflow', // 工作流与自动化
  'skill', // 技能包
  'notify', // 通知与集成
  'fun', // 娱乐
  'remote', // 远程与移动端
  'security', // 安全与权限
  'browser', // 浏览器与网页
  'docs', // 文档与渲染
  'vision', // 视觉与多模态
  'git', // Git 与代码评审
  'voice', // 语音与音频
  'market', // 插件市场与管理
  'wsl', // WSL 与 Windows 互操作
]);
export type PluginMarketCategory = z.infer<typeof PluginMarketCategorySchema>;

/** 市场条目的工具摘要（不含参数详情，列表页够用）。 */
export const PluginMarketToolSchema = z.object({
  name: z.string(),
  description: z.string(),
  /** 是否声明了 HTTP 桥接端点；未声明时安装后调用返回 bridge:unconfigured。 */
  bridged: z.boolean(),
});
export type PluginMarketTool = z.infer<typeof PluginMarketToolSchema>;

export const PluginMarketEntrySchema = z.object({
  id: z.string(),
  name: z.string(),
  version: z.string(),
  apiVersion: PluginApiVersionSchema,
  category: PluginMarketCategorySchema,
  description: z.string(),
  author: z.string().nullable(),
  homepage: z.string().nullable(),
  tags: z.array(z.string()),
  tools: z.array(PluginMarketToolSchema),
  hostRanges: z.array(z.string()),
  /** 额外依赖说明；null 表示装完即可用 */
  requires: z.string().nullable(),
  /** 内置精选（人工维护）为 true，远程注册源为 false */
  verified: z.boolean(),
  registry: z.string(),
  /** 社区热度信号；内置精选与普通远程源为 null */
  stars: z.number().int().nullable(),
  downloads: z.number().int().nullable(),
  /** 图标 URL（仅 http(s)）；null 时前端用首字母占位 */
  icon: z.string().nullable(),
  installed: z.boolean(),
  installedVersion: z.string().nullable(),
  /** 已安装且版本不同 */
  updatable: z.boolean(),
  /** 目录被同名手放插件占用等情况下为 false */
  installable: z.boolean(),
  blockedReason: z.string().nullable(),
});
export type PluginMarketEntry = z.infer<typeof PluginMarketEntrySchema>;

export const PluginRegistryStatusSchema = z.object({
  id: z.string(),
  label: z.string(),
  url: z.string().nullable(),
  kind: z.enum(['builtin', 'remote']),
  ok: z.boolean(),
  count: z.number().int(),
  error: z.string().nullable(),
  removable: z.boolean(),
  /** 大源首次/过期时在后台拉取，true 表示当前展示的是旧缓存或空 */
  syncing: z.boolean().optional(),
});
export type PluginRegistryStatus = z.infer<typeof PluginRegistryStatusSchema>;

export const PluginMarketResponseSchema = z.object({
  entries: z.array(PluginMarketEntrySchema),
  registries: z.array(PluginRegistryStatusSchema),
});
export type PluginMarketResponse = z.infer<typeof PluginMarketResponseSchema>;

export const InstallPluginRequestSchema = z.object({
  id: z.string().min(1),
  /** 已安装且版本相同也重新写盘（用于修复损坏清单） */
  force: z.boolean().default(false),
});
export type InstallPluginRequest = z.infer<typeof InstallPluginRequestSchema>;

export const InstallPluginResponseSchema = z.object({
  ok: z.boolean(),
  id: z.string(),
  name: z.string(),
  version: z.string(),
  dir: z.string(),
  replaced: z.boolean(),
  loaded: z.number().int(),
  errors: z.number().int(),
  tools: z.array(z.string()),
});
export type InstallPluginResponse = z.infer<
  typeof InstallPluginResponseSchema
>;

export const UninstallPluginRequestSchema = z.object({
  id: z.string().min(1),
});
export type UninstallPluginRequest = z.infer<
  typeof UninstallPluginRequestSchema
>;

export const UninstallPluginResponseSchema = z.object({
  ok: z.boolean(),
  id: z.string(),
  removedDir: z.string(),
});
export type UninstallPluginResponse = z.infer<
  typeof UninstallPluginResponseSchema
>;

export const AddPluginRegistryRequestSchema = z.object({
  url: z.string().url(),
  label: z.string().trim().max(40).optional(),
});
export type AddPluginRegistryRequest = z.infer<
  typeof AddPluginRegistryRequestSchema
>;

export const RemovePluginRegistryRequestSchema = z.object({
  id: z.string().min(1),
});
export type RemovePluginRegistryRequest = z.infer<
  typeof RemovePluginRegistryRequestSchema
>;

/** 插件运行时配置：全局桥接基址 + 宽松兼容模式。 */
export const PluginRuntimeConfigSchema = z.object({
  bridgeBaseUrl: z.string(),
  permissiveCompat: z.boolean(),
});
export type PluginRuntimeConfig = z.infer<typeof PluginRuntimeConfigSchema>;
