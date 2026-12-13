/**
 * 浏览器多开会话注册表。
 *
 * 一个会话 = 一个独立 partition（独立 Cookie / localStorage / 缓存）+ 一份独立指纹。
 * 「多开」在语义上必须是**身份隔离**，不只是多开几个标签页：同一个 partition 里
 * 两个标签共享登录态，Agent 就无法同时扮演两个访客。
 *
 * guest 与 session 的对应关系：
 *  - `will-attach-webview` 能拿到 `params.partition`，但拿不到 guest；
 *  - `did-attach-webview` 能拿到 guest，但拿不到 partition。
 *  两个事件严格按顺序成对触发，所以用一条 FIFO 队列把 partition 交给 guest。
 */
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { FINGERPRINT_IDS, buildFingerprint, fingerprintSummary } from './fingerprint.mjs';

const MAX_SESSIONS = 8;

/** @type {Map<string, any>} */
const sessions = new Map();
/** @type {Map<number, string>} guest.webContents.id → sessionId */
const guestIndex = new Map();
/** @type {string[]} 等待 did-attach 认领的 partition 队列 */
const pendingPartitions = [];
/** @type {string | null} */
let activeId = null;
let emitter = () => {};
let stateFile = null;

export function setSessionEmitter(fn) {
  emitter = typeof fn === 'function' ? fn : () => {};
}

function notify(method, params) {
  try {
    emitter('app-server:event', { jsonrpc: '2.0', method, params });
  } catch {
    /* 窗口已关 */
  }
}

function newId() {
  return `brw_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

function defaultLabel() {
  const used = new Set([...sessions.values()].map((item) => item.label));
  for (let i = 1; i <= MAX_SESSIONS + 1; i += 1) {
    const label = `窗口 ${i}`;
    if (!used.has(label)) return label;
  }
  return `窗口 ${sessions.size + 1}`;
}

export function initSessions({ userDataDir }) {
  stateFile = join(userDataDir, 'browser-sessions.json');
  try {
    const raw = JSON.parse(readFileSync(stateFile, 'utf8'));
    for (const item of Array.isArray(raw?.sessions) ? raw.sessions : []) {
      if (!item?.id || sessions.size >= MAX_SESSIONS) continue;
      const fingerprint = buildFingerprint(item.id, item.presetId ?? '');
      sessions.set(item.id, {
        id: item.id,
        label: String(item.label ?? defaultLabel()),
        partition: String(item.partition ?? `persist:agent-browser-${item.id}`),
        url: String(item.url ?? ''),
        title: '',
        presetId: fingerprint.id,
        fingerprint,
        createdAt: Number(item.createdAt ?? Date.now()),
        lastActiveAt: Number(item.lastActiveAt ?? Date.now()),
      });
    }
    activeId = sessions.has(raw?.activeId) ? raw.activeId : (sessions.keys().next().value ?? null);
  } catch {
    /* 首次运行没有状态文件 */
  }
}

function persist() {
  if (!stateFile) return;
  try {
    mkdirSync(dirname(stateFile), { recursive: true });
    writeFileSync(
      stateFile,
      JSON.stringify(
        {
          activeId,
          sessions: [...sessions.values()].map((item) => ({
            id: item.id,
            label: item.label,
            partition: item.partition,
            url: item.url,
            presetId: item.presetId,
            createdAt: item.createdAt,
            lastActiveAt: item.lastActiveAt,
          })),
        },
        null,
        2,
      ),
      'utf8',
    );
  } catch {
    /* 落盘失败不影响运行 */
  }
}

/** 给渲染层的视图：不带函数与完整指纹对象，只给展示需要的字段。 */
export function view() {
  return {
    activeId,
    sessions: [...sessions.values()].map((item) => ({
      id: item.id,
      label: item.label,
      partition: item.partition,
      url: item.url,
      title: item.title,
      presetId: item.presetId,
      fingerprint: fingerprintSummary(item.fingerprint),
      alive: hasGuest(item.id),
      createdAt: item.createdAt,
    })),
  };
}

export function broadcast() {
  notify('browser/sessions', view());
}

export function listSessions() {
  return [...sessions.values()];
}

export function getSession(id) {
  return sessions.get(id) ?? null;
}

/**
 * 给新窗口挑一个「当前没人在用」的画像。
 *
 * 为什么不能只靠 seed 哈希：seed 是随机 id，4 个预设下两个窗口撞同一身份的概率是 25%，
 * 一撞就成了「两个窗口同一台机器」，多开反而更容易被关联。这里在存活会话里做排除，
 * 用 id 的字符和做偏移（避免永远是第一个空闲预设），4 个窗口以内必定各不相同。
 */
function pickPresetId(id) {
  const used = new Set([...sessions.values()].map((session) => session.presetId));
  const free = FINGERPRINT_IDS.filter((presetId) => !used.has(presetId));
  if (!free.length) return ''; // 预设全被占用：交给哈希，允许重复
  const offset = [...id].reduce((sum, ch) => sum + ch.charCodeAt(0), 0) % free.length;
  return free[offset];
}

export function createSession({ url = 'about:blank', label = '', presetId = '' } = {}) {
  if (sessions.size >= MAX_SESSIONS) {
    return { ok: false, error: `最多同时开 ${MAX_SESSIONS} 个浏览器窗口，先关掉不用的` };
  }
  const id = newId();
  const fingerprint = buildFingerprint(id, presetId || pickPresetId(id));
  const session = {
    id,
    label: String(label || defaultLabel()),
    partition: `persist:agent-browser-${id}`,
    url: String(url || 'about:blank'),
    title: '',
    presetId: fingerprint.id,
    fingerprint,
    createdAt: Date.now(),
    lastActiveAt: Date.now(),
  };
  sessions.set(id, session);
  activeId = id;
  persist();
  broadcast();
  notify('browser/focus', { sessionId: id });
  return { ok: true, session: view().sessions.find((item) => item.id === id), view: view() };
}

export function closeSession(id) {
  const session = sessions.get(id);
  if (!session) return { ok: false, error: '没有这个浏览器窗口' };
  for (const [guestId, sessionId] of guestIndex) {
    if (sessionId === id) guestIndex.delete(guestId);
  }
  sessions.delete(id);
  if (activeId === id) {
    activeId = sessions.keys().next().value ?? null;
  }
  persist();
  broadcast();
  return { ok: true, view: view() };
}

export function activateSession(id) {
  if (!sessions.has(id)) return { ok: false, error: '没有这个浏览器窗口' };
  activeId = id;
  const session = sessions.get(id);
  session.lastActiveAt = Date.now();
  persist();
  broadcast();
  return { ok: true, view: view() };
}

/** 渲染层把导航结果回写给主进程（用于 browser_tabs 的标题/URL 展示）。 */
export function updateSession(id, patch = {}) {
  const session = sessions.get(id);
  if (!session) return;
  if (patch.url !== undefined) session.url = String(patch.url);
  if (patch.title !== undefined) session.title = String(patch.title);
  persist();
  broadcast();
}

// ── guest 绑定 ──────────────────────────────────────────────────────────────

/** will-attach-webview 里调用：把 partition 排进队列，等 did-attach 认领。 */
export function noteAttachPartition(partition) {
  pendingPartitions.push(String(partition ?? ''));
}

/** did-attach-webview 里调用：把 guest 与刚 attach 的 partition 对上。 */
export function bindGuest(guest) {
  const partition = pendingPartitions.shift() ?? '';
  const session = [...sessions.values()].find((item) => item.partition === partition);
  if (!session) return null;
  guestIndex.set(guest.id, session.id);
  guest.once('destroyed', () => guestIndex.delete(guest.id));
  return session;
}

export function hasGuest(sessionId) {
  for (const [, value] of guestIndex) if (value === sessionId) return true;
  return false;
}

export function guestSessionId(guest) {
  return guestIndex.get(guest.id) ?? null;
}

/**
 * 把工具参数里的 `session` 解析成一个会话。
 * 支持：会话 id、标签名（「窗口 2」）、序号（1 起）、省略（用当前激活窗口）。
 */
export function resolveSession(input) {
  if (sessions.size === 0) return { ok: false, error: '还没有打开浏览器窗口' };
  const raw = input === undefined || input === null ? '' : String(input).trim();
  if (!raw || raw === 'active' || raw === '当前') {
    const session = sessions.get(activeId) ?? [...sessions.values()][0];
    return session ? { ok: true, session } : { ok: false, error: '还没有打开浏览器窗口' };
  }
  const byId = sessions.get(raw);
  if (byId) return { ok: true, session: byId };
  const byLabel = [...sessions.values()].find((item) => item.label === raw);
  if (byLabel) return { ok: true, session: byLabel };
  const index = Number(raw);
  if (Number.isInteger(index) && index >= 1) {
    const session = [...sessions.values()][index - 1];
    if (session) return { ok: true, session };
  }
  const lower = raw.toLowerCase();
  const byUrl = [...sessions.values()].find((item) => item.url.toLowerCase().includes(lower));
  if (byUrl) return { ok: true, session: byUrl };
  return {
    ok: false,
    error: `没有匹配「${raw}」的浏览器窗口。现有：${[...sessions.values()].map((item) => item.label).join('、')}`,
  };
}

export function sessionLine(session) {
  return `${session.label}（${session.id}）${session.title ? ` · ${session.title}` : ''} · ${session.url || 'about:blank'}`;
}
