/**
 * 工具运行时上下文：让工具在执行时知道「当前是哪个会话」。
 *
 * 只放最小必要信息，不把 writer / db 句柄暴露给工具实现，
 * 避免单个工具拿到超出职责的能力。
 */
export interface ToolRuntime {
  sessionId: string;
  /** 本会话的项目目录（绝对路径）；缺省时工具回退到 env.workspaceRoot */
  workspaceDir?: string;
}

let current: ToolRuntime | null = null;

export function setToolRuntime(runtime: ToolRuntime | null): void {
  current = runtime;
}

export function currentToolRuntime(): ToolRuntime | null {
  return current;
}
