import {
  ArrowLeft,
  ArrowRight,
  Check,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  FileCode2,
  FileDiff,
  Folder,
  FolderOpen,
  Lock,
  MessageSquare,
  Plus,
  RotateCcw,
  RotateCw,
  Send,
  Sparkles,
  SquareTerminal,
  X,
} from 'lucide-react';
import { WORKBENCH_TABS } from '../lib/workbenchTabs';
import { useCallback, useEffect, useRef, useState } from 'react';
import { cx } from '../lib/utils';
import { useAppStore } from '../store/useAppStore';
import type {
  BrowserSession,
  CommandItem,
  ReviewChange,
  TerminalEntry,
  Turn,
  WorkbenchTab,
} from '../types';

function FilesTab() {
  const workspacePath = useAppStore((state) => state.workspacePath);
  const tree = useAppStore((state) => state.workspaceTree);
  const workspaceError = useAppStore((state) => state.workspaceError);
  const pickWorkspace = useAppStore((state) => state.pickWorkspace);
  // 折叠态：记录被折叠的目录路径，其下所有节点不渲染（子目录折叠时保留自身状态）
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const toggleCollapsed = useCallback((path: string) => {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  }, []);
  // 换目录后旧路径的折叠记录没有意义，清掉避免「换到另一个项目后目录默认全是折的」
  useEffect(() => {
    setCollapsed(new Set());
  }, [workspacePath]);
  const visibleRows = tree.filter((node) => {
    for (const dir of collapsed) {
      if (node.path.startsWith(dir.endsWith('/') ? dir : dir + '/')) return false;
    }
    return true;
  });

  if (!workspacePath) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-2 px-6 text-center" data-files-empty>
        <FolderOpen size={20} className="text-faint" />
        <p className="text-xs text-muted">还没有绑定项目目录</p>
        <p className="max-w-[240px] text-2xs leading-4 text-faint">
          {workspaceError === 'no-workspace'
            ? '选择目录后，这里会显示真实文件树；读写与命令工具也会指向该目录。'
            : workspaceError === 'missing'
              ? '已绑定的目录不存在了（被移动或删除？），请重新选择。'
              : '绑定目录后，Agent 才能读写文件、执行命令。'}
        </p>
        <button
          type="button"
          onClick={() => void pickWorkspace()}
          className="mt-1 rounded-md border border-line bg-canvas px-2.5 py-1 text-2xs text-ink transition-colors hover:border-ink/40"
        >
          选择目录
        </button>
      </div>
    );
  }

  return (
    <div className="flex h-full flex-col" data-files-tree>
      <div className="flex h-9 shrink-0 items-center gap-1 border-b border-line px-3 font-mono text-2xs text-faint">
        <span className="truncate" title={workspacePath}>{workspacePath}</span>
        <span className="ml-auto shrink-0">{tree.length}</span>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-2 py-2 font-mono text-xs">
        {tree.length === 0 && <p className="px-2 py-1 text-2xs text-faint">（空目录）</p>}
        {visibleRows.map((node) => {
          const isCollapsed = collapsed.has(node.path);
          return (
            <div
              key={node.path}
              data-workspace-node={node.path}
              data-workspace-dir={node.dir ? 'true' : 'false'}
              data-workspace-collapsed={node.dir ? (isCollapsed ? 'true' : 'false') : undefined}
              role={node.dir ? 'button' : undefined}
              tabIndex={node.dir ? 0 : undefined}
              onClick={node.dir ? () => toggleCollapsed(node.path) : undefined}
              onKeyDown={
                node.dir
                  ? (event) => {
                      if (event.key === 'Enter' || event.key === ' ') {
                        event.preventDefault();
                        toggleCollapsed(node.path);
                      }
                    }
                  : undefined
              }
              className={cx(
                'flex items-center gap-1.5 rounded px-1.5 py-[3px] text-muted hover:bg-raised',
                node.dir && 'cursor-pointer select-none',
              )}
              style={{ paddingLeft: 6 + node.depth * 12 }}
              title={node.path}
            >
              {node.dir ? (
                isCollapsed ? (
                  <ChevronRight size={11} className="shrink-0 text-faint" />
                ) : (
                  <ChevronDown size={11} className="shrink-0 text-faint" />
                )
              ) : (
                <span className="w-[11px] shrink-0" aria-hidden />
              )}
              {node.dir ? (
                isCollapsed ? (
                  <Folder size={12} className="shrink-0 text-faint" />
                ) : (
                  <FolderOpen size={12} className="shrink-0 text-faint" />
                )
              ) : (
                <FileCode2 size={12} className="shrink-0 text-faint" />
              )}
              <span className="truncate">{node.name}</span>
            </div>
          );
        })}
      </div>
    </div>
  );
}

function SideChatTab() {
  const messages = useAppStore((state) => state.sideMessages);
  const streaming = useAppStore((state) => state.sideStreaming);
  const sideError = useAppStore((state) => state.sideError);
  const sendSide = useAppStore((state) => state.sendSide);
  const clearSide = useAppStore((state) => state.clearSide);
  const [draft, setDraft] = useState('');

  const submit = (text: string) => {
    if (!text.trim() || streaming) return;
    void sendSide(text);
    setDraft('');
  };

  return (
    <div className="flex h-full flex-col" data-sidechat>
      <div className="flex items-center gap-1.5 border-b border-line px-3 py-2.5">
        <Sparkles size={12} className="text-faint" />
        <span className="text-xs font-medium text-ink">侧边对话</span>
        <span className="text-2xs text-faint">不打断主回合</span>
        {messages.length > 0 && (
          <button
            type="button"
            onClick={clearSide}
            data-sidechat-clear
            className="ml-auto text-2xs text-faint transition-colors hover:text-ink"
          >
            清空
          </button>
        )}
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-3 py-2.5">
        {messages.length === 0 ? (
          <div className="flex h-full flex-col items-center justify-center text-center">
            <div className="mb-2 grid h-8 w-8 place-items-center rounded-card border border-line bg-panel text-muted">
              <MessageSquare size={15} />
            </div>
            <p className="text-xs text-muted">问点局部的、不想污染主线的问题。</p>
            <div className="mt-3 flex w-full flex-col gap-1.5">
              {['解释这段 diff 的影响面', '找出相关的回归测试', '根据改动生成提交信息'].map((text) => (
                <button
                  key={text}
                  type="button"
                  onClick={() => submit(text)}
                  className="rounded-md border border-line bg-panel px-2.5 py-1.5 text-left text-xs text-muted transition-colors hover:border-ink/40 hover:text-ink"
                >
                  {text}
                </button>
              ))}
            </div>
          </div>
        ) : (
          <div className="space-y-3">
            {messages.map((message) =>
              message.role === 'user' ? (
                <div key={message.id} className="flex justify-end">
                  <p className="max-w-[85%] rounded-card bg-raised px-2.5 py-1.5 text-xs leading-5 text-ink">
                    {message.text}
                  </p>
                </div>
              ) : (
                <p
                  key={message.id}
                  data-sidechat-reply
                  className="whitespace-pre-wrap break-words text-xs leading-5 text-muted"
                >
                  {message.text || (streaming ? '…' : '')}
                </p>
              ),
            )}
          </div>
        )}
        {sideError && (
          <p className="mt-2 rounded-md border border-line px-2 py-1.5 font-mono text-2xs leading-4 text-ink" data-sidechat-error>
            {sideError}
          </p>
        )}
      </div>

      <div className="border-t border-line p-2.5">
        <div className="flex items-center gap-2 rounded-md border border-line bg-canvas px-2 py-1.5">
          <input
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key !== 'Enter' || event.shiftKey) return;
              event.preventDefault();
              submit(draft);
            }}
            placeholder={streaming ? '正在回答…' : '就当前会话提问'}
            data-sidechat-input
            className="min-w-0 flex-1 bg-transparent text-xs text-ink outline-none placeholder:text-faint"
          />
          <button
            type="button"
            onClick={() => submit(draft)}
            disabled={!draft.trim() || streaming}
            aria-label="发送"
            data-sidechat-send
            className={cx(
              'grid h-6 w-6 place-items-center rounded transition-colors',
              draft.trim() && !streaming ? 'bg-accent text-canvas' : 'bg-raised text-faint',
            )}
          >
            <Send size={11} />
          </button>
        </div>
      </div>
    </div>
  );
}

const REVIEW_STATE_LABEL: Record<ReviewChange['state'], string> = {
  pending: '待审阅',
  partial: '部分接受',
  accepted: '已接受',
  rolledback: '已回滚',
  superseded: '已失效',
  readonly: '只读',
};

/**
 * 审阅页签。
 *
 * 数据来自主进程的变更记录（before/after 全文 + LCS 编辑脚本），不是从对话条目里
 * 拼 diff 文本——只有保留编辑脚本才能把单个 hunk 精确撤回。
 *
 * 语义要说清楚：Agent 的改动**已经写入磁盘**，这里做的是事后追认或撤销。
 * 「拒绝」会把该 hunk 的区域重建回改动前的原文；「回滚整个文件」写回 before。
 * 外部改过文件时主进程会拒绝写回，避免把用户在编辑器里的修改覆盖掉。
 */
function ReviewTab() {
  const changes = useAppStore((state) => state.reviewChanges);
  const reviewError = useAppStore((state) => state.reviewError);
  const refreshReview = useAppStore((state) => state.refreshReview);
  const decideHunk = useAppStore((state) => state.decideHunk);
  const rollbackReview = useAppStore((state) => state.rollbackReview);
  const acceptAllReview = useAppStore((state) => state.acceptAllReview);

  useEffect(() => {
    void refreshReview();
  }, [refreshReview]);

  const totalAdd = changes.reduce((sum, item) => sum + item.additions, 0);
  const totalDel = changes.reduce((sum, item) => sum + item.deletions, 0);
  const openCount = changes.filter((change) => change.state === 'pending' || change.state === 'partial').length;

  if (reviewError) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-2 px-6 text-center" data-review-error>
        <FileDiff size={20} className="text-faint" />
        <p className="text-xs text-muted">审阅记录读取失败</p>
        <p className="max-w-[280px] text-2xs leading-4 text-faint">{reviewError}</p>
        <button
          type="button"
          onClick={() => void refreshReview()}
          className="mt-1 rounded-md border border-line px-2 py-1 text-2xs text-muted hover:bg-raised hover:text-ink"
        >
          重新读取
        </button>
      </div>
    );
  }

  if (changes.length === 0) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-2 px-6 text-center" data-review-empty>
        <FileDiff size={20} className="text-faint" />
        <p className="text-xs text-muted">还没有文件改动</p>
        <p className="max-w-[260px] text-2xs leading-4 text-faint">
          让 Agent 写入或修改文件后，这里会按 hunk 列出改动，可逐个接受、拒绝，或整文件回滚。
        </p>
      </div>
    );
  }

  return (
    <div className="flex h-full flex-col" data-review-list>
      <div className="border-b border-line px-3 py-2.5">
        <div className="flex items-center justify-between">
          <span className="text-xs font-medium text-ink">
            {openCount > 0 ? `待审阅 · ${openCount} 个文件` : `变更记录 · ${changes.length} 个文件`}
          </span>
          <span className="rounded-[3px] border border-line px-1 text-2xs text-faint">逐 hunk 可撤销</span>
        </div>
        <div className="mt-1.5 flex items-center gap-2 font-mono text-2xs">
          <span className="text-ink">+{totalAdd}</span>
          <span className="text-faint">−{totalDel}</span>
          <span className="text-faint">· 改动已落盘，拒绝即写回原文</span>
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto p-2">
        {changes.map((change) => {
          const locked = change.readonly || change.state === 'superseded';
          const rejected = change.hunks.filter((hunk) => hunk.decision === 'reject').length;
          return (
            <div
              key={change.id}
              data-review-card
              data-review-id={change.id}
              className="mb-2 overflow-hidden rounded-card border border-line bg-panel"
            >
              <div className="flex items-center gap-2 px-2.5 py-2">
                <FileDiff size={13} className="shrink-0 text-faint" />
                <span className="min-w-0 flex-1 truncate font-mono text-xs text-ink">{change.path}</span>
                <span
                  data-review-state={change.state}
                  className={cx(
                    'shrink-0 rounded-[3px] border px-1 text-2xs',
                    change.state === 'rolledback' || change.state === 'superseded'
                      ? 'border-line text-faint'
                      : 'border-ink/30 text-ink',
                  )}
                >
                  {REVIEW_STATE_LABEL[change.state]}
                </span>
                <span className="shrink-0 font-mono text-2xs text-ink">+{change.additions}</span>
                <span className="shrink-0 font-mono text-2xs text-faint">−{change.deletions}</span>
              </div>

              <div className="flex flex-wrap items-center gap-1.5 border-t border-line px-2.5 py-1.5">
                <span className="text-2xs text-faint">
                  {change.tool === 'write_file' ? '写入' : '修改'} · {change.hunks.length} 个 hunk
                  {rejected > 0 ? ` · 已拒绝 ${rejected}` : ''}
                </span>
                <span className="flex-1" />
                <button
                  type="button"
                  data-review-accept-all
                  disabled={locked}
                  onClick={() => void acceptAllReview(change.id)}
                  className={cx(
                    'flex items-center gap-1 rounded px-1.5 py-0.5 text-2xs transition-colors',
                    locked ? 'cursor-not-allowed opacity-40' : 'text-muted hover:bg-raised hover:text-ink',
                  )}
                >
                  <Check size={9} /> 全部接受
                </button>
                <button
                  type="button"
                  data-review-rollback
                  disabled={locked}
                  onClick={() => void rollbackReview(change.id)}
                  className={cx(
                    'flex items-center gap-1 rounded px-1.5 py-0.5 text-2xs transition-colors',
                    locked ? 'cursor-not-allowed opacity-40' : 'text-muted hover:bg-raised hover:text-ink',
                  )}
                >
                  <RotateCcw size={9} /> 回滚整个文件
                </button>
              </div>

              {change.hunks.map((hunk) => {
                const rejectedHunk = hunk.decision === 'reject';
                return (
                  <div
                    key={hunk.id}
                    data-review-hunk
                    data-hunk-id={hunk.id}
                    data-hunk-decision={hunk.decision}
                    className={cx('border-t border-line', rejectedHunk && 'opacity-55')}
                  >
                    <div className="flex items-center gap-1.5 bg-raised/40 px-2.5 py-1">
                      <span className="min-w-0 flex-1 truncate font-mono text-[10px] text-faint">{hunk.header}</span>
                      {(['accept', 'reject'] as const).map((decision) => (
                        <button
                          key={decision}
                          type="button"
                          data-review-decision={decision}
                          disabled={locked}
                          onClick={() => void decideHunk(change.id, hunk.id, decision)}
                          className={cx(
                            'shrink-0 rounded px-1.5 py-0.5 text-2xs transition-colors',
                            hunk.decision === decision
                              ? 'bg-ink text-canvas'
                              : 'text-faint hover:bg-raised hover:text-ink',
                            locked && 'cursor-not-allowed opacity-50',
                          )}
                        >
                          {decision === 'accept' ? '接受' : '拒绝'}
                        </button>
                      ))}
                    </div>
                    <div className="bg-canvas px-2.5 py-1 font-mono text-[10.5px] leading-[1.7]">
                      {hunk.lines.map((line, index) => (
                        <div
                          key={`${hunk.id}-${index}`}
                          data-diff-line
                          className={cx(
                            'whitespace-pre-wrap break-all',
                            line.type === 'add'
                              ? rejectedHunk
                                ? 'text-faint line-through decoration-1'
                                : 'text-ink'
                              : line.type === 'del'
                                ? rejectedHunk
                                  ? 'text-ink'
                                  : 'text-faint line-through decoration-1'
                                : 'text-muted',
                          )}
                        >
                          {line.type === 'add' ? '+' : line.type === 'del' ? '-' : ' '}
                          {line.text || ' '}
                        </div>
                      ))}
                    </div>
                  </div>
                );
              })}

              {locked && (
                <div className="border-t border-line px-2.5 py-1.5 text-2xs text-faint">
                  {change.state === 'superseded'
                    ? '该文件后来又有新改动，这条记录不能再用（避免覆盖新内容）。'
                    : '这条记录缺少编辑脚本（文件过大或应用重启后归档），只能查看。'}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

const EMPTY_TURNS: Turn[] = [];
const EMPTY_TERMINAL_ENTRIES: TerminalEntry[] = [];

function TerminalTab() {
  const activeThreadId = useAppStore((state) => state.activeThreadId);
  const turns = useAppStore((state) =>
    activeThreadId ? state.turns[activeThreadId] ?? EMPTY_TURNS : EMPTY_TURNS,
  );
  const entries = useAppStore((state) =>
    activeThreadId
      ? state.terminalSessions[activeThreadId] ?? EMPTY_TERMINAL_ENTRIES
      : EMPTY_TERMINAL_ENTRIES,
  );
  const runTerminalCommand = useAppStore((state) => state.runTerminalCommand);
  const clearTerminal = useAppStore((state) => state.clearTerminal);

  // Agent 在本会话执行过的命令：只读历史，保留在交互输出之前
  const commands = turns.flatMap((turn) =>
    turn.items
      .filter((item): item is CommandItem => item.type === 'command')
      .map((item) => item),
  );

  const [draft, setDraft] = useState('');
  const [running, setRunning] = useState(false);
  const [history, setHistory] = useState<string[]>([]);
  const [historyIndex, setHistoryIndex] = useState(-1);
  const scrollRef = useRef<HTMLDivElement | null>(null);

  // 当前目录跟随最近一次带 cwd 的执行结果
  let cwd: string | null = null;
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    if (entries[i].result.cwd) {
      cwd = entries[i].result.cwd;
      break;
    }
  }

  const lastEntryId = entries.length > 0 ? entries[entries.length - 1].id : '';
  useEffect(() => {
    const node = scrollRef.current;
    if (node) node.scrollTop = node.scrollHeight;
  }, [entries.length, lastEntryId, commands.length]);

  const submit = () => {
    const command = draft.trim();
    if (!command || running || !activeThreadId) return;
    setDraft('');
    setHistoryIndex(-1);
    setHistory((prev) => [...prev, command].slice(-100));
    setRunning(true);
    void (async () => {
      try {
        await runTerminalCommand(command);
      } finally {
        setRunning(false);
      }
    })();
  };

  const empty = commands.length === 0 && entries.length === 0;
  const total = commands.length + entries.length;

  return (
    <div
      className="flex h-full flex-col bg-canvas"
      onKeyDown={(event) => {
        if (event.key.toLowerCase() === 'l' && (event.ctrlKey || event.metaKey)) {
          event.preventDefault();
          clearTerminal();
        }
      }}
    >
      <div className="flex h-8 shrink-0 items-center gap-1 border-b border-line bg-panel px-2">
        <span className="flex h-6 items-center gap-1.5 rounded border border-line bg-canvas px-2 font-mono text-2xs text-ink">
          <SquareTerminal size={10} className="text-ink" />
          命令记录
        </span>
        <span className="shrink-0 font-mono text-2xs text-faint">{total} 条</span>
        <span
          data-terminal-cwd
          title={cwd ?? '未绑定目录'}
          className="ml-auto min-w-0 truncate font-mono text-2xs text-faint"
        >
          {cwd ?? '未绑定目录'}
        </span>
        <button
          type="button"
          data-terminal-clear
          onClick={clearTerminal}
          className="shrink-0 rounded px-1.5 py-0.5 text-2xs text-faint transition-colors hover:bg-raised hover:text-ink"
        >
          清屏
        </button>
      </div>

      <div
        ref={scrollRef}
        data-terminal-list
        className="min-h-0 flex-1 overflow-y-auto p-3 font-mono text-[11px] leading-[1.75]"
      >
        {empty ? (
          <div
            className="flex h-full flex-col items-center justify-center gap-2 px-6 text-center font-sans"
            data-terminal-empty
          >
            <SquareTerminal size={20} className="text-faint" />
            <p className="text-xs text-muted">本会话还没有执行过命令</p>
            <p className="max-w-[260px] text-2xs leading-4 text-faint">
              输入命令回车即可在当前项目目录下执行；支持管道、重定向、内建 cd/export 等
            </p>
          </div>
        ) : (
          <>
            {commands.length > 0 && (
              <div data-terminal-agent-history>
                <div className="mb-1.5 flex items-center gap-1.5 text-2xs text-faint">
                  <span>Agent 执行记录</span>
                  <span>{commands.length} 条</span>
                </div>
                {commands.map((item) => (
                  <div key={item.id} className="mb-3" data-terminal-command>
                    <div className="flex gap-1.5">
                      <span className="shrink-0 text-faint">$</span>
                      <span className="break-all text-ink">{item.command}</span>
                    </div>
                    <pre className="mt-1 whitespace-pre-wrap break-all text-muted">{item.output}</pre>
                    <div className="mt-0.5 text-2xs text-faint">
                      exit {item.exitCode ?? '—'}
                      {typeof item.durationMs === 'number' ? ` · ${item.durationMs}ms` : ''}
                      {item.cwd ? ` · ${item.cwd}` : ''}
                    </div>
                  </div>
                ))}
              </div>
            )}

            {entries.map((entry) => (
              <div key={entry.id} className="mb-3" data-terminal-command data-terminal-entry>
                <div className="flex gap-1.5">
                  <span className="shrink-0 text-faint">$</span>
                  <span className="break-all text-ink">{entry.command}</span>
                </div>
                {entry.result.stdout && (
                  <pre className="mt-1 whitespace-pre-wrap break-all text-muted">{entry.result.stdout}</pre>
                )}
                {entry.result.stderr && (
                  <pre
                    data-terminal-stderr
                    className="mt-1 whitespace-pre-wrap break-all text-faint"
                  >
                    {entry.result.stderr}
                  </pre>
                )}
                {entry.result.error && !entry.result.stderr && (
                  <pre className="mt-1 whitespace-pre-wrap break-all text-faint">{entry.result.error}</pre>
                )}
                <div className="mt-0.5 text-2xs text-faint">
                  {entry.result.timedOut ? '超时' : `exit ${entry.result.exitCode}`} ·{' '}
                  {entry.result.elapsedMs}ms
                </div>
              </div>
            ))}
          </>
        )}
      </div>

      <div className="border-t border-line bg-panel p-2">
        <div className="flex items-center gap-2 rounded-md border border-line bg-canvas px-2 py-1.5">
          <span className="shrink-0 font-mono text-2xs text-faint">$</span>
          <input
            value={draft}
            onChange={(event) => {
              setDraft(event.target.value);
              setHistoryIndex(-1);
            }}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.preventDefault();
                submit();
                return;
              }
              if (event.key === 'ArrowUp') {
                if (history.length === 0) return;
                event.preventDefault();
                const next = historyIndex === -1 ? history.length - 1 : Math.max(0, historyIndex - 1);
                setHistoryIndex(next);
                setDraft(history[next]);
                return;
              }
              if (event.key === 'ArrowDown') {
                if (historyIndex === -1) return;
                event.preventDefault();
                if (historyIndex >= history.length - 1) {
                  setHistoryIndex(-1);
                  setDraft('');
                } else {
                  const next = historyIndex + 1;
                  setHistoryIndex(next);
                  setDraft(history[next]);
                }
              }
            }}
            placeholder="输入命令，Enter 执行"
            data-terminal-input
            autoFocus
            spellCheck={false}
            disabled={running}
            className="min-w-0 flex-1 bg-transparent font-mono text-xs text-ink outline-none placeholder:text-faint disabled:opacity-50"
          />
          {running && <span className="shrink-0 font-mono text-2xs text-faint">运行中…</span>}
        </div>
      </div>
    </div>
  );
}

const Webview = 'webview' as unknown as React.ForwardRefExoticComponent<
  {
    src: string;
    className?: string;
    partition?: string;
    'data-browser-pane'?: string;
  } & React.RefAttributes<HTMLElement>
>;

const BROWSER_HOME = 'https://example.com';

function normalizeUrl(input: string): string {
  const trimmed = input.trim();
  if (!trimmed) return BROWSER_HOME;
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  if (/^[\w.-]+\.[a-z]{2,}(\/|$)/i.test(trimmed)) return `https://${trimmed}`;
  return `https://www.bing.com/search?q=${encodeURIComponent(trimmed)}`;
}

/**
 * 一个浏览器窗口 = 一个 webview + 独立 partition。
 *
 * 非当前窗口用 `hidden` 隐藏但**保持挂载**：webview 一旦卸载，guest webContents 就没了，
 * 主进程持有的会话随之失联，切回来还得重新加载——Agent 正操作到一半时尤其致命。
 */
function BrowserPane({
  session,
  requestedUrl,
  navToken,
  onMeta,
}: {
  session: BrowserSession;
  requestedUrl: string | null;
  navToken: number;
  onMeta: (id: string, meta: { url?: string; title?: string }) => void;
}) {
  const ref = useRef<HTMLElement | null>(null);
  const [src, setSrc] = useState(() => session.url || BROWSER_HOME);

  // 外部导航：地址栏提交 / Agent 的 browser_open
  useEffect(() => {
    if (requestedUrl) setSrc(requestedUrl);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [navToken]);

  useEffect(() => {
    const view = ref.current as (HTMLElement & { getTitle?: () => string }) | null;
    if (!view) return;
    const onNavigate = (event: Event) => {
      const url = (event as unknown as { url?: string }).url;
      if (!url) return;
      setSrc(url);
      onMeta(session.id, { url });
    };
    const onTitle = () => {
      const title = view.getTitle?.();
      if (title) onMeta(session.id, { title });
    };
    view.addEventListener('did-navigate', onNavigate);
    view.addEventListener('did-navigate-in-page', onNavigate);
    view.addEventListener('page-title-updated', onTitle);
    return () => {
      view.removeEventListener('did-navigate', onNavigate);
      view.removeEventListener('did-navigate-in-page', onNavigate);
      view.removeEventListener('page-title-updated', onTitle);
    };
  }, [onMeta, session.id]);

  return (
    <Webview
      ref={ref}
      src={src}
      partition={session.partition}
      data-browser-pane={session.id}
      className="h-full w-full"
    />
  );
}

/**
 * 浏览页签：真实内嵌浏览器（Electron webview），支持多开。
 *
 * 安全：主进程在 will-attach-webview 里强制 nodeIntegration=false、丢弃 preload；
 * 这里只允许 http(s) 地址，防止 file:// 读到本机任意文件。
 *
 * 多开：每个窗口是独立 partition（独立 Cookie / localStorage / 缓存）+ 一份独立指纹，
 * 所以「同时访问两个站点、两个身份」是成立的，而不只是开两个标签。
 */
function BrowserTab() {
  const sessions = useAppStore((state) => state.browserSessions);
  const activeId = useAppStore((state) => state.browserActiveId);
  const browserNav = useAppStore((state) => state.browserNav);
  const browserCursor = useAppStore((state) => state.browserCursor);
  const loadBrowserSessions = useAppStore((state) => state.loadBrowserSessions);
  const createBrowserSession = useAppStore((state) => state.createBrowserSession);
  const closeBrowserSession = useAppStore((state) => state.closeBrowserSession);
  const activateBrowserSession = useAppStore((state) => state.activateBrowserSession);
  const navigateBrowser = useAppStore((state) => state.navigateBrowser);

  const [address, setAddress] = useState('');
  const [showAgentStatus, setShowAgentStatus] = useState(false);
  const active = sessions.find((item) => item.id === activeId) ?? sessions[0] ?? null;

  useEffect(() => {
    void loadBrowserSessions();
  }, [loadBrowserSessions]);

  // 第一次进入浏览器页签且一个窗口都没有时，自动开一个，避免空白
  useEffect(() => {
    if (sessions.length === 0) void createBrowserSession({ url: BROWSER_HOME, label: '窗口 1' });
  }, [sessions.length, createBrowserSession]);

  // 地址栏跟随当前窗口
  useEffect(() => {
    setAddress(active?.url ?? '');
  }, [active?.id, active?.url]);

  // 状态条显示最近一次虚拟鼠标动作，6 秒后自动收起，不长期占地址栏
  useEffect(() => {
    if (!browserCursor) return;
    setShowAgentStatus(true);
    const timer = setTimeout(() => setShowAgentStatus(false), 6000);
    return () => clearTimeout(timer);
  }, [browserCursor]);

  const syncMeta = useCallback(
    (id: string, meta: { url?: string; title?: string }) => {
      void window.codexDesktop?.browser?.sync({ id, ...meta });
    },
    [],
  );

  const go = (value: string) => {
    if (!active) return;
    const next = normalizeUrl(value);
    setAddress(next);
    navigateBrowser(active.id, next);
  };

  const openInPane = (id: string, action: 'back' | 'forward' | 'reload') => {
    const view = document.querySelector<HTMLElement & Record<string, () => void>>(
      `webview[data-browser-pane="${id}"]`,
    );
    if (!view) return;
    if (action === 'back') view.goBack?.();
    else if (action === 'forward') view.goForward?.();
    else view.reload?.();
  };

  return (
    <div className="flex h-full flex-col" data-browser-tab>
      {/* 窗口条：多开入口。滚动只发生在标签列表内，新建按钮与计数常驻右侧 */}
      <div className="flex h-8 shrink-0 items-center gap-1 border-b border-line px-1.5">
        <div className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto">
          {sessions.map((session) => {
            const isActive = session.id === active?.id;
            return (
              <div
                key={session.id}
                data-browser-tab-item={session.id}
                title={`${session.fingerprint}\n独立 Cookie 环境：${session.partition}`}
                className={cx(
                  'group flex h-6 min-w-0 max-w-[9rem] flex-1 items-center gap-1 rounded px-1.5 text-2xs transition-colors',
                  isActive ? 'bg-raised text-ink' : 'text-muted hover:bg-raised hover:text-ink',
                )}
              >
                <button
                  type="button"
                  data-browser-tab-activate={session.id}
                  onClick={() => void activateBrowserSession(session.id)}
                  className="min-w-0 flex-1 truncate text-left"
                >
                  {session.title || session.label}
                </button>
                <button
                  type="button"
                  aria-label={`关闭 ${session.label}`}
                  data-browser-tab-close={session.id}
                  onClick={() => void closeBrowserSession(session.id)}
                  className="grid h-4 w-4 shrink-0 place-items-center rounded text-faint opacity-0 hover:bg-line hover:text-ink group-hover:opacity-100"
                >
                  <X size={9} />
                </button>
              </div>
            );
          })}
        </div>
        <button
          type="button"
          aria-label="新开浏览器窗口"
          data-browser-tab-new
          onClick={() => void createBrowserSession({ url: BROWSER_HOME })}
          className="grid h-6 w-6 shrink-0 place-items-center rounded text-faint hover:bg-raised hover:text-ink"
        >
          <Plus size={11} />
        </button>
        {sessions.length > 1 && (
          <span
            className="shrink-0 pr-0.5 font-mono text-[10px] text-faint"
            data-browser-tab-count
            title="每个窗口是独立 Cookie / localStorage / 指纹环境"
          >
            {sessions.length}
          </span>
        )}
      </div>

      <div className="flex h-9 shrink-0 items-center gap-1 border-b border-line px-2">
        <button
          type="button"
          aria-label="后退"
          onClick={() => active && openInPane(active.id, 'back')}
          className="grid h-6 w-6 place-items-center rounded text-faint hover:bg-raised hover:text-ink"
        >
          <ArrowLeft size={11} />
        </button>
        <button
          type="button"
          aria-label="前进"
          onClick={() => active && openInPane(active.id, 'forward')}
          className="grid h-6 w-6 place-items-center rounded text-faint hover:bg-raised hover:text-ink"
        >
          <ArrowRight size={11} />
        </button>
        <button
          type="button"
          aria-label="刷新"
          onClick={() => active && openInPane(active.id, 'reload')}
          className="grid h-6 w-6 place-items-center rounded text-faint hover:bg-raised hover:text-ink"
        >
          <RotateCw size={10} />
        </button>
        <form
          className="ml-1 flex h-6 flex-1 items-center gap-1.5 rounded border border-line bg-canvas px-2 focus-within:border-ink/40"
          onSubmit={(event) => {
            event.preventDefault();
            const input = event.currentTarget.elements.namedItem('address') as HTMLInputElement | null;
            go(input?.value ?? '');
          }}
        >
          <Lock size={9} className="shrink-0 text-faint" />
          <input
            name="address"
            value={address}
            onChange={(event) => setAddress(event.target.value)}
            spellCheck={false}
            placeholder={BROWSER_HOME}
            data-browser-address
            className="min-w-0 flex-1 bg-transparent font-mono text-2xs text-ink outline-none placeholder:text-faint"
          />
          {browserCursor && showAgentStatus && (
            <span
              data-browser-agent-status
              title={`Agent 虚拟鼠标：${browserCursor.label}（${browserCursor.x}, ${browserCursor.y}）`}
              className="flex shrink-0 items-center gap-1 rounded bg-raised px-1.5 py-0.5 text-2xs text-faint"
            >
              <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-ink" />
              <span className="max-w-[9rem] truncate">Agent · {browserCursor.label}</span>
            </span>
          )}
        </form>
        <button
          type="button"
          aria-label="在新窗口打开"
          onClick={() => void window.codexDesktop?.shell?.openExternal(active?.url ?? BROWSER_HOME)}
          className="grid h-6 w-6 place-items-center rounded text-faint hover:bg-raised hover:text-ink"
        >
          <ExternalLink size={10} />
        </button>
      </div>

      <div className="relative min-h-0 flex-1 overflow-hidden bg-canvas">
        {sessions.length === 0 && (
          <div className="grid h-full place-items-center text-xs text-faint" data-browser-empty>
            没有打开的浏览器窗口
          </div>
        )}
        {sessions.map((session) => (
          <div
            key={session.id}
            className={cx('absolute inset-0', session.id === active?.id ? '' : 'invisible')}
          >
            <BrowserPane
              session={session}
              requestedUrl={browserNav && browserNav.sessionId === session.id ? browserNav.url : null}
              navToken={browserNav && browserNav.sessionId === session.id ? browserNav.token : 0}
              onMeta={syncMeta}
            />
          </div>
        ))}
      </div>
    </div>
  );
}


const TAB_CONTENT: Record<WorkbenchTab, () => JSX.Element> = {
  files: FilesTab,
  'side-chat': SideChatTab,
  review: ReviewTab,
  terminal: TerminalTab,
  browser: BrowserTab,
};

export function WorkbenchTabs({ tab }: { tab: WorkbenchTab }) {
  const Content = TAB_CONTENT[tab];
  return <Content />;
}

export function WorkbenchHeader({ onClose }: { onClose: () => void }) {
  return (
    <div className="flex h-9 shrink-0 items-center gap-2 border-b border-line px-3">
      <span className="text-2xs font-medium uppercase tracking-[0.14em] text-faint">工作台</span>
      <span className="rounded-[3px] border border-line px-1 text-2xs text-faint">5 个标签</span>
      <button
        type="button"
        onClick={onClose}
        aria-label="关闭工作台"
        className="ml-auto grid h-6 w-6 place-items-center rounded text-faint transition-colors hover:bg-raised hover:text-ink"
      >
        <X size={12} />
      </button>
    </div>
  );
}

export function TabStrip({
  tab,
  onChange,
}: {
  tab: WorkbenchTab;
  onChange: (tab: WorkbenchTab) => void;
}) {
  return (
    <div className="flex h-9 shrink-0 items-stretch border-b border-line">
      {WORKBENCH_TABS.map(({ id, label, icon: Icon }) => {
        const active = tab === id;
        return (
          <button
            key={id}
            type="button"
            onClick={() => onChange(id)}
            data-workbench-tab={id}
            className={cx(
              'relative flex flex-1 items-center justify-center gap-1 text-2xs transition-colors',
              active ? 'text-ink' : 'text-faint hover:text-muted',
            )}
          >
            <Icon size={12} />
            {label}
            {active && <span className="absolute inset-x-2 bottom-0 h-[2px] rounded-full bg-accent" />}
          </button>
        );
      })}
    </div>
  );
}
