import { FolderOpen, GitPullRequest, Globe, MessagesSquare, SquareTerminal } from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import type { WorkbenchTab } from '../types';

/**
 * 右侧工作台页签定义。放在独立模块（而不是 WorkbenchTabs.tsx）是为了满足
 * react-refresh/only-export-components：组件文件只导出组件，热更新边界才干净。
 */
export const WORKBENCH_TABS: Array<{
  id: WorkbenchTab;
  label: string;
  icon: LucideIcon;
}> = [
  { id: 'files', label: '文件', icon: FolderOpen },
  { id: 'side-chat', label: '侧聊', icon: MessagesSquare },
  { id: 'review', label: '审阅', icon: GitPullRequest },
  { id: 'terminal', label: '终端', icon: SquareTerminal },
  { id: 'browser', label: '浏览器', icon: Globe },
];
