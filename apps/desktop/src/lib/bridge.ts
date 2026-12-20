import type { AppServerEvent, DesktopApi } from '../types';
import desktopPkg from '../../package.json';
import {
  createThread,
  getThread,
  listThreads,
  nextId,
  readThread,
  runTurn,
} from '../../shared/mock-engine.mjs';

type Listener = (event: AppServerEvent) => void;

/**
 * 浏览器 fallback：没有 Electron preload 时，用同一套场景引擎在页面内模拟
 * app-server。这样 `npm run dev:web` 也能完整看到线程/回合/事件流。
 */
class BrowserAppServer {
  private listeners = new Set<Listener>();
  private active = new Map<string, { turnId: string; abort: () => void }>();

  onEvent(listener: Listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private notify(method: string, params: unknown) {
    const frame = { jsonrpc: '2.0' as const, method, params: params as Record<string, unknown> };
    for (const listener of this.listeners) listener(frame);
  }

  async request<T>(method: string, params?: unknown): Promise<T> {
    const input = (params ?? {}) as Record<string, string>;
    switch (method) {
      case 'initialize':
        return {
          serverInfo: { name: 'browser-mock-codex-app-server', version: desktopPkg.version },
          capabilities: { threads: true, turns: true, streaming: true, workbench: true },
        } as T;
      case 'thread/list':
        return { threads: listThreads() } as T;
      case 'thread/read':
        return readThread(input.threadId) as T;
      case 'thread/start': {
        const thread = createThread({ projectId: input.projectId, title: input.title });
        this.notify('thread/started', { thread });
        return { thread } as T;
      }
      case 'turn/start': {
        const threadId = String(input.threadId ?? '');
        const thread = getThread(threadId);
        if (!thread) throw new Error('thread not found');
        if (this.active.has(threadId)) throw new Error('turn already running');
        const turnId = nextId('turn');
        let aborted = false;
        this.active.set(threadId, { turnId, abort: () => (aborted = true) });
        const prompt = String(input.prompt ?? '').trim() || '继续';
        setTimeout(() => {
          void runTurn({
            threadId,
            turnId,
            prompt,
            emit: (event: string, payload: unknown) => this.notify(event, payload),
            speed: 1.25,
            shouldAbort: () => aborted,
          }).finally(() => this.active.delete(threadId));
        }, 16);
        return { turn: { id: turnId, status: 'in_progress' } } as T;
      }
      case 'turn/interrupt': {
        this.active.get(input.threadId)?.abort();
        return { ok: true } as T;
      }
      default:
        throw new Error(`unknown method: ${method}`);
    }
  }
}

export const isElectron = Boolean(window.codexDesktop?.isElectron);
const browserServer = isElectron ? null : new BrowserAppServer();

export const bridge: DesktopApi = window.codexDesktop ?? {
  isElectron: true,
  platform: 'web',
  versions: { electron: '-', chrome: '-', node: '-' },
  request: (method, params) => browserServer!.request(method, params),
  onEvent: (callback) => browserServer!.onEvent(callback),
  approval: {
    respond: async () => ({ ok: false }),
  },
  review: {
    list: async () => ({ ok: true, changes: [] }),
    decide: async () => ({ ok: false, error: '浏览器预览不支持审阅决策，请使用桌面端' }),
    rollback: async () => ({ ok: false, error: '浏览器预览不支持回滚，请使用桌面端' }),
    acceptAll: async () => ({ ok: false, error: '浏览器预览不支持审阅决策，请使用桌面端' }),
  },
  shell: {
    openExternal: async () => ({ ok: false }),
  },
  mcp: {
    list: async () => ({ servers: [] }),
    add: async () => ({ ok: false, error: '浏览器预览不支持 MCP' }),
    remove: async () => ({ ok: false }),
    toggle: async () => ({ ok: false }),
    connect: async () => ({ ok: false, error: '浏览器预览不支持 MCP' }),
    probe: async () => ({ ok: false, error: '浏览器预览不支持 MCP' }),
  },
  threads: {
    pin: async () => ({ ok: false }),
    rename: async () => ({ ok: false }),
    remove: async () => ({ ok: false }),
    move: async () => ({ ok: false }),
  },
  plugins: {
    list: async () => ({ ok: true, plugins: [] }),
    toggle: async () => ({ ok: false, plugins: [] }),
    connect: async () => ({ ok: false, error: '浏览器预览不支持插件，请使用桌面端' }),
  },
  // 浏览器多开依赖 Electron 的 <webview> 与独立 partition，浏览器预览里没有
  browser: {
    list: async () => ({ ok: true, activeId: null, sessions: [] }),
    create: async () => ({ ok: false, activeId: null, sessions: [], error: '浏览器预览不支持多开窗口，请使用桌面端' }),
    close: async () => ({ ok: false, activeId: null, sessions: [] }),
    activate: async () => ({ ok: false, activeId: null, sessions: [] }),
    ensure: async () => ({ ok: false, activeId: null, sessions: [], error: '浏览器预览不支持多开窗口，请使用桌面端' }),
    sync: async () => ({ ok: false }),
  },
  workspace: {
    pick: async () => ({ canceled: true }),
    set: async () => ({ ok: false }),
    thread: async () => ({ workspace: null }),
    tree: async () => ({ ok: false, reason: 'browser', tree: [] }),
    files: async () => ({ ok: false, reason: 'browser', files: [] }),
    read: async () => ({ ok: false, error: '浏览器预览不支持读取工作区文件' }),
  },
  model: {
    // 浏览器预览没有主进程，模型配置不可用：明确返回「未配置」，不假装能存
    state: async () => ({
      providers: [],
      activeProviderId: '',
      activeModel: '',
      modelCatalog: [],
      activeModelKey: '',
      hasKey: false,
      keyTail: null,
      weak: false,
      encryptionAvailable: false,
      realReady: false,
      reasoningEffort: 'auto',
      permissionMode: 'build',
      contextWindow: 128000,
      defaults: { baseUrl: 'https://api.openai.com/v1', model: '' },
    }),
    save: async () => {
      throw new Error('浏览器预览不支持保存密钥，请使用桌面端');
    },
    test: async () => {
      throw new Error('浏览器预览不支持测试连接，请使用桌面端');
    },
    list: async () => ({ ok: false, error: '浏览器预览不支持拉取模型，请使用桌面端' }),
    addSaved: async () => ({ ok: false, error: '浏览器预览不支持收藏模型' }),
    selectSaved: async () => ({ ok: false, error: '浏览器预览不支持切换模型' }),
    removeSaved: async () => ({ ok: false }),
    discover: async () => ({ ok: false, error: '浏览器预览不支持检测模型' }),
    setVisibility: async () => ({ ok: false, error: '浏览器预览不支持修改模型可见性' }),
    clearKey: async () => {
      throw new Error('浏览器预览不支持清除密钥，请使用桌面端');
    },
    saveProvider: async () => ({ ok: false, error: '浏览器预览不支持管理提供商，请使用桌面端' }),
    removeProvider: async () => ({ ok: false, error: '浏览器预览不支持删除提供商，请使用桌面端' }),
    selectProvider: async () => ({ ok: false, error: '浏览器预览不支持切换提供商，请使用桌面端' }),
  },
  ui: {
    getZoom: async () => {
      try {
        return { factor: Number(localStorage.getItem('codex-ui-scale')) || 1 };
      } catch {
        return { factor: 1 };
      }
    },
    // 浏览器预览：用 CSS zoom 近似实现文字大小（桌面端走主进程 webContents.setZoomFactor）
    setZoom: async (factor) => {
      try {
        document.documentElement.style.setProperty('zoom', String(factor));
      } catch {
        /* 忽略 */
      }
      return { ok: true, factor };
    },
  },
  window: {
    state: async () => ({ alwaysOnTop: false, floating: false, maximized: false, platform: 'web' }),
    setAlwaysOnTop: async () => ({ alwaysOnTop: false, floating: false, maximized: false, platform: 'web' }),
    setFloating: async () => ({ alwaysOnTop: false, floating: false, maximized: false, platform: 'web' }),
    minimize: async () => undefined,
    toggleMaximize: async () => false,
    close: async () => undefined,
  },
};
