/**
 * 模型接入配置的本地存储。
 *
 * 安全约定：
 *  - 配置写在 `app.getPath('userData')/model-config.json`，不进仓库、不进 localStorage。
 *  - API Key 用 Electron `safeStorage`（Windows 走 DPAPI，绑定当前系统账户）加密后以 base64 落盘；
 *    只有在发起请求的瞬间才解密到内存。
 *  - 若系统不支持加密（极少数环境），降级为「弱存储」并在 `weak: true` 里明示，
 *    界面上会直接显示「未加密」——不假装安全。
 *  - 对外接口只返回 `hasKey` 与末四位，绝不回显完整 key。
 *
 * 数据模型（重要）：
 *  提供商（provider）是一等公民，每个提供商自带 kind / baseUrl / 独立密钥。
 *  模型挂在提供商下面，唯一标识是 `providerId|model`。
 *
 *  旧版本只有一个全局 keySealed，模型列表只是 `{kind, baseUrl, model}` 三元组。
 *  那套结构有两个硬伤：
 *   1. 同一个 baseUrl 挂两个提供商（不同密钥）无法表达 —— 模型标识不含提供商，会被去重丢弃；
 *   2. 保存第二个提供商会覆盖全局密钥，切回第一个模型时带着第二个的密钥 → 401。
 *  所以这里把凭据下沉到提供商粒度，密钥随提供商走。
 */
import { app, safeStorage } from 'electron';
import { copyFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const KINDS = ['openai-compatible', 'anthropic', 'ollama'];
export const EFFORTS = ['auto', 'off', 'low', 'medium', 'high'];
const DEFAULT_CONTEXT_WINDOW = 128000;

/**
 * 权限档位（全局，作用于所有会话的工具调用）：
 *  - `plan`  只读：拒绝所有写文件/改文件/执行命令，连审批都不弹
 *  - `build` 每步确认：写文件、改文件、执行命令都弹审批（默认）
 *  - `auto`  放行：跳过审批，但沙箱（路径限制、超时、环境变量脱敏）照旧生效
 */
export const PERMISSION_MODES = ['plan', 'build', 'auto'];
const DEFAULT_PERMISSION_MODE = 'build';

const DEFAULTS = {
  'openai-compatible': { baseUrl: 'https://api.openai.com/v1', model: '' },
  anthropic: { baseUrl: 'https://api.anthropic.com', model: '' },
  ollama: { baseUrl: 'http://127.0.0.1:11434', model: '' },
};

let cache = null;

function configPath() {
  return join(app.getPath('userData'), 'model-config.json');
}

function readDisk() {
  try {
    return JSON.parse(readFileSync(configPath(), 'utf8'));
  } catch {
    return {};
  }
}

/**
 * 提供商的显示名。用户没填就退回端点主机名 —— 比臆造品牌名更真实。
 */
export function providerLabel(kind, baseUrl) {
  if (kind === 'ollama') return 'Ollama（本地）';
  if (kind === 'anthropic') return 'Anthropic';
  try {
    return new URL(String(baseUrl)).host;
  } catch {
    return String(baseUrl || '未命名端点');
  }
}

function normalizeBaseUrl(value, fallback) {
  const raw = String(value ?? '').trim().replace(/\/+$/, '');
  return raw || fallback;
}

function normalizeKind(value, fallback) {
  return KINDS.includes(value) ? value : fallback;
}

/**
 * 提供商 id：与 kind/baseUrl 无关的不透明句柄。
 *
 * 关键：id 绝不能由 (kind, baseUrl) 推导。同一端点挂两个账号（不同密钥）
 * 是常见用法，若 id 由端点推导，第二个账号会复用第一个的 id 并覆盖掉它的密钥 ——
 * 那样「两个提供商并存」就退化回旧结构的老毛病。
 */
function newProviderId(existing) {
  let max = 0;
  for (const provider of existing) {
    const match = /^prv_(\d+)$/.exec(String(provider?.id ?? ''));
    if (match) max = Math.max(max, Number(match[1]));
  }
  return `prv_${max + 1}`;
}

/** 模型的唯一标识：提供商 + 模型名。跨提供商同名模型不会互相覆盖。 */
export function modelKey(entry) {
  if (entry?.providerId) return `${entry.providerId}|${entry.model}`;
  // 兼容旧结构（没有 providerId 的历史数据）
  return `${entry?.kind ?? ''}|${entry?.baseUrl ?? ''}|${entry?.model ?? ''}`;
}

// ── 加密 ──────────────────────────────────────────────────────────────────

export function encryptionAvailable() {
  try {
    return safeStorage.isEncryptionAvailable();
  } catch {
    return false;
  }
}

function seal(plain) {
  if (encryptionAvailable()) {
    return { keySealed: safeStorage.encryptString(plain).toString('base64'), weak: false };
  }
  // 降级：仅 base64，等价于明文。weak 标记会一路传到界面。
  return { keySealed: Buffer.from(plain, 'utf8').toString('base64'), weak: true };
}

let lastUnsealError = null;

function unseal(keySealed, weak) {
  if (!keySealed) return null;
  const buffer = Buffer.from(keySealed, 'base64');
  if (weak) return buffer.toString('utf8');
  try {
    const plain = safeStorage.decryptString(buffer);
    lastUnsealError = null;
    return plain;
  } catch (error) {
    // 解密失败 = 密钥是别的系统账户/别的机器/别的 profile 加密的；记下原因方便排查
    lastUnsealError = String(error?.message ?? error);
    return null;
  }
}

// ── 读取 / 归一化 ─────────────────────────────────────────────────────────

/**
 * 把磁盘上的旧结构迁移成新结构（提供商 + 挂载的模型）。
 *
 * 迁移规则：
 *  - 旧的全局 kind/baseUrl/keySealed 变成一个「默认」提供商；
 *  - 旧的 savedModels / modelCatalog 按 baseUrl 归到对应提供商下，
 *    同一 baseUrl 的共用旧密钥（那是旧结构唯一能表达的意思）。
 */
function normalize(raw) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const kind = normalizeKind(source.kind, 'openai-compatible');
  const baseUrl = normalizeBaseUrl(source.baseUrl, DEFAULTS[kind].baseUrl);
  const providers = new Map();

  const providerList = Array.isArray(source.providers) ? source.providers : [];

  for (const entry of providerList) {
    if (!entry || typeof entry !== 'object') continue;
    const pKind = normalizeKind(entry.kind, kind);
    const pBase = normalizeBaseUrl(entry.baseUrl, DEFAULTS[pKind].baseUrl);
    const id = String(entry.id ?? '') || newProviderId([...providers.values()]);
    providers.set(id, {
      id,
      name: String(entry.name ?? '') || providerLabel(pKind, pBase),
      kind: pKind,
      baseUrl: pBase,
      keySealed: typeof entry.keySealed === 'string' ? entry.keySealed : null,
      weak: Boolean(entry.weak),
    });
  }

  // 旧结构：全局凭据 → 一个默认提供商。
  // 只在盘上真有旧数据时才补：全新安装不该凭空多出一个指向默认端点的提供商。
  const hasLegacyData =
    Object.keys(source).length > 0 &&
    (source.kind || source.baseUrl || source.keySealed || source.model);
  if (!providers.size && hasLegacyData) {
    const id = newProviderId([]);
    providers.set(id, {
      id,
      name: providerLabel(kind, baseUrl),
      kind,
      baseUrl,
      keySealed: typeof source.keySealed === 'string' ? source.keySealed : null,
      weak: Boolean(source.weak),
    });
  }

  // 旧的模型清单 → 挂到对应提供商下
  const models = [];
  const seen = new Set();

  const attach = (item, visible) => {
    if (!item || typeof item !== 'object') return;
    // 旧结构的模型条目字段并不统一：`model` / `name` / `id` 都用过，
    // 只认 `model` 会把整份旧清单丢干净（真机表现：迁移后模型数为 0、模型菜单全空）。
    const rawName = item.model ?? item.name ?? item.id;
    const model = typeof rawName === 'string' ? rawName.trim() : '';
    if (!model) return;
    const mKind = normalizeKind(item.kind ?? item.type, kind);
    // 旧条目可能没有 baseUrl（当时整个应用只有一份端点），退回全局 baseUrl
    const mBase = normalizeBaseUrl(item.baseUrl ?? item.url, baseUrl);
    // 优先按显式 providerId，其次按名称，最后按 (kind, baseUrl) 找已有提供商
    let target = item.providerId ? providers.get(item.providerId) : undefined;
    if (!target && typeof item.provider === 'string') {
      for (const provider of providers.values()) {
        if (provider.name === item.provider) {
          target = provider;
          break;
        }
      }
    }
    if (!target) {
      // 旧结构里同一 (kind, baseUrl) 只有一个提供商概念，找匹配的
      for (const provider of providers.values()) {
        if (provider.kind === mKind && provider.baseUrl === mBase) {
          target = provider;
          break;
        }
      }
    }
    if (!target) {
      // 该 baseUrl 没有对应提供商：沿用旧结构里那份全局凭据建一个
      const id = newProviderId([...providers.values()]);
      target = {
        id,
        name: providerLabel(mKind, mBase),
        kind: mKind,
        baseUrl: mBase,
        keySealed: typeof source.keySealed === 'string' ? source.keySealed : null,
        weak: Boolean(source.weak),
      };
      providers.set(id, target);
    }
    const key = `${target.id}|${model}`;
    if (seen.has(key)) return;
    seen.add(key);
    models.push({ providerId: target.id, model, visible: visible !== false });
  };

  for (const item of Array.isArray(source.modelCatalog) ? source.modelCatalog : []) {
    attach(item, item?.visible !== false);
  }
  for (const item of Array.isArray(source.savedModels) ? source.savedModels : []) {
    attach(item, true);
  }

  const list = [...providers.values()];
  const activeProviderId = providers.has(source.activeProviderId)
    ? source.activeProviderId
    : (list[0]?.id ?? '');

  // 旧结构把「当前模型」存在 `model` 字段，新结构叫 `activeModel`。
  // 只读 activeModel 会让迁移后的应用立刻变成「未配置模型」（realReady=false，模型菜单空）。
  const legacyShape = !Array.isArray(source.providers);
  let activeModel =
    typeof source.activeModel === 'string'
      ? source.activeModel
      : typeof source.model === 'string'
        ? source.model
        : '';
  if (activeModel && !models.some((item) => item.model === activeModel && item.providerId === activeProviderId)) {
    // 模型名在清单里却没有挂在当前提供商下：补一条，避免「明明配过模型却选不了」
    const provider = providers.get(activeProviderId);
    if (provider) {
      models.push({ providerId: provider.id, model: activeModel, visible: true });
    } else {
      activeModel = '';
    }
  }
  if (!activeModel && legacyShape) {
    // 迁移时没有记录当前模型：退回当前提供商下第一个已收藏模型，界面立刻可用
    activeModel = models.find((item) => item.providerId === activeProviderId)?.model ?? '';
  }

  return {
    providers: list,
    models,
    activeProviderId,
    activeModel,
    reasoningEffort: EFFORTS.includes(source.reasoningEffort) ? source.reasoningEffort : 'auto',
    permissionMode: PERMISSION_MODES.includes(source.permissionMode)
      ? source.permissionMode
      : DEFAULT_PERMISSION_MODE,
    contextWindow:
      Number.isFinite(Number(source.contextWindow)) && Number(source.contextWindow) >= 2000
        ? Number(source.contextWindow)
        : DEFAULT_CONTEXT_WINDOW,
  };
}

export function loadConfig() {
  if (!cache) {
    const raw = readDisk();
    cache = normalize(raw);
    // 旧结构（全局 keySealed + savedModels）迁移出来的提供商 id 是随机生成的。
    // 只放在内存里不写回磁盘的话，每次启动都会换一套 id：
    // 上次保存的 activeProviderId 指向一个不存在的 id，`activeSelection()` 退回 providers[0]，
    // 界面表现就是「点了启用，选中态还是第一个」，而且「当前模型」也跟着丢。
    // 所以迁移完成后立刻落盘，让 id 稳定下来。
    if (!Array.isArray(raw.providers) && Object.keys(raw).length > 0) {
      try {
        // 迁移会丢掉旧字段（modelCatalog / savedModels / model），
        // 覆盖前留一份原始文件，出问题能人工找回模型清单。
        const backup = `${configPath()}.legacy.bak`;
        if (!existsSync(backup)) copyFileSync(configPath(), backup);
      } catch {
        /* 备份失败不阻断迁移 */
      }
      try {
        persist();
      } catch {
        /* 落盘失败不影响本次会话可用，下次启动会再迁移一次 */
      }
    }
  }
  return cache;
}

function persist() {
  writeFileSync(configPath(), `${JSON.stringify(cache, null, 2)}\n`, 'utf8');
}

// ── 查询 ──────────────────────────────────────────────────────────────────

export function listProviders() {
  return loadConfig().providers.map((provider) => ({ ...provider }));
}

export function findProvider(id) {
  return loadConfig().providers.find((provider) => provider.id === id) ?? null;
}

/** 提供商的明文密钥，仅在发起请求的瞬间使用。 */
export function providerKey(providerId) {
  const provider = findProvider(providerId);
  if (!provider?.keySealed) return null;
  return unseal(provider.keySealed, provider.weak);
}

/** 当前生效的提供商 + 模型（供对话引擎使用）。 */
export function activeSelection() {
  const config = loadConfig();
  const provider = findProvider(config.activeProviderId) ?? config.providers[0] ?? null;
  if (!provider) return null;
  const model = config.models.find(
    (item) => item.providerId === provider.id && item.model === config.activeModel,
  );
  return { provider, model: model?.model ?? config.activeModel ?? '' };
}

/**
 * 发起真实请求所需的完整参数。
 * 密钥来自当前提供商 —— 这是「切模型一定带着对的密钥」的关键。
 */
export function requestConfig() {
  const selection = activeSelection();
  if (!selection) return null;
  const config = loadConfig();
  return {
    kind: selection.provider.kind,
    baseUrl: selection.provider.baseUrl,
    model: selection.model,
    apiKey: providerKey(selection.provider.id),
    reasoningEffort: config.reasoningEffort,
    // 权限档位必须跟着请求配置走：漏了这一行，main 里 `config.permissionMode ?? 'build'`
    // 永远落回 build，用户选了「自动」也会弹审批（browser_open 直接被拒）。
    permissionMode: config.permissionMode,
  };
}

/** 面向渲染进程的视图：永不包含明文 key。 */
export function publicConfig() {
  const config = loadConfig();
  const selection = activeSelection();
  const activeId = selection?.provider?.id ?? '';
  const activeKey = selection ? providerKey(selection.provider.id) : null;

  /** 模型目录条目：渲染层的模型菜单与管理弹窗都按这个形状渲染。 */
  const catalogEntries = config.models.map((item) => {
    const provider = findProvider(item.providerId);
    return {
      providerId: item.providerId,
      provider: provider?.name ?? item.providerId,
      kind: provider?.kind ?? 'openai-compatible',
      baseUrl: provider?.baseUrl ?? '',
      model: item.model,
      visible: item.visible !== false,
      key: `${item.providerId}|${item.model}`,
      active: item.providerId === activeId && item.model === (selection?.model ?? ''),
    };
  });

  return {
    providers: config.providers.map((provider) => {
      const key = provider.keySealed ? unseal(provider.keySealed, provider.weak) : null;
      return {
        id: provider.id,
        name: provider.name,
        kind: provider.kind,
        baseUrl: provider.baseUrl,
        hasKey: Boolean(key),
        keyTail: key ? key.slice(-4) : null,
        weak: provider.weak,
        modelCount: config.models.filter((item) => item.providerId === provider.id).length,
        active: provider.id === activeId,
      };
    }),
    // 字段名必须是 modelCatalog：渲染层（模型菜单 / 管理弹窗 / 存储类型）读的都是这个名字。
    // 之前这里只返回 `models`，前端拿到的是 undefined → 模型菜单恒为空，
    // 表现就是「配好了提供商却无法选择模型」。`models` 保留为同义别名。
    modelCatalog: catalogEntries,
    models: catalogEntries,
    activeProviderId: activeId,
    activeModel: selection?.model ?? '',
    activeModelKey: selection ? `${selection.provider.id}|${selection.model}` : '',
    hasKey: Boolean(activeKey),
    keyTail: activeKey ? activeKey.slice(-4) : null,
    unsealError: lastUnsealError,
    weak: selection?.provider?.weak ?? false,
    encryptionAvailable: encryptionAvailable(),
    reasoningEffort: config.reasoningEffort,
    permissionMode: config.permissionMode,
    contextWindow: config.contextWindow,
    defaults: DEFAULTS[selection?.provider?.kind ?? 'openai-compatible'],
  };
}

// ── 提供商增删改 ─────────────────────────────────────────────────────────

/**
 * 新增或更新一个提供商。
 * - `id` 省略 = **新建**一个（哪怕 kind/baseUrl 与已有的一样 —— 那正是
 *   「同一端点挂两个账号」的场景，id 必须独立，否则会覆盖掉已有账号的密钥）。
 * - `id` 给出 = 更新那个提供商。
 * - `apiKey` 省略 = 不改动该提供商已存的密钥；空串 = 清除。
 */
export function saveProvider({ id, name, kind, baseUrl, apiKey: nextKey }) {
  const config = loadConfig();
  const pKind = normalizeKind(kind, config.providers[0]?.kind ?? 'openai-compatible');
  const pBase = normalizeBaseUrl(baseUrl, DEFAULTS[pKind].baseUrl);

  let provider = id ? findProvider(id) : null;
  if (!provider && id) {
    // 传了 id 却找不到：那是调用方的错（密钥清除、模型挂载都依赖 id 存在），
    // 静默新建一个会让「清密钥」变成「凭空多一个提供商」。
    throw new Error('提供商不存在');
  }
  if (!provider) {
    provider = {
      id: newProviderId(config.providers),
      name: String(name ?? '').trim() || providerLabel(pKind, pBase),
      kind: pKind,
      baseUrl: pBase,
      keySealed: null,
      weak: false,
    };
    config.providers.push(provider);
  }

  if (kind !== undefined) provider.kind = pKind;
  if (baseUrl !== undefined) provider.baseUrl = pBase;
  if (name !== undefined && String(name).trim()) provider.name = String(name).trim();

  if (nextKey !== undefined) {
    const value = String(nextKey).trim();
    if (!value) {
      provider.keySealed = null;
      provider.weak = false;
    } else {
      const sealed = seal(value);
      provider.keySealed = sealed.keySealed;
      provider.weak = sealed.weak;
    }
  }

  persist();
  return { config: publicConfig(), providerId: provider.id };
}

/** 删除提供商：连同它下面的模型一起清掉。 */
export function removeProvider(id) {
  const config = loadConfig();
  const before = config.providers.length;
  config.providers = config.providers.filter((provider) => provider.id !== id);
  if (config.providers.length === before) throw new Error('提供商不存在');
  config.models = config.models.filter((item) => item.providerId !== id);
  if (config.activeProviderId === id) {
    config.activeProviderId = config.providers[0]?.id ?? '';
    config.activeModel = config.models.find((item) => item.providerId === config.activeProviderId)?.model ?? '';
  }
  persist();
  return publicConfig();
}

/** 切换当前提供商（不切模型）。 */
export function selectProvider(id) {
  const config = loadConfig();
  if (!findProvider(id)) throw new Error('提供商不存在');
  config.activeProviderId = id;
  // 切提供商时把当前模型对齐到新提供商的第一个模型，避免「换了端点但还发旧模型名」
  const current = config.models.find(
    (item) => item.providerId === id && item.model === config.activeModel,
  );
  if (!current) {
    config.activeModel = config.models.find((item) => item.providerId === id)?.model ?? '';
  }
  persist();
  return publicConfig();
}

// ── 模型清单 ─────────────────────────────────────────────────────────────

/** 把模型加入某个提供商下（幂等）。 */
export function addProviderModels({ providerId, models }) {
  const config = loadConfig();
  const provider = findProvider(providerId);
  if (!provider) throw new Error('提供商不存在');
  let added = 0;
  for (const raw of Array.isArray(models) ? models : []) {
    const model = String(raw ?? '').trim();
    if (!model) continue;
    const key = `${provider.id}|${model}`;
    const existing = config.models.find((item) => `${item.providerId}|${item.model}` === key);
    if (existing) {
      existing.visible = true;
      continue;
    }
    config.models.push({ providerId: provider.id, model, visible: true });
    added += 1;
  }
  persist();
  return { config: publicConfig(), added, total: config.models.length };
}

/** 移除某个模型（只影响选择器可见性，不删提供商）。 */
export function removeProviderModel({ providerId, model }) {
  const config = loadConfig();
  const key = `${providerId}|${model}`;
  const before = config.models.length;
  config.models = config.models.filter((item) => `${item.providerId}|${item.model}` !== key);
  if (config.models.length === before) throw new Error('模型不存在');
  if (config.activeProviderId === providerId && config.activeModel === model) {
    config.activeModel = config.models.find((item) => item.providerId === providerId)?.model ?? '';
  }
  persist();
  return publicConfig();
}

/**
 * 控制模型是否出现在输入栏选择器里。
 * 传 providerId + model 改单项；传 providerId 改整组。
 */
export function setModelVisibility({ providerId, model, visible }) {
  const config = loadConfig();
  const next = Boolean(visible);
  const targets = config.models.filter((item) =>
    providerId ? (item.providerId === providerId && (!model || item.model === model)) : false,
  );
  if (!targets.length) throw new Error('没有匹配的模型');
  for (const item of targets) item.visible = next;
  persist();
  return publicConfig();
}

/** 切换到某个模型：连带切换提供商，并落位到该提供商的密钥。 */
export function selectModel({ providerId, model }) {
  const config = loadConfig();
  const provider = findProvider(providerId);
  if (!provider) throw new Error('提供商不存在');
  const key = `${provider.id}|${model}`;
  if (!config.models.some((item) => `${item.providerId}|${item.model}` === key)) {
    // 允许直接选一个尚未入库的模型（用户手输模型名时用得上）
    config.models.push({ providerId: provider.id, model, visible: true });
  }
  config.activeProviderId = provider.id;
  config.activeModel = model;
  persist();
  return publicConfig();
}

// ── 全局设置 ─────────────────────────────────────────────────────────────

/**
 * 保存全局设置（思考强度 / 权限档位 / 上下文窗口）。
 * 提供商与模型不在这里改，走 saveProvider / selectModel。
 */
export function saveGlobalSettings({ reasoningEffort, contextWindow, permissionMode }) {
  const config = loadConfig();
  if (reasoningEffort !== undefined) {
    if (!EFFORTS.includes(reasoningEffort)) throw new Error(`不支持的思考强度：${reasoningEffort}`);
    config.reasoningEffort = reasoningEffort;
  }
  if (contextWindow !== undefined) {
    const size = Number(contextWindow);
    if (!Number.isFinite(size) || size < 2000 || size > 2000000) {
      throw new Error('上下文窗口需在 2000 ~ 2000000 之间');
    }
    config.contextWindow = Math.round(size);
  }
  if (permissionMode !== undefined) {
    if (!PERMISSION_MODES.includes(permissionMode)) throw new Error(`不支持的权限档位：${permissionMode}`);
    config.permissionMode = permissionMode;
  }
  persist();
  return publicConfig();
}

/** 是否具备发起真实请求的条件。Ollama 本地推理不需要 key。 */
export function isRealReady() {
  const selection = activeSelection();
  if (!selection) return false;
  if (!selection.provider.baseUrl || !selection.model) return false;
  if (selection.provider.kind === 'ollama') return true;
  return Boolean(providerKey(selection.provider.id));
}
