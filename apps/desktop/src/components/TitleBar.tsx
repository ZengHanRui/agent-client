import * as DropdownMenu from '@radix-ui/react-dropdown-menu';
import {
  Check,
  ChevronDown,
  GitBranch,
  Maximize2,
  Minus,
  Moon,
  PanelRightClose,
  PanelRightOpen,
  Pin,
  PinOff,
  PictureInPicture2,
  Square,
  SquareTerminal,
  Settings2,
  Sun,
  X,
} from 'lucide-react';
import { useAppStore } from '../store/useAppStore';
import { ModeBadge } from './ModeBadge';
import { IconButton } from './ui/IconButton';
import { formatTokens, cx } from '../lib/utils';
import type { Turn } from '../types';

const EMPTY_TURNS: Turn[] = [];

/** 标题栏里的竖向发丝线：用来分组，不用底色块。 */
function Hairline({ className }: { className?: string }) {
  return <span aria-hidden className={cx('h-4 w-px shrink-0 bg-line', className)} />;
}

/**
 * 用量读数。
 *
 * 原来是个带边框的药丸，和右侧一串图标挤在一起，看着像第二个按钮；
 * 现在去边框、缩小字号、数字用 muted、箭头用 faint，读起来是「状态」而不是「控件」。
 */
function TokenMeter() {
  const activeThreadId = useAppStore((state) => state.activeThreadId);
  const usage = useAppStore((state) => (state.activeThreadId ? state.usage[state.activeThreadId] : undefined));
  const turns = useAppStore((state) => state.turns[state.activeThreadId ?? ''] ?? EMPTY_TURNS);
  const lastTurn = turns[turns.length - 1];
  const value = usage ?? lastTurn?.usage;
  const running = lastTurn?.status === 'running';
  if (!activeThreadId) return null;
  return (
    <div
      className="mr-0.5 hidden items-center gap-3 font-mono text-[10px] tabular-nums lg:flex"
      title={`本会话用量 · 输入 ${formatTokens(value?.inputTokens)} / 输出 ${formatTokens(value?.outputTokens)}`}
      data-titlebar-usage
    >
      <span className="flex items-center gap-1.5">
        <span
          className={cx('h-1.5 w-1.5 rounded-full', running ? 'animate-pulse bg-ink' : 'bg-ink/30')}
          aria-hidden
        />
        <span className="text-faint">↑</span>
        <span className="text-muted">{formatTokens(value?.inputTokens)}</span>
      </span>
      <span className="flex items-center gap-1">
        <span className="text-faint">↓</span>
        <span className="text-muted">{formatTokens(value?.outputTokens)}</span>
      </span>
    </div>
  );
}

function ProjectSwitcher() {
  const projects = useAppStore((state) => state.projects);
  const activeThreadId = useAppStore((state) => state.activeThreadId);
  const threads = useAppStore((state) => state.threads);
  const active = threads.find((thread) => thread.id === activeThreadId);
  const project = projects.find((entry) => entry.id === active?.projectId) ?? projects[0];

  return (
    <DropdownMenu.Root>
      <DropdownMenu.Trigger asChild>
        <button
          className="app-no-drag group flex h-8 max-w-[220px] items-center gap-1.5 rounded-lg px-2 text-base font-medium text-ink transition-colors hover:bg-raised"
          data-titlebar-project
        >
          <span className="truncate">{project?.name ?? '未选择项目'}</span>
          <ChevronDown
            size={12}
            strokeWidth={2.2}
            className="shrink-0 text-faint transition-colors group-hover:text-muted"
          />
        </button>
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content
          align="start"
          sideOffset={6}
          className="z-50 w-72 rounded-panel border border-line bg-panel p-1 shadow-panel"
        >
          <div className="px-2 py-1.5 text-2xs uppercase tracking-[0.14em] text-faint">项目</div>
          {projects.map((entry) => (
            <DropdownMenu.Item
              key={entry.id}
              className="flex cursor-default items-center gap-2 rounded-md px-2 py-2 text-sm text-ink outline-none data-[highlighted]:bg-raised"
            >
              <SquareTerminal size={14} className="text-muted" />
              <span className="flex-1 truncate">{entry.name}</span>
              {entry.id === project?.id && <Check size={13} className="text-accent" />}
            </DropdownMenu.Item>
          ))}
          <DropdownMenu.Separator className="my-1 h-px bg-line" />
          <div className="truncate px-2 py-1 font-mono text-2xs text-faint">{project?.path}</div>
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}

export function TitleBar() {
  const threads = useAppStore((state) => state.threads);
  const activeThreadId = useAppStore((state) => state.activeThreadId);
  const floating = useAppStore((state) => state.floating);
  const alwaysOnTop = useAppStore((state) => state.alwaysOnTop);
  const theme = useAppStore((state) => state.theme);
  const toggleAlwaysOnTop = useAppStore((state) => state.toggleAlwaysOnTop);
  const toggleFloating = useAppStore((state) => state.toggleFloating);
  const setTheme = useAppStore((state) => state.setTheme);
  const setSettingsOpen = useAppStore((state) => state.setSettingsOpen);
  const windowAction = useAppStore((state) => state.windowAction);
  const panelOpen = useAppStore((state) => state.panelOpen);
  const setPanelOpen = useAppStore((state) => state.setPanelOpen);

  const thread = threads.find((entry) => entry.id === activeThreadId);
  const running = thread?.status === 'running';

  if (floating) {
    return (
      <header className="app-drag flex h-11 shrink-0 select-none items-center gap-2 border-b border-line bg-panel pl-3 pr-2">
        <div className="grid h-6 w-6 shrink-0 place-items-center rounded-[7px] bg-accent text-canvas">
          <SquareTerminal size={13} strokeWidth={2.3} />
        </div>
        <div className="min-w-0 flex-1">
          <div className="truncate text-base font-medium leading-5 text-ink">{thread?.title ?? 'Codex'}</div>
        </div>
        <span className="flex h-[19px] shrink-0 items-center gap-1 rounded-[5px] border border-line px-1.5 text-2xs text-muted">
          <Pin size={9} strokeWidth={2.2} className="text-accent" />
          置顶
        </span>
        <IconButton label="退出浮动模式" onClick={() => void toggleFloating()}>
          <Maximize2 size={13} />
        </IconButton>
        <IconButton label="关闭窗口" danger onClick={() => void windowAction('close')}>
          <X size={13} />
        </IconButton>
      </header>
    );
  }

  return (
    <header className="app-drag flex h-12 shrink-0 select-none items-center gap-2 border-b border-line bg-panel pl-3 pr-2">
      {/* 左：品牌 + 项目 + 分支。三层信息用字号和颜色分层，不靠分隔块堆砌 */}
      <div className="flex min-w-0 flex-1 items-center gap-1">
        <div
          className="app-no-drag grid h-7 w-7 shrink-0 place-items-center rounded-[8px] bg-accent text-canvas"
          aria-hidden
        >
          <SquareTerminal size={15} strokeWidth={2.2} />
        </div>
        <ProjectSwitcher />
        <Hairline className="mx-0.5" />
        <span
          className="hidden h-[22px] shrink-0 items-center gap-1 rounded-[6px] border border-line bg-raised/40 px-2 font-mono text-[10px] text-faint xl:flex"
          title={`分支 ${thread?.branch ?? 'main'}`}
        >
          <GitBranch size={9} strokeWidth={2.4} />
          {thread?.branch ?? 'main'}
        </span>
      </div>

      {/* 中：当前线程。标题与状态徽章同一基线，运行中用点而不是文字块 */}
      <div className="flex min-w-0 shrink-0 items-center gap-2 px-2">
        <span
          className="max-w-[min(42vw,380px)] truncate text-base font-medium tracking-[-0.01em] text-ink"
          title={thread?.title ?? undefined}
        >
          {thread?.title ?? 'Codex Desktop'}
        </span>
        {thread && <ModeBadge mode={thread.mode} compact />}
        {running && (
          <span className="flex shrink-0 items-center gap-1 text-2xs text-muted">
            <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-accent" aria-hidden />
            运行中
          </span>
        )}
      </div>

      {/* 右：用量（读数）｜视图开关｜窗口控制，三段之间只用发丝线 */}
      <div className="flex flex-1 items-center justify-end gap-0.5">
        <TokenMeter />
        <Hairline className="mx-1" />
        <IconButton
          label={alwaysOnTop ? '取消置顶' : '始终置顶'}
          active={alwaysOnTop}
          onClick={() => void toggleAlwaysOnTop()}
        >
          {alwaysOnTop ? <Pin size={14} /> : <PinOff size={14} />}
        </IconButton>
        <IconButton label="浮动窗口模式" onClick={() => void toggleFloating()}>
          <PictureInPicture2 size={14} />
        </IconButton>
        {/* 工作台开关从对话区顶部条搬到这里：对话区不再有那条横栏 */}
        <IconButton
          label={panelOpen ? '收起工作台' : '展开工作台'}
          dataAttr={{ 'data-workbench-toggle': '' }}
          onClick={() => setPanelOpen(!panelOpen)}
        >
          {panelOpen ? <PanelRightClose size={14} /> : <PanelRightOpen size={14} />}
        </IconButton>
        <IconButton
          label="设置"
          dataAttr={{ 'data-settings-trigger': '' }}
          onClick={() => setSettingsOpen(true)}
        >
          <Settings2 size={14} />
        </IconButton>
        <IconButton
          label={theme === 'dark' ? '切换到浅色' : '切换到深色'}
          onClick={() => setTheme(theme === 'dark' ? 'light' : 'dark')}
        >
          {theme === 'dark' ? <Sun size={14} /> : <Moon size={14} />}
        </IconButton>
        <Hairline className="mx-1" />
        <IconButton label="最小化" className="w-9" onClick={() => void windowAction('minimize')}>
          <Minus size={13} strokeWidth={2} />
        </IconButton>
        <IconButton label="最大化" className="w-9" onClick={() => void windowAction('maximize')}>
          <Square size={10} strokeWidth={2} />
        </IconButton>
        <IconButton label="关闭" danger className="w-9" onClick={() => void windowAction('close')}>
          <X size={13} strokeWidth={2} />
        </IconButton>
      </div>
    </header>
  );
}
