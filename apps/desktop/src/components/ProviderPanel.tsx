/**
 * 模型接入：左侧提供商列表 + 右侧编辑器（两栏 master-detail）。
 *
 * 为什么拆开：单列长卡片一条到底，提供商一多就要滚很久，而且「当前是哪家」
 * 与「正在编辑哪家」两件事混在一起（曾出现圆圈切了、表单还是上一家的错觉）。
 * 现在列表只负责「选」，编辑器只负责「改」，两者共享同一个选中项。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Check, Plus, RefreshCw, Trash2, X } from 'lucide-react';
import { useAppStore } from '../store/useAppStore';
import type { ModelKind } from '../types';
import { cx } from '../lib/utils';

const KIND_OPTIONS: Array<{ value: ModelKind; label: string }> = [
  { value: 'openai-compatible', label: 'OpenAI 兼容（DeepSeek / Moonshot / SenseNova / vLLM…）' },
  { value: 'anthropic', label: 'Anthropic Messages' },
  { value: 'ollama', label: 'Ollama 原生（本地，免 Key）' },
];

const DEFAULT_BASE_URL: Record<ModelKind, string> = {
  'openai-compatible': 'https://api.openai.com/v1',
  anthropic: 'https://api.anthropic.com',
  ollama: 'http://127.0.0.1:11434',
};

type Draft = {
  id: string;
  name: string;
  kind: ModelKind;
  baseUrl: string;
  apiKey: string;
};

const EMPTY_DRAFT: Draft = {
  id: '',
  name: '',
  kind: 'openai-compatible',
  baseUrl: DEFAULT_BASE_URL['openai-compatible'],
  apiKey: '',
};

/** 草稿是否有未保存改动：切选中项时只跟随干净草稿，不静默丢弃用户输入。 */
function isDraftDirty(
  draft: Draft,
  providers: Array<{ id: string; name: string; kind: ModelKind; baseUrl: string }>,
) {
  const saved = providers.find((item) => item.id === draft.id);
  if (!saved) {
    return (
      Boolean(draft.id || draft.name.trim() || draft.apiKey.trim()) ||
      draft.baseUrl !== EMPTY_DRAFT.baseUrl ||
      draft.kind !== EMPTY_DRAFT.kind
    );
  }
  return (
    draft.apiKey.trim() !== '' ||
    draft.name !== saved.name ||
    draft.kind !== saved.kind ||
    draft.baseUrl !== saved.baseUrl
  );
}

// ── 左栏：提供商列表 ───────────────────────────────────────────────────────

export function ProviderList({
  selectedId,
  onSelect,
  onNew,
}: {
  selectedId: string;
  onSelect: (id: string) => void;
  onNew: () => void;
}) {
  const modelConfig = useAppStore((state) => state.modelConfig);
  const providers = modelConfig?.providers ?? [];
  const activeProviderId = modelConfig?.activeProviderId ?? '';
  const selectProvider = useAppStore((state) => state.selectProvider);

  return (
    <section className="flex min-h-0 flex-col" data-provider-panel>
      <div className="flex shrink-0 items-center gap-2 px-3 pb-1 pt-2">
        <span className="min-w-0 flex-1 text-2xs text-faint">
          {providers.length ? `${providers.length} 个提供商` : '还没有提供商'}
        </span>
        <button
          type="button"
          data-provider-add
          onClick={onNew}
          title="新增提供商"
          className="flex h-6 shrink-0 items-center gap-1 rounded border border-line bg-panel px-1.5 text-2xs text-ink transition-colors hover:border-ink/40"
        >
          <Plus size={10} />
          新增
        </button>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-2">
        {providers.length === 0 && (
          <p className="px-1.5 py-2 text-2xs leading-4 text-faint">
            还没有提供商。点右上角 + 新增，填好协议、Base URL 与密钥后会自动检测模型。
          </p>
        )}
        {providers.map((provider) => {
          const selected = provider.id === selectedId;
          return (
            <button
              key={provider.id}
              type="button"
              data-provider-item={provider.id}
              data-provider-active={provider.active ? 'true' : 'false'}
              data-provider-select={provider.id}
              onClick={() => {
                // 点一行 = 选中并切换到它（圆圈与表单必须同步，这是用户明确要求的一致性）
                onSelect(provider.id);
                void selectProvider(provider.id);
              }}
              className={cx(
                'mb-1 w-full rounded-md border px-2 py-1.5 text-left transition-colors',
                selected
                  ? 'border-ink/50 bg-raised'
                  : 'border-transparent hover:border-line hover:bg-raised/50',
              )}
            >
              <span className="flex items-center gap-1.5">
                <span
                  className={cx(
                    'grid h-3 w-3 shrink-0 place-items-center rounded-full border',
                    provider.active ? 'border-ink bg-ink' : 'border-line',
                  )}
                >
                  {provider.active && <Check size={7} className="text-canvas" />}
                </span>
                <span className="min-w-0 flex-1 truncate text-xs text-ink">
                  {provider.name || provider.id}
                </span>
                {provider.active && <span className="shrink-0 text-[10px] text-faint">当前</span>}
              </span>
              <span className="mt-0.5 flex items-center gap-1.5 pl-[18px]">
                <span
                  className="min-w-0 flex-1 truncate font-mono text-[10px] text-faint"
                  title={provider.baseUrl}
                >
                  {provider.baseUrl}
                </span>
                <span
                  data-provider-key-state={provider.id}
                  className={cx('shrink-0 text-[10px]', provider.hasKey ? 'text-muted' : 'text-faint')}
                >
                  {provider.hasKey ? `…${provider.keyTail}` : '无密钥'}
                </span>
                <span className="shrink-0 font-mono text-[10px] text-faint">{provider.modelCount}</span>
              </span>
            </button>
          );
        })}
      </div>

      <p className="shrink-0 border-t border-line px-3 py-2 text-2xs leading-4 text-faint">
        {activeProviderId ? '圆圈＝当前生效；点一行即切到它并编辑' : '先添加一个提供商'}
      </p>
    </section>
  );
}

// ── 右栏：编辑器 ───────────────────────────────────────────────────────────

export function ProviderEditor({
  providerId,
  onSelect,
  onDeleted,
}: {
  providerId: string;
  onSelect: (id: string) => void;
  onDeleted: () => void;
}) {
  const modelConfig = useAppStore((state) => state.modelConfig);
  const saveProvider = useAppStore((state) => state.saveProvider);
  const removeProvider = useAppStore((state) => state.removeProvider);
  const selectProvider = useAppStore((state) => state.selectProvider);
  const testModel = useAppStore((state) => state.testModel);
  const listModelOptions = useAppStore((state) => state.listModelOptions);
  const discoverModels = useAppStore((state) => state.discoverModels);
  const addSavedModel = useAppStore((state) => state.addSavedModel);
  const clearModelKey = useAppStore((state) => state.clearModelKey);
  const loadModelConfig = useAppStore((state) => state.loadModelConfig);

  // 包一层 useMemo：`modelConfig?.providers ?? []` 每次渲染都会产出新数组引用，
  // 直接进 useMemo/useCallback 的依赖会让下游 memo 全部失效（eslint exhaustive-deps 也会警告）。
  const providers = useMemo(() => modelConfig?.providers ?? [], [modelConfig]);
  const catalog = useMemo(() => modelConfig?.modelCatalog ?? [], [modelConfig]);

  const [draft, setDraft] = useState<Draft>(EMPTY_DRAFT);
  const [busy, setBusy] = useState<'save' | 'test' | 'remove' | 'fetch' | 'clear' | null>(null);
  const [notice, setNotice] = useState<{ tone: 'ok' | 'err'; text: string } | null>(null);
  const [models, setModels] = useState<string[]>([]);
  const [modelsError, setModelsError] = useState<string | null>(null);

  const draftProvider = useMemo(
    () => providers.find((item) => item.id === draft.id) ?? null,
    [providers, draft.id],
  );

  const loadDraft = useCallback(
    (id: string) => {
      const provider = providers.find((item) => item.id === id);
      if (!provider) {
        setDraft(EMPTY_DRAFT);
        return;
      }
      setDraft({
        id: provider.id,
        name: provider.name,
        kind: provider.kind,
        baseUrl: provider.baseUrl,
        apiKey: '',
      });
    },
    [providers],
  );

  const draftRef = useRef(draft);
  draftRef.current = draft;
  const dirtyRef = useRef(false);
  dirtyRef.current = isDraftDirty(draft, providers);

  // 选中项变化 → 载入对应提供商（有未保存改动时保留，避免覆盖用户输入）。
  // 注意：providers 变化（例如加了一个模型、改了名字）也会让 loadDraft 换引用，
  // 这里必须按「providerId 是否真的变了」判断——否则每加一个模型就把
  // 「可用模型」预览列表清空，用户得重新点一次「查看可用模型」（真实反馈）。
  const lastProviderRef = useRef<string | null>(null);
  useEffect(() => {
    const changed = lastProviderRef.current !== providerId;
    lastProviderRef.current = providerId;
    if (!changed) {
      // 同一家提供商：只安静地刷新草稿，预览列表与错误保持不动
      if (!dirtyRef.current) loadDraft(providerId);
      return;
    }
    setModels([]);
    setModelsError(null);
    setNotice(null);
    if (!providerId) {
      setDraft(EMPTY_DRAFT);
      return;
    }
    if (dirtyRef.current && draftRef.current.id && draftRef.current.id !== providerId) return;
    loadDraft(providerId);
  }, [providerId, loadDraft]);

  useEffect(() => {
    void loadModelConfig();
  }, [loadModelConfig]);

  const modelsOfDraft = useMemo(
    () => (draft.id ? catalog.filter((item) => item.providerId === draft.id) : []),
    [catalog, draft.id],
  );

  const handleSave = async () => {
    setBusy('save');
    setNotice(null);
    try {
      const result = await saveProvider({
        ...(draft.id ? { id: draft.id } : {}),
        name: draft.name.trim() || undefined,
        kind: draft.kind,
        baseUrl: draft.baseUrl.trim(),
        ...(draft.apiKey.trim() ? { apiKey: draft.apiKey.trim() } : {}),
      });
      if (!result.ok || !result.config) {
        setNotice({ tone: 'err', text: result.error ?? '保存失败' });
        return;
      }
      const targetId = result.providerId ?? draft.id;
      if (result.providerId) {
        setDraft((prev) => ({ ...prev, id: result.providerId!, apiKey: '' }));
        onSelect(result.providerId);
      }
      if (targetId) {
        // 保存即自动检测：不用再手动点「查看可用模型」。
        // 失败不推翻保存结果，只说明原因（端点没起、网络不通、密钥无效）。
        setNotice({ tone: 'ok', text: '已保存，正在检测该端点的可用模型…' });
        const found = await discoverModels({ providerId: targetId });
        if (found.ok) {
          setNotice({
            tone: 'ok',
            text: `已保存 · 自动检测到并添加 ${found.added ?? 0} 个模型`,
          });
          const latest = useAppStore.getState().modelConfig;
          if (latest?.activeProviderId === targetId && !latest.activeModel) {
            await selectProvider(targetId);
          }
        } else {
          setNotice({
            tone: 'err',
            text: `已保存，但检测模型失败：${found.error ?? '未知原因'}（可稍后点「查看可用模型」重试）`,
          });
        }
        return;
      }
      setNotice({ tone: 'ok', text: '已保存' });
    } finally {
      setBusy(null);
    }
  };

  const handleTest = async () => {
    setBusy('test');
    setNotice(null);
    try {
      const result = await testModel(draft.id ? { providerId: draft.id } : {});
      if (result.ok) setNotice({ tone: 'ok', text: result.message ?? '连接正常' });
      else setNotice({ tone: 'err', text: result.error ?? '测试失败' });
    } catch (error) {
      setNotice({ tone: 'err', text: error instanceof Error ? error.message : String(error) });
    } finally {
      setBusy(null);
    }
  };

  const handleFetch = async () => {
    setBusy('fetch');
    setModelsError(null);
    setNotice(null);
    try {
      const result = await listModelOptions({
        ...(draft.id ? { providerId: draft.id } : {}),
        kind: draft.kind,
        baseUrl: draft.baseUrl.trim(),
        ...(draft.apiKey.trim() ? { apiKey: draft.apiKey.trim() } : {}),
      });
      if (result.ok) {
        setModels(result.models ?? []);
        if (!(result.models ?? []).length) setModelsError('该端点没有返回任何模型');
      } else {
        setModels([]);
        setModelsError(result.error ?? '拉取失败');
      }
    } catch (error) {
      setModels([]);
      setModelsError(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(null);
    }
  };

  /** 把当前拉到的可用模型一次性全部入库（不用一个个点 +）。 */
  const handleAddAllModels = async () => {
    if (!draft.id) return;
    setNotice({ tone: 'ok', text: '正在把可用模型全部加入…' });
    const found = await discoverModels({ providerId: draft.id });
    if (found.ok) {
      setNotice({ tone: 'ok', text: `已全部加入 · 新增 ${found.added ?? 0} 个模型` });
    } else {
      setNotice({ tone: 'err', text: found.error ?? '加入失败' });
    }
  };

  const handleAddModel = async (model: string) => {
    let targetId = draft.id;
    if (!targetId) {
      const result = await saveProvider({
        name: draft.name.trim() || undefined,
        kind: draft.kind,
        baseUrl: draft.baseUrl.trim(),
        ...(draft.apiKey.trim() ? { apiKey: draft.apiKey.trim() } : {}),
      });
      if (!result.ok || !result.config || !result.providerId) {
        setNotice({ tone: 'err', text: result.error ?? '保存失败' });
        return;
      }
      targetId = result.providerId;
      setDraft((prev) => ({ ...prev, id: targetId, apiKey: '' }));
      onSelect(targetId);
    }
    await addSavedModel({ providerId: targetId, model });
    setNotice({ tone: 'ok', text: `已加入 ${model}` });
  };

  const handleRemoveProvider = async () => {
    if (!draft.id) return;
    setBusy('remove');
    try {
      const result = await removeProvider(draft.id);
      if (result.ok) {
        setDraft(EMPTY_DRAFT);
        onDeleted();
      } else {
        setNotice({ tone: 'err', text: result.error ?? '删除失败' });
      }
    } finally {
      setBusy(null);
    }
  };

  const handleClearKey = async () => {
    setBusy('clear');
    try {
      await clearModelKey(draft.id || undefined);
      setNotice({ tone: 'ok', text: '该提供商的密钥已清除' });
    } catch (error) {
      setNotice({ tone: 'err', text: error instanceof Error ? error.message : String(error) });
    } finally {
      setBusy(null);
    }
  };

  const handleUseCurrent = async () => {
    if (!draft.id) return;
    setNotice(null);
    try {
      const result = await selectProvider(draft.id);
      if (!result.ok) {
        setNotice({ tone: 'err', text: result.error ?? '切换失败' });
        return;
      }
      const model = result.config?.activeModel;
      const name = draftProvider?.name ?? draft.id;
      setNotice({
        tone: 'ok',
        text: model
          ? `已切换为 ${name} · 当前模型 ${model}`
          : `已切换为 ${name}，但它还没有模型：点「查看可用模型」再添加一个`,
      });
    } catch (error) {
      setNotice({ tone: 'err', text: error instanceof Error ? error.message : String(error) });
    }
  };

  const isNew = !draft.id;

  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center gap-2">
        <span className="min-w-0 flex-1 truncate text-2xs uppercase tracking-[0.12em] text-faint">
          {isNew ? '新增提供商' : `编辑 · ${draftProvider?.name ?? draft.id}`}
        </span>
        {!isNew && (
          <span
            className={cx(
              'shrink-0 rounded border px-1.5 py-0.5 text-[10px]',
              draftProvider?.active ? 'border-ink/40 text-ink' : 'border-line text-faint',
            )}
          >
            {draftProvider?.active ? '当前生效' : '未启用'}
          </span>
        )}
        {!isNew && !draftProvider?.active && (
          <button
            type="button"
            data-provider-use={draft.id}
            onClick={() => void handleUseCurrent()}
            className="shrink-0 rounded border border-line px-1.5 py-0.5 text-[10px] text-muted transition-colors hover:border-ink/40 hover:text-ink"
          >
            设为当前
          </button>
        )}
        {!isNew && (
          <button
            type="button"
            data-provider-close
            onClick={() => {
              setDraft(EMPTY_DRAFT);
              onDeleted();
            }}
            className="grid h-5 w-5 shrink-0 place-items-center rounded text-faint transition-colors hover:bg-raised hover:text-ink"
            aria-label="关闭编辑"
          >
            <X size={11} />
          </button>
        )}
      </div>

      <label className="block">
        <span className="text-2xs text-faint">显示名（可空，默认取主机名）</span>
        <input
          value={draft.name}
          onChange={(event) => setDraft((prev) => ({ ...prev, name: event.target.value }))}
          spellCheck={false}
          data-provider-name
          placeholder="如：主号 / 备用号 / 公司网关"
          className="mt-1 w-full rounded-md border border-line bg-panel px-2 py-1.5 text-xs text-ink focus-ring"
        />
      </label>

      <label className="block">
        <span className="text-2xs text-faint">协议</span>
        <select
          value={draft.kind}
          onChange={(event) => {
            const kind = event.target.value as ModelKind;
            setDraft((prev) => ({
              ...prev,
              kind,
              baseUrl:
                prev.baseUrl === DEFAULT_BASE_URL[prev.kind] ? DEFAULT_BASE_URL[kind] : prev.baseUrl,
            }));
          }}
          data-provider-kind
          className="mt-1 w-full rounded-md border border-line bg-panel px-2 py-1.5 text-xs text-ink focus-ring"
        >
          {KIND_OPTIONS.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </select>
      </label>

      <label className="block">
        <span className="text-2xs text-faint">Base URL</span>
        <input
          value={draft.baseUrl}
          onChange={(event) => setDraft((prev) => ({ ...prev, baseUrl: event.target.value }))}
          spellCheck={false}
          data-provider-base
          placeholder={DEFAULT_BASE_URL[draft.kind]}
          className="mt-1 w-full rounded-md border border-line bg-panel px-2 py-1.5 font-mono text-xs text-ink focus-ring"
        />
      </label>

      <label className="block">
        <span className="text-2xs text-faint">API Key</span>
        <input
          type="password"
          value={draft.apiKey}
          onChange={(event) => setDraft((prev) => ({ ...prev, apiKey: event.target.value }))}
          spellCheck={false}
          autoComplete="off"
          data-provider-key
          placeholder={
            draftProvider?.hasKey
              ? `已保存 · 尾号 ${draftProvider.keyTail ?? '****'}（留空则不修改）`
              : draft.kind === 'ollama'
                ? 'Ollama 本地推理无需 Key'
                : '粘贴密钥，保存后只存本机'
          }
          className="mt-1 w-full rounded-md border border-line bg-panel px-2 py-1.5 font-mono text-xs text-ink focus-ring"
        />
      </label>

      <div className="flex flex-wrap items-center gap-1.5">
        <button
          type="button"
          data-provider-save
          disabled={busy !== null || !draft.baseUrl.trim()}
          onClick={() => void handleSave()}
          className="rounded-md bg-accent px-2.5 py-1.5 text-2xs font-medium text-canvas transition-opacity hover:opacity-90 disabled:opacity-50"
        >
          {busy === 'save' ? '保存中…' : '保存'}
        </button>
        <button
          type="button"
          data-provider-test
          disabled={busy !== null || !draft.id}
          onClick={() => void handleTest()}
          className="rounded-md border border-line bg-panel px-2.5 py-1.5 text-2xs text-muted transition-colors hover:border-ink/30 hover:text-ink disabled:opacity-50"
        >
          {busy === 'test' ? '测试中…' : '测试连接'}
        </button>
        <button
          type="button"
          data-provider-fetch
          disabled={busy !== null || !draft.baseUrl.trim()}
          onClick={() => void handleFetch()}
          className="flex items-center gap-1 rounded-md border border-line bg-panel px-2.5 py-1.5 text-2xs text-muted transition-colors hover:border-ink/30 hover:text-ink disabled:opacity-50"
        >
          <RefreshCw size={10} className={busy === 'fetch' ? 'animate-spin' : ''} />
          {busy === 'fetch' ? '拉取中…' : '查看可用模型'}
        </button>
        {draftProvider?.hasKey && (
          <button
            type="button"
            data-provider-clear
            disabled={busy !== null}
            onClick={() => void handleClearKey()}
            className="rounded-md border border-line bg-panel px-2.5 py-1.5 text-2xs text-muted transition-colors hover:border-ink/30 hover:text-ink disabled:opacity-50"
          >
            清除密钥
          </button>
        )}
        {!isNew && (
          <button
            type="button"
            data-provider-remove
            disabled={busy !== null}
            onClick={() => void handleRemoveProvider()}
            className="flex items-center gap-1 rounded-md border border-line bg-panel px-2.5 py-1.5 text-2xs text-muted transition-colors hover:border-ink/30 hover:text-ink disabled:opacity-50"
          >
            <Trash2 size={10} />
            删除
          </button>
        )}
      </div>

      {notice && (
        <p
          data-provider-notice
          className={cx('text-2xs leading-4', notice.tone === 'err' ? 'text-ink' : 'text-muted')}
        >
          {notice.tone === 'err' ? '✕ ' : '✓ '}
          {notice.text}
        </p>
      )}

      {modelsError && (
        <p data-provider-list-error className="font-mono text-2xs leading-4 text-ink">
          ✕ {modelsError}
        </p>
      )}

      {models.length > 0 && (
        <div className="rounded-md border border-line bg-panel">
          <div className="flex items-center gap-2 border-b border-line px-2 py-1">
            <span className="min-w-0 flex-1 truncate text-2xs text-faint">
              端点可用 {models.length} 个模型
            </span>
            <button
              type="button"
              data-provider-model-add-all
              onClick={() => void handleAddAllModels()}
              className="shrink-0 rounded border border-line bg-canvas px-1.5 py-0.5 text-2xs text-ink transition-colors hover:border-ink/40"
            >
              全部添加
            </button>
          </div>
          <div className="max-h-40 overflow-y-auto p-1">
            {models.map((model) => (
              <div key={model} className="flex items-center gap-1">
                <span className="min-w-0 flex-1 truncate px-1.5 py-1 font-mono text-2xs text-muted">
                  {model}
                </span>
                <button
                  type="button"
                  data-provider-model={model}
                  onClick={() => void handleAddModel(model)}
                  className="grid h-5 w-5 shrink-0 place-items-center rounded text-faint transition-colors hover:bg-raised hover:text-ink"
                  title="加入该提供商的模型列表"
                >
                  <Plus size={11} />
                </button>
              </div>
            ))}
          </div>
        </div>
      )}

      {modelsOfDraft.length > 0 && (
        <div className="rounded-md border border-line bg-panel p-1">
          <p className="px-1.5 py-1 text-2xs text-faint">
            该提供商已收录 {modelsOfDraft.length} 个模型
          </p>
          {modelsOfDraft.map((item) => (
            <div key={item.key} className="flex items-center gap-1 px-1.5 py-0.5">
              <span className="min-w-0 flex-1 truncate font-mono text-2xs text-ink">{item.model}</span>
              {item.active && (
                <span className="flex shrink-0 items-center gap-0.5 text-2xs text-faint">
                  <Check size={9} />
                  当前
                </span>
              )}
            </div>
          ))}
        </div>
      )}

      {modelsOfDraft.length === 0 && !isNew && (
        <p className="text-2xs leading-4 text-faint">
          还没有收录模型。点「查看可用模型」拉一次，或重新保存一次（保存会自动检测）。
        </p>
      )}

      <p className="border-t border-line pt-2 text-2xs leading-4 text-faint">
        每个提供商的密钥用系统凭据加密（safeStorage）后单独存在本机 userData。
        保存后「对话」走当前提供商的模型；未配置则仍是内置 Mock。
      </p>
    </div>
  );
}
