import { Cloud, GitBranch, Laptop } from 'lucide-react';
import type { ThreadMode } from '../types';
import { cx } from '../lib/utils';

const MODE_META: Record<ThreadMode, { label: string; icon: typeof Laptop; color: string }> = {
  local: { label: 'Local', icon: Laptop, color: 'var(--local)' },
  worktree: { label: 'Worktree', icon: GitBranch, color: 'var(--worktree)' },
  cloud: { label: 'Cloud', icon: Cloud, color: 'var(--cloud)' },
};

export function ModeBadge({
  mode,
  compact = false,
  className,
}: {
  mode: ThreadMode;
  compact?: boolean;
  className?: string;
}) {
  const meta = MODE_META[mode];
  const Icon = meta.icon;
  return (
    <span
      className={cx(
        'inline-flex items-center gap-1 rounded-[4px] border px-1.5 text-2xs font-medium tracking-wide',
        compact ? 'h-[18px]' : 'h-5',
        className,
      )}
      style={{
        color: meta.color,
        borderColor: `color-mix(in srgb, ${meta.color} 32%, transparent)`,
        background: `color-mix(in srgb, ${meta.color} 10%, transparent)`,
      }}
    >
      <Icon size={10} strokeWidth={2.2} />
      {meta.label}
    </span>
  );
}

export function ModeDot({ mode }: { mode: ThreadMode }) {
  const meta = MODE_META[mode];
  return (
    <span
      className="inline-block h-1.5 w-1.5 rounded-full"
      style={{ background: meta.color, boxShadow: `0 0 8px color-mix(in srgb, ${meta.color} 60%, transparent)` }}
    />
  );
}

export const MODE_LABEL = (mode: ThreadMode) => MODE_META[mode].label;
