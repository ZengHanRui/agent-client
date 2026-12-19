import {
  Check,
  ChevronRight,
  Folder,
  FolderOpen,
  GitBranch,
  Pencil,
  Pin,
  PinOff,
  Plug,
  Plus,
  Puzzle,
  Search,
  Trash2,
  X,
} from 'lucide-react';
import { useState } from 'react';
import { useAppStore } from '../store/useAppStore';
import { ModeDot } from './ModeBadge';
import { cx } from '../lib/utils';
import { filterThreadsByProject } from '../lib/threadFilter';
import type { Thread } from '../types';

interface DragHandlers {
  draggingId: string | null;
  dropBeforeId: string | null;
  onDragStart: (id: string) => void;
  onDragOverRow: (id: string) => void;
  onDropRow: (id: string) => void;
  onDragEnd: () => void;
}

function ThreadRow({ thread, drag }: { thread: Thread; drag: DragHandlers }) {
  const activeThreadId = useAppStore((state) => state.activeThreadId);
  const selectThread = useAppStore((state) => state.selectThread);
  const togglePin = useAppStore((state) => state.togglePin);
  const renameThread = useAppStore((state) => state.renameThread);
  const deleteThreads = useAppStore((state) => state.deleteThreads);
  const selectionMode = useAppStore((state) => state.selectionMode);
  const selected = useAppStore((state) => state.selectedThreadIds.includes(thread.id));
  const toggleSelected = useAppStore((state) => state.toggleSelected);

  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(thread.title);
  const active = thread.id === activeThreadId;
  const dragging = drag.draggingId === thread.id;
  const dropBefore = drag.dropBeforeId === thread.id && drag.draggingId !== thread.id;

  const commitRename = () => {
    setEditing(false);
    const clean = draft.trim();
    if (clean && clean !== thread.title) void renameThread(thread.id, clean);
    else setDraft(thread.title);
  };

  return (
    <div
      data-thread-id={thread.id}
      data-thread-project={thread.projectId}
      data-thread-active={active && !selectionMode ? 'true' : 'false'}
      data-thread-dragging={dragging ? 'true' : 'false'}
      data-thread-drop-before={dropBefore ? 'true' : 'false'}
      role="button"
      tabIndex={0}
      // 拖拽排序：draggable + select-none。之前没有 draggable，按下移动只会选中文本。
      draggable={!selectionMode && !editing}
      onDragStart={(event) => {
        if (selectionMode || editing) return;
        // 先落状态：不依赖 dataTransfer 是否可写（合成事件里它可能只读）
        drag.onDragStart(thread.id);
        try {
          event.dataTransfer.effectAllowed = 'move';
          event.dataTransfer.setData('text/plain', thread.id);
        } catch {
          /* 某些环境没有可写 dataTransfer，不影响内部排序 */
        }
      }}
      onDragOver={(event) => {
        if (!drag.draggingId || drag.draggingId === thread.id) return;
        event.preventDefault();
        try {
          event.dataTransfer.dropEffect = 'move';
        } catch {
          /* 同上 */
        }
        drag.onDragOverRow(thread.id);
      }}
      onDrop={(event) => {
        if (!drag.draggingId) return;
        event.preventDefault();
        drag.onDropRow(thread.id);
      }}
      onDragEnd={() => drag.onDragEnd()}
      onClick={() => (selectionMode ? toggleSelected(thread.id) : void selectThread(thread.id))}
      onKeyDown={(event) => {
        if (event.key !== 'Enter') return;
        if (selectionMode) toggleSelected(thread.id);
        else void selectThread(thread.id);
      }}
      className={cx(
        'group relative w-full cursor-pointer select-none rounded-card border px-2.5 py-2 text-left transition-colors',
        active && !selectionMode
          ? 'border-line bg-raised shadow-[0_1px_0_rgba(255,255,255,0.03)_inset]'
          : 'border-transparent hover:border-line hover:bg-raised/60',
        selectionMode && selected && 'border-ink/40 bg-raised',
        dragging && 'opacity-40',
        dropBefore && 'before:absolute before:-top-1 before:left-2 before:right-2 before:h-[2px] before:rounded-full before:bg-ink',
      )}
    >
      {active && !selectionMode && (
        <span className="absolute inset-y-2 left-0 w-[2px] rounded-full bg-accent" />
      )}

      <div className="flex items-baseline gap-2">
        {selectionMode && (
          <span
            aria-hidden
            className={cx(
              'mt-[3px] grid h-3.5 w-3.5 shrink-0 place-items-center rounded-[3px] border',
              selected ? 'border-ink bg-ink text-canvas' : 'border-line bg-canvas',
            )}
          >
            {selected && <Check size={9} strokeWidth={3} />}
          </span>
        )}
        {thread.pinned && !selectionMode && (
          <Pin size={10} className="shrink-0 self-center text-faint" />
        )}

        {editing ? (
          <input
            autoFocus
            value={draft}
            data-rename-input
            onChange={(event) => setDraft(event.target.value)}
            onClick={(event) => event.stopPropagation()}
            onBlur={commitRename}
            onKeyDown={(event) => {
              event.stopPropagation();
              if (event.key === 'Enter') commitRename();
              if (event.key === 'Escape') {
                setDraft(thread.title);
                setEditing(false);
              }
            }}
            className="min-w-0 flex-1 rounded border border-ink/40 bg-canvas px-1 py-0.5 text-sm text-ink outline-none"
          />
        ) : (
          <span
            className={cx(
              'min-w-0 flex-1 truncate text-sm',
              active ? 'font-medium text-ink' : 'text-ink',
            )}
            onDoubleClick={(event) => {
              if (selectionMode) return;
              event.stopPropagation();
              setDraft(thread.title);
              setEditing(true);
            }}
          >
            {thread.title}
          </span>
        )}

        {!editing && (
          <span className="shrink-0 text-2xs text-faint group-hover:hidden">
            {thread.updatedAt}
          </span>
        )}

        {!selectionMode && !editing && (
          <span className="hidden shrink-0 items-center gap-0.5 group-hover:flex">
            <span
              role="button"
              tabIndex={0}
              aria-label={thread.pinned ? '取消置顶' : '置顶会话'}
              data-pin-thread={thread.id}
              onClick={(event) => {
                event.stopPropagation();
                void togglePin(thread.id);
              }}
              className="grid h-5 w-5 place-items-center rounded text-faint transition-colors hover:bg-canvas hover:text-ink"
            >
              {thread.pinned ? <PinOff size={11} /> : <Pin size={11} />}
            </span>
            <span
              role="button"
              tabIndex={0}
              aria-label="重命名"
              data-rename-thread={thread.id}
              onClick={(event) => {
                event.stopPropagation();
                setDraft(thread.title);
                setEditing(true);
              }}
              className="grid h-5 w-5 place-items-center rounded text-faint transition-colors hover:bg-canvas hover:text-ink"
            >
              <Pencil size={11} />
            </span>
            <span
              role="button"
              tabIndex={0}
              aria-label="删除会话"
              data-delete-thread={thread.id}
              onClick={(event) => {
                event.stopPropagation();
                void deleteThreads([thread.id]);
              }}
              className="grid h-5 w-5 place-items-center rounded text-faint transition-colors hover:bg-canvas hover:text-ink"
            >
              <Trash2 size={11} />
            </span>
          </span>
        )}
      </div>

      <p className="mt-0.5 line-clamp-1 text-xs leading-4 text-muted">{thread.preview}</p>
      <div className="mt-1.5 flex items-center gap-1.5 text-2xs text-faint">
        <ModeDot mode={thread.mode} />
        <span className="uppercase tracking-[0.08em]">{thread.mode}</span>
        <span className="text-line">/</span>
        <GitBranch size={9} />
        <span className="truncate font-mono">{thread.branch}</span>
      </div>
    </div>
  );
}

/** 侧栏的能力入口行：MCP 服务器 / DSH 插件。点一下直接跳到设置对应分区。 */
function CapabilityRow({
  icon: Icon,
  label,
  value,
  onClick,
  dataAttr,
}: {
  icon: typeof Plug;
  label: string;
  value: string;
  onClick: () => void;
  dataAttr: Record<string, string>;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      {...dataAttr}
      className="group flex w-full items-center gap-2 rounded-md px-1.5 py-1.5 text-left text-muted transition-colors hover:bg-raised hover:text-ink"
    >
      <Icon size={13} className="shrink-0 text-faint group-hover:text-ink" />
      <span className="min-w-0 flex-1 truncate text-sm">{label}</span>
      <span className="shrink-0 font-mono text-2xs text-faint">{value}</span>
      <ChevronRight size={11} className="shrink-0 text-faint/60" />
    </button>
  );
}

export function Sidebar() {
  const threads = useAppStore((state) => state.threads);
  const projects = useAppStore((state) => state.projects);
  const activeThreadId = useAppStore((state) => state.activeThreadId);
  const connection = useAppStore((state) => state.connection);
  const modelConfig = useAppStore((state) => state.modelConfig);
  const pickWorkspace = useAppStore((state) => state.pickWorkspace);
  const selectProject = useAppStore((state) => state.selectProject);
  const storeActiveProjectId = useAppStore((state) => state.activeProjectId);
  const workspacePath = useAppStore((state) => state.workspacePath);
  const selectionMode = useAppStore((state) => state.selectionMode);
  const selectedIds = useAppStore((state) => state.selectedThreadIds);
  const setSelectionMode = useAppStore((state) => state.setSelectionMode);
  const deleteThreads = useAppStore((state) => state.deleteThreads);
  const toggleSelected = useAppStore((state) => state.toggleSelected);
  const moveThread = useAppStore((state) => state.moveThread);
  const openSettings = useAppStore((state) => state.openSettings);
  const mcpServers = useAppStore((state) => state.mcpServers);
  const plugins = useAppStore((state) => state.plugins);
  const [query, setQuery] = useState('');
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const [dropBeforeId, setDropBeforeId] = useState<string | null>(null);
  const newThread = useAppStore((state) => state.newThread);

  const trimmed = query.trim().toLowerCase();
  const activeThread = threads.find((thread) => thread.id === activeThreadId);
  const activeProjectId = storeActiveProjectId ?? activeThread?.projectId ?? projects[0]?.id;
  // 只显示当前项目下的会话（顶部项目切换器已移除，这里是唯一入口）。
  // 过滤规则（含历史线程兜底）见 lib/threadFilter.ts，有独立回归。
  const scopedThreads = filterThreadsByProject(threads, projects, activeProjectId);
  // 顺序以 store 的数组为准（用户拖拽与「最近活动」都写在这个数组里），这里不再重排
  const visibleThreads = trimmed
    ? scopedThreads.filter((thread) => thread.title.toLowerCase().includes(trimmed))
    : scopedThreads;

  const now = Date.now();
  const RECENT_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
  const updatedMs = (thread: Thread) => {
    if (typeof thread.updatedAtMs === 'number' && thread.updatedAtMs > 0) return thread.updatedAtMs;
    // Mock 线程只有「2 小时前」这类文案：解析成相对时间，解析不了就按顺序兜底
    const text = thread.updatedAt ?? '';
    const match = /^(\d+)\s*(分钟|小时|天)前$/.exec(text);
    if (match) {
      const unit = { 分钟: 60000, 小时: 3600000, 天: 86400000 }[match[2] as '分钟' | '小时' | '天'];
      return now - Number(match[1]) * unit;
    }
    if (text === '刚刚') return now;
    if (text === '昨天') return now - 86400000;
    return 0;
  };
  const pinned = visibleThreads.filter((thread) => thread.pinned);
  const rest = visibleThreads.filter((thread) => !thread.pinned);
  const recent = rest.filter((thread) => now - updatedMs(thread) <= RECENT_WINDOW_MS);
  const older = rest.filter((thread) => now - updatedMs(thread) > RECENT_WINDOW_MS);
  const sections = [
    { key: 'pinned', label: '置顶', items: pinned },
    { key: 'recent', label: '最近', items: recent },
    { key: 'grouped', label: '分组', items: older },
  ].filter((section) => section.items.length > 0);

  const drag: DragHandlers = {
    draggingId,
    dropBeforeId,
    onDragStart: (id) => {
      setDraggingId(id);
      setDropBeforeId(null);
    },
    onDragOverRow: (id) => setDropBeforeId(id),
    onDropRow: (id) => {
      if (draggingId && draggingId !== id) void moveThread(draggingId, id);
      setDraggingId(null);
      setDropBeforeId(null);
    },
    onDragEnd: () => {
      setDraggingId(null);
      setDropBeforeId(null);
    },
  };

  const enabledPlugins = plugins.filter((plugin) => plugin.enabled).length;

  return (
    <aside className="flex w-[280px] shrink-0 flex-col border-r border-line bg-panel">
      <div className="flex items-center gap-1.5 px-3 pb-2 pt-3">
        <label className="flex h-8 flex-1 items-center gap-2 rounded-md border border-line bg-canvas px-2 text-sm text-faint transition-colors focus-within:border-ink/40">
          <Search size={13} />
          <input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="搜索线程"
            data-thread-search
            className="min-w-0 flex-1 bg-transparent text-xs text-ink outline-none placeholder:text-faint"
          />
          {query && (
            <button
              type="button"
              onClick={() => setQuery('')}
              aria-label="清除搜索"
              className="text-2xs text-faint hover:text-ink"
            >
              清除
            </button>
          )}
        </label>
        <button
          type="button"
          onClick={() => void newThread()}
          data-new-thread
          aria-label="新建线程"
          className="grid h-8 w-8 place-items-center rounded-md bg-accent text-canvas transition-opacity hover:opacity-90"
        >
          <Plus size={15} strokeWidth={2.4} />
        </button>
      </div>

      <div className="px-3 pb-1">
        {projects.length === 1 ? (
          /* 只有一个默认项目：不再显示「项目」标题 + 单选行，收成一行目录状态 */
          <div className="flex items-center gap-1.5 px-1 py-0.5" data-single-project>
            <button
              type="button"
              data-project-id={projects[0].id}
              data-project-active="true"
              onClick={() => void selectProject(projects[0].id, projects[0].path)}
              title={workspacePath ?? '还没有绑定目录'}
              className="flex min-w-0 flex-1 items-center gap-1.5 rounded-md px-0.5 py-1 text-left text-muted transition-colors hover:bg-raised hover:text-ink"
            >
              <Folder size={12} className="shrink-0 text-faint" />
              <span className="min-w-0 flex-1 truncate text-xs">
                {workspacePath
                  ? workspacePath.split(/[\\/]/).filter(Boolean).pop()
                  : projects[0].name}
              </span>
            </button>
            <button
              type="button"
              data-single-project-pick
              onClick={() => void pickWorkspace()}
              aria-label="选择目录"
              title="选择目录（绑定到当前会话）"
              className="grid h-5 w-5 shrink-0 place-items-center rounded text-faint transition-colors hover:bg-raised hover:text-ink"
            >
              <FolderOpen size={11} />
            </button>
          </div>
        ) : (
          <>
            <div className="flex items-center justify-between px-1 pb-0.5">
              <span className="text-2xs uppercase tracking-[0.14em] text-faint">项目</span>
              <button
                type="button"
                onClick={() => void pickWorkspace()}
                aria-label="绑定当前会话的项目目录"
                title="选择目录（绑定到当前会话）"
                className="grid h-5 w-5 place-items-center rounded text-faint transition-colors hover:bg-raised hover:text-ink"
              >
                <FolderOpen size={11} />
              </button>
            </div>
            {projects.map((project) => {
              const current = project.id === activeProjectId;
              return (
                <button
                  key={project.id}
                  type="button"
                  data-project-id={project.id}
                  data-project-active={current ? 'true' : 'false'}
                  onClick={() => void selectProject(project.id, project.path)}
                  title={project.path}
                  className={cx(
                    'flex w-full items-center gap-2 rounded-md px-1.5 py-1 text-left transition-colors hover:bg-raised',
                    current ? 'text-ink' : 'text-muted',
                  )}
                >
                  <Folder size={12} className={current ? 'text-ink' : 'text-faint'} />
                  <span className="min-w-0 flex-1 truncate text-xs">{project.name}</span>
                  <span className="shrink-0 font-mono text-[10px] uppercase tracking-[0.08em] text-faint">
                    {project.mode}
                  </span>
                </button>
              );
            })}
          </>
        )}
      </div>

      <div className="mt-1 border-t border-line/60 px-3 pb-1 pt-1.5">
        <div className="px-1 pb-0.5 text-2xs uppercase tracking-[0.14em] text-faint">能力</div>
        <CapabilityRow
          icon={Plug}
          label="MCP 服务器"
          value={String(mcpServers.length)}
          onClick={() => openSettings('mcp')}
          dataAttr={{ 'data-capability': 'mcp' }}
        />
        <CapabilityRow
          icon={Puzzle}
          label="插件 · DSH"
          value={plugins.length === 0 ? '0' : `${enabledPlugins}/${plugins.length}`}
          onClick={() => openSettings('plugins')}
          dataAttr={{ 'data-capability': 'plugins' }}
        />
      </div>

      <div className="mt-1 flex items-center justify-between border-t border-line/60 px-4 pb-1 pt-1.5">
        <span className="text-2xs uppercase tracking-[0.14em] text-faint">线程</span>
        <span className="flex items-center gap-2">
          <span className="text-2xs text-faint">{visibleThreads.length}</span>
          <button
            type="button"
            data-selection-toggle
            onClick={() => setSelectionMode(!selectionMode)}
            className="text-2xs text-faint transition-colors hover:text-ink"
          >
            {selectionMode ? '完成' : '选择'}
          </button>
        </span>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-2">
        {sections.map((section) => (
          <div key={section.key} className="mb-2" data-thread-section={section.key}>
            <div className="flex items-center justify-between px-2 pb-1 pt-2">
              <span className="text-2xs text-faint">{section.label}</span>
              <span className="text-2xs text-faint/70">{section.items.length}</span>
            </div>
            <div className="space-y-0.5">
              {section.items.map((thread) => (
                <ThreadRow key={thread.id} thread={thread} drag={drag} />
              ))}
            </div>
          </div>
        ))}
        {sections.length === 0 && (
          <div className="px-3 pb-1 pt-6 text-center text-2xs text-faint" data-thread-empty>
            {trimmed ? '没有匹配的会话' : '当前项目下还没有会话'}
          </div>
        )}
        {/* 末尾投放区：把对话拖到列表最下方 = 移到末尾 */}
        <div
          data-thread-drop-end
          onDragOver={(event) => {
            if (!draggingId) return;
            event.preventDefault();
            setDropBeforeId(null);
          }}
          onDrop={(event) => {
            if (!draggingId) return;
            event.preventDefault();
            void moveThread(draggingId, null);
            setDraggingId(null);
            setDropBeforeId(null);
          }}
          className={cx(
            'h-6 rounded-md transition-colors',
            draggingId ? 'bg-raised/40' : 'bg-transparent',
          )}
        />
      </div>

      {selectionMode && (
        <div
          className="flex items-center gap-1.5 border-t border-line bg-panel px-3 py-2"
          data-selection-bar
        >
          <span className="text-2xs text-muted">已选 {selectedIds.length}</span>
          <button
            type="button"
            data-select-all
            onClick={() => {
              for (const thread of visibleThreads) {
                if (!selectedIds.includes(thread.id)) toggleSelected(thread.id);
              }
            }}
            className="ml-1 text-2xs text-faint transition-colors hover:text-ink"
          >
            全选
          </button>
          <span className="flex-1" />
          <button
            type="button"
            data-delete-selected
            disabled={selectedIds.length === 0}
            onClick={() => void deleteThreads(selectedIds)}
            className="flex items-center gap-1 rounded-md border border-line bg-canvas px-2 py-1 text-2xs text-ink transition-colors hover:border-ink/40 disabled:opacity-40"
          >
            <Trash2 size={10} />
            删除
          </button>
          <button
            type="button"
            data-selection-cancel
            onClick={() => setSelectionMode(false)}
            aria-label="取消选择"
            className="grid h-6 w-6 place-items-center rounded text-faint transition-colors hover:bg-raised hover:text-ink"
          >
            <X size={11} />
          </button>
        </div>
      )}

      {/* 底部只保留状态，不再放设置入口（设置统一在标题栏右上角） */}
      <div className="border-t border-line px-3 py-2.5">
        <div className="flex items-center gap-2">
          <span className="relative grid h-6 w-6 place-items-center rounded-full bg-raised text-2xs font-medium text-muted">
            L
            <span
              className={cx(
                'absolute -bottom-0.5 -right-0.5 h-2 w-2 rounded-full border-2 border-panel',
                connection === 'ready' ? 'bg-ink' : connection === 'error' ? 'bg-ink/30' : 'bg-ink/50',
              )}
            />
          </span>
          <div className="min-w-0 flex-1">
            <div className="truncate text-xs text-ink">local workspace</div>
            <div className="truncate text-2xs text-faint">
              {modelConfig?.realReady
                ? `${modelConfig.activeModel || '已配置模型'}`
                : `app-server · ${connection === 'ready' ? 'mock 已连接' : connection === 'error' ? '连接失败' : '连接中'}`}
            </div>
          </div>
        </div>
      </div>
    </aside>
  );
}
