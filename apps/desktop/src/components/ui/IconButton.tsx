import * as Tooltip from '@radix-ui/react-tooltip';
import type { ReactNode } from 'react';
import { cx } from '../../lib/utils';

export function IconButton({
  label,
  children,
  onClick,
  active = false,
  danger = false,
  disabled = false,
  className,
  side = 'bottom',
  dataAttr,
}: {
  label: string;
  children: ReactNode;
  onClick?: () => void;
  active?: boolean;
  danger?: boolean;
  disabled?: boolean;
  className?: string;
  side?: 'top' | 'bottom' | 'left' | 'right';
  /** 冒烟/驱动脚本用的稳定选择器，例如 { 'data-settings-trigger': '' } */
  dataAttr?: Record<string, string>;
}) {
  return (
    <Tooltip.Root delayDuration={350}>
      <Tooltip.Trigger asChild>
        <button
          type="button"
          aria-label={label}
          disabled={disabled}
          onClick={onClick}
          {...dataAttr}
          className={cx(
            'app-no-drag grid h-8 w-8 shrink-0 place-items-center rounded-md transition-colors',
            danger
              ? 'text-muted hover:bg-ink hover:text-canvas'
              : active
                ? 'bg-accent-soft text-accent'
                : 'text-muted hover:bg-raised hover:text-ink',
            disabled && 'cursor-not-allowed opacity-40 hover:bg-transparent hover:text-muted',
            className,
          )}
        >
          {children}
        </button>
      </Tooltip.Trigger>
      <Tooltip.Portal>
        <Tooltip.Content
          side={side}
          sideOffset={6}
          className="z-50 rounded-md border border-line bg-panel px-2 py-1 text-xs text-ink shadow-panel"
        >
          {label}
        </Tooltip.Content>
      </Tooltip.Portal>
    </Tooltip.Root>
  );
}

export function TooltipWrap({ label, children }: { label: string; children: ReactNode }) {
  return (
    <Tooltip.Root delayDuration={350}>
      <Tooltip.Trigger asChild>{children}</Tooltip.Trigger>
      <Tooltip.Portal>
        <Tooltip.Content
          sideOffset={6}
          className="z-50 rounded-md border border-line bg-panel px-2 py-1 text-xs text-ink shadow-panel"
        >
          {label}
        </Tooltip.Content>
      </Tooltip.Portal>
    </Tooltip.Root>
  );
}
