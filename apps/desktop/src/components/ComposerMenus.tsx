import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Check, ChevronDown, Plus, Search, Settings2 } from 'lucide-react';
import { useAppStore } from '../store/useAppStore';
import { cx } from '../lib/utils';

/**
 * 输入栏的两个轻量弹层：模型选择、思考强度。
 *
 * 为什么不用原生 select：原生下拉在 Windows 上是系统样式（蓝色高亮、不可键盘上下文），
 * 与「Claude Code 那种就地切换」差得远。这里自绘：↑/↓ 移动、Enter 选中、Esc 关闭、点外部关闭。
 */
function usePopover() {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (event: MouseEvent) => {
      if (!ref.current?.contains(event.target as Node)) setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  return { open, setOpen, ref };
}

export const EFFORT_OPTIONS = [
  { value: 'auto', label: '自动', hint: '不下发参数' },
  { value: 'off', label: '关', hint: '不开思考' },
  { value: 'low', label: '低', hint: '短思考' },
  { value: 'medium', label: '中', hint: '平衡' },
  { value: 'high', label: '高', hint: '长思考' },
] as const;

/**
 * 权限档位（对齐 Claude Code 的 Plan / 默认 / 接受编辑）：
 *  - 计划：只读，写文件与命令直接拒绝
 *  - 构建：写文件与命令都弹审批（默认）
 *  - 自动：不弹审批，沙箱照旧
 */
export const PERMISSION_OPTIONS = [
  { value: 'plan', label: '计划', hint: '只读' },
  { value: 'build', label: '构建', hint: '每步确认' },
  { value: 'auto', label: '自动', hint: '放行' },
] as const;

/** 共用的自绘下拉：↑/↓ 移动、Enter 选中、Esc 关闭、点外部关闭。 */
export function OptionMenu<T extends string>({
  value,
  options,
  onSelect,
  trigger,
  dataTrigger,
  dataMenu,
  dataOption,
  align = 'bottom',
  className,
}: {
  value: T;
  options: readonly { value: T; label: string; hint?: string }[];
  onSelect: (value: T) => void;
  trigger: React.ReactNode;
  dataTrigger?: string;
  dataMenu?: string;
  dataOption?: (value: T) => string;
  align?: 'bottom' | 'top';
  className?: string;
}) {
  const { open, setOpen, ref } = usePopover();
  const [cursor, setCursor] = useState(0);
  const [placement, setPlacement] = useState<'bottom' | 'top'>(align);

  useEffect(() => {
    if (!open) return;
    setCursor(Math.max(0, options.findIndex((option) => option.value === value)));
  }, [open, value, options]);

  /**
   * 按可用空间自动翻转展开方向。
   * 输入栏贴在窗口底部（根容器 h-screen overflow-hidden），向下弹会被裁掉；
   * 设置弹窗内容区是 overflow-y-auto，靠下的控件向下弹同样会被裁。
   * 所以以「最近的所有会裁剪绝对定位子元素的祖先」的交集作为边界，而不是视口。
   * 用 useLayoutEffect 在绘制前定好方向，避免先向下再跳到上方的闪烁。
   */
  useLayoutEffect(() => {
    if (!open) return;
    const el = ref.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const needed = options.length * 30 + 12; // 每行约 30px + 上下 padding
    let clipTop = 0;
    let clipBottom = window.innerHeight;
    for (let node = el.parentElement; node; node = node.parentElement) {
      const { overflowY } = getComputedStyle(node);
      if (/(auto|scroll|hidden|clip)/.test(overflowY)) {
        const box = node.getBoundingClientRect();
        clipTop = Math.max(clipTop, box.top);
        clipBottom = Math.min(clipBottom, box.bottom);
      }
    }
    const below = clipBottom - rect.bottom;
    const above = rect.top - clipTop;
    let next = align;
    if (below < needed && above > below) next = 'top';
    else if (above < needed && below > above) next = 'bottom';
    setPlacement(next);
  }, [open, align, options.length, ref]);

  const commit = (next: T) => {
    setOpen(false);
    onSelect(next);
  };

  return (
    <div className={cx('relative', className)} ref={ref}>
      <button
        type="button"
        data-menu-trigger={dataTrigger}
        onClick={() => setOpen((wasOpen) => !wasOpen)}
        className="flex h-7 w-full items-center justify-between gap-1 rounded-md px-1.5 text-2xs text-muted transition-colors hover:bg-raised hover:text-ink"
      >
        {trigger}
        <ChevronDown size={10} className="shrink-0" />
      </button>
      {open && (
        <div
          data-menu={dataMenu}
          role="listbox"
          tabIndex={-1}
          onKeyDown={(event) => {
            if (event.key === 'ArrowDown') {
              event.preventDefault();
              setCursor((index) => (index + 1) % options.length);
            } else if (event.key === 'ArrowUp') {
              event.preventDefault();
              setCursor((index) => (index - 1 + options.length) % options.length);
            } else if (event.key === 'Enter') {
              event.preventDefault();
              commit(options[cursor].value);
            }
          }}
          className={cx(
            'absolute left-0 z-50 w-full min-w-[9rem] overflow-hidden rounded-card border border-line bg-panel py-1 shadow-panel',
            placement === 'top' ? 'bottom-full mb-1' : 'top-full mt-1',
          )}
        >
          {options.map((option, index) => (
            <button
              key={option.value}
              type="button"
              role="option"
              aria-selected={option.value === value}
              data-menu-option={dataOption ? dataOption(option.value) : option.value}
              onMouseEnter={() => setCursor(index)}
              onClick={() => commit(option.value)}
              className={cx(
                'flex w-full items-center gap-2 whitespace-nowrap px-2.5 py-1.5 text-left text-xs transition-colors',
                index === cursor ? 'bg-raised text-ink' : 'text-muted hover:bg-raised/60',
              )}
            >
              <span className="grid w-3 place-items-center">
                {option.value === value && <Check size={10} />}
              </span>
              <span className="flex-1">{option.label}</span>
              {option.hint && <span className="shrink-0 text-2xs text-faint">{option.hint}</span>}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

export function PermissionMenu() {
  const config = useAppStore((state) => state.modelConfig);
  const saveModelConfig = useAppStore((state) => state.saveModelConfig);
  const current = (config?.permissionMode ?? 'build') as (typeof PERMISSION_OPTIONS)[number]['value'];
  const meta = PERMISSION_OPTIONS.find((option) => option.value === current) ?? PERMISSION_OPTIONS[1];

  return (
    <OptionMenu
      value={current}
      options={PERMISSION_OPTIONS}
      onSelect={(value) => void saveModelConfig({ permissionMode: value })}
      dataTrigger="permission-trigger"
      dataMenu="permission-menu"
      dataOption={(value) => `permission-${value}`}
      trigger={<span>权限 {meta.label}</span>}
      // 输入栏贴窗口底部，默认向上弹；自动翻转仍会在空间变化时兜底
      align="top"
      className="shrink-0"
    />
  );
}

/**
 * 权限档位分段控件。
 *
 * 形态对齐 Claude Code 输入框底部的 Read / Edit / Yolo：三个并排、当前档有底色块，
 * 点一下即时生效（与设置弹窗里的同一项共用 `permissionMode`，两处天然同步）。
 * 比原来的下拉少一次点击，也让「现在是什么档」一直可见。
 */
export function PermissionSegments() {
  const config = useAppStore((state) => state.modelConfig);
  const saveModelConfig = useAppStore((state) => state.saveModelConfig);
  const current = (config?.permissionMode ?? 'build') as (typeof PERMISSION_OPTIONS)[number]['value'];

  return (
    <div
      role="group"
      aria-label="权限档位"
      data-permission-segments
      className="flex h-7 shrink-0 items-center gap-0.5"
    >
      {PERMISSION_OPTIONS.map((option) => {
        const active = option.value === current;
        return (
          <button
            key={option.value}
            type="button"
            title={option.hint}
            aria-pressed={active}
            data-permission-segment={option.value}
            onClick={() => void saveModelConfig({ permissionMode: option.value })}
            className={cx(
              'h-6 rounded-[6px] px-2 text-xs transition-colors',
              active ? 'bg-raised text-ink' : 'text-faint hover:bg-raised/50 hover:text-ink',
            )}
          >
            {option.label}
          </button>
        );
      })}
    </div>
  );
}

export function EffortMenu() {
  const config = useAppStore((state) => state.modelConfig);
  const saveModelConfig = useAppStore((state) => state.saveModelConfig);
  const { open, setOpen, ref } = usePopover();
  const [cursor, setCursor] = useState(0);
  const current = config?.reasoningEffort ?? 'auto';

  useEffect(() => {
    if (!open) return;
    setCursor(Math.max(0, EFFORT_OPTIONS.findIndex((option) => option.value === current)));
  }, [open, current]);

  const commit = (value: string) => {
    setOpen(false);
    void saveModelConfig({ reasoningEffort: value as (typeof EFFORT_OPTIONS)[number]['value'] });
  };

  return (
    <div className="relative" ref={ref}>
      <button
        type="button"
        data-effort-trigger
        title="思考强度"
        onClick={() => setOpen((value) => !value)}
        className="group flex h-7 items-center gap-1 rounded-[6px] px-1.5 text-xs text-faint transition-colors hover:bg-raised hover:text-ink"
      >
        {EFFORT_OPTIONS.find((option) => option.value === current)?.label ?? '自动'}
        <ChevronDown size={9} className="opacity-0 transition-opacity group-hover:opacity-100" />
      </button>

      {open && (
        <div
          data-effort-menu
          onKeyDown={(event) => {
            if (event.key === 'ArrowDown') {
              event.preventDefault();
              setCursor((value) => (value + 1) % EFFORT_OPTIONS.length);
            } else if (event.key === 'ArrowUp') {
              event.preventDefault();
              setCursor((value) => (value - 1 + EFFORT_OPTIONS.length) % EFFORT_OPTIONS.length);
            } else if (event.key === 'Enter') {
              event.preventDefault();
              commit(EFFORT_OPTIONS[cursor].value);
            }
          }}
          tabIndex={-1}
          className="absolute bottom-full left-0 z-40 mb-1 w-44 overflow-hidden rounded-card border border-line bg-panel py-1 shadow-panel"
        >
          {EFFORT_OPTIONS.map((option, index) => (
            <button
              key={option.value}
              type="button"
              data-effort-option={option.value}
              onMouseEnter={() => setCursor(index)}
              onClick={() => commit(option.value)}
              className={cx(
                'flex w-full items-center gap-2 px-2.5 py-1.5 text-left text-xs transition-colors',
                index === cursor ? 'bg-raised text-ink' : 'text-muted hover:bg-raised/60',
              )}
            >
              <span className="grid w-3 place-items-center">
                {option.value === current && <Check size={10} />}
              </span>
              <span className="flex-1">{option.label}</span>
              <span className="text-2xs text-faint">{option.hint}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

/** 模型菜单里的一行：本地 provider 的模型。 */
type MenuEntry = {
  key: string;
  model: string;
  provider: string;
  /** 所属提供商 id：切换模型时连带切换，凭据跟着走 */
  providerId?: string;
};

export function ModelMenu() {
  const config = useAppStore((state) => state.modelConfig);
  const addSavedModel = useAppStore((state) => state.addSavedModel);
  const selectSavedModel = useAppStore((state) => state.selectSavedModel);
  const setModelManagerOpen = useAppStore((state) => state.setModelManagerOpen);
  const { open, setOpen, ref } = usePopover();
  const [query, setQuery] = useState('');
  const [cursor, setCursor] = useState(0);
  const searchRef = useRef<HTMLInputElement>(null);

  const catalog = config?.modelCatalog ?? [];
  const localEntries: MenuEntry[] = catalog
    .filter((item) => item.visible)
    .map((item) => ({
      key: item.key,
      model: item.model,
      provider: item.provider,
      providerId: item.providerId,
    }));
  const allEntries = localEntries;

  const activeProvider = config?.providers?.find(
    (item) => item.id === config.activeProviderId,
  );
  // 三种状态分开说清楚：「没选模型」和「没配密钥」是两回事，
  // 之前都显示「Mock 模型（未配置密钥）」，用户以为密钥丢了。
  // 触发器只显示模型名：带提供商前缀会太长（`token.sensenova.cn · sensenova-u1.6-lite`），
  // 提供商归属在弹层里按分组显示，hover 的 title 仍保留完整信息。
  const label = !config
    ? '未配置模型'
    : config.realReady
      ? config.activeModel || '已配置模型'
      : activeProvider
        ? activeProvider.hasKey
          ? '未选择模型'
          : '未配置密钥'
        : '未配置模型';
  const fullLabel = config?.realReady
    ? `${activeProvider?.name ?? ''} · ${config.activeModel}`
    : label;

  const isActive = (item: MenuEntry) => item.key === config?.activeModelKey;

  const needle = query.trim().toLowerCase();
  const flat = needle
    ? allEntries.filter(
        (item) =>
          item.model.toLowerCase().includes(needle) || item.provider.toLowerCase().includes(needle),
      )
    : allEntries;

  useEffect(() => {
    if (!open) return;
    setQuery('');
    setCursor(Math.max(0, flat.findIndex(isActive)));
    const timer = window.setTimeout(() => searchRef.current?.focus(), 20);
    return () => window.clearTimeout(timer);
    // 打开时重置，之后的过滤由输入驱动
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const groups = new Map<string, MenuEntry[]>();
  for (const item of flat) {
    const groupKey = item.providerId ?? item.provider;
    const list = groups.get(groupKey) ?? [];
    list.push(item);
    groups.set(groupKey, list);
  }

  const commit = (item: MenuEntry) => {
    setOpen(false);
    if (!item.providerId) return;
    // 切换模型 = 切换到它所属的提供商，主进程会把该提供商的密钥落位
    void selectSavedModel({ providerId: item.providerId, model: item.model });
  };

  return (
    <div className="relative" ref={ref}>
      <button
        type="button"
        data-model-trigger
        title={fullLabel}
        onClick={() => setOpen((value) => !value)}
        className="group flex h-7 max-w-[240px] items-center gap-1 rounded-[6px] px-1.5 text-xs text-muted transition-colors hover:bg-raised hover:text-ink"
      >
        <span className="truncate">{label}</span>
        <ChevronDown size={9} className="shrink-0 opacity-0 transition-opacity group-hover:opacity-100" />
      </button>

      {open && (
        <div
          data-model-menu
          className="absolute bottom-full left-0 z-50 mb-1 w-80 overflow-hidden rounded-card border border-line bg-panel shadow-panel"
        >
          <div className="flex items-center gap-2 border-b border-line px-2.5">
            <Search size={11} className="shrink-0 text-faint" />
            <input
              ref={searchRef}
              value={query}
              onChange={(event) => {
                setQuery(event.target.value);
                setCursor(0);
              }}
              onKeyDown={(event) => {
                if (event.key === 'ArrowDown') {
                  event.preventDefault();
                  if (flat.length) setCursor((value) => (value + 1) % flat.length);
                } else if (event.key === 'ArrowUp') {
                  event.preventDefault();
                  if (flat.length) setCursor((value) => (value - 1 + flat.length) % flat.length);
                } else if (event.key === 'Enter') {
                  event.preventDefault();
                  if (flat[cursor]) commit(flat[cursor]);
                } else if (event.key === 'Escape') {
                  event.preventDefault();
                  setOpen(false);
                }
              }}
              placeholder="搜索模型"
              data-model-search
              className="h-8 min-w-0 flex-1 bg-transparent text-xs text-ink outline-none placeholder:text-faint"
            />
          </div>

          <div className="max-h-60 overflow-y-auto py-1" data-model-options>
            {flat.length === 0 && (
              <p className="px-2.5 py-2 text-2xs leading-4 text-faint">
                {allEntries.length === 0
                  ? '还没有模型。去设置 → 模型接入 → 「查看可用模型」，把该提供商的模型加进来。'
                  : '没有匹配的模型'}
              </p>
            )}
            {[...groups.entries()].map(([groupKey, items]) => (
              <div key={groupKey} data-model-group={groupKey}>
                <div className="px-2.5 pb-0.5 pt-1.5 text-2xs uppercase tracking-[0.12em] text-faint">
                  {items[0]?.provider ?? groupKey}
                </div>
                {items.map((item) => {
                  const index = flat.indexOf(item);
                  const active = isActive(item);
                  return (
                    <button
                      key={item.key}
                      type="button"
                      data-model-saved={item.key}
                      onMouseEnter={() => setCursor(index)}
                      onClick={() => commit(item)}
                      className={cx(
                        'flex w-full items-center gap-2 px-2.5 py-1.5 text-left text-xs transition-colors',
                        index === cursor ? 'bg-raised text-ink' : 'text-muted hover:bg-raised/60',
                      )}
                    >
                      <span className="grid w-3 shrink-0 place-items-center">
                        {active && <Check size={10} />}
                      </span>
                      <span className="min-w-0 flex-1 truncate font-mono text-2xs">{item.model}</span>
                    </button>
                  );
                })}
              </div>
            ))}
          </div>

          <div className="border-t border-line p-1">
            <button
              type="button"
              data-model-add-current
              onClick={() => {
                if (!config?.activeProviderId || !config.activeModel) return;
                void addSavedModel({
                  providerId: config.activeProviderId,
                  model: config.activeModel,
                }).then(() => setOpen(false));
              }}
              className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-2xs text-muted transition-colors hover:bg-raised hover:text-ink"
            >
              <Plus size={10} />
              收藏当前模型
            </button>
            <button
              type="button"
              data-model-manage
              onClick={() => {
                setOpen(false);
                setModelManagerOpen(true);
              }}
              className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-2xs text-muted transition-colors hover:bg-raised hover:text-ink"
            >
              <Settings2 size={10} />
              管理模型
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
