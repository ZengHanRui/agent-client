export type ThreadMode = 'local' | 'worktree' | 'cloud';
export type WorkbenchTab = 'files' | 'side-chat' | 'review' | 'terminal' | 'browser';

/** Agent 虚拟鼠标的一次动作，用于浏览器页签显示「Agent 正在做什么」。 */
export interface BrowserCursor {
  x: number;
  y: number;
  action: 'move' | 'click' | 'type' | 'scroll' | 'drag';
  label: string;
  at: number;
}

/**
 * 一个浏览器窗口（多开会话）。
 * 每个窗口有自己的 partition（独立 Cookie / localStorage / 缓存）与一份稳定指纹，
 * 所以「多开」是真的多身份，不是同一身份开多个标签。
 */
export interface BrowserSession {
  id: string;
  label: string;
  partition: string;
  url: string;
  title: string;
  presetId: string;
  fingerprint: string;
  alive: boolean;
  createdAt: number;
}

export interface BrowserSessionState {
  ok: boolean;
  activeId: string | null;
  sessions: BrowserSession[];
  error?: string;
}

/** 审阅页：一个可独立接受/拒绝的 hunk 及一行 diff。 */
export interface ReviewHunkLine {
  type: 'context' | 'add' | 'del';
  text: string;
}

export interface ReviewHunk {
  id: string;
  header: string;
  lines: ReviewHunkLine[];
  decision: 'accept' | 'reject';
}

export interface ReviewChange {
  id: string;
  path: string;
  threadId: string;
  tool: string;
  createdAt: string;
  additions: number;
  deletions: number;
  diff: string;
  truncated: boolean;
  state: 'pending' | 'partial' | 'accepted' | 'rolledback' | 'superseded' | 'readonly';
  readonly: boolean;
  hunks: ReviewHunk[];
}

export interface ReviewResult {
  ok: boolean;
  change?: ReviewChange;
  error?: string;
}
export type ConnectionState = 'connecting' | 'ready' | 'error';
export type TurnStatus = 'running' | 'complete' | 'interrupted' | 'failed';

export interface Project {
  id: string;
  name: string;
  path: string;
  mode: ThreadMode;
  branch: string;
}

export interface Thread {
  id: string;
  projectId: string;
  title: string;
  preview: string;
  mode: ThreadMode;
  branch: string;
  updatedAt: string;
  group: string;
  status: 'idle' | 'running';
  pinned?: boolean;
  updatedAtMs?: number;
  createdAtMs?: number;
  autoStart?: boolean;
  demoPrompt?: string;
}

export interface Usage {
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
}

interface ItemBase {
  id: string;
  status: 'in_progress' | 'complete' | 'interrupted';
  startedAt?: string;
  completedAt?: string;
}

export interface ReasoningItem extends ItemBase {
  type: 'reasoning';
  text: string;
}

export interface CommandItem extends ItemBase {
  type: 'command';
  command: string;
  cwd: string;
  output: string;
  exitCode?: number;
  durationMs?: number;
}

export interface FileChangeItem extends ItemBase {
  type: 'file_change';
  path: string;
  additions: number;
  deletions: number;
  /** unified diff 原文；为空表示没有内容变化 */
  diff?: string;
}

export interface MessageItem extends ItemBase {
  type: 'message';
  role: 'user' | 'assistant';
  text: string;
}

export type AgentItem = ReasoningItem | CommandItem | FileChangeItem | MessageItem;

export interface Turn {
  error?: string;
  id: string;
  prompt: string;
  status: TurnStatus;
  startedAt: string;
  completedAt?: string;
  items: AgentItem[];
  usage?: Usage;
}

export interface AppServerEvent {
  jsonrpc: '2.0';
  method: string;
  params: Record<string, unknown>;
}

export interface WindowSnapshot {
  alwaysOnTop: boolean;
  floating: boolean;
  maximized: boolean;
  platform: string;
}

export type ModelKind = 'openai-compatible' | 'anthropic' | 'ollama';
export type ReasoningEffort = 'auto' | 'off' | 'low' | 'medium' | 'high';
/** 权限档位：plan=只读、build=每步确认、auto=放行（沙箱照旧） */
export type PermissionMode = 'plan' | 'build' | 'auto';

/** 管理弹窗里的模型目录项：已发现的模型 + 是否显示在选择器里。 */
export interface ModelCatalogEntry {
  /** 所属提供商 id（`kind|baseUrl`）；模型的身份由它 + model 共同决定 */
  providerId: string;
  /** 分组名：提供商显示名 */
  provider: string;
  kind: ModelKind;
  baseUrl: string;
  model: string;
  visible: boolean;
  key: string;
  active: boolean;
}

/**
 * 一个模型接入提供商：协议 + 端点 + 独立密钥。
 * 每个提供商自带密钥，所以同一个端点挂多个账号互不覆盖。
 */
export interface ModelProviderView {
  id: string;
  name: string;
  kind: ModelKind;
  baseUrl: string;
  /** 是否已配置密钥 */
  hasKey: boolean;
  /** 密钥末四位，用于界面确认；绝不下发完整密钥 */
  keyTail: string | null;
  /** 系统不支持加密时的弱存储标记 */
  weak: boolean;
  /** 该提供商下已收录的模型数 */
  modelCount: number;
  /** 是否是当前生效的提供商 */
  active: boolean;
}

/** 输入栏粘贴或选择的图片，base64 不含 data URL 前缀。 */
export interface ImageAttachment {
  mime: string;
  data: string;
  name: string;
}

export interface ModelConfigView {
  /** 已接入的提供商列表，每个自带独立密钥 */
  providers: ModelProviderView[];
  /** 当前生效的提供商 id */
  activeProviderId: string;
  /** 当前生效的模型名 */
  activeModel: string;
  /** 已收录的模型全集，按提供商分组显示 */
  modelCatalog: ModelCatalogEntry[];
  /** 当前模型的唯一键：`providerId|model` */
  activeModelKey: string;
  hasKey: boolean;
  keyTail: string | null;
  weak: boolean;
  encryptionAvailable: boolean;
  realReady: boolean;
  reasoningEffort: ReasoningEffort;
  permissionMode: PermissionMode;
  contextWindow: number;
  defaults: { baseUrl: string; model: string };
}

export interface ModelListResult {
  ok: boolean;
  models?: string[];
  kind?: ModelKind;
  error?: string;
}

export interface ModelTestResult {
  ok: boolean;
  /** 成功时的提示文案 */
  message?: string;
  /** 失败原因（IPC 错误原文） */
  error?: string;
  encryptionAvailable?: boolean;
}

export interface ApprovalRequest {
  id: string;
  command: string;
  timeoutMs: number;
  /** 触发审批的工具名，例如 write_file / run_command */
  tool?: string;
  /** 目标文件（写/改文件时有） */
  path?: string;
  /** 一句话说明这次要做什么，审批卡直接展示 */
  summary?: string;
  /** 会产生的增删行数，用于提示影响面 */
  additions?: number;
  deletions?: number;
  /** 档位来源：build=每步确认档；plan 不会发起审批 */
  permissionMode?: PermissionMode;
}

export interface WorkspaceNode {
  path: string;
  name: string;
  dir: boolean;
  depth: number;
}

/** 内置终端执行一条命令后的结果（主进程 terminal:run 返回）。 */
export interface TerminalResult {
  ok: boolean;
  /** 正常执行的退出码；timedOut 时为 124 */
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  elapsedMs: number;
  /** 执行后 shell 的当前目录（绝对路径），无工作区时为 null */
  cwd: string | null;
  /** ok=false 时的原因（例如「该会话还没有绑定工作区」「shell 启动失败」） */
  error?: string;
}

/** 终端页签里一条交互执行的命令记录。 */
export interface TerminalEntry {
  id: string;
  command: string;
  result: TerminalResult;
}

export interface WorkspaceTreeResult {
  ok: boolean;
  reason?: string;
  workspace?: string;
  tree: WorkspaceNode[];
}

export interface McpToolInfo {
  name: string;
  description: string;
}

export interface McpRuntime {
  status: 'idle' | 'starting' | 'ready' | 'error';
  error: string | null;
  tools: McpToolInfo[];
}

export interface McpServer {
  id: string;
  name: string;
  command: string;
  args: string[];
  env: Record<string, string>;
  enabled: boolean;
  runtime?: McpRuntime;
}

/**
 * DSH（DeepSeek Harness）插件声明。只读声明，不执行第三方代码：
 * 声明了 `mcp` 入口的插件可以接成 MCP 服务器，工具才会真正可用。
 */
export interface DshPlugin {
  id: string;
  name: string;
  version: string;
  apiVersion: string;
  description: string;
  toolNames: string[];
  toolCount: number;
  /** 命中的清单文件名：plugin.json / dsh-plugin.json / manifest.json / package.json */
  manifest: string;
  dir: string;
  mcp: { command: string; args: string[] } | null;
  engines: string[];
  enabled: boolean;
}

export interface DesktopApi {
  isElectron: true;
  platform: string;
  versions: { electron: string; chrome: string; node: string };
  request<T = unknown>(method: string, params?: unknown): Promise<T>;
  onEvent(callback: (frame: AppServerEvent) => void): () => void;
  approval: {
    respond(id: string, verdict: 'allow' | 'deny'): Promise<{ ok: boolean }>;
  };
  shell: {
    openExternal(url: string): Promise<{ ok: boolean }>;
  };
  /** 内置 shell 终端：按会话维护一个持久 shell 进程 */
  terminal: {
    run(threadId: string, command: string): Promise<TerminalResult>;
    reset(threadId: string): Promise<{ ok: boolean }>;
  };
  mcp: {
    list(): Promise<{ servers: McpServer[] }>;
    add(input: {
      name?: string;
      command: string;
      args?: string[] | string;
      env?: Record<string, string>;
    }): Promise<{ ok: boolean; server?: McpServer; error?: string }>;
    remove(id: string): Promise<{ ok: boolean; servers?: McpServer[] }>;
    toggle(id: string, enabled: boolean): Promise<{ ok: boolean; servers?: McpServer[]; error?: string }>;
    connect(id: string): Promise<{
      ok: boolean;
      snapshot?: { tools: McpToolInfo[]; status: string };
      servers?: McpServer[];
      error?: string;
    }>;
    probe(input: { name?: string; command: string; args?: string[] }): Promise<{
      ok: boolean;
      tools?: McpToolInfo[];
      error?: string;
    }>;
  };
  threads: {
    pin(threadId: string, pinned: boolean): Promise<{ ok: boolean; thread?: Thread; reason?: string }>;
    rename(threadId: string, title: string): Promise<{ ok: boolean; thread?: Thread; reason?: string }>;
    remove(
      threadIds: string[],
    ): Promise<{ ok: boolean; removed?: number; threads?: Thread[]; reason?: string }>;
    /** 手动排序：把 threadId 移到 beforeId 之前；beforeId 为 null 表示移到末尾 */
    move(
      threadId: string,
      beforeId: string | null,
    ): Promise<{ ok: boolean; threads?: Thread[]; reason?: string }>;
  };
  plugins: {
    list(): Promise<{ ok: boolean; plugins: DshPlugin[]; error?: string }>;
    toggle(id: string, enabled: boolean): Promise<{ ok: boolean; plugins: DshPlugin[]; error?: string }>;
    connect(id: string): Promise<{
      ok: boolean;
      tools?: number;
      serverId?: string;
      error?: string;
      servers?: McpServer[];
      plugins?: DshPlugin[];
    }>;
  };
  /** 浏览器多开：每个窗口独立 Cookie 与指纹 */
  browser: {
    list(): Promise<BrowserSessionState>;
    create(payload?: { url?: string; label?: string; preset?: string }): Promise<BrowserSessionState>;
    close(id: string): Promise<BrowserSessionState>;
    activate(id: string): Promise<BrowserSessionState>;
    ensure(): Promise<BrowserSessionState>;
    sync(payload: { id: string; url?: string; title?: string }): Promise<{ ok: boolean }>;
  };
  workspace: {
    pick(threadId?: string): Promise<{ canceled: boolean; path?: string; bound?: boolean }>;
    set(threadId: string, path: string): Promise<{ ok: boolean; path?: string; reason?: string }>;
    thread(threadId: string): Promise<{ workspace: string | null }>;
    tree(threadId: string): Promise<WorkspaceTreeResult>;
    files(threadId: string): Promise<{
      ok: boolean;
      reason?: string;
      workspace?: string;
      files: Array<{ path: string; name: string }>;
    }>;
    read(threadId: string, path: string): Promise<{
      ok: boolean;
      path?: string;
      text?: string;
      truncated?: boolean;
      error?: string;
    }>;
  };
  review: {
    list(): Promise<{ ok: boolean; changes: ReviewChange[] }>;
    decide(id: string, decisions: Record<string, 'accept' | 'reject'>): Promise<ReviewResult>;
    rollback(id: string): Promise<ReviewResult>;
    acceptAll(id: string): Promise<ReviewResult>;
  };
  model: {
    state(): Promise<ModelConfigView>;
    /** 保存全局设置：思考强度 / 权限档位 / 上下文窗口 */
    save(patch: {
      reasoningEffort?: ReasoningEffort;
      permissionMode?: PermissionMode;
      contextWindow?: number;
    }): Promise<ModelConfigView>;
    /** 连通性测试：传 providerId 测指定提供商，不传测当前生效的 */
    test(payload?: { providerId?: string; model?: string }): Promise<ModelTestResult>;
    list(override?: {
      providerId?: string;
      kind?: ModelKind;
      baseUrl?: string;
      apiKey?: string;
    }): Promise<ModelListResult>;
    addSaved(entry: { providerId: string; model: string }): Promise<{
      ok: boolean;
      config?: ModelConfigView;
      error?: string;
    }>;
    /** 切换模型：连带切换提供商，落位到该提供商的密钥 */
    selectSaved(payload: { providerId: string; model: string }): Promise<{
      ok: boolean;
      config?: ModelConfigView;
      error?: string;
    }>;
    removeSaved(payload: { providerId: string; model: string }): Promise<{
      ok: boolean;
      config?: ModelConfigView;
      error?: string;
    }>;
    discover(override?: {
      providerId?: string;
      kind?: ModelKind;
      baseUrl?: string;
      apiKey?: string;
    }): Promise<{
      ok: boolean;
      models?: string[];
      added?: number;
      total?: number;
      config?: ModelConfigView;
      error?: string;
    }>;
    setVisibility(input: { providerId?: string; model?: string; visible: boolean }): Promise<{
      ok: boolean;
      config?: ModelConfigView;
      error?: string;
    }>;
    /** 清除密钥：传 providerId 清指定提供商，不传清当前生效的 */
    clearKey(providerId?: string): Promise<{ ok: boolean; config?: ModelConfigView; error?: string }>;
    /** 新增或更新提供商：每个提供商自带独立密钥 */
    saveProvider(payload: {
      id?: string;
      name?: string;
      kind?: ModelKind;
      baseUrl?: string;
      apiKey?: string;
    }): Promise<{ ok: boolean; config?: ModelConfigView; providerId?: string; error?: string }>;
    removeProvider(id: string): Promise<{ ok: boolean; config?: ModelConfigView; error?: string }>;
    selectProvider(id: string): Promise<{ ok: boolean; config?: ModelConfigView; error?: string }>;
  };
  window: {
    state(): Promise<WindowSnapshot>;
    setAlwaysOnTop(value: boolean): Promise<WindowSnapshot>;
    setFloating(value: boolean): Promise<WindowSnapshot>;
    minimize(): Promise<void>;
    toggleMaximize(): Promise<boolean>;
    close(): Promise<void>;
  };
}

declare global {
  interface Window {
    codexDesktop?: DesktopApi;
  }
}
