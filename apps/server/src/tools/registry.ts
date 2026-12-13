import type { ToolDefinition } from '../providers/types.js';

export interface ToolHandler {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  execute(args: Record<string, unknown>): Promise<unknown> | unknown;
}

const handlers = new Map<string, ToolHandler>();

export function registerTool(handler: ToolHandler): void {
  handlers.set(handler.name, handler);
}

/** 插件热重载时回收它注册过的工具，避免残留（Cordis 式可逆副作用的最小实现）。 */
export function unregisterTool(name: string): void {
  handlers.delete(name);
}

export function getTool(name: string): ToolHandler | undefined {
  return handlers.get(name);
}

export function listToolNames(): string[] {
  return [...handlers.keys()];
}

/** 全量工具定义（不做裁剪），供能力层按 Agent 预设过滤。 */
export function allToolDefinitions(): ToolDefinition[] {
  return [...handlers.entries()].map(([name, handler]) => ({
    name,
    description: handler.description,
    parameters: handler.parameters,
  }));
}

export function allToolNames(): string[] {
  return [...handlers.keys()];
}

/** 按配置面板里的开关，序列化成各家协议需要的 tools 定义。 */
export function enabledToolDefinitions(enabled: string[]): ToolDefinition[] {
  return [...handlers.entries()]
    .filter(([name]) => enabled.includes(name))
    .map(([name, handler]) => ({
      name,
      description: handler.description,
      parameters: handler.parameters,
    }));
}
