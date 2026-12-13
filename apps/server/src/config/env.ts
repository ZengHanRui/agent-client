import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import dotenv from 'dotenv';
import { z } from 'zod';

/** 统一以项目根为基准：数据目录、网页构建产物都从这里解析。 */
export const repoRoot = fileURLToPath(
  new URL('../../../../', import.meta.url),
);

dotenv.config({ path: resolve(repoRoot, '.env') });

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);

const EnvSchema = z.object({
  PORT: z.coerce.number().int().min(1).max(65535).default(3001),
  HOST: z
    .string()
    .min(1)
    .default('127.0.0.1')
    .refine((value) => LOOPBACK_HOSTS.has(value.toLowerCase()), {
      message:
        'HOST 只允许回环地址（127.0.0.1 / localhost / ::1）；出于密钥安全禁止绑定 0.0.0.0',
    }),
  DATA_DIR: z.string().min(1).default('data'),
  DB_PATH: z.string().min(1).default('data/agent.db'),
  SECRET_STORE: z.enum(['plain', 'encrypted']).default('plain'),
  LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
  UPSTREAM_TIMEOUT_MS: z.coerce.number().int().min(1000).default(60_000),
  /** Agent 文件工具的沙箱根目录；默认项目根，可指向别的代码仓库。空串视为未设置。 */
  WORKSPACE_ROOT: z.preprocess(
    (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
    z.string().min(1).optional(),
  ),
  /** 历史消息的 token 预算；超出后保留首条 + 最近若干轮。 */
  CONTEXT_TOKENS: z.coerce.number().int().min(2000).max(1_000_000).default(32_000),
  /** 工具审批等待秒数；超时按拒绝处理。 */
  APPROVAL_TIMEOUT_MS: z.coerce.number().int().min(5000).max(600_000).default(120_000),
  /** 远程插件市场注册源，逗号分隔（如 https://example.com/dsh-market.json）。 */
  PLUGIN_REGISTRY_URL: z.preprocess(
    (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
    z.string().optional(),
  ),
});

const parsed = EnvSchema.safeParse(process.env);

if (!parsed.success) {
  console.error(
    '[config] 环境变量校验失败:',
    JSON.stringify(parsed.error.flatten().fieldErrors, null, 2),
  );
  throw new Error('环境变量不合法，服务拒绝启动');
}

export const env = Object.freeze({
  port: parsed.data.PORT,
  host: parsed.data.HOST,
  repoRoot,
  dataDir: resolve(repoRoot, parsed.data.DATA_DIR),
  dbPath: resolve(repoRoot, parsed.data.DB_PATH),
  secretStore: parsed.data.SECRET_STORE,
  logLevel: parsed.data.LOG_LEVEL,
  upstreamTimeoutMs: parsed.data.UPSTREAM_TIMEOUT_MS,
  workspaceRoot: resolve(repoRoot, parsed.data.WORKSPACE_ROOT ?? '.'),
  contextTokens: parsed.data.CONTEXT_TOKENS,
  approvalTimeoutMs: parsed.data.APPROVAL_TIMEOUT_MS,
  pluginRegistryUrls: (parsed.data.PLUGIN_REGISTRY_URL ?? '')
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item.length > 0),
  schemaVersion: '4-plugins-facts',
});

export type AppEnv = typeof env;
