import { useEffect, useRef, useState } from 'react';
import { Check, Plus, RefreshCw, Search, X } from 'lucide-react';
import { useAppStore } from '../store/useAppStore';
import { cx } from '../lib/utils';
import type { ModelCatalogEntry } from '../types';

/** 纯黑白主题的自绘开关，不用彩色（项目约定：只有明暗两档）。 */
function Toggle({
  checked,
  onChange,
  label,
  dataAttr,
}: {
  checked: boolean;
  onChange: () => void;
  label: string;
  dataAttr?: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      data-model-toggle={dataAttr}
      onClick={onChange}
      className={cx(
        'relative h-[17px] w-[30px] shrink-0 rounded-full border transition-colors',
        checked ? 'border-ink bg-ink' : 'border-line bg-raised',
      )}
    >
      <span
        className={cx(
          'absolute top-[1px] h-[13px] w-[13px] rounded-full transition-all',
          checked ? 'left-[14px] bg-canvas' : 'left-[1px] bg-faint',
        )}
      />
    </button>
  );
}

/**
 * 管理模型：自定义「输入栏模型选择器」里显示哪些模型。
 * 列表来自本地目录（检测端点后保存），开关只影响显示，不删除配置、不改变当前生效的模型。
 */
export function ModelManagerDialog() {
  const open = useAppStore((state) => state.modelManagerOpen);
  const setOpen = useAppStore((state) => state.setModelManagerOpen);
  const setSettingsOpen = useAppStore((state) => state.setSettingsOpen);
  const config = useAppStore((state) => state.modelConfig);
  const discoverModels = useAppStore((state) => state.discoverModels);
  const setModelVisibility = useAppStore((state) => state.setModelVisibility);

  const [query, setQuery] = useState('');
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<{ tone: 'ok' | 'err'; text: string } | null>(null);
  const backdropPressed = useRef(false);
  const searchRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open) return;
    setStatus(null);
    setQuery('');
    const timer = window.setTimeout(() => searchRef.current?.focus(), 30);
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener('keydown', onKey);
    };
  }, [open, setOpen]);

  if (!open) return null;

  const catalog = config?.modelCatalog ?? [];
  const needle = query.trim().toLowerCase();
  const filtered = needle
    ? catalog.filter(
        (item) =>
          item.model.toLowerCase().includes(needle) || item.provider.toLowerCase().includes(needle),
      )
    : catalog;

  // 按提供商分组：同一端点挂多个账号时各自成组，互不合并
  const groups = new Map<string, ModelCatalogEntry[]>();
  for (const item of filtered) {
    const list = groups.get(item.providerId) ?? [];
    list.push(item);
    groups.set(item.providerId, list);
  }

  const runDiscover = async () => {
    setBusy(true);
    setStatus(null);
    const result = await discoverModels();
    setStatus(
      result.ok
        ? { tone: 'ok', text: `检测完成，新增 ${result.added ?? 0} 个模型` }
        : { tone: 'err', text: result.error ?? '检测失败' },
    );
    setBusy(false);
  };

  return (
    <div
      className="fixed inset-0 z-[60] flex items-center justify-center bg-black/45 p-6"
      onMouseDown={(event) => {
        backdropPressed.current = event.target === event.currentTarget;
      }}
      onClick={(event) => {
        if (backdropPressed.current && event.target === event.currentTarget) setOpen(false);
        backdropPressed.current = false;
      }}
      data-model-manager-dialog
    >
      <div
        className="flex max-h-[76vh] w-[540px] flex-col overflow-hidden rounded-panel border border-line bg-panel shadow-float"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="flex shrink-0 items-start gap-3 border-b border-line px-4 py-3">
          <div className="min-w-0 flex-1">
            <h2 className="text-sm font-medium text-ink">管理模型</h2>
            <p className="mt-0.5 text-2xs text-faint">自定义模型选择器中显示的模型。</p>
          </div>
          <button
            type="button"
            data-model-connect
            onClick={() => {
              setOpen(false);
              setSettingsOpen(true);
            }}
            className="flex h-7 shrink-0 items-center gap-1.5 rounded-md border border-line bg-canvas px-2.5 text-2xs text-ink transition-colors hover:bg-raised"
          >
            <Plus size={11} />
            连接提供商
          </button>
          <button
            type="button"
            data-model-manager-close
            aria-label="关闭"
            onClick={() => setOpen(false)}
            className="grid h-6 w-6 shrink-0 place-items-center rounded text-faint transition-colors hover:bg-raised hover:text-ink"
          >
            <X size={13} />
          </button>
        </div>

        <div className="shrink-0 border-b border-line px-4 py-2.5">
          <div className="flex items-center gap-2 rounded-md border border-line bg-canvas px-2.5">
            <Search size={12} className="shrink-0 text-faint" />
            <input
              ref={searchRef}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="搜索模型"
              data-model-manager-search
              className="h-8 min-w-0 flex-1 bg-transparent text-xs text-ink outline-none placeholder:text-faint"
            />
          </div>
          <div className="mt-2 flex items-center gap-2">
            <button
              type="button"
              data-model-discover
              disabled={busy}
              onClick={() => void runDiscover()}
              className="flex h-7 items-center gap-1.5 rounded-md border border-line px-2.5 text-2xs text-muted transition-colors hover:border-ink/30 hover:text-ink disabled:opacity-50"
            >
              <RefreshCw size={11} className={busy ? 'animate-spin' : ''} />
              {busy ? '检测中…' : '检测可用模型'}
            </button>
            <span className="text-2xs text-faint">
              {catalog.length} 个已发现 · {catalog.filter((item) => item.visible).length} 个显示
            </span>
            {status && (
              <span
                data-model-discover-status={status.tone}
                className={cx('ml-auto truncate text-2xs', status.tone === 'ok' ? 'text-ink' : 'text-faint')}
              >
                {status.text}
              </span>
            )}
          </div>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto p-3" data-model-manager-list>
          {groups.size === 0 ? (
            <div className="flex h-full min-h-[140px] flex-col items-center justify-center gap-2 text-center">
              <Search size={18} className="text-faint" />
              <p className="text-xs text-muted">
                {catalog.length === 0 ? '还没有检测到任何模型' : '没有匹配的模型'}
              </p>
              <p className="max-w-[300px] text-2xs leading-4 text-faint">
                {catalog.length === 0
                  ? '点「检测可用模型」从当前端点拉取清单，或先「连接提供商」填写 Base URL 与密钥。'
                  : '换个关键词，或清空搜索框查看全部。'}
              </p>
            </div>
          ) : (
            [...groups.entries()].map(([providerId, items]) => {
              const providerName = items[0]?.provider ?? providerId;
              const allVisible = items.every((item) => item.visible);
              return (
                <section key={providerId} className="mb-3 last:mb-0" data-model-group={providerId}>
                  <div className="mb-1.5 flex items-center gap-2 px-1">
                    <span className="min-w-0 flex-1 truncate text-xs font-medium text-ink">
                      {providerName}
                    </span>
                    <span
                      className="max-w-[150px] truncate font-mono text-2xs text-faint"
                      title={items[0]?.baseUrl ?? ''}
                    >
                      {items[0]?.baseUrl}
                    </span>
                    <span className="font-mono text-2xs text-faint">{items.length}</span>
                    <Toggle
                      checked={allVisible}
                      label={`${allVisible ? '隐藏' : '显示'} ${providerName} 全部模型`}
                      dataAttr={`group:${providerId}`}
                      onChange={() =>
                        void setModelVisibility({ providerId, visible: !allVisible })
                      }
                    />
                  </div>
                  <div className="overflow-hidden rounded-card border border-line bg-canvas">
                    {items.map((item) => (
                      <div
                        key={item.key}
                        className="flex items-center gap-2 border-b border-line px-2.5 py-2 last:border-b-0"
                        data-model-entry={item.key}
                      >
                        <span className="min-w-0 flex-1 truncate font-mono text-2xs text-ink" title={item.baseUrl}>
                          {item.model}
                        </span>
                        {item.active && (
                          <span className="flex shrink-0 items-center gap-0.5 text-2xs text-faint">
                            <Check size={10} />
                            当前
                          </span>
                        )}
                        <Toggle
                          checked={item.visible}
                          label={`${item.visible ? '隐藏' : '显示'} ${item.model}`}
                          dataAttr={item.key}
                          onChange={() =>
                            void setModelVisibility({
                              providerId: item.providerId,
                              model: item.model,
                              visible: !item.visible,
                            })
                          }
                        />
                      </div>
                    ))}
                  </div>
                </section>
              );
            })
          )}
        </div>

        <div className="shrink-0 border-t border-line px-4 py-2 text-2xs leading-4 text-faint">
          关闭的模型只是从输入栏列表中收起，配置不会删除；正在使用的模型被收起后依然生效。
        </div>
      </div>
    </div>
  );
}
