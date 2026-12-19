import { useEffect, useRef } from 'react';
import * as Collapsible from '@radix-ui/react-collapsible';
import { AnimatePresence, motion } from 'framer-motion';
import {
  Brain,
  Check,
  ChevronDown,
  FileDiff,
  Loader2,
  Sparkles,
  TerminalSquare,
} from 'lucide-react';
import type { AgentItem, Turn } from '../types';
import { useAppStore } from '../store/useAppStore';
import { cx, formatDuration } from '../lib/utils';

function StepIcon({ item }: { item: AgentItem }) {
  if (item.type === 'reasoning') return <Brain size={11} />;
  if (item.type === 'command') return <TerminalSquare size={11} />;
  return <FileDiff size={11} />;
}

function StepBody({ item }: { item: AgentItem }) {
  if (item.type === 'reasoning') {
    return (
      <p className={cx('whitespace-pre-wrap text-xs leading-[1.7] text-muted', item.status === 'in_progress' && 'stream-caret')}>
        {item.text || '正在整理思路…'}
      </p>
    );
  }
  if (item.type === 'command') {
    return (
      <div className="space-y-1.5">
        <div className="flex items-center gap-1.5 font-mono text-xs text-ink">
          <span className="text-faint">$</span>
          <span className="truncate">{item.command}</span>
          {item.exitCode !== undefined && (
            <span
              className={cx(
                'ml-auto rounded-[3px] border px-1 font-mono text-2xs',
                item.exitCode === 0
                  ? 'border-cloud/30 text-ink'
                  : 'border-ink/30 text-ink',
              )}
            >
              exit {item.exitCode}
            </span>
          )}
        </div>
        {item.output && (
          <pre className="max-h-24 overflow-hidden whitespace-pre-wrap rounded-md border border-line bg-canvas px-2 py-1.5 font-mono text-[10.5px] leading-[1.65] text-faint">
            {item.output}
          </pre>
        )}
      </div>
    );
  }
  if (item.type !== 'file_change') return null;
  const diffLines = (item.diff ?? '').split('\n').filter((line) => line.length > 0);
  return (
    <div className="space-y-1">
      <div className="flex items-center gap-2">
        <span className="truncate font-mono text-xs text-ink">{item.path}</span>
        <span className="ml-auto shrink-0 font-mono text-2xs text-ink">+{item.additions}</span>
        <span className="shrink-0 font-mono text-2xs text-faint">-{item.deletions}</span>
      </div>
      {/* 文件修改过程：把 unified diff 直接摊在对话里，不再只有一行 +N -M 让人猜改了什么 */}
      {diffLines.length > 0 && (
        <pre
          data-file-diff
          className="max-h-56 overflow-auto whitespace-pre rounded-md border border-line bg-canvas px-2 py-1.5 font-mono text-[10.5px] leading-[1.6]"
        >
          {diffLines.map((line, index) => (
            <div
              key={index}
              className={cx(
                line.startsWith('+') && !line.startsWith('+++')
                  ? 'bg-ink/5 text-ink'
                  : line.startsWith('-') && !line.startsWith('---')
                    ? 'bg-ink/10 text-muted'
                    : 'text-faint',
              )}
            >
              {line}
            </div>
          ))}
        </pre>
      )}
    </div>
  );
}

function StepTitle({ item }: { item: AgentItem }) {
  if (item.type === 'reasoning') return <span>思考</span>;
  if (item.type === 'command') return <span>执行命令</span>;
  return <span>修改文件</span>;
}

export function ActivityGroup({ turn }: { turn: Turn }) {
  const expandedMap = useAppStore((state) => state.activityExpanded);
  const setExpanded = useAppStore((state) => state.setActivityExpanded);
  const steps = turn.items.filter((item) => item.type !== 'message');
  const running = turn.status === 'running';
  const expanded = expandedMap[turn.id] ?? running;
  const collapsedOnce = useRef(false);

  useEffect(() => {
    if (running) {
      collapsedOnce.current = false;
      return;
    }
    if (collapsedOnce.current) return;
    collapsedOnce.current = true;
    const timer = window.setTimeout(() => setExpanded(turn.id, false), 1400);
    return () => window.clearTimeout(timer);
  }, [running, setExpanded, turn.id]);

  if (steps.length === 0) return null;

  return (
    <div className="ml-9 max-w-[720px]">
      <Collapsible.Root open={expanded} onOpenChange={(open) => setExpanded(turn.id, open)}>
        <div className="overflow-hidden rounded-card border border-line bg-panel">
          <Collapsible.Trigger asChild>
            <button
              type="button"
              className="flex w-full items-center gap-2 px-2.5 py-2 text-left transition-colors hover:bg-raised"
            >
              <span
                className={cx(
                  'grid h-5 w-5 place-items-center rounded-[5px]',
                  running ? 'bg-accent-soft text-accent' : 'bg-raised text-muted',
                )}
              >
                <Sparkles size={11} />
              </span>
              <span className="text-xs font-medium text-ink">执行过程</span>
              <span className="text-2xs text-faint">{steps.length} 步</span>
              <span className="text-2xs text-faint">·</span>
              <span className="font-mono text-2xs text-faint">
                {formatDuration(turn.startedAt, turn.completedAt)}
              </span>
              <span className="ml-auto flex items-center gap-1.5">
                {running ? (
                  <span className="flex items-center gap-1 text-2xs text-accent">
                    <Loader2 size={10} className="animate-spin" />
                    进行中
                  </span>
                ) : (
                  <span className="flex items-center gap-1 text-2xs text-ink">
                    <Check size={10} />
                    已完成
                  </span>
                )}
                <ChevronDown
                  size={13}
                  className={cx('text-faint transition-transform duration-200', expanded && 'rotate-180')}
                />
              </span>
            </button>
          </Collapsible.Trigger>

          <AnimatePresence initial={false}>
            {expanded && (
              <Collapsible.Content forceMount asChild>
                <motion.div
                  initial={{ height: 0, opacity: 0 }}
                  animate={{ height: 'auto', opacity: 1 }}
                  exit={{ height: 0, opacity: 0 }}
                  transition={{ duration: 0.18, ease: 'easeOut' }}
                  className="overflow-hidden"
                >
                  <div className="border-t border-line px-2.5 py-2">
                    {steps.map((item, index) => (
                      <div key={item.id} className="relative flex gap-2.5 pb-2 last:pb-0">
                        {index < steps.length - 1 && (
                          <span className="absolute left-[9px] top-5 h-[calc(100%-14px)] w-px bg-line" />
                        )}
                        <span
                          className={cx(
                            'relative z-10 mt-0.5 grid h-[18px] w-[18px] shrink-0 place-items-center rounded-full border',
                            item.status === 'in_progress'
                              ? 'border-accent/40 bg-accent-soft text-accent'
                              : 'border-line bg-raised text-faint',
                          )}
                        >
                          {item.status === 'in_progress' ? (
                            <Loader2 size={9} className="animate-spin" />
                          ) : (
                            <StepIcon item={item} />
                          )}
                        </span>
                        <div className="min-w-0 flex-1">
                          <div className="mb-0.5 flex items-center gap-1.5 text-2xs text-faint">
                            <StepTitle item={item} />
                            {item.type === 'command' && item.durationMs ? (
                              <span className="font-mono">{(item.durationMs / 1000).toFixed(1)}s</span>
                            ) : null}
                          </div>
                          <StepBody item={item} />
                        </div>
                      </div>
                    ))}
                  </div>
                </motion.div>
              </Collapsible.Content>
            )}
          </AnimatePresence>
        </div>
      </Collapsible.Root>
    </div>
  );
}
