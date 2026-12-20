import { lazy, Suspense, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Check, Copy, CornerUpLeft, Quote } from 'lucide-react';
import { useAppStore } from '../store/useAppStore';
import { ActivityGroup } from './ActivityGroup';
import { Composer } from './Composer';
import { cx, formatDuration, formatTokens } from '../lib/utils';
import type { MessageItem, Turn } from '../types';

/**
 * Markdown 组件带着 shiki 核心与常用语言语法（约 126KB JS），首屏用不到：
 * 懒加载后它不再进入启动关键路径（不再被 index.html 预加载），
 * 等真正渲染助手正文时再加载本地 chunk；加载期间先用纯文本占位。
 */
const Markdown = lazy(() =>
  import('./Markdown').then((module) => ({ default: module.Markdown })),
);

function UserBubble({ item }: { item: MessageItem }) {
  return (
    <div className="mb-3 flex justify-end">
      <div className="max-w-[78%] rounded-bubble bg-ink px-3.5 py-2 text-[13px] leading-[1.6] text-canvas shadow-[0_1px_0_rgba(255,255,255,0.06)_inset]">
        <p className="whitespace-pre-wrap">{item.text}</p>
      </div>
    </div>
  );
}

function AssistantMessage({
  item,
  streaming,
  turnId,
}: {
  item: MessageItem;
  streaming: boolean;
  turnId: string;
}) {
  const [copied, setCopied] = useState(false);
  const quoteMessage = useAppStore((state) => state.quoteMessage);
  return (
    <div className="group ml-9 max-w-[720px]">
      <div className="mb-1 flex items-center gap-2">
        <button
          type="button"
          onClick={() => {
            void navigator.clipboard.writeText(item.text);
            setCopied(true);
            window.setTimeout(() => setCopied(false), 1200);
          }}
          className="ml-auto flex items-center gap-1 text-2xs text-faint transition-colors hover:text-ink"
        >
          {copied ? <Check size={11} /> : <Copy size={11} />}
          {copied ? '已复制' : '复制'}
        </button>
        <button
          type="button"
          data-quote-message
          title="引用这段回复，并补充你的问题"
          onClick={() => quoteMessage(item.text, turnId, false)}
          className="flex items-center gap-1 text-2xs text-faint transition-colors hover:text-ink"
        >
          <Quote size={11} />
          引用
        </button>
        <button
          type="button"
          data-followup-message
          title="就这段回复追问（自动带引用并聚焦输入框）"
          onClick={() => quoteMessage(item.text, turnId, true)}
          className="flex items-center gap-1 text-2xs text-faint transition-colors hover:text-ink"
        >
          <CornerUpLeft size={11} />
          追问
        </button>
      </div>
      <div className={cx(streaming && 'stream-caret')}>
        <Suspense
          fallback={
            <p className="my-2 whitespace-pre-wrap text-[13px] leading-[1.75] text-muted">{item.text}</p>
          }
        >
          <Markdown text={item.text} />
        </Suspense>
      </div>
    </div>
  );
}

function TurnView({ turn }: { turn: Turn }) {
  const retry = useAppStore((state) => state.send);
  const user = turn.items.find((item) => item.type === 'message' && item.role === 'user') as
    | MessageItem
    | undefined;
  const messages = turn.items.filter(
    (item): item is MessageItem => item.type === 'message' && item.role === 'assistant',
  );
  const streaming = turn.status === 'running';
  const lastMessage = messages[messages.length - 1];

  return (
    <div className="mb-7" data-turn-id={turn.id}>
      {user && <UserBubble item={user} />}
      <ActivityGroup turn={turn} />
      <div className="mt-3 space-y-3">
        {messages.map((message) => (
          <AssistantMessage
            key={message.id}
            item={message}
            turnId={turn.id}
            streaming={streaming && message.id === lastMessage?.id && message.status === 'in_progress'}
          />
        ))}
      </div>
      {turn.status === 'failed' && (
        <div
          className="ml-9 mt-2 rounded-card border border-ink/30 bg-panel px-3 py-2.5"
          data-turn-error
        >
          <div className="flex items-start gap-2">
            <span className="mt-[5px] h-1.5 w-1.5 shrink-0 rounded-full bg-ink" />
            <div className="min-w-0 flex-1">
              <p className="text-xs text-ink">这一轮没有完成</p>
              <p className="mt-1 break-words font-mono text-2xs leading-4 text-muted">
                {turn.error ?? '未知错误'}
              </p>
            </div>
          </div>
          <div className="mt-2 flex items-center gap-1.5 pl-3.5">
            <button
              type="button"
              data-retry-turn
              onClick={() => void retry(turn.prompt)}
              className="rounded-md border border-line bg-canvas px-2 py-1 text-2xs text-ink transition-colors hover:border-ink/40"
            >
              重试这一轮
            </button>
            <span className="text-2xs text-faint">重试会以同一句话再发一次</span>
          </div>
        </div>
      )}

      {turn.status !== 'running' && turn.usage && (
        <div className="ml-9 mt-2 flex items-center gap-2 text-2xs text-faint">
          <span>用时 {formatDuration(turn.startedAt, turn.completedAt)}</span>
          <span>·</span>
          <span className="font-mono">↑ {formatTokens(turn.usage.inputTokens)}</span>
          <span className="font-mono">↓ {formatTokens(turn.usage.outputTokens)}</span>
          <span>·</span>
          <span className="font-mono">cache {formatTokens(turn.usage.cachedInputTokens)}</span>
        </div>
      )}
    </div>
  );
}

/**
 * 空白会话的首页。
 *
 * 只放三样东西：一句问候、当前上下文（项目 / 模型）、一张统计卡。
 * 数字全部来自真实线程列表——没有「消息数」这种算不出来的指标就不写，
 * 也不放装饰性插画和功能入口（入口在侧栏和输入栏已经够多了）。
 */
function EmptyState() {
  const threads = useAppStore((state) => state.threads);
  const projects = useAppStore((state) => state.projects);
  const activeThreadId = useAppStore((state) => state.activeThreadId);
  const modelConfig = useAppStore((state) => state.modelConfig);

  const activeThread = threads.find((thread) => thread.id === activeThreadId);
  const project = projects.find((entry) => entry.id === activeThread?.projectId) ?? projects[0];
  const modelName = modelConfig?.realReady ? modelConfig.activeModel : '未配置模型';

  const dayKey = (ms: number) => {
    const date = new Date(ms);
    return `${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()}`;
  };
  const activeDays = new Set(threads.map((thread) => dayKey(thread.updatedAtMs ?? Date.now()))).size;
  const pinned = threads.filter((thread) => thread.pinned).length;

  // 近 14 天的活跃度：每天有多少个线程被更新过。柱高按当天最大值归一。
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const bars = Array.from({ length: 14 }, (_, index) => {
    const day = new Date(today.getTime() - (13 - index) * 86400000);
    const key = dayKey(day.getTime());
    const count = threads.filter(
      (thread) => dayKey(thread.updatedAtMs ?? thread.createdAtMs ?? Date.now()) === key,
    ).length;
    return { key, label: `${day.getMonth() + 1}/${day.getDate()}`, count };
  });
  const peak = Math.max(1, ...bars.map((bar) => bar.count));

  const stats = [
    { label: '会话', value: String(threads.length) },
    { label: '活跃天数', value: String(activeDays) },
    { label: '置顶', value: String(pinned) },
    { label: '常用模型', value: modelName, small: true },
  ];

  return (
    <div className="flex h-full flex-col items-center justify-center px-8 pb-6">
      <div className="w-full max-w-[560px]" data-home-panel>
        <h2 className="text-[22px] font-medium leading-8 tracking-[-0.02em] text-ink">接下来做点什么？</h2>
        <p className="mt-1 text-sm leading-5 text-muted">
          描述你想推进的任务，Agent 会在右侧工作台同步文件、审阅与终端。
        </p>

        <div className="mt-6 rounded-panel border border-line bg-panel px-4 py-3.5">
          <div className="flex items-center gap-2 text-2xs text-faint">
            <span className="truncate">{project?.name ?? '未选择项目'}</span>
            <span className="h-3 w-px bg-line" />
            <span className="truncate font-mono">{modelName}</span>
          </div>

          <div className="mt-3 grid grid-cols-4 gap-3">
            {stats.map((stat) => (
              <div key={stat.label} className="min-w-0">
                <div className="text-2xs text-faint">{stat.label}</div>
                <div
                  className={cx(
                    'mt-0.5 truncate font-medium text-ink',
                    stat.small ? 'text-xs leading-5' : 'font-mono text-lg leading-6',
                  )}
                  title={stat.value}
                >
                  {stat.value}
                </div>
              </div>
            ))}
          </div>

          <div className="mt-4 flex h-10 items-end gap-[3px]" data-home-bars>
            {bars.map((bar) => (
              <span
                key={bar.key}
                title={`${bar.label} · ${bar.count} 个会话`}
                className="flex-1 rounded-[2px] bg-ink/20 transition-colors hover:bg-ink/40"
                style={{ height: `${Math.max(3, (bar.count / peak) * 100)}%` }}
              />
            ))}
          </div>
          <div className="mt-1.5 flex items-center justify-between text-[10px] text-faint">
            <span>近 14 天活跃度</span>
            <span className="font-mono">
              {bars[0].label} – {bars[bars.length - 1].label}
            </span>
          </div>
        </div>
      </div>
    </div>
  );
}

export function ChatPane() {
  const activeThreadId = useAppStore((state) => state.activeThreadId);
  const turnsByThread = useAppStore((state) => state.turns);
  const connection = useAppStore((state) => state.connection);
  const error = useAppStore((state) => state.error);
  const approval = useAppStore((state) => state.approval);
  const respondApproval = useAppStore((state) => state.respondApproval);
  const notice = useAppStore((state) => state.notice);
  const clearError = useAppStore((state) => state.clearError);
  const scrollRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  // 是否「贴底」：打开/切换会话、出现新回合时置 true；用户手动往上翻超过阈值后置 false。
  // 以前只在「变化前已经接近底部」时才滚动，首屏/切换会话时 scrollTop=0 永远不满足条件，
  // 于是每次重进都停在最顶上，要手动一路滑到底。
  const pinnedRef = useRef(true);
  const lastTurnIdRef = useRef<string | null>(null);

  const turns = useMemo(
    () => (activeThreadId ? turnsByThread[activeThreadId] ?? [] : []),
    [activeThreadId, turnsByThread],
  );
  const hasTurns = turns.length > 0;

  const scrollToBottom = () => {
    const element = scrollRef.current;
    if (element) element.scrollTop = element.scrollHeight;
  };

  // 打开/切换会话：直接定位到最新消息（下一帧再补一次，等首屏布局稳定）
  useLayoutEffect(() => {
    pinnedRef.current = true;
    lastTurnIdRef.current = null;
    scrollToBottom();
    const raf = requestAnimationFrame(() => {
      if (pinnedRef.current) scrollToBottom();
    });
    return () => cancelAnimationFrame(raf);
  }, [activeThreadId]);

  // 内容变化：出现新回合（发送消息 / 历史加载完成）或贴底状态下流式输出 → 保持贴底
  useLayoutEffect(() => {
    const lastId = turns[turns.length - 1]?.id ?? null;
    const isNewTurn = lastId !== lastTurnIdRef.current;
    lastTurnIdRef.current = lastId;
    if (isNewTurn) pinnedRef.current = true;
    if (pinnedRef.current) scrollToBottom();
  }, [turns]);

  // 懒加载 Markdown / 代码块渲染完成后内容会被撑高：ResizeObserver 在贴底状态下继续贴底
  useEffect(() => {
    const element = scrollRef.current;
    const content = contentRef.current;
    if (!element || !content || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      if (pinnedRef.current) element.scrollTop = element.scrollHeight;
    });
    observer.observe(content);
    return () => observer.disconnect();
  }, [hasTurns]);

  const handleScroll = () => {
    const element = scrollRef.current;
    if (!element) return;
    const distance = element.scrollHeight - element.scrollTop - element.clientHeight;
    pinnedRef.current = distance < 120;
  };

  return (
    <main className="flex min-w-0 flex-1 flex-col bg-canvas">
      <div ref={scrollRef} onScroll={handleScroll} className="min-h-0 flex-1 overflow-y-auto px-6 py-5">
        {connection === 'error' && (
          <div className="mb-4 rounded-card border border-ink/25 bg-ink/5 px-3 py-2 text-xs text-ink">
            无法连接 app-server：{error ?? '未知错误'}
          </div>
        )}
        {turns.length === 0 ? (
          <EmptyState />
        ) : (
          <div ref={contentRef} className="mx-auto w-full max-w-[680px]">
            {turns.map((turn) => (
              <TurnView key={turn.id} turn={turn} />
            ))}
          </div>
        )}
      </div>

      {/* 错误必须看得见：以前 error 只在 connection==='error' 时显示，
          发送失败（线程不存在 / 没有可用模型 / 该线程已有回合在执行）全被吞掉，
          用户看到的只是「打字回车没反应」。 */}
      {error && connection !== 'error' && (
        <div
          className="mx-auto mb-2 flex w-full max-w-[680px] items-start gap-2 rounded-card border border-ink/30 bg-panel px-3 py-2 text-xs text-ink"
          data-error-banner
        >
          <span className="min-w-0 flex-1 break-words">出错了：{error}</span>
          <button
            type="button"
            data-error-dismiss
            onClick={() => clearError()}
            className="shrink-0 rounded-md border border-line px-2 py-0.5 text-2xs text-muted transition-colors hover:border-ink/30 hover:text-ink"
          >
            知道了
          </button>
        </div>
      )}

      {notice && (
        <div
          className="mx-auto mb-2 w-full max-w-[680px] rounded-card border border-line bg-panel px-3 py-1.5 text-2xs text-muted"
          data-stream-notice
        >
          {notice}
        </div>
      )}

      {approval && (
        <div
          className="mx-auto mb-2 w-full max-w-[680px] rounded-card border border-ink/30 bg-panel px-3 py-2.5"
          data-approval-card
        >
          <div className="flex items-center gap-2 text-xs text-ink">
            <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-ink" />
            {approval.summary ?? 'Agent 请求执行命令'}
          </div>
          {approval.path && (
            <div className="mt-1 truncate font-mono text-2xs text-faint" title={approval.path}>
              {approval.path}
              {(approval.additions || approval.deletions) && (
                <span className="ml-2">
                  +{approval.additions ?? 0} −{approval.deletions ?? 0}
                </span>
              )}
            </div>
          )}
          <pre className="mt-1.5 max-h-24 overflow-auto whitespace-pre-wrap break-all rounded-md border border-line bg-canvas px-2 py-1.5 font-mono text-[11px] leading-5 text-muted">
            {approval.command}
          </pre>
          <div className="mt-2 flex items-center gap-1.5">
            <button
              type="button"
              data-approval-allow
              onClick={() => void respondApproval('allow')}
              className="rounded-md bg-accent px-2.5 py-1 text-2xs font-medium text-canvas transition-opacity hover:opacity-90"
            >
              允许执行
            </button>
            <button
              type="button"
              data-approval-deny
              onClick={() => void respondApproval('deny')}
              className="rounded-md border border-line bg-canvas px-2.5 py-1 text-2xs text-muted transition-colors hover:border-ink/30 hover:text-ink"
            >
              拒绝
            </button>
            <span className="ml-auto text-2xs text-faint">60 秒未选择自动拒绝</span>
          </div>
        </div>
      )}

      <Composer />
    </main>
  );
}
