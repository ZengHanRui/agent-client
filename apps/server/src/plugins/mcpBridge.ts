import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { McpServerConfig, PluginDto } from '@agent/shared';

/**
 * 把真实 DSH 插件声明里的 stdio MCP 入口转成一条 MCP server 配置。
 *
 * 声明式插件（本客户端只解析 JSON）本身不会有工具实现；真实 npm 包通常
 * 在 package.json 的 bin 里提供一个 `*-mcp` 的 stdio server。
 * 这条配置让插件工具通过**独立进程**真正生效，且只有用户在界面上
 * 显式点「接入 MCP」后才会创建 / 启动，不自动 spawn 任何第三方代码。
 */

const obj = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

const str = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;

export interface PluginMcpPlan {
  config: McpServerConfig;
  note: string;
}

function sanitize(input: string): string {
  return input.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 48);
}

export function planMcpForPlugin(plugin: PluginDto): PluginMcpPlan | null {
  const entries = plugin.integrations ?? [];
  const hit = entries
    .map((item) => /^mcp:stdio:([^=]+)=(.*)$/.exec(item))
    .find((match) => match !== null);
  if (!hit) return null;

  const binName = str(hit[1]);
  const binPath = str(hit[2]);
  if (!binName) return null;

  let npmName: string | undefined;
  try {
    const raw = JSON.parse(readFileSync(join(plugin.sourceDir, 'plugin.json'), 'utf8')) as unknown;
    npmName = str(obj(obj(raw)['x-awesome']).npm);
  } catch {
    // 宣言缺失：仍可用 node 直接跑 bin（若用户已自行放置代码）
  }

  const config: McpServerConfig = {
    id: `mcp-plugin-${sanitize(plugin.id)}`,
    name: `${plugin.name} · MCP`,
    transport: 'stdio',
    ...(npmName
      ? { command: 'npx', args: ['-y', '-p', npmName, binName] }
      : { command: 'node', args: [binPath ?? `${binName}.js`] }),
    headers: {},
    enabled: true,
  };

  const note = npmName
    ? `将以独立进程运行 npx -y -p ${npmName} ${binName}；首次连接需要能访问 npm registry`
    : `未记录 npm 包名，将尝试运行 ${binPath ?? `${binName}.js`}；如本地没有插件代码请改用 npx 方式`;
  return { config, note };
}
