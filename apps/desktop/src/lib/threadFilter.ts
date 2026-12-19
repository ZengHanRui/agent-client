import type { Project, Thread } from '../types';

/**
 * 侧栏按当前项目过滤会话。
 *
 * 规则：
 *  - `thread.projectId === activeProjectId` → 显示；
 *  - `projectId` 不在项目清单里的历史线程（例如早期默认的 `'local'`）→ 一律显示，
 *    否则升级后老会话会从列表里凭空消失；
 *  - 其余项目 → 隐藏。
 *
 * 抽成纯函数是为了能直接跑回归（`data/project-switch-check.mjs`），
 * 组件里只做一次调用。
 */
export function filterThreadsByProject(
  threads: Thread[],
  projects: Project[],
  activeProjectId: string | null | undefined,
): Thread[] {
  const known = new Set(projects.map((project) => project.id));
  return threads.filter(
    (thread) => thread.projectId === activeProjectId || !known.has(thread.projectId),
  );
}
