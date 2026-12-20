import { create } from 'zustand';
import desktopPkg from '../../package.json';
import { bridge } from '../lib/bridge';
import { PROJECTS, THREADS } from '../../shared/mock-engine.mjs';
import type {
  AgentItem,
  AppServerEvent,
  BrowserCursor,
  BrowserSession,
  ConnectionState,
  ReviewChange,
  ReviewResult,
  Project,
  ApprovalRequest,
  ImageAttachment,
  ModelConfigView,
  ModelListResult,
  McpServer,
  DshPlugin,
  ModelTestResult,
  WorkspaceNode,
  Thread,
  Turn,
  Usage,
  WorkbenchTab,
} from '../types';

type Theme = 'dark' | 'light';
/** 设置面板分区：侧栏「能力」入口直接跳到对应分区。 */
export type SettingsSection =
  | 'model'
  | 'params'
  | 'mcp'
  | 'plugins'
  | 'workspace'
  | 'appearance'
  | 'status'
  | 'about';

interface AppState {
  projects: Project[];
  threads: Thread[];
  activeThreadId: string | null;
  turns: Record<string, Turn[]>;
  usage: Record<string, Usage | undefined>;
  connection: ConnectionState;
  error: string | null;
  panelOpen: boolean;
  tab: WorkbenchTab;
  alwaysOnTop: boolean;
  floating: boolean;
  theme: Theme;
  /** 界面缩放（文字大小）：0.8–1.6，默认 1；持久化到主进程 ui-settings.json + localStorage */
  uiScale: number;
  settingsOpen: boolean;
  modelManagerOpen: boolean;
  modelConfig: ModelConfigView | null;
  approval: ApprovalRequest | null;
  notice: string | null;
  composerQuote: { text: string; sourceTurnId: string } | null;
  composerFocusToken: number;
  selectionMode: boolean;
  selectedThreadIds: string[];
  workspacePath: string | null;
  activeProjectId: string | null;
  mcpServers: McpServer[];
  mcpBusyId: string | null;
  plugins: DshPlugin[];
  pluginBusyId: string | null;
  /** 设置面板当前分区（侧栏「能力」入口会直接跳转） */
  settingsSection: SettingsSection;
  sideMessages: Array<{ id: string; role: 'user' | 'assistant'; text: string }>;
  sideStreaming: boolean;
  sideError: string | null;
  workspaceTree: WorkspaceNode[];
  workspaceError: string | null;
  activityExpanded: Record<string, boolean>;
  /** Agent 虚拟鼠标：最近一次动作、以及由主进程请求打开的网址 */
  browserCursor: BrowserCursor | null;
  /** 浏览器多开：窗口列表与当前窗口 */
  browserSessions: BrowserSession[];
  browserActiveId: string | null;
  /** 主进程请求某个窗口导航（Agent 调 browser_open 时） */
  browserNav: { sessionId: string; url: string; token: number } | null;
  /** 审阅页：可逐 hunk 决策的文件变更 */
  reviewChanges: ReviewChange[];
  reviewError: string | null;
  init: () => Promise<void>;
  selectThread: (threadId: string) => Promise<void>;
  newThread: () => Promise<void>;
  send: (text: string, attachments?: ImageAttachment[]) => Promise<void>;
  interrupt: () => Promise<void>;
  setPanelOpen: (open: boolean) => void;
  setTab: (tab: WorkbenchTab) => void;
  toggleAlwaysOnTop: () => Promise<void>;
  toggleFloating: () => Promise<void>;
  setTheme: (theme: Theme) => void;
  setUiScale: (factor: number) => Promise<void>;
  setSettingsOpen: (open: boolean) => void;
  /** 打开设置并直接落到指定分区（侧栏能力入口用） */
  openSettings: (section?: SettingsSection) => void;
  setModelManagerOpen: (open: boolean) => void;
  discoverModels: (override?: {
    providerId?: string;
    kind?: ModelConfigView['providers'][number]['kind'];
    baseUrl?: string;
    apiKey?: string;
  }) => Promise<{ ok: boolean; added?: number; error?: string }>;
  setModelVisibility: (input: {
    providerId?: string;
    model?: string;
    visible: boolean;
  }) => Promise<void>;
  loadModelConfig: () => Promise<void>;
  /** 保存全局设置（思考强度 / 权限档位 / 上下文窗口） */
  saveModelConfig: (patch: {
    reasoningEffort?: ModelConfigView['reasoningEffort'];
    permissionMode?: ModelConfigView['permissionMode'];
    contextWindow?: number;
  }) => Promise<ModelConfigView>;
  /** 新增或更新提供商：每个提供商自带独立密钥 */
  saveProvider: (payload: {
    id?: string;
    name?: string;
    kind?: ModelConfigView['providers'][number]['kind'];
    baseUrl?: string;
    apiKey?: string;
  }) => Promise<{ ok: boolean; config?: ModelConfigView; providerId?: string; error?: string }>;
  removeProvider: (id: string) => Promise<{ ok: boolean; config?: ModelConfigView; error?: string }>;
  selectProvider: (id: string) => Promise<{ ok: boolean; config?: ModelConfigView; error?: string }>;
  testModel: (payload?: { providerId?: string; model?: string }) => Promise<ModelTestResult>;
  addSavedModel: (entry: { providerId: string; model: string }) => Promise<void>;
  /** 切换模型：连带切换提供商，落位到该提供商的密钥 */
  selectSavedModel: (payload: { providerId: string; model: string }) => Promise<void>;
  removeSavedModel: (payload: { providerId: string; model: string }) => Promise<void>;
  listModelOptions: (override: {
    providerId?: string;
    kind?: ModelConfigView['providers'][number]['kind'];
    baseUrl?: string;
    apiKey?: string;
  }) => Promise<ModelListResult>;
  clearModelKey: (providerId?: string) => Promise<ModelConfigView>;
  respondApproval: (verdict: 'allow' | 'deny') => Promise<void>;
  togglePin: (threadId: string) => Promise<void>;
  quoteMessage: (text: string, sourceTurnId: string, focus: boolean) => void;
  clearQuote: () => void;
  /** 清掉顶部错误条（用户点「知道了」或下一次发送时调用） */
  clearError: () => void;
  setSelectionMode: (on: boolean) => void;
  toggleSelected: (threadId: string) => void;
  renameThread: (threadId: string, title: string) => Promise<void>;
  deleteThreads: (threadIds: string[]) => Promise<void>;
  /** 手动排序：把 threadId 移到 beforeId 之前（beforeId 为 null = 末尾） */
  moveThread: (threadId: string, beforeId: string | null) => Promise<void>;
  pickWorkspace: () => Promise<void>;
  selectProject: (projectId: string, path?: string) => Promise<void>;
  refreshReview: () => Promise<void>;
  decideHunk: (
    changeId: string,
    hunkId: string,
    decision: 'accept' | 'reject',
  ) => Promise<ReviewResult>;
  rollbackReview: (changeId: string) => Promise<ReviewResult>;
  acceptAllReview: (changeId: string) => Promise<ReviewResult>;
  loadMcp: () => Promise<void>;
  loadPlugins: () => Promise<void>;
  togglePlugin: (id: string, enabled: boolean) => Promise<void>;
  connectPlugin: (id: string) => Promise<{ ok: boolean; tools?: number; error?: string }>;
  /** 浏览器多开：加载 / 新建 / 关闭 / 切换窗口 */
  loadBrowserSessions: () => Promise<void>;
  createBrowserSession: (payload?: { url?: string; label?: string; preset?: string }) => Promise<void>;
  closeBrowserSession: (id: string) => Promise<void>;
  activateBrowserSession: (id: string) => Promise<void>;
  /** 让某个窗口导航（地址栏与 Agent 走同一条通道） */
  navigateBrowser: (sessionId: string, url: string) => void;
  addMcpServer: (input: {
    name?: string;
    command: string;
    args?: string;
  }) => Promise<{ ok: boolean; error?: string }>;
  removeMcpServer: (id: string) => Promise<void>;
  toggleMcpServer: (id: string, enabled: boolean) => Promise<void>;
  connectMcpServer: (id: string) => Promise<{ ok: boolean; error?: string }>;
  sendSide: (text: string) => Promise<void>;
  clearSide: () => void;
  loadWorkspace: () => Promise<void>;
  setActivityExpanded: (turnId: string, open: boolean) => void;
  windowAction: (action: 'minimize' | 'maximize' | 'close') => Promise<void>;
}

const pendingPrompts = new Map<string, string>();
let booted = false;
let unsubscribed = false;
let workspaceReloadTimer: ReturnType<typeof setTimeout> | null = null;

const UI_SCALE_MIN = 0.8;
const UI_SCALE_MAX = 1.6;
function clampUiScale(value: number): number {
  if (!Number.isFinite(value)) return 1;
  return Math.min(UI_SCALE_MAX, Math.max(UI_SCALE_MIN, Math.round(value * 100) / 100));
}
function readStoredUiScale(): number {
  try {
    const raw = Number(localStorage.getItem('codex-ui-scale'));
    return raw > 0 ? clampUiScale(raw) : 1;
  } catch {
    return 1;
  }
}

function applyTheme(theme: Theme) {
  const root = document.documentElement;
  root.classList.toggle('dark', theme === 'dark');
  root.dataset.theme = theme;
  localStorage.setItem('codex-theme', theme);
}

function upsertItem(turn: Turn, item: AgentItem): Turn {
  const index = turn.items.findIndex((entry) => entry.id === item.id);
  if (index === -1) return { ...turn, items: [...turn.items, item] };
  const items = [...turn.items];
  items[index] = { ...items[index], ...item };
  return { ...turn, items };
}

function updateTurn(turns: Turn[], turnId: string, updater: (turn: Turn) => Turn): Turn[] {
  return turns.map((turn) => (turn.id === turnId ? updater(turn) : turn));
}

function getUserItem(turn: Turn): AgentItem | undefined {
  return turn.items.find((item) => item.type === 'message' && item.role === 'user');
}

export const useAppStore = create<AppState>((set, get) => {
  function ensureTurn(threadId: string, turnId: string, prompt: string): void {
    const list = get().turns[threadId] ?? [];
    const existing = list.find((turn) => turn.id === turnId);
    if (existing) {
      if (!getUserItem(existing)) {
        const userItem: AgentItem = {
          id: `${turnId}_user`,
          type: 'message',
          role: 'user',
          status: 'complete',
          text: prompt,
        };
        set((state) => ({
          turns: {
            ...state.turns,
            [threadId]: updateTurn(state.turns[threadId] ?? [], turnId, (turn) => ({
              ...turn,
              items: [userItem, ...turn.items],
            })),
          },
        }));
      }
      return;
    }
    const turn: Turn = {
      id: turnId,
      prompt,
      status: 'running',
      startedAt: new Date().toISOString(),
      items: [
        {
          id: `${turnId}_user`,
          type: 'message',
          role: 'user',
          status: 'complete',
          text: prompt,
        },
      ],
    };
    set((state) => ({
      turns: { ...state.turns, [threadId]: [...(state.turns[threadId] ?? []), turn] },
      activityExpanded: { ...state.activityExpanded, [turnId]: true },
    }));
  }

  function handleEvent(frame: AppServerEvent) {
    const params = frame.params as Record<string, unknown>;
    const threadId = String(params?.threadId ?? '');
    switch (frame.method) {
      case 'workspace/changed': {
        // 主进程 fs.watch 监听到工作区文件变化（含 AI 写文件/删文件/改目录）：
        // 去抖后自动重载文件树，右栏文件列表实时更新，不需要刷新按钮
        const changed = String(params?.workspace ?? '');
        const current = get().workspacePath;
        if (!changed || !current || changed === current) {
          if (workspaceReloadTimer) clearTimeout(workspaceReloadTimer);
          workspaceReloadTimer = setTimeout(() => {
            workspaceReloadTimer = null;
            void get().loadWorkspace();
          }, 150);
        }
        break;
      }
      case 'thread/started': {
        const thread = params.thread as Thread;
        set((state) => ({ threads: [thread, ...state.threads.filter((t) => t.id !== thread.id)] }));
        break;
      }
      case 'turn/started': {
        const turn = params.turn as { id: string };
        const prompt = pendingPrompts.get(threadId) ?? '继续';
        pendingPrompts.delete(threadId);
        ensureTurn(threadId, turn.id, prompt);
        set((state) => ({
          threads: state.threads.map((thread) =>
            thread.id === threadId ? { ...thread, status: 'running', updatedAt: '刚刚' } : thread,
          ),
        }));
        break;
      }
      case 'item/started': {
        const item = params.item as AgentItem;
        const turnId = String(params.turnId);
        ensureTurn(threadId, turnId, pendingPrompts.get(threadId) ?? '继续');
        set((state) => ({
          turns: {
            ...state.turns,
            [threadId]: updateTurn(state.turns[threadId] ?? [], turnId, (turn) => upsertItem(turn, item)),
          },
        }));
        break;
      }
      case 'item/delta': {
        const turnId = String(params.turnId);
        const itemId = String(params.itemId);
        const delta = params.delta as { text?: string; output?: string };
        set((state) => ({
          turns: {
            ...state.turns,
            [threadId]: updateTurn(state.turns[threadId] ?? [], turnId, (turn) => ({
              ...turn,
              items: turn.items.map((item) => {
                if (item.id !== itemId) return item;
                if (item.type === 'reasoning' && delta.text) {
                  return { ...item, text: item.text + delta.text };
                }
                if (item.type === 'command' && delta.output) {
                  return { ...item, output: item.output + delta.output };
                }
                if (item.type === 'message' && delta.text) {
                  return { ...item, text: item.text + delta.text };
                }
                return item;
              }),
            })),
          },
        }));
        break;
      }
      case 'item/completed': {
        const item = params.item as AgentItem;
        const turnId = String(params.turnId);
        set((state) => ({
          turns: {
            ...state.turns,
            [threadId]: updateTurn(state.turns[threadId] ?? [], turnId, (turn) => upsertItem(turn, item)),
          },
        }));
        // 文件一落盘就刷新审阅列表，用户不用手动切页签重新加载
        if (item.type === 'file_change') void get().refreshReview();
        break;
      }
      case 'turn/completed': {
        const result = params.turn as {
          id: string;
          status: Turn['status'];
          usage?: Usage;
          error?: string;
        };
        const turnId = result.id;
        set((state) => {
          const turns = updateTurn(state.turns[threadId] ?? [], turnId, (turn) => {
            const finalText = [...turn.items].reverse().find((item) => item.type === 'message' && item.role === 'assistant');
            return {
              ...turn,
              status: result.status,
              completedAt: new Date().toISOString(),
              usage: result.usage,
              error: result.error,
              items: turn.items.map((item) =>
                item.status === 'in_progress' ? { ...item, status: result.status === 'complete' ? 'complete' : 'interrupted' } : item,
              ),
              prompt: finalText && finalText.type === 'message' ? turn.prompt : turn.prompt,
            };
          });
          const finalTurn = turns.find((turn) => turn.id === turnId);
          const lastMessage = finalTurn
            ? [...finalTurn.items].reverse().find((item) => item.type === 'message' && item.role === 'assistant')
            : undefined;
          return {
            turns: { ...state.turns, [threadId]: turns },
            usage: { ...state.usage, [threadId]: result.usage },
            threads: state.threads.map((thread) =>
              thread.id === threadId
                ? {
                    ...thread,
                    status: 'idle',
                    updatedAt: '刚刚',
                    preview:
                      lastMessage && lastMessage.type === 'message'
                        ? lastMessage.text.replace(/[#*`]/g, '').slice(0, 48)
                        : thread.preview,
                  }
                : thread,
            ),
          };
        });
        break;
      }
      case 'approval/request': {
        set({ approval: params as unknown as ApprovalRequest });
        break;
      }
      case 'sidechat/delta': {
        const id = String(params.id ?? '');
        const chunk = String(params.text ?? '');
        set((state) => ({
          sideMessages: state.sideMessages.map((message) =>
            message.id === id ? { ...message, text: message.text + chunk } : message,
          ),
        }));
        break;
      }
      case 'sidechat/done': {
        set({ sideStreaming: false });
        break;
      }
      case 'sidechat/error': {
        set({
          sideStreaming: false,
          sideError: String(params.message ?? '侧边对话失败'),
        });
        break;
      }
      case 'sidechat/notice': {
        set({ sideError: String(params.message ?? '') });
        break;
      }
      case 'app-server/notice': {
        set({ notice: params?.message ? String(params.message) : null });
        break;
      }
      case 'app-server/error': {
        set({ error: String(params.message ?? '未知错误') });
        break;
      }
      case 'thread/tokenUsage/updated': {
        set((state) => ({ usage: { ...state.usage, [threadId]: params.usage as Usage } }));
        break;
      }
      // Agent 操作浏览器时自动把工作台切过来，用户能看见虚拟鼠标的每一步
      case 'browser/focus': {
        const sessionId = params.sessionId ? String(params.sessionId) : '';
        set((state) => ({
          tab: 'browser',
          panelOpen: true,
          browserActiveId: sessionId || state.browserActiveId,
        }));
        if (sessionId) void bridge.browser.activate(sessionId);
        break;
      }
      // 主进程是窗口列表的真源，任何变化都整份下发
      case 'browser/sessions': {
        set({
          browserSessions: Array.isArray(params.sessions) ? (params.sessions as BrowserSession[]) : [],
          browserActiveId: params.activeId ? String(params.activeId) : null,
        });
        break;
      }
      // Agent 要求某个窗口导航（browser_open）
      case 'browser/navigate': {
        const sessionId = String(params.sessionId ?? '');
        const url = String(params.url ?? '');
        set((state) => ({
          browserNav: { sessionId, url, token: (state.browserNav?.token ?? 0) + 1 },
          browserActiveId: sessionId || state.browserActiveId,
          tab: 'browser',
          panelOpen: true,
        }));
        break;
      }
      // 主进程已经关掉了会话，这里只同步列表，不再发一次 close
      case 'browser/close': {
        void get().loadBrowserSessions();
        break;
      }
      case 'browser/cursor': {
        const action = String(params.action ?? 'move');
        set({
          browserCursor: {
            x: Number(params.x),
            y: Number(params.y),
            action: (['move', 'click', 'type', 'scroll', 'drag'].includes(action)
              ? action
              : 'move') as BrowserCursor['action'],
            label: String(params.label ?? ''),
            at: Number(params.at ?? Date.now()),
          },
        });
        break;
      }
      case 'browser/open': {
        // 兼容旧事件：没有 sessionId 时落到当前窗口
        const sessionId = params.sessionId ? String(params.sessionId) : (get().browserActiveId ?? '');
        set((state) => ({
          browserNav: { sessionId, url: String(params.url ?? ''), token: (state.browserNav?.token ?? 0) + 1 },
          tab: 'browser',
          panelOpen: true,
        }));
        break;
      }
      default:
        break;
    }
  }

  return {
    projects: PROJECTS as Project[],
    threads: THREADS as Thread[],
    activeThreadId: null,
    turns: {},
    usage: {},
    connection: 'connecting',
    error: null,
    panelOpen: true,
    tab: 'files',
    alwaysOnTop: false,
    floating: false,
    theme: (localStorage.getItem('codex-theme') as Theme) ?? 'dark',
    uiScale: readStoredUiScale(),
    settingsOpen: false,
    modelManagerOpen: false,
    modelConfig: null,
    approval: null,
    notice: null,
    composerQuote: null,
    composerFocusToken: 0,
    selectionMode: false,
    selectedThreadIds: [],
    workspacePath: null,
    activeProjectId: null,
    mcpServers: [],
    mcpBusyId: null,
    plugins: [],
    pluginBusyId: null,
    settingsSection: 'model',
    sideMessages: [],
    sideStreaming: false,
    sideError: null,
    workspaceTree: [],
    workspaceError: null,
    activityExpanded: {},
    browserCursor: null,
    browserSessions: [],
    browserActiveId: null,
    browserNav: null,
    reviewChanges: [],
    reviewError: null,

    async init() {
      const theme = get().theme;
      applyTheme(theme);
      // 主进程 ui-settings.json 是文字大小的真源（启动第一帧已按它渲染）：
      // 界面状态以它为准，同时回写 localStorage（硬杀进程时 localStorage 可能还没落盘）
      void bridge.ui
        .getZoom()
        .then((result) => {
          const factor = clampUiScale(Number(result?.factor ?? 1));
          try {
            localStorage.setItem('codex-ui-scale', String(factor));
          } catch {
            /* 忽略 */
          }
          if (Math.abs(factor - get().uiScale) > 0.001) set({ uiScale: factor });
        })
        .catch(() => {
          /* 读取失败保持 localStorage 的值 */
        });
      if (booted) return;
      booted = true;

      if (!unsubscribed) {
        bridge.onEvent(handleEvent);
        unsubscribed = true;
      }

      try {
        await bridge.request('initialize', {
          clientInfo: { name: 'codex-desktop', version: desktopPkg.version },
        });
        const { threads } = await bridge.request<{ threads: Thread[] }>('thread/list');
        set({ threads, connection: 'ready' });

        const active = threads[0];
        if (active) {
          const history = await bridge.request<{ turns: Turn[] }>('thread/read', {
            threadId: active.id,
          });
          set((state) => ({
            activeThreadId: active.id,
            turns: { ...state.turns, [active.id]: history.turns ?? [] },
          }));
          void get().loadWorkspace();
          if (active.autoStart && (history.turns ?? []).length === 0) {
            setTimeout(() => {
              void get().send(active.demoPrompt ?? '继续');
            }, 700);
          }
        }

        void get().loadModelConfig();
        void get().loadPlugins();

        const snapshot = await bridge.window.state();
        set({
          alwaysOnTop: snapshot.alwaysOnTop,
          floating: snapshot.floating,
        });
      } catch (error) {
        set({ connection: 'error', error: error instanceof Error ? error.message : String(error) });
      }
    },

    async selectThread(threadId) {
      // 切换线程时作废上一个线程的审批横幅，避免误点把命令放行到别处；
      // 同时把项目高亮对齐到这条线程所属的项目（否则点别的项目的线程，高亮还停在旧项目上）
      const owner = get().threads.find((thread) => thread.id === threadId);
      // 只有归属「已知项目」的线程才改项目高亮：历史线程的 projectId（如 'agent-client'）
      // 已不在项目清单里，把 activeProjectId 设成它会让侧栏一个项目都高亮不出来。
      const ownerProject = owner?.projectId;
      const ownerIsKnown = Boolean(
        ownerProject && get().projects.some((project) => project.id === ownerProject),
      );
      set({
        activeThreadId: threadId,
        approval: null,
        ...(ownerIsKnown ? { activeProjectId: ownerProject as string } : {}),
      });
      void get().loadWorkspace();
      if (get().turns[threadId]) return;
      try {
        const history = await bridge.request<{ turns: Turn[] }>('thread/read', { threadId });
        set((state) => ({ turns: { ...state.turns, [threadId]: history.turns ?? [] } }));
      } catch (error) {
        set({ error: error instanceof Error ? error.message : String(error) });
      }
    },

    async newThread() {
      // 已经是「空白的新对话」时直接返回：反复点「+」不该把列表堆满同名空线程
      const state = get();
      const activeId = state.activeThreadId;
      if (activeId) {
        const active = state.threads.find((thread) => thread.id === activeId);
        const turns = state.turns[activeId] ?? [];
        const isFresh =
          turns.length === 0 && (!active || /未命名线程|新的线程|^新线程$/.test(active.title));
        if (isFresh) return;
      }

      const response = await bridge.request<{ thread: Thread }>('thread/start', {
        // 新对话落在当前选中的项目下，而不是永远第一个项目
        projectId: state.activeProjectId ?? state.projects[0]?.id,
        title: '未命名线程',
      });
      // 协议上 app-server 会先发 thread/started 通知、再返回结果，两条路径都会入列表；
      // 这里必须按 id 去重，否则一次点击会出现两条一模一样的线程（曾复现：added=2，同 id）。
      set((state) => ({
        threads: [response.thread, ...state.threads.filter((t) => t.id !== response.thread.id)],
        activeThreadId: response.thread.id,
        turns: { ...state.turns, [response.thread.id]: [] },
      }));
      // 新对话继承项目目录（主进程 thread/start 已带回 workspace）：同步工作区状态与文件树
      void get().loadWorkspace();
    },

    async send(text, attachments) {
      const prompt = text.trim();
      if (!prompt) return;
      set({ error: null });
      let threadId = get().activeThreadId;
      if (!threadId) {
        // 当前项目还没有对话（切项目不会再预建空线程）：发第一条消息时才建，
        // 线程落在当前选中的项目下，避免「点了项目 → 输入框发不出去」的死路。
        try {
          const created = await bridge.request<{ thread: Thread }>('thread/start', {
            projectId: get().activeProjectId ?? get().projects[0]?.id,
            title: '未命名线程',
          });
          set((state) => ({
            threads: [created.thread, ...state.threads.filter((t) => t.id !== created.thread.id)],
            activeThreadId: created.thread.id,
            turns: { ...state.turns, [created.thread.id]: [] },
          }));
          threadId = created.thread.id;
          void get().loadWorkspace();
        } catch (error) {
          set({ error: error instanceof Error ? error.message : String(error) });
          return;
        }
      }
      pendingPrompts.set(threadId, prompt);
      try {
        const response = await bridge.request<{ turn: { id: string } }>('turn/start', {
          threadId,
          prompt,
          ...(attachments?.length ? { attachments } : {}),
        });
        ensureTurn(threadId, response.turn.id, prompt);
        set((state) => ({
          threads: state.threads.map((thread) =>
            thread.id === threadId ? { ...thread, status: 'running', updatedAt: '刚刚' } : thread,
          ),
        }));
      } catch (error) {
        pendingPrompts.delete(threadId);
        set({ error: error instanceof Error ? error.message : String(error) });
      }
    },

    async interrupt() {
      const threadId = get().activeThreadId;
      if (!threadId) return;
      await bridge.request('turn/interrupt', { threadId });
      set({ approval: null });
    },

    setPanelOpen(open) {
      set({ panelOpen: open });
    },
    setTab(tab) {
      set({ tab, panelOpen: true });
    },
    async toggleAlwaysOnTop() {
      const next = !get().alwaysOnTop;
      const snapshot = await bridge.window.setAlwaysOnTop(next);
      set({ alwaysOnTop: snapshot.alwaysOnTop || next });
    },
    async toggleFloating() {
      const next = !get().floating;
      const snapshot = await bridge.window.setFloating(next);
      set({
        floating: next,
        alwaysOnTop: next ? true : snapshot.alwaysOnTop,
        panelOpen: next ? false : get().panelOpen,
      });
    },
    setTheme(theme) {
      applyTheme(theme);
      set({ theme });
    },
    async setUiScale(factor) {
      const next = clampUiScale(Number(factor));
      try {
        localStorage.setItem('codex-ui-scale', String(next));
      } catch {
        /* 隐私模式等写不进去也不影响本次生效 */
      }
      set({ uiScale: next });
      await bridge.ui.setZoom(next);
    },
    setSettingsOpen(open) {
      set({ settingsOpen: open });
    },
    openSettings(section) {
      set({ settingsOpen: true, settingsSection: section ?? 'model' });
    },
    setModelManagerOpen(open) {
      set({ modelManagerOpen: open });
    },
    async loadModelConfig() {
      try {
        const config = await bridge.model.state();
        set({ modelConfig: config });
      } catch (error) {
        set({ error: error instanceof Error ? error.message : String(error) });
      }
    },
    async saveModelConfig(patch) {
      const config = await bridge.model.save(patch);
      const wasReady = get().modelConfig?.realReady ?? false;
      set({ modelConfig: config });

      // 刚变可用时，界面还停在 Mock 演示线程上：这些 id 在运行时里不存在，
      // 直接发消息会报「线程不存在」。这里换成持久化线程列表并选中最新一条。
      if (config.realReady && !wasReady && window.codexDesktop) {
        try {
          const { threads } = await bridge.request<{ threads: Thread[] }>('thread/list');
          const first = threads[0];
          const turns: Record<string, Turn[]> = {};
          if (first) {
            const history = await bridge.request<{ turns: Turn[] }>('thread/read', {
              threadId: first.id,
            });
            turns[first.id] = history.turns ?? [];
          }
          set({ threads, turns, activeThreadId: first?.id ?? null, approval: null });
          void get().loadWorkspace();
        } catch (error) {
          set({ error: error instanceof Error ? error.message : String(error) });
        }
      }
      return config;
    },
    async testModel(payload) {
      return bridge.model.test(payload);
    },
    async saveProvider(payload) {
      const result = await bridge.model.saveProvider(payload);
      if (result.ok && result.config) set({ modelConfig: result.config });
      else if (result.error) set({ notice: result.error });
      return result;
    },
    async removeProvider(id) {
      const result = await bridge.model.removeProvider(id);
      if (result.ok && result.config) set({ modelConfig: result.config });
      else if (result.error) set({ notice: result.error });
      return result;
    },
    async selectProvider(id) {
      const result = await bridge.model.selectProvider(id);
      if (result.ok && result.config) set({ modelConfig: result.config });
      else if (result.error) set({ notice: result.error });
      return result;
    },
    async addSavedModel(entry) {
      const result = await bridge.model.addSaved(entry);
      if (result.ok && result.config) {
        set({ modelConfig: result.config, notice: `已收藏 ${entry.model}，可在输入栏直接切换` });
      } else if (result.error) {
        set({ notice: result.error });
      }
    },
    async selectSavedModel(payload) {
      const result = await bridge.model.selectSaved(payload);
      if (result.ok && result.config) {
        set({ modelConfig: result.config, notice: null });
      } else if (result.error) {
        set({ notice: result.error });
      }
    },
    async removeSavedModel(payload) {
      const result = await bridge.model.removeSaved(payload);
      if (result.ok && result.config) set({ modelConfig: result.config });
    },
    async listModelOptions(override) {
      return bridge.model.list(override);
    },
    async discoverModels(override) {
      try {
        const result = await bridge.model.discover(override);
        if (result.ok && result.config) {
          set({
            modelConfig: result.config,
            notice: `检测到 ${result.models?.length ?? 0} 个模型，新增 ${result.added ?? 0} 个`,
          });
        } else if (result.error) {
          set({ notice: result.error });
        }
        return { ok: result.ok, added: result.added, error: result.error };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        set({ notice: message });
        return { ok: false, error: message };
      }
    },
    async setModelVisibility(input) {
      try {
        const result = await bridge.model.setVisibility(input);
        if (result.ok && result.config) set({ modelConfig: result.config });
        else if (result.error) set({ notice: result.error });
      } catch (error) {
        set({ notice: error instanceof Error ? error.message : String(error) });
      }
    },
    quoteMessage(text, sourceTurnId, focus) {
      const clean = text.trim();
      if (!clean) return;
      set((state) => ({
        composerQuote: { text: clean, sourceTurnId },
        // 追问时顺带把焦点送回输入框，少一次点击
        composerFocusToken: focus ? state.composerFocusToken + 1 : state.composerFocusToken,
      }));
    },
    clearQuote() {
      set({ composerQuote: null });
    },
    setSelectionMode(on) {
      set({ selectionMode: on, selectedThreadIds: [] });
    },
    toggleSelected(threadId) {
      const current = get().selectedThreadIds;
      set({
        selectedThreadIds: current.includes(threadId)
          ? current.filter((id) => id !== threadId)
          : [...current, threadId],
      });
    },
    async renameThread(threadId, title) {
      const clean = title.replace(/\s+/g, ' ').trim().slice(0, 80);
      if (!clean) return;
      set((state) => ({
        threads: state.threads.map((item) => (item.id === threadId ? { ...item, title: clean } : item)),
      }));
      if (!window.codexDesktop?.threads) return;
      const result = await bridge.threads.rename(threadId, clean);
      if (result.ok && result.thread) {
        set((state) => ({
          threads: state.threads.map((item) => (item.id === threadId ? { ...item, ...result.thread } : item)),
        }));
      }
    },
    async deleteThreads(threadIds) {
      const ids = [...new Set(threadIds)];
      if (ids.length === 0) return;

      let remaining = get().threads.filter((thread) => !ids.includes(thread.id));
      if (window.codexDesktop?.threads) {
        const result = await bridge.threads.remove(ids);
        // 只有真的删掉了持久化线程才采用服务端返回的列表；Mock 线程保持本地过滤
        if (result.ok && result.threads) remaining = result.threads;
      }

      const turns = { ...get().turns };
      for (const id of ids) delete turns[id];
      const active = get().activeThreadId;
      // 删掉当前会话后，优先留在同一个项目里选下一条。
      // 原来直接取 remaining[0]，那是全量列表的第一条——侧栏现在按项目过滤，
      // 一跳就跳到别的项目去了（删 handbook 的最后一条，界面瞬间变成 agent-client 的列表）。
      const activeProject = get().activeProjectId;
      let nextActive = active;
      if (active && ids.includes(active)) {
        // 只在「同一个项目」里找下一条；历史线程（projectId 不在项目清单里）不算，
        // 否则删掉当前项目最后一条会顺手把高亮跳到别的项目去。
        const sameProject = remaining.filter((thread) => thread.projectId === activeProject);
        nextActive = sameProject[0]?.id ?? null;
      }

      set({
        threads: remaining,
        turns,
        activeThreadId: nextActive,
        composerQuote: null,
    composerFocusToken: 0,
    selectionMode: false,
        selectedThreadIds: [],
        approval: null,
      });
      if (nextActive && nextActive !== active) void get().selectThread(nextActive);
    },
    async moveThread(threadId, beforeId) {
      const threads = get().threads;
      const from = threads.findIndex((thread) => thread.id === threadId);
      if (from < 0) return;
      // 乐观排序：先在本地把数组挪好，UI 立刻跟手；主进程再持久化
      const next = [...threads];
      const [moved] = next.splice(from, 1);
      const to = beforeId ? next.findIndex((thread) => thread.id === beforeId) : -1;
      if (to < 0) next.push(moved);
      else next.splice(to, 0, moved);
      set({ threads: next });
      if (!window.codexDesktop?.threads?.move) return;
      const result = await bridge.threads.move(threadId, beforeId);
      if (!result.ok) {
        set({ threads });
        set({ notice: '排序没有保存成功（该对话可能不在本地持久化里）' });
      }
    },
    async togglePin(threadId) {
      const thread = get().threads.find((item) => item.id === threadId);
      if (!thread) return;
      const next = !thread.pinned;
      // 乐观更新，失败再回滚；Mock 环境没有 IPC 实现，仅本地生效
      set((state) => ({
        threads: state.threads.map((item) =>
          item.id === threadId ? { ...item, pinned: next } : item,
        ),
      }));
      if (!window.codexDesktop?.threads) return;
      const result = await bridge.threads.pin(threadId, next);
      if (!result.ok && result.reason !== 'unknown-thread') {
        set((state) => ({
          threads: state.threads.map((item) =>
            item.id === threadId ? { ...item, pinned: !next } : item,
          ),
        }));
      }
    },
    async respondApproval(verdict) {
      const request = get().approval;
      if (!request) return;
      set({ approval: null });
      await bridge.approval.respond(request.id, verdict);
    },
    async refreshReview() {
      try {
        const result = await bridge.review.list();
        set({
          reviewChanges: result.ok ? result.changes : [],
          reviewError: result.ok ? null : '无法读取变更记录',
        });
      } catch (error) {
        set({ reviewError: error instanceof Error ? error.message : String(error) });
      }
    },
    async decideHunk(changeId, hunkId, decision) {
      const result = await bridge.review.decide(changeId, { [hunkId]: decision });
      set({ reviewError: result.ok ? null : result.error ?? '决策失败' });
      await get().refreshReview();
      return result;
    },
    async rollbackReview(changeId) {
      const result = await bridge.review.rollback(changeId);
      set({ reviewError: result.ok ? null : result.error ?? '回滚失败' });
      await get().refreshReview();
      return result;
    },
    async acceptAllReview(changeId) {
      const result = await bridge.review.acceptAll(changeId);
      set({ reviewError: result.ok ? null : result.error ?? '接受失败' });
      await get().refreshReview();
      return result;
    },
    async loadMcp() {
      try {
        const result = await bridge.mcp.list();
        set({ mcpServers: result.servers ?? [] });
      } catch (error) {
        set({ error: error instanceof Error ? error.message : String(error) });
      }
    },
    async addMcpServer(input) {
      const result = await bridge.mcp.add(input);
      if (result.ok) await get().loadMcp();
      return { ok: result.ok, error: result.error };
    },
    async removeMcpServer(id) {
      const result = await bridge.mcp.remove(id);
      if (result.servers) set({ mcpServers: result.servers });
    },
    async toggleMcpServer(id, enabled) {
      const result = await bridge.mcp.toggle(id, enabled);
      if (result.servers) set({ mcpServers: result.servers });
    },
    async connectMcpServer(id) {
      set({ mcpBusyId: id });
      try {
        const result = await bridge.mcp.connect(id);
        if (result.servers) set({ mcpServers: result.servers });
        return { ok: result.ok, error: result.error };
      } finally {
        set({ mcpBusyId: null });
      }
    },
    async loadPlugins() {
      try {
        const result = await bridge.plugins.list();
        set({ plugins: result.plugins ?? [] });
      } catch (error) {
        set({ error: error instanceof Error ? error.message : String(error) });
      }
    },
    async togglePlugin(id, enabled) {
      set({ pluginBusyId: id });
      try {
        const result = await bridge.plugins.toggle(id, enabled);
        set({ plugins: result.plugins ?? [] });
        if (!result.ok && result.error) set({ notice: result.error });
      } catch (error) {
        set({ notice: error instanceof Error ? error.message : String(error) });
      } finally {
        set({ pluginBusyId: null });
      }
    },
    async connectPlugin(id) {
      set({ pluginBusyId: id });
      try {
        const result = await bridge.plugins.connect(id);
        if (result.plugins) set({ plugins: result.plugins });
        if (result.servers) set({ mcpServers: result.servers });
        if (!result.ok) {
          set({ notice: result.error ?? '插件连接失败' });
          return { ok: false, error: result.error };
        }
        set({ notice: `插件已接入：${result.tools ?? 0} 个工具可用` });
        return { ok: true, tools: result.tools };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        set({ notice: message });
        return { ok: false, error: message };
      } finally {
        set({ pluginBusyId: null });
      }
    },
    async loadBrowserSessions() {
      try {
        const result = await bridge.browser.list();
        set({
          browserSessions: result.sessions ?? [],
          browserActiveId: result.activeId ?? null,
        });
      } catch (error) {
        set({ error: error instanceof Error ? error.message : String(error) });
      }
    },
    async createBrowserSession(payload) {
      try {
        const result = await bridge.browser.create(payload);
        set({
          browserSessions: result.sessions ?? [],
          browserActiveId: result.activeId ?? null,
        });
        if (!result.ok && result.error) set({ notice: result.error });
      } catch (error) {
        set({ notice: error instanceof Error ? error.message : String(error) });
      }
    },
    async closeBrowserSession(id) {
      try {
        const result = await bridge.browser.close(id);
        set({
          browserSessions: result.sessions ?? [],
          browserActiveId: result.activeId ?? null,
        });
      } catch (error) {
        set({ notice: error instanceof Error ? error.message : String(error) });
      }
    },
    async activateBrowserSession(id) {
      if (!id || get().browserActiveId === id) return;
      set({ browserActiveId: id });
      try {
        const result = await bridge.browser.activate(id);
        if (result.sessions) {
          set({ browserSessions: result.sessions, browserActiveId: result.activeId ?? id });
        }
      } catch {
        /* 主进程不可用时保持本地选中态 */
      }
    },
    navigateBrowser(sessionId, url) {
      set((state) => ({
        browserNav: { sessionId, url, token: (state.browserNav?.token ?? 0) + 1 },
        browserActiveId: sessionId,
        tab: 'browser',
        panelOpen: true,
      }));
      void bridge.browser.sync({ id: sessionId, url });
    },
    async sendSide(text) {
      const prompt = text.trim();
      if (!prompt || get().sideStreaming) return;

      const history = get().sideMessages;
      const nextUser = { id: `side_u_${Date.now().toString(36)}`, role: 'user' as const, text: prompt };
      const assistantId = `side_a_${Date.now().toString(36)}`;
      const threadId = get().activeThreadId ?? null;
      // 主对话上下文：渲染层这份是即时快照（含正在流式的文本），主进程会再合并真实 thread 历史
      const context = get()
        .turns[threadId ?? '']
        ?.slice(-6)
        .flatMap((turn) => turn.items)
        .map((item) => {
          if (item.type === 'message') return `${item.role === 'user' ? '用户' : '助手'}：${item.text}`;
          if (item.type === 'command') return `命令：${item.command} → ${String(item.output ?? '').slice(0, 300)}`;
          if (item.type === 'file_change') return `文件改动：${item.path}`;
          return '';
        })
        .filter(Boolean)
        .join('\n')
        .slice(-6000);

      set((state) => ({
        sideMessages: [
          ...state.sideMessages,
          nextUser,
          { id: assistantId, role: 'assistant' as const, text: '' },
        ],
        sideStreaming: true,
        sideError: null,
      }));

      try {
        await bridge.request('sidechat/send', {
          id: assistantId,
          threadId,
          messages: [...history, nextUser].map((message) => ({
            role: message.role,
            content: message.text,
          })),
          context,
        });
      } catch (error) {
        set({
          sideStreaming: false,
          sideError: error instanceof Error ? error.message : String(error),
        });
      }
    },
    clearError() {
      set({ error: null });
    },
    clearSide() {
      set({ sideMessages: [], sideError: null, sideStreaming: false });
    },
    async selectProject(projectId, path) {
      // 点项目 = 切到那个项目的对话。语义只有两条：
      //   1. 该项目下有对话 → 切到最近的一条（工作区跟着那条对话走）；
      //   2. 没有对话 → **只切高亮，不新建**。项目还没有对话是事实，不该由「点一下项目」
      //      偷偷造一条空线程出来——否则每切一次项目列表就多一条「未命名线程」，
      //      删掉后再切回来又冒一条，看起来像删除没生效。
      //      （想开工就按「+」新建，新对话会落在当前选中的项目下。）
      set({ activeProjectId: projectId });
      const state = get();
      // 候选集必须和侧栏用同一条规则（含 projectId 不在项目清单里的历史线程），
      // 否则会出现「侧栏显示 6 条、点项目却提示还没有对话」的自相矛盾。
      const knownProjectIds = new Set(state.projects.map((project) => project.id));
      const candidates = state.threads
        .filter(
          (thread) => thread.projectId === projectId || !knownProjectIds.has(thread.projectId),
        )
        .sort((a, b) => (b.updatedAtMs ?? 0) - (a.updatedAtMs ?? 0));
      const target = candidates[0];

      if (target) {
        if (target.id !== state.activeThreadId) await get().selectThread(target.id);
        set({ notice: null });
        return;
      }

      // 项目下没有对话：清掉当前线程，避免界面继续显示上一个项目的对话。
      // path 只用来提示「这个项目目录在哪」，不在这里绑定——没有线程可绑。
      // 用一条 notice 明确告诉用户「点了确实有反应，只是这里还空着」，不然又会像没反应。
      const projectName = state.projects.find((item) => item.id === projectId)?.name ?? projectId;
      set({
        activeThreadId: null,
        workspacePath: path || null,
        workspaceTree: [],
        workspaceError: null,
        notice: `「${projectName}」下还没有对话，点左上角「＋」新建一条`,
      });
    },
    async pickWorkspace() {
      const result = await bridge.workspace.pick(get().activeThreadId ?? undefined);
      if (result.canceled || !result.path) return;
      set({ workspacePath: result.path });
      await get().loadWorkspace();
    },
    async loadWorkspace() {
      const threadId = get().activeThreadId;
      if (!threadId) return;
      try {
        const info = await bridge.workspace.thread(threadId);
        set({ workspacePath: info.workspace });
        const tree = await bridge.workspace.tree(threadId);
        set({
          workspaceTree: tree.tree ?? [],
          workspaceError: tree.ok ? null : tree.reason ?? 'no-workspace',
        });
      } catch (error) {
        set({ workspaceError: error instanceof Error ? error.message : String(error) });
      }
    },
    async clearModelKey(providerId) {
      const result = await bridge.model.clearKey(providerId);
      if (result.ok && result.config) {
        set({ modelConfig: result.config });
        return result.config;
      }
      throw new Error(result.error ?? '清除密钥失败');
    },
    setActivityExpanded(turnId, open) {
      set((state) => ({ activityExpanded: { ...state.activityExpanded, [turnId]: open } }));
    },
    async windowAction(action) {
      if (action === 'minimize') await bridge.window.minimize();
      else if (action === 'maximize') await bridge.window.toggleMaximize();
      else await bridge.window.close();
    },
  };
});
