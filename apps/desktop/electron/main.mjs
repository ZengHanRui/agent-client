import { BrowserWindow, app, dialog, ipcMain, shell, webContents } from 'electron';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { applyTopmost } from './topmost.mjs';
import {
  KINDS,
  addProviderModels,
  encryptionAvailable,
  isRealReady,
  loadConfig,
  providerKey,
  publicConfig,
  removeProvider,
  removeProviderModel,
  requestConfig,
  saveGlobalSettings,
  saveProvider,
  selectModel,
  selectProvider,
  setModelVisibility,
} from './model-config.mjs';
import { listModels, streamChat, testConnection } from './model-provider.mjs';
import {
  createThread as createAgentThread,
  getThread as getAgentThread,
  initState as initAgentState,
  listThreads as listAgentThreads,
  moveThread as moveAgentThread,
  readTurns as readAgentTurns,
  runTurn as runAgentTurn,
  deleteThreads as deleteAgentThreads,
  renameThread as renameAgentThread,
  setThreadPinned as setAgentPinned,
  setThreadWorkspace as setAgentWorkspace,
  threadView,
} from './agent/runtime.mjs';
import { safePath, setChangeRecorder, setScanBinary, workspaceTree } from './agent/tools.mjs';
import { runBrowserTool, setBrowserEmitter } from './agent/browser.mjs';
import {
  activateSession as activateBrowserSession,
  bindGuest as bindBrowserGuest,
  broadcast as broadcastBrowserSessions,
  closeSession as closeBrowserSession,
  createSession as createBrowserSession,
  initSessions as initBrowserSessions,
  listSessions as listBrowserSessions,
  noteAttachPartition as noteBrowserAttachPartition,
  setSessionEmitter as setBrowserSessionEmitter,
  updateSession as updateBrowserSession,
  view as browserSessionsView,
} from './agent/browser-sessions.mjs';
import { applyFingerprint } from './agent/fingerprint.mjs';
import {
  acceptAll,
  decideHunks,
  initChangeLog,
  listChanges,
  recordChange,
  rollbackChange,
} from './agent/change-log.mjs';
import {
  addServer as addMcpServer,
  callMcpTool,
  closeAll as closeAllMcp,
  connect as connectMcp,
  initMcp,
  listServers as listMcpServers,
  probe as probeMcp,
  removeServer as removeMcpServer,
  setEnabled as setMcpEnabled,
} from './mcp/manager.mjs';
import {
  connectPlugin,
  initPlugins,
  listPlugins,
  setPluginEnabled,
} from './plugins.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..');
// 原生扫描器：打包态在 resources/bin，开发态在 native/bin；不存在就自动走 JS 实现
setScanBinary(
  app.isPackaged
    ? join(process.resourcesPath, 'bin', 'agentscan.exe')
    : join(ROOT, 'native', 'bin', 'agentscan.exe'),
);
const DEV_URL = process.env.DESKTOP_DEV_URL ?? '';
const SMOKE = process.argv.includes('--smoke');

/**
 * 无 GPU 会话（远程桌面 / 服务会话 / 显卡驱动缺失）下 Chromium 的 GPU 进程会以
 * exit_code=5 反复退出，最终 FATAL "GPU process isn't usable. Goodbye."，主进程随之退出。
 * 开发态由 scripts/launch.mjs 在 spawn 时补开关，但打包后的 exe 没有父进程传参，
 * 兜底必须落在主进程里：显式开关或 SMOKE 时切软件渲染 + 进程内 GPU。
 * 交互式桌面会话保持默认硬件加速，不受影响。
 */
const SOFTWARE_GPU =
  SMOKE ||
  process.argv.includes('--software-gpu') ||
  process.env.DESKTOP_SOFTWARE_GPU === '1';

if (SOFTWARE_GPU) {
  app.disableHardwareAcceleration();
  app.commandLine.appendSwitch('disable-gpu');
  app.commandLine.appendSwitch('in-process-gpu');
  app.commandLine.appendSwitch('disable-gpu-sandbox');
  app.commandLine.appendSwitch('no-sandbox');
}

/**
 * 纯黑白主题的硬前提：关掉 ClearType 次像素抗锯齿。
 * 否则每个字的边缘都会带青色/黄色描边（实测全图 2~3% 像素有色度、最大通道差 200+），
 * 界面看上去是灰的，放大或截图则满屏彩边。灰度 AA 下才真正满足「只有黑白」。
 */
app.commandLine.appendSwitch('disable-lcd-text');

// 冒烟使用独立 profile：模型配置与 localStorage 都不碰用户真实数据
if (SMOKE) {
  app.setPath('userData', join(tmpdir(), 'agent-client-smoke-profile'));
}
// 探针/多实例：允许把 userData 指到临时目录，避免驱动脚本改动用户真实会话与密钥
if (process.env.DESKTOP_USER_DATA) {
  app.setPath('userData', resolve(process.env.DESKTOP_USER_DATA));
}

/** @type {BrowserWindow | null} */
let win = null;
let server = null;
let reqId = 0;
const pending = new Map();
const windowState = { alwaysOnTop: false, floating: false, pinnedBeforeFloat: false, bounds: null };

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

let quitting = false;
const mainErrors = [];

/**
 * 往渲染进程发消息。`win?.` 只能挡 null，挡不住「对象存在但已销毁」——
 * 关窗瞬间 mock 仍在吐事件时，访问已销毁窗口的 webContents 会抛
 * TypeError: Object has been destroyed，弹成主进程崩溃框。
 */
function sendToRenderer(channel, payload) {
  if (SMOKE && channel === 'app-server:event' && payload?.method) {
    smokeFrames.push({ method: payload.method, payload: payload.params });
  }
  if (quitting) return;
  if (!win || win.isDestroyed()) return;
  const contents = win.webContents;
  if (!contents || contents.isDestroyed()) return;
  contents.send(channel, payload);
}

// 浏览器虚拟鼠标复用同一条事件通道广播光标位置与自动切页签，无需新增 IPC。
setBrowserEmitter(sendToRenderer);
setBrowserSessionEmitter(sendToRenderer);

/**
 * 主进程未捕获异常兜底：写日志 + 通知界面，不让 Electron 弹阻塞式错误框。
 * 桌面壳的窗口被关掉后仍可能有异步回调在跑，这类竞态不该打断用户。
 */
process.on('uncaughtException', (error) => {
  const text = error?.stack ?? String(error);
  mainErrors.push(text);
  process.stderr.write(`[desktop] uncaughtException: ${text}\n`);
  try {
    appendFileSync(join(app.getPath('userData'), 'main-error.log'), `${new Date().toISOString()} ${text}\n`);
  } catch {
    /* 日志写不进去也不能再抛 */
  }
  sendToRenderer('app-server:event', { method: 'app-server/error', params: { message: text } });
});

/**
 * 需要「真实文件系统路径」时用这个根：打包后应用在 app.asar（一个文件）里，
 * 把 asar 内部路径当 cwd / 当 spawn 的脚本路径会得到 ENOENT。
 * packager 已把 mock/ 与 shared/ 解包到 app.asar.unpacked，这里指向它。
 */
function realRoot() {
  if (!app.isPackaged) return ROOT;
  return process.resourcesPath;
}

function startAppServer() {
  const root = realRoot();
  const script = join(root, 'mock', 'app-server.mjs');
  const child = spawn(process.execPath, [script], {
    cwd: root,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', MOCK_SPEED: process.env.MOCK_SPEED ?? '1' },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  // spawn 失败（路径不存在 / 权限）是异步 error 事件，不接会变成「主进程未捕获异常」弹窗
  child.on('error', (error) => {
    process.stderr.write(`[desktop] app-server spawn failed: ${String(error)}\n`);
    for (const { reject } of pending.values()) reject(new Error(`app-server 启动失败：${error.message}`));
    pending.clear();
    sendToRenderer('app-server:event', {
      method: 'app-server/error',
      params: { message: `Mock app-server 启动失败：${error.message}` },
    });
  });
  createInterface({ input: child.stdout }).on('line', (line) => {
    const text = line.trim();
    if (!text) return;
    let frame;
    try {
      frame = JSON.parse(text);
    } catch {
      return;
    }
    if (frame.id !== undefined && pending.has(frame.id)) {
      const { resolve: done, reject } = pending.get(frame.id);
      pending.delete(frame.id);
      if (frame.error) reject(new Error(frame.error.message));
      else done(frame.result);
      return;
    }
    if (frame.method) sendToRenderer('app-server:event', frame);
  });
  child.stderr.on('data', (chunk) => process.stderr.write(String(chunk)));
  child.on('exit', (code) => {
    process.stderr.write(`[desktop] app-server exited (${code})\n`);
    for (const { reject } of pending.values()) reject(new Error('app-server exited'));
    pending.clear();
  });
  return child;
}

function request(method, params) {
  if (!server?.stdin.writable) return Promise.reject(new Error('app-server not ready'));
  reqId += 1;
  const id = reqId;
  return new Promise((resolvePromise, rejectPromise) => {
    pending.set(id, { resolve: resolvePromise, reject: rejectPromise });
    server.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
}

function snapshotState() {
  return {
    alwaysOnTop: win && !win.isDestroyed() ? win.isAlwaysOnTop() : false,
    floating: windowState.floating,
    maximized: win && !win.isDestroyed() ? win.isMaximized() : false,
    visible: win && !win.isDestroyed() ? win.isVisible() : false,
    platform: process.platform,
  };
}

/** 置顶开关：抽成函数，IPC 与冒烟探针共用同一份逻辑。 */
function applyAlwaysOnTop(value) {
  if (!win || win.isDestroyed()) return snapshotState();
  windowState.alwaysOnTop = Boolean(value);
  applyTopmost(win, windowState.alwaysOnTop);
  return snapshotState();
}

/** 浮动小窗开关：进浮动窗时记住原 bounds 与置顶状态，退出时原样还回去。 */
function applyFloating(value) {
  if (!win || win.isDestroyed()) return snapshotState();
  const next = Boolean(value);
  if (next && !windowState.floating) {
    windowState.bounds = win.getBounds();
    windowState.pinnedBeforeFloat = win.isAlwaysOnTop();
    windowState.floating = true;
    win.setMinimumSize(380, 480);
    win.setBounds({ width: 460, height: 660 }, true);
    applyTopmost(win, true);
  } else if (!next && windowState.floating) {
    windowState.floating = false;
    win.setMinimumSize(1120, 720);
    if (windowState.bounds) win.setBounds(windowState.bounds, true);
    applyTopmost(win, windowState.pinnedBeforeFloat);
  }
  return snapshotState();
}

/**
 * 统计截图的色度。纯黑白主题的验收标准：所有像素满足 R≈G≈B。
 * 返回 maxChroma（全图最大通道差）与 chromaticPixels（通道差 > 8 的像素数）。
 * 若界面混入任何彩色（强调色、红绿 diff、彩色语法高亮），这里会立刻变大。
 */
function measureChroma(image) {
  const { width, height } = image.getSize();
  const bitmap = image.toBitmap();
  let maxChroma = 0;
  let chromatic = 0;
  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;
  const buckets = new Map();

  for (let i = 0; i < bitmap.length; i += 4) {
    const blue = bitmap[i];
    const green = bitmap[i + 1];
    const red = bitmap[i + 2];
    const delta = Math.max(red, green, blue) - Math.min(red, green, blue);
    if (delta > maxChroma) maxChroma = delta;
    if (delta <= 8) continue;
    chromatic += 1;
    const pixel = i / 4;
    const x = pixel % width;
    const y = Math.floor(pixel / width);
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
    // 量化到 16 级，统计最典型的彩色取值，便于反查是哪个元素
    const key = `${red >> 4},${green >> 4},${blue >> 4}`;
    buckets.set(key, (buckets.get(key) ?? 0) + 1);
  }

  const samples = [...buckets.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([key, count]) => {
      const [r, g, b] = key.split(',').map((value) => Number(value) * 16 + 8);
      return { rgb: `#${[r, g, b].map((v) => v.toString(16).padStart(2, '0')).join('')}`, count };
    });

  return {
    maxChroma,
    chromaticPixels: chromatic,
    chromaticRatio: Number(((chromatic / (width * height)) * 100).toFixed(3)),
    region: chromatic > 0 ? { x: [minX, maxX], y: [minY, maxY] } : null,
    samples,
  };
}

/** 切主题：写 localStorage → reload → 等首屏画完。用于同一次冒烟里跑两个主题。 */
async function switchTheme(theme) {
  await win.webContents.executeJavaScript(
    `localStorage.setItem('codex-theme', ${JSON.stringify(theme)}); true`,
  );
  const loaded = new Promise((done) => win.webContents.once('did-finish-load', done));
  win.webContents.reload();
  await loaded;
  await sleep(1100);
}

/**
 * capturePage 在软件渲染 / 无 GPU 会话下偶发抛 UnknownVizError（合成器还没准备好）。
 * 重试几次即可稳定；连续失败才向上抛，不吞错。
 */
async function captureWithRetry(attempt = 0) {
  try {
    // stayHidden/stayAwake：强制隐藏窗口也继续产出合成帧，
    // 否则弹窗这类「DOM 已更新」的局部重绘拿不到新像素，只能截到旧画面。
    return await win.capturePage(undefined, { stayHidden: true, stayAwake: true });
  } catch (error) {
    if (attempt >= 2) throw error;
    await sleep(320);
    return captureWithRetry(attempt + 1);
  }
}

async function waitForUrl(url, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url);
      if (response.ok) return true;
    } catch {
      /* 还没起来 */
    }
    await sleep(250);
  }
  return false;
}

/**
 * 模型接入自验（仅开发态冒烟）：起本地 mock 上游 → 存一份配置 → 测试连接 →
 * 真跑一轮流式 → 统计增量。全程用独立 profile，不碰用户真实密钥。
 */
/** 确保本地 mock 上游在跑（冒烟内多处探针共用，避免各自 spawn）。 */
async function ensureMockUpstream() {
  if (app.isPackaged) return null;
  const repoRoot = resolve(ROOT, '..', '..');
  const alive = await waitForUrl('http://127.0.0.1:3999/__meta', 500);
  if (alive) return null;
  const child = spawn(process.execPath, [join(repoRoot, 'scripts', 'mock-upstream.mjs')], {
    cwd: repoRoot,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    stdio: 'ignore',
  });
  const ready = await waitForUrl('http://127.0.0.1:3999/__meta', 20000);
  if (!ready) {
    child.kill();
    return null;
  }
  return child;
}

async function runModelProbe(hooks = {}) {
  const result = { mockUpstream: false, saved: false, test: '', turn: null, frames: 0 };
  if (app.isPackaged) return { skipped: 'packaged' };

  const repoRoot = resolve(ROOT, '..', '..');
  const script = join(repoRoot, 'scripts', 'mock-upstream.mjs');
  let child = null;
  const already = await waitForUrl('http://127.0.0.1:3999/__meta', 600);
  if (!already) {
    child = spawn(process.execPath, [script], {
      cwd: repoRoot,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      stdio: 'ignore',
    });
  }
  result.mockUpstream = await waitForUrl('http://127.0.0.1:3999/__meta', 20000);
  if (!result.mockUpstream) {
    child?.kill();
    return result;
  }

  try {
    const mockProvider = saveProvider({
      name: '冒烟 Mock',
      kind: 'openai-compatible',
      baseUrl: 'http://127.0.0.1:3999/v1',
      apiKey: 'sk-local-test',
    });
    selectModel({ providerId: mockProvider.providerId, model: 'mock-model' });
    const view = publicConfig();
    result.saved = view.hasKey && view.keyTail === 'test' && isRealReady();
    result.encryption = view.encryptionAvailable;
    result.test = await testConnection({
      kind: 'openai-compatible',
      baseUrl: 'http://127.0.0.1:3999/v1',
      model: 'mock-model',
      apiKey: providerKey(mockProvider.providerId),
    });

    smokeFrames.length = 0;
    const probeThread = createAgentThread({ title: '模型自检线程' });
    const started = await startRealTurn({ threadId: probeThread.id, prompt: '请回复：连接成功' });
    const deadline = Date.now() + 30000;
    while (Date.now() < deadline && !smokeFrames.some((f) => f.method === 'turn/completed')) {
      await sleep(120);
    }
    const deltas = smokeFrames.filter((f) => f.method === 'item/delta');
    // runtime 的 item id 形如 <turn>_m1 / <turn>_r1；只统计 assistant 正文
    const collect = (predicate) =>
      deltas
        .filter((f) => predicate(String(f.payload?.itemId ?? '')))
        .map((f) => f.payload?.delta?.text ?? '')
        .join('');
    const text = collect((id) => /_m\d+$/.test(id));
    const reasoning = collect((id) => /_r\d+$/.test(id));
    const completed = smokeFrames.find((f) => f.method === 'turn/completed');
    result.turn = {
      turnId: started.turn.id,
      status: completed?.payload?.turn?.status ?? 'timeout',
      textLength: text.length,
      reasoningLength: reasoning.length,
      sample: text.slice(0, 40),
    };
    result.frames = smokeFrames.length;

    // UI 全链路：输入框发一条 → 走 IPC → 真实 provider → 增量回到界面
    if (hooks.uiSend) result.uiSend = await hooks.uiSend();
    if (hooks.failureProbe) result.failure = await hooks.failureProbe();
    if (hooks.reviewProbe) result.review = await hooks.reviewProbe();
    if (hooks.agentProbe) result.agent = await hooks.agentProbe();
    if (hooks.tabsProbe) result.tabs = await hooks.tabsProbe();
    if (hooks.quoteProbe) result.quote = await hooks.quoteProbe();
  } catch (error) {
    result.error = errorText(error);
  } finally {
    // 冒烟用独立 profile，但同一次运行里可能已经建了多个提供商：
    // 逐个清掉密钥，让后续探针从干净状态开始
    for (const provider of loadConfig().providers) {
      try {
        saveProvider({ id: provider.id, apiKey: '' });
      } catch {
        /* 忽略 */
      }
    }
    child?.kill();
  }
  return result;
}

const realTurns = new Map();
const pendingApprovals = new Map();
let lastActiveThreadId = null;
let approvalSeq = 0;

/**
 * 命令审批：把请求发给渲染层，等用户点「允许 / 拒绝」。
 * 超时（默认 60s）或窗口销毁一律按拒绝处理——绝不默认放行。
 */
function requestApproval({ command, tool, path, summary, additions, deletions, permissionMode }) {
  const id = `appr_${(approvalSeq += 1)}`;
  return new Promise((resolvePromise) => {
    const settle = (verdict) => {
      if (!pendingApprovals.has(id)) return;
      pendingApprovals.delete(id);
      clearTimeout(timer);
      resolvePromise(verdict);
    };
    const timer = setTimeout(() => settle('deny'), 60000);
    pendingApprovals.set(id, settle);
    sendToRenderer('approval/request', {
      id,
      command,
      tool,
      path,
      summary,
      additions,
      deletions,
      permissionMode,
      timeoutMs: 60000,
    });
    if (quitting) settle('deny');
  });
}
const smokeFrames = [];

function errorText(error) {
  return error instanceof Error ? error.message : String(error);
}

/**
 * 真实模式的一轮对话：交给本地 Agent 运行时（多轮 + 工具循环 + 持久化）。
 * 事件由 runtime 通过 emit 回调发出，形状与 Mock app-server 一致。
 */
async function startRealTurn(params) {
  const threadId = String(params?.threadId ?? '');
  const prompt = String(params?.prompt ?? '').trim() || '继续';
  if (!threadId) throw new Error('缺少 threadId');
  if (realTurns.has(threadId)) throw new Error('该线程已有回合在执行');

  const thread = getAgentThread(threadId);
  if (!thread) throw new Error('线程不存在（真实模式下线程由本地持久化提供）');
  lastActiveThreadId = threadId;

  const config = requestConfig();
  if (!config) throw new Error('没有可用的模型配置');
  const controller = new AbortController();
  const turnId = `turn_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  realTurns.set(threadId, { turnId, controller });

  const emit = (method, payload) =>
    sendToRenderer('app-server:event', { jsonrpc: '2.0', method, params: payload });

  // 图片附件只在本轮请求里用，不写进持久化历史，避免 base64 把 agent-state.json 撑爆。
  // 白名单 + 数量 + 体积三重限制，渲染层传来的内容一律当作不可信输入。
  const attachments = (Array.isArray(params?.attachments) ? params.attachments : [])
    .filter(
      (item) =>
        item &&
        /^image\/(png|jpeg|webp|gif)$/i.test(String(item.mime)) &&
        typeof item.data === 'string',
    )
    .slice(0, 4)
    .map((item) => ({ mime: String(item.mime), data: item.data.slice(0, 1_400_000) }));

  void runAgentTurn({
    thread,
    turnId,
    prompt,
    attachments,
    config,
    workspace: thread.workspace ?? null,
    emit,
    approve: requestApproval,
    permissionMode: config.permissionMode ?? 'build',
    signal: controller.signal,
    controller,
  })
    // runtime 内部已有 try/catch；这里兜底同步抛错/极端情况，避免 unhandledRejection
    .catch((error) => {
      emit('turn/completed', {
        threadId,
        turn: { id: turnId, status: 'failed', error: errorText(error) },
      });
      emit('app-server/error', { message: `回合执行失败：${errorText(error)}` });
    })
    .finally(() => realTurns.delete(threadId));

  return { turn: { id: turnId, status: 'in_progress' } };
}

/**
 * 侧边对话：独立于主回合的一次性问答，不下发工具、不写文件。
 * 用同一个 provider，流式事件走 app-server:event，渲染层按 id 归属。
 */
async function runSideChat(params) {
  const id = String(params?.id ?? `side_${Date.now().toString(36)}`);
  const messages = Array.isArray(params?.messages) ? params.messages : [];
  const context = String(params?.context ?? '').slice(0, 4000);
  const emit = (method, payload) =>
    sendToRenderer('app-server:event', { jsonrpc: '2.0', method, params: payload });

  if (!isRealReady()) {
    emit('sidechat/error', { id, message: '未配置模型：先在设置 → 模型接入里填写 Base URL、模型名与密钥' });
    return { ok: false, id };
  }

  const config = requestConfig();
  if (!config) {
    emit('sidechat/error', { id, message: '没有可用的模型配置' });
    return { ok: false, id };
  }
  void (async () => {
    try {
      const result = await streamChat(
        config,
        {
          system: [
            '你是侧栏助手，回答关于当前会话与代码的局部问题。',
            '只给结论与必要依据，不写文件、不执行命令，不改动主回合。',
            context ? `当前会话上下文（截断）：\n${context}` : '',
          ]
            .filter(Boolean)
            .join('\n\n'),
          messages,
        },
        {
          onText: (chunk) => emit('sidechat/delta', { id, text: chunk }),
          onReasoning: () => {},
          onUsage: () => {},
          onRetry: (info) =>
            emit('sidechat/notice', {
              id,
              message: `上游限流，${Math.round(info.delay / 1000)}s 后重试`,
            }),
        },
      );
      emit('sidechat/done', { id, usage: result.usage });
    } catch (error) {
      emit('sidechat/error', { id, message: errorText(error) });
    }
  })();

  return { ok: true, id };
}

/** 真实模式优先处理回合，其余请求照旧转发给 Mock app-server。 */
async function handleRequest(method, params) {
  if (method === 'sidechat/send') return runSideChat(params);
  if (isRealReady()) {
    if (method === 'thread/list') {
      let threads = listAgentThreads();
      if (threads.length === 0) {
        // 真实模式首次启动：给一个空线程，用户选工作区后即可开工
        createAgentThread({ title: '新的线程' });
        threads = listAgentThreads();
      }
      lastActiveThreadId = threads[0]?.id ?? null;
      return { threads };
    }
    if (method === 'thread/read') {
      const threadId = String(params?.threadId ?? '');
      lastActiveThreadId = threadId;
      return { turns: readAgentTurns(threadId) };
    }
    if (method === 'thread/start') {
      const created = createAgentThread({ title: params?.title, projectId: params?.projectId });
      lastActiveThreadId = created.id;
      const thread = threadView(created);
      sendToRenderer('app-server:event', {
        jsonrpc: '2.0',
        method: 'thread/started',
        params: { thread },
      });
      return { thread };
    }
    if (method === 'turn/start') return startRealTurn(params);
  }
  if (method === 'turn/interrupt') {
    const threadId = String(params?.threadId ?? '');
    const active = realTurns.get(threadId);
    if (active) {
      active.controller.abort();
      return { ok: true };
    }
  }
  return request(method, params);
}

function createWindow() {
  win = new BrowserWindow({
    width: 1480,
    height: 920,
    minWidth: 1120,
    minHeight: 720,
    show: false,
    frame: false,
    titleBarStyle: 'hiddenInset',
    trafficLightPosition: { x: 16, y: 16 },
    backgroundColor: '#0a0a0a',
    webPreferences: {
      preload: join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      // 冒烟要在不显示窗口的前提下截图，必须保持「隐藏也合成」。
      paintWhenInitiallyHidden: true,
      // 浏览页签用内嵌 webview
      webviewTag: true,
      // 隐藏窗口默认会被后台节流：React 更新了 DOM 也不产生新合成帧，
      // capturePage 会拿到打开弹窗前的旧画面。桌面端常驻前台，关掉更合理。
      backgroundThrottling: false,
    },
  });

  if (DEV_URL) win.loadURL(DEV_URL);
  else win.loadFile(join(ROOT, 'dist', 'index.html'));

  // 冒烟模式**绝不显示窗口**：验证在后台离屏渲染，用户屏幕上不会闪任何东西。
  // 依赖 webPreferences.paintWhenInitiallyHidden（默认 true），隐藏窗口仍会合成帧，
  // capturePage / executeJavaScript 均可用。
  if (!SMOKE) win.once('ready-to-show', () => win?.show());
  // 需要真实合成帧做视觉核对时（隐藏窗口可能拿到旧帧），把窗口挪到屏幕外再显示：
  // 不占用任何显示器，但能触发正常绘制。仅调试用：SMOKE_OFFSCREEN=1
  if (SMOKE && process.env.SMOKE_OFFSCREEN === '1') {
    win.once('ready-to-show', () => {
      win?.setPosition(-4000, -4000);
      win?.showInactive();
    });
  }
  win.webContents.setWindowOpenHandler(({ url }) => {
    void shell.openExternal(url);
    return { action: 'deny' };
  });

  /**
   * webview 安全基线。Agent 会用 executeJavaScript 在 guest 页面上下文里读 DOM，
   * 所以 guest 绝不能拿到 Node 能力或注入 preload。BrowserTab 的注释一直声明了
   * 这条约束，但此前只有窗口级 webPreferences，attach 时并未真正强制，这里补齐。
   */
  win.webContents.on('will-attach-webview', (_event, webPreferences, params) => {
    delete webPreferences.preload;
    webPreferences.nodeIntegration = false;
    webPreferences.contextIsolation = true;
    webPreferences.sandbox = true;
    // 只允许 http(s)，挡住 file:// 读本机任意文件 / javascript: 注入
    if (params.src && !/^https?:\/\//i.test(params.src)) params.src = 'about:blank';
    // 多开：partition 只有这里能拿到，先排队，等 did-attach 把 guest 认领走
    noteBrowserAttachPartition(params.partition);
  });
  win.webContents.on('did-attach-webview', (_event, guest) => {
    // 认领 session 并套上它自己的指纹（UA / UA-CH / 时区 / WebGL / Canvas 噪声…）
    const session = bindBrowserGuest(guest);
    if (session) {
      try {
        const applied = applyFingerprint(guest, session.fingerprint);
        if (!applied.ok) {
          console.warn(`[browser] 指纹注入失败（${session.label}）：${applied.error}`);
        }
      } catch (error) {
        console.warn(`[browser] 指纹注入异常：${error?.message ?? error}`);
      }
    }
    guest.on('will-navigate', (event, url) => {
      if (!/^https?:\/\//i.test(url)) event.preventDefault();
    });
    guest.setWindowOpenHandler(({ url }) => {
      if (/^https?:\/\//i.test(url)) void shell.openExternal(url);
      return { action: 'deny' };
    });
    // 回写标题与网址，browser_tabs 才能报出「这个窗口现在是什么页面」
    const syncMeta = () => {
      if (!session || guest.isDestroyed()) return;
      try {
        updateBrowserSession(session.id, { url: guest.getURL(), title: guest.getTitle() });
      } catch {
        /* 窗口已销毁 */
      }
    };
    guest.on('did-navigate', syncMeta);
    guest.on('did-navigate-in-page', syncMeta);
    guest.on('page-title-updated', syncMeta);
  });

  if (SMOKE) {
    win.webContents.once('did-finish-load', () => {
      setTimeout(async () => {
        let exitCode = 0;
        try {
          // 打包后 ROOT 在 app.asar 内（只读），截图必须落到外部目录
          const outDir = process.env.SMOKE_OUT
            ? resolve(process.env.SMOKE_OUT)
            : resolve(ROOT, '..', '..', 'data');
          mkdirSync(outDir, { recursive: true });

          // 1) 页面结构断言：三栏骨架、五个工作台页签、输入框是否真的渲染出来
          const ui = await win.webContents.executeJavaScript(`(() => {
            const text = document.body.innerText;
            return {
              tabsPresent: ['文件', '侧聊', '审阅', '终端', '浏览器'].filter((label) => text.includes(label)),
              hasComposer: Boolean(document.querySelector('textarea')),
              hasThreadList: Boolean(document.querySelector('[data-thread-search]')),
              viewport: { width: window.innerWidth, height: window.innerHeight },
            };
          })()`);

          // 提前拉起本地 mock 上游：设置表单的「查看可用模型」需要它
          const smokeUpstream = await ensureMockUpstream();

          const originalTheme = await win.webContents.executeJavaScript(
            "localStorage.getItem('codex-theme') || 'dark'",
          );
          const darkImage = await captureWithRetry();
          const screenshot = join(outDir, 'desktop-smoke.png');
          writeFileSync(screenshot, darkImage.toPNG());
          const darkChroma = measureChroma(darkImage);

          // 2) 浮动窗探针：进浮动 → 等动画收尾读真实状态 → 截图 → 退出 → 断是否还原
          const restBounds = win.getBounds();
          applyFloating(true);
          await sleep(760);
          const floatBounds = win.getBounds();
          const floatingOn = snapshotState();
          const floatingScreenshot = join(outDir, 'desktop-smoke-floating.png');
          writeFileSync(floatingScreenshot, (await captureWithRetry()).toPNG());
          applyFloating(false);
          await sleep(760);
          const floatingOff = snapshotState();
          const restoredBounds = win.getBounds();

          // 3) 置顶按钮探针：置顶 → 关置顶，确认状态真的翻转（isAlwaysOnTop 由窗口系统回报，需等一拍）
          applyAlwaysOnTop(true);
          await sleep(700);
          const pinOn = win.isAlwaysOnTop();
          applyAlwaysOnTop(false);
          await sleep(700);
          const pinOff = win.isAlwaysOnTop();

          // 3b) 裸调用对照：绕开业务封装，判断是「窗口系统不支持」还是「我们的调用参数有问题」
          const raw = [];
          win.setAlwaysOnTop(true);
          raw.push(['no-level', win.isAlwaysOnTop()]);
          win.setAlwaysOnTop(true, 'floating');
          raw.push(['floating-level', win.isAlwaysOnTop()]);
          await sleep(160);
          raw.push(['after-wait', win.isAlwaysOnTop()]);
          win.setAlwaysOnTop(false);
          raw.push(['reset', win.isAlwaysOnTop()]);

          // 4) 第二个主题：切浅色 → 截图 → 量色度 → 还原用户原主题
          await switchTheme('light');
          const lightImage = await captureWithRetry();
          const lightScreenshot = join(outDir, 'desktop-smoke-light.png');
          writeFileSync(lightScreenshot, lightImage.toPNG());
          const lightChroma = measureChroma(lightImage);
          const lightUi = await win.webContents.executeJavaScript(`(() => {
            const text = document.body.innerText;
            return {
              theme: document.documentElement.dataset.theme,
              tabsPresent: ['文件', '侧聊', '审阅', '终端', '浏览器'].filter((label) => text.includes(label)),
              hasComposer: Boolean(document.querySelector('textarea')),
            };
          })()`);
          await switchTheme(originalTheme);

          // 4a) 输入栏探针：只剩上下文用量（思考切换已由 menusProbe 覆盖）
          const composerProbe = await win.webContents.executeJavaScript(`(() => {
            const chip = document.querySelector('[data-context-chip]');
            if (!chip) return { found: false };
            return {
              found: true,
              chipText: chip.textContent.replace(/\\s+/g, ' ').trim(),
            };
          })()`);

          // 4a-上下文) / 命令与 @ 引用：用原生 input 事件驱动 React 受控 textarea，验证浮层与真实动作
          const contextProbe = await win.webContents.executeJavaScript(`(async () => {
            const wait = (ms) => new Promise((r) => setTimeout(r, ms));
            const ta = document.querySelector('textarea');
            if (!ta) return { found: false };
            const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set;
            const type = async (text) => {
              setter.call(ta, text);
              ta.dispatchEvent(new Event('input', { bubbles: true }));
              await wait(260);
            };
            await type('/');
            const slashPalette = Boolean(document.querySelector('[data-composer-palette="command"]'));
            const commandCount = document.querySelectorAll('[data-slash-command]').length;
            document.querySelector('[data-slash-command="model"]')?.dispatchEvent(
              new MouseEvent('click', { bubbles: true }),
            );
            await wait(300);
            const commandRan = Boolean(document.querySelector('[data-model-manager-dialog]'));
            document.querySelector('[data-model-manager-close]')?.dispatchEvent(
              new MouseEvent('click', { bubbles: true }),
            );
            await wait(200);
            await type('');
            await type('@');
            const atPalette = Boolean(document.querySelector('[data-composer-palette="file"]'));
            await type('');
            return { found: true, slashPalette, commandCount, commandRan, atPalette };
          })()`);

          // 4b-MCP) 真实 stdio MCP：起进程 → initialize → tools/list → tools/call
          const mcpProbe = await (async () => {
            if (app.isPackaged) return { skipped: 'packaged' };
            const result = { added: false, connected: false, toolCount: 0, callOutput: null, cleaned: false };
            let serverId = null;
            try {
              const server = addMcpServer({
                name: 'mock-mcp',
                command: process.execPath,
                args: [join(ROOT, 'scripts', 'mock-mcp-server.mjs')],
                env: { ELECTRON_RUN_AS_NODE: '1' },
              });
              serverId = server.id;
              result.added = true;

              const snapshot = await connectMcp(server.id);
              result.connected = snapshot.status === 'ready';
              result.toolCount = snapshot.tools.length;

              const output = await callMcpTool(`mcp__${server.id}__echo_text`, { text: 'hello-mcp' });
              result.callOutput = output?.output ?? null;
            } catch (error) {
              result.error = errorText(error);
            } finally {
              if (serverId) {
                removeMcpServer(serverId);
                result.cleaned = true;
              }
            }
            return result;
          })();

          // 4b-遮罩) 弹窗内按下、遮罩上松开：不能关闭（拖拽选择文本时的误关）
          const overlayProbe = await win.webContents.executeJavaScript(`(async () => {
            const wait = (ms) => new Promise((r) => setTimeout(r, ms));
            const openSettings = async () => {
              document.querySelector('[data-settings-trigger]')?.dispatchEvent(
                new MouseEvent('click', { bubbles: true }),
              );
              await wait(350);
            };
            const backdrop = () => document.querySelector('[data-settings-dialog]');

            await openSettings();
            if (!backdrop()) return { found: false };

            // ① 在弹窗内按下 → 到遮罩上松手（模拟拖拽选择文本）
            const input = document.querySelector('[data-model-window]');
            input?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
            backdrop().dispatchEvent(new MouseEvent('click', { bubbles: true }));
            await wait(250);
            const stayedOpen = Boolean(backdrop());

            // ② 真正点遮罩（按下与松开都在遮罩上）
            backdrop().dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
            backdrop().dispatchEvent(new MouseEvent('click', { bubbles: true }));
            await wait(250);
            const closedByBackdrop = !backdrop();

            return { found: true, stayedOpen, closedByBackdrop };
          })()`);

          // 4b-菜单) 模型菜单 / 思考菜单：都不应打开设置弹窗
          const menusProbe = await win.webContents.executeJavaScript(`(async () => {
            const wait = (ms) => new Promise((r) => setTimeout(r, ms));
            const click = (el) => el?.dispatchEvent(new MouseEvent('click', { bubbles: true }));

            const trigger = document.querySelector('[data-model-trigger]');
            if (!trigger) return { found: false };
            click(trigger);
            await wait(300);
            const menuOpen = Boolean(document.querySelector('[data-model-menu]'));
            const modelSearchShown = Boolean(document.querySelector('[data-model-search]'));

            // 「管理模型」现在打开独立弹窗，不再跳设置：验证入口真能打开且能关闭
            click(document.querySelector('[data-model-manage]'));
            await wait(300);
            const modelManagerOpened = Boolean(document.querySelector('[data-model-manager-dialog]'));
            click(document.querySelector('[data-model-manager-close]'));
            await wait(200);

            // 收藏当前模型（菜单刚才已关，先重新打开）
            click(document.querySelector('[data-model-trigger]'));
            await wait(250);
            click(document.querySelector('[data-model-add-current]'));
            await wait(600);
            click(document.querySelector('[data-model-trigger]'));
            await wait(300);
            const savedCount = document.querySelectorAll('[data-model-saved]').length;
            click(document.querySelector('[data-model-trigger]'));

            // 思考菜单：键盘 ↑ + Enter
            click(document.querySelector('[data-effort-trigger]'));
            await wait(300);
            const effortMenu = document.querySelector('[data-effort-menu]');
            const optionCount = document.querySelectorAll('[data-effort-option]').length;
            const before = await window.codexDesktop.model.state();
            effortMenu?.dispatchEvent(
              new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }),
            );
            await wait(120);
            effortMenu?.dispatchEvent(
              new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
            );
            await wait(500);
            const after = await window.codexDesktop.model.state();
            const settingsOpenedByEffort = Boolean(document.querySelector('[data-settings-dialog]'));

            return {
              found: true,
              menuOpen,
              modelSearchShown,
              modelManagerOpened,
              savedCount,
              effortMenuShown: Boolean(effortMenu),
              effortOptionCount: optionCount,
              effortBefore: before.reasoningEffort,
              effortAfter: after.reasoningEffort,
              settingsOpenedByEffort,
            };
          })()`);

          // 4a-项目) 点项目行：只选中，不弹目录框（原先误接成 pickWorkspace）
          const projectProbe = await win.webContents.executeJavaScript(`(async () => {
            const rows = [...document.querySelectorAll('[data-project-id]')];
            if (!rows.length) return { found: false };
            const threadIds = () => [...document.querySelectorAll('[data-thread-id]')].map((el) => el.getAttribute('data-thread-id'));
            const activeId = () =>
              [...document.querySelectorAll('[data-thread-id]')]
                .find((el) => el.getAttribute('data-thread-active') === 'true')
                ?.getAttribute('data-thread-id') ?? null;
            const beforeIds = threadIds();
            const beforeActive = activeId();
            // 必须点「另一个」项目：点当前已选项目本来就该什么都不变
            const target = rows[rows.length - 1];
            const projectId = target.getAttribute('data-project-id');
            const before = performance.now();
            target.dispatchEvent(new MouseEvent('click', { bubbles: true }));
            await new Promise((r) => setTimeout(r, 1200));
            const notice = document.querySelector('[data-stream-notice]');
            const afterIds = threadIds();
            return {
              found: true,
              projectId,
              elapsedMs: Math.round(performance.now() - before),
              notice: notice ? notice.textContent.trim() : null,
              // 点项目必须真的换对话：要么切到该项目已有对话，要么新建一条
              beforeActive,
              afterActive: activeId(),
              switched: activeId() !== beforeActive,
              createdThread: afterIds.some((id) => !beforeIds.includes(id)),
              workspaceShown:
                document.querySelector('[data-workspace-path]')?.textContent.trim() ??
                document.querySelector('[data-files-empty]') ? 'empty' : null,
            };
          })()`);

          // 4a1) 置顶：点第一行的图钉 → 出现「置顶」分区且该线程在分区内
          const threadPinProbe = await win.webContents.executeJavaScript(`(async () => {
            // 只挑「尚未置顶」的行：如果点到已置顶的行，等于取消置顶，分区反而消失
            const pin = [...document.querySelectorAll('[data-pin-thread]')].find(
              (el) => el.getAttribute('aria-label') === '置顶会话',
            );
            if (!pin) return { found: false, reason: 'no-unpinned-row' };
            const threadId = pin.getAttribute('data-pin-thread');
            pin.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
            for (let i = 0; i < 8; i += 1) {
              await new Promise((r) => setTimeout(r, 250));
              if (document.querySelector('[data-thread-section="pinned"]')) break;
            }
            const section = document.querySelector('[data-thread-section=\"pinned\"]');
            const ids = section
              ? [...section.querySelectorAll('[data-thread-id]')].map((el) => el.getAttribute('data-thread-id'))
              : [];
            return {
              found: true,
              threadId,
              hasPinnedSection: Boolean(section),
              pinnedCount: ids.length,
              containsTarget: ids.includes(threadId),
              sectionLabels: [...document.querySelectorAll('[data-thread-section]')].map((el) =>
                el.getAttribute('data-thread-section'),
              ),
            };
          })()`);

          // 4a1b) 线程管理：重命名 / 单删 / 多选批量删除
          const threadMgmtProbe = await win.webContents.executeJavaScript(`(async () => {
            const wait = (ms) => new Promise((r) => setTimeout(r, ms));
            const rows = () => [...document.querySelectorAll('[data-thread-id]')];
            const before = rows().length;

            const renameBtn = document.querySelector('[data-rename-thread]');
            if (!renameBtn) return { found: false };
            renameBtn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
            await wait(350);
            const input = document.querySelector('[data-rename-input]');
            if (!input) return { found: true, renamedInput: false };
            const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value')?.set;
            if (setter) setter.call(input, '改过的名字');
            else input.value = '改过的名字';
            input.dispatchEvent(new Event('input', { bubbles: true }));
            input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
            await wait(600);
            const renamed = rows().some((el) => el.textContent.includes('改过的名字'));

            const delBtn = document.querySelector('[data-delete-thread]');
            delBtn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
            await wait(700);
            const afterDelete = rows().length;

            const toggle = document.querySelector('[data-selection-toggle]');
            toggle.dispatchEvent(new MouseEvent('click', { bubbles: true }));
            await wait(350);
            const picked = rows().slice(0, 2);
            for (const row of picked) row.dispatchEvent(new MouseEvent('click', { bubbles: true }));
            await wait(350);
            const barText = (document.querySelector('[data-selection-bar]')?.textContent ?? '').trim();
            document.querySelector('[data-delete-selected]')?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
            await wait(900);
            const afterBulk = rows().length;
            return {
              found: true,
              renamed,
              before,
              afterDelete,
              removedOne: before - afterDelete,
              barText,
              afterBulk,
              removedByBulk: afterDelete - afterBulk,
              selectionClosed: !document.querySelector('[data-selection-bar]'),
            };
          })()`);

          // 多选态截图（进选择模式 → 勾两条 → 拍 → 退出）
          let selectionScreenshot = null;
          await win.webContents.executeJavaScript(
            "document.querySelector('[data-selection-toggle]')?.dispatchEvent(new MouseEvent('click',{bubbles:true})); true",
          );
          await sleep(320);
          await win.webContents.executeJavaScript(`(() => {
            const rows = [...document.querySelectorAll('[data-thread-id]')].slice(0, 2);
            for (const row of rows) row.dispatchEvent(new MouseEvent('click', { bubbles: true }));
            return true;
          })()`);
          await sleep(320);
          selectionScreenshot = join(outDir, 'desktop-smoke-selection.png');
          writeFileSync(selectionScreenshot, (await captureWithRetry()).toPNG());
          await win.webContents.executeJavaScript(
            "document.querySelector('[data-selection-cancel]')?.dispatchEvent(new MouseEvent('click',{bubbles:true})); true",
          );
          await sleep(200);

          // 4a2) 浏览页签：真实 webview 能否加载并读到页面内容
          const browserProbe = await win.webContents.executeJavaScript(`(async () => {
            const tabButton = [...document.querySelectorAll('button')].find(
              (btn) => btn.textContent.trim() === '浏览器',
            );
            if (!tabButton) return { found: false };
            tabButton.click();
            await new Promise((r) => setTimeout(r, 700));
            const view = document.querySelector('webview');
            if (!view) return { found: false, reason: 'no-webview' };
            const attempt = ${app.isPackaged ? 'false' : 'true'};
            let pageText = null;
            let currentUrl = null;
            if (attempt) {
              try {
                view.loadURL('http://127.0.0.1:3999/health');
                await new Promise((r) => setTimeout(r, 1400));
                pageText = await view.executeJavaScript('document.body.innerText');
                currentUrl = view.getURL();
              } catch (error) {
                pageText = 'ERR ' + String(error).slice(0, 80);
              }
            } else {
              currentUrl = typeof view.getURL === 'function' ? view.getURL() : null;
            }
            return {
              found: true,
              hasAddress: Boolean(document.querySelector('[data-browser-address]')),
              currentUrl,
              pageText: pageText ? String(pageText).slice(0, 40) : null,
            };
          })()`);

          const browserScreenshot = join(outDir, 'desktop-smoke-browser.png');
          writeFileSync(browserScreenshot, (await captureWithRetry()).toPNG());

          // 窗口截图不含 webview 的 guest 内容（Electron 已知行为），单独抓一份作为渲染证据
          let browserContentScreenshot = null;
          const guest = webContents.getAllWebContents().find((item) => item.getType() === 'webview');
          if (guest) {
            browserContentScreenshot = join(outDir, 'desktop-smoke-browser-content.png');
            try {
              writeFileSync(browserContentScreenshot, (await guest.capturePage()).toPNG());
            } catch {
              browserContentScreenshot = null;
            }
          }

          // 4a3) Agent 虚拟鼠标工具链：读页面 / 真实输入事件 / 页面内光标 / 权限档位
          // 断言的都是「失败就得改代码」的属性，不是截图好看与否。
          let browserToolsProbe = null;
          try {
            const guestForTools = webContents
              .getAllWebContents()
              .find((item) => !item.isDestroyed() && item.getType() === 'webview');
            if (!guestForTools) {
              browserToolsProbe = { ok: false, reason: 'no-guest' };
            } else {
              await guestForTools.executeJavaScript(`(() => {
                window.__agentProbe = { clicks: 0 };
                document.addEventListener('click', function () { window.__agentProbe.clicks += 1; }, true);
                const input = document.createElement('input');
                input.id = '__agent_probe_input__';
                input.style.cssText = 'position:fixed;top:30px;left:30px;width:120px;height:24px;z-index:2147483646';
                document.body.appendChild(input);
                return true;
              })()`, true);
              const toolCtx = { permissionMode: 'auto' };
              const snapshot = await runBrowserTool('browser_snapshot', { maxItems: 12 }, toolCtx);
              await runBrowserTool('browser_move', { x: 42, y: 42 }, toolCtx);
              // (42,42) 正好落在探针 input 上：一次调用同时验证真实点击与聚焦
              const clicked = await runBrowserTool('browser_click', { x: 42, y: 42 }, toolCtx);
              await runBrowserTool('browser_type', { text: 'Agent' }, toolCtx);
              const after = await guestForTools.executeJavaScript(`({
                clicks: window.__agentProbe ? window.__agentProbe.clicks : -1,
                typed: document.getElementById('__agent_probe_input__')?.value ?? null,
                cursor: Boolean(document.getElementById('__agent_virtual_cursor__')),
              })`, true);
              const planDenied = await runBrowserTool(
                'browser_click',
                { x: 42, y: 42 },
                { permissionMode: 'plan' },
              );
              // 截图必须真的产出一张非空 PNG：历史上 capturePage 在 webview guest 上
              // 会随机抛 UnknownVizError，用户侧表现是「连续 5 次截图都失败」。
              const shotProbe = await runBrowserTool('browser_screenshot', {}, toolCtx);
              const shotPath = /截图已保存：([^（]+)/.exec(shotProbe.output ?? '')?.[1]?.trim() ?? '';
              let shotBytes = 0;
              try {
                if (shotPath) shotBytes = statSync(shotPath).size;
              } catch {
                shotBytes = 0;
              }
              browserToolsProbe = {
                ok: true,
                snapshotOk: snapshot.ok === true && /可交互元素/.test(snapshot.output ?? ''),
                snapshotHasItem: /\[\d+\]/.test(snapshot.output ?? ''),
                clickOk: clicked.ok === true,
                realClickReceived: Number(after.clicks) > 0,
                realTextReceived: String(after.typed ?? '').includes('Agent'),
                cursorInPage: Boolean(after.cursor),
                planBlocked: planDenied.ok === false && /Plan/.test(planDenied.error ?? ''),
                screenshotOk: shotProbe.ok === true,
                screenshotBytes: shotBytes,
                screenshotPath: shotPath,
              };
            }
          } catch (error) {
            browserToolsProbe = { ok: false, error: String(error) };
          }

          // 4b) 设置入口功能探针：点齿轮 → 面板出现（截图）→ 关闭按钮生效
          const triggerFound = await win.webContents.executeJavaScript(
            "Boolean(document.querySelector('[data-settings-trigger]'))",
          );
          await win.webContents.executeJavaScript(
            "document.querySelector('[data-settings-trigger]')?.click(); true",
          );
          // 隐藏窗口是按需合成的：DOM 已就位但帧可能还是旧的，
          // 多等一拍并强制 invalidate，否则截出来的是打开前的画面。
          await sleep(650);
          win.webContents.invalidate();
          await sleep(180);
          const settingsOpened = await win.webContents.executeJavaScript(
            "Boolean(document.querySelector('[data-settings-dialog]'))",
          );
          // 4b2) 表单实填：写入协议/Base/模型/密钥 → 点保存 → 读取提示与侧栏状态
          // 提供商面板探针：新增一个提供商 → 保存 → 面板出现该条目 → 密钥状态可见
          const modelFormProbe = await win.webContents.executeJavaScript(`(async () => {
            const setValue = (el, value) => {
              if (!el) return false;
              const proto = Object.getPrototypeOf(el);
              const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
              if (setter) setter.call(el, value);
              else el.value = value;
              el.dispatchEvent(new Event('input', { bubbles: true }));
              return true;
            };
            const panel = document.querySelector('[data-provider-panel]');
            if (!panel) return { found: false };

            // 新增一个提供商
            document.querySelector('[data-provider-add]')?.click();
            await new Promise((r) => setTimeout(r, 150));
            const base = document.querySelector('[data-provider-base]');
            const name = document.querySelector('[data-provider-name]');
            const key = document.querySelector('[data-provider-key]');
            setValue(name, '冒烟提供商');
            setValue(base, 'http://127.0.0.1:3999/v1');
            setValue(key, 'sk-local-test');
            await new Promise((r) => setTimeout(r, 200));
            const save = document.querySelector('[data-provider-save]');
            if (!save) return { found: true, saved: false, reason: 'no-save-button' };
            save.click();
            await new Promise((r) => setTimeout(r, 900));

            const items = [...document.querySelectorAll('[data-provider-item]')];
            const providers = items.map((el) => ({
              id: el.getAttribute('data-provider-item'),
              name: el.querySelector('span span')?.textContent?.trim() ?? '',
              baseUrl: el.querySelector('.font-mono')?.textContent?.trim() ?? '',
              keyState: el.querySelector('[data-provider-key-state]')?.textContent?.trim() ?? '',
            }));
            const notice = document.querySelector('[data-provider-notice]');

            // 拉一次可用模型（打包态没有本地 mock 上游与外网密钥，按设计跳过）
            const attemptList = ${app.isPackaged ? 'false' : 'true'};
            let options = [];
            let listError = null;
            if (attemptList) {
              const listBtn = document.querySelector('[data-provider-fetch]');
              if (listBtn) listBtn.click();
              for (let i = 0; i < 20; i += 1) {
                await new Promise((r) => setTimeout(r, 250));
                options = [...document.querySelectorAll('[data-provider-model]')];
                if (options.length) break;
              }
              listError = document.querySelector('[data-provider-list-error]');
            }
            const firstModel = options[0]?.getAttribute('data-provider-model') ?? null;

            // 把第一个模型加入该提供商的列表
            let addedModel = false;
            const optionsBeforeClick = options.length;
            if (options[0]) {
              options[0].click();
              await new Promise((r) => setTimeout(r, 600));
              addedModel = Boolean(document.querySelector('[data-provider-panel]'));
            }
            // 点 + 之后「可用模型」列表不能消失（之前 effect 依赖写错，每加一个就清空重拉）
            const optionsAfterClick = document.querySelectorAll('[data-provider-model]').length;

            return {
              found: true,
              saved: true,
              notice: notice ? notice.textContent.trim() : null,
              keyMasked: key ? String(key.value).length : -1,
              providerCount: providers.length,
              providers,
              keyStateVisible: providers.some((item) => item.keyState.includes('密钥')),
              modelsCount: options.length,
              modelsError: listError ? listError.textContent.trim() : null,
              firstModel,
              addedModel,
              optionsBeforeClick,
              optionsAfterClick,
              listStayed: optionsAfterClick === optionsBeforeClick,
              collected:
                [...document.querySelectorAll('p')]
                  .map((el) => el.textContent.trim())
                  .find((text) => text.includes('已收录')) ?? null,
            };
          })()`);

          // 4c0) 切换提供商：点圆圈（用户实际会点的位置）必须真的把选中态挪过去
          const providerSwitchProbe = await win.webContents.executeJavaScript(`(async () => {
            const rows = () => [...document.querySelectorAll('[data-provider-item]')];
            const activeId = () =>
              rows().find((el) => el.getAttribute('data-provider-active') === 'true')
                ?.getAttribute('data-provider-item') ?? null;
            const before = activeId();
            const radio = [...document.querySelectorAll('[data-provider-select]')].find(
              (el) => el.getAttribute('data-provider-active') !== 'true',
            );
            if (!radio) return { found: false, before, rows: rows().length };
            const targetId = radio.getAttribute('data-provider-select');
            radio.click();
            for (let i = 0; i < 20; i += 1) {
              await new Promise((r) => setTimeout(r, 200));
              if (activeId() === targetId) break;
            }
            const notice = document.querySelector('[data-provider-notice]');
            return {
              found: true,
              before,
              targetId,
              after: activeId(),
              switched: activeId() === targetId,
              currentBadge: rows().some(
                (el) =>
                  el.getAttribute('data-provider-item') === targetId &&
                  el.textContent.includes('当前'),
              ),
              notice: notice ? notice.textContent.trim() : null,
              rows: rows().length,
            };
          })()`);

          const settingsDiag = await win.webContents.executeJavaScript(`(() => {
            const el = document.querySelector('[data-settings-dialog]');
            if (!el) return null;
            const rect = el.getBoundingClientRect();
            const style = getComputedStyle(el);
            const top = document.elementFromPoint(rect.width / 2, rect.height / 2);
            return {
              rect: { x: Math.round(rect.x), y: Math.round(rect.y), w: Math.round(rect.width), h: Math.round(rect.height) },
              display: style.display,
              opacity: style.opacity,
              zIndex: style.zIndex,
              position: style.position,
              topElement: top ? (top.getAttribute('data-settings-dialog') !== null ? 'dialog' : top.tagName + '.' + top.className) : 'none',
              viewport: { w: window.innerWidth, h: window.innerHeight },
            };
          })()`);
          const settingsScreenshot = join(outDir, 'desktop-smoke-settings.png');
          writeFileSync(settingsScreenshot, (await captureWithRetry()).toPNG());
          await win.webContents.executeJavaScript(
            "document.querySelector('[data-settings-close]')?.click(); true",
          );
          await sleep(320);
          const settingsClosed = await win.webContents.executeJavaScript(
            "!document.querySelector('[data-settings-dialog]')",
          );
          const settingsProbe = {
            trigger: triggerFound,
            opened: settingsOpened,
            closed: settingsClosed,
          };

          // 4c) 新建线程探针：点一次「+」必须只多一条
          const newThreadProbe = await win.webContents.executeJavaScript(`(async () => {
            const ids = () => [...document.querySelectorAll('[data-thread-id]')].map((el) => el.getAttribute('data-thread-id'));
            const before = ids();
            const btn = document.querySelector('[data-new-thread]');
            if (!btn) return { found: false, before: before.length };
            btn.click();
            for (let i = 0; i < 12; i += 1) {
              await new Promise((resolve) => setTimeout(resolve, 250));
              if (ids().length > before.length) break;
            }
            const afterFirst = ids();
            // 再点一次：当前已经是空白新对话，必须幂等，不能再建一条
            btn.click();
            await new Promise((resolve) => setTimeout(resolve, 900));
            const afterSecond = ids();
            return {
              found: true,
              before: before.length,
              afterFirst: afterFirst.length,
              after: afterSecond.length,
              added: afterSecond.length - before.length,
              afterSecondClick: afterSecond.length - afterFirst.length,
              dedupeOk: afterSecond.length === afterFirst.length,
              addedIds: afterSecond.filter((id) => !before.includes(id)),
            };
          })()`);

          // 4c2) 新建对话后必须还能切回旧对话（选中态真的迁移，不是只改高亮样式）
          const threadSwitchProbe = await win.webContents.executeJavaScript(`(async () => {
            const rows = () => [...document.querySelectorAll('[data-thread-id]')];
            const activeId = () =>
              rows().find((el) => el.getAttribute('data-thread-active') === 'true')?.getAttribute('data-thread-id') ?? null;
            const before = activeId();
            const target = rows().find((el) => el.getAttribute('data-thread-active') !== 'true');
            if (!before || !target) return { found: false, before, rowCount: rows().length };
            const targetId = target.getAttribute('data-thread-id');
            target.click();
            for (let i = 0; i < 12; i += 1) {
              await new Promise((resolve) => setTimeout(resolve, 200));
              if (activeId() === targetId) break;
            }
            const afterSwitch = activeId();
            // 再切回来，确认是双向可切换，而不是「只能离开一次」
            const back = rows().find((el) => el.getAttribute('data-thread-id') === before);
            back?.click();
            for (let i = 0; i < 12; i += 1) {
              await new Promise((resolve) => setTimeout(resolve, 200));
              if (activeId() === before) break;
            }
            return {
              found: true,
              before,
              targetId,
              afterSwitch,
              afterBack: activeId(),
              moved: afterSwitch === targetId,
              returned: activeId() === before,
            };
          })()`);

          // 4d) 模型接入自验：真实流式链路（本地 mock 上游）+ 密钥加密存储
          const modelProbe = await runModelProbe({
            // 审阅页：真实写文件 → 打开「审阅」→ 断言逐行 diff 出现在界面上
            reviewProbe: async () => {
              const dir = join(tmpdir(), `agent-review-ws-${Date.now().toString(36)}`);
              mkdirSync(dir, { recursive: true });
              if (lastActiveThreadId) setAgentWorkspace(lastActiveThreadId, dir);
              // 冒烟没有人工审批通道：Build 档会让 write_file 直接被拒，审阅页永远空。
              // 临时切 Auto 验证「工具 → 变更记录 → 审阅页 → 交互」整条链路，结束后恢复。
              saveGlobalSettings({ permissionMode: 'auto' });

              const sent = await win.webContents.executeJavaScript(`(async () => {
                const area = document.querySelector('textarea');
                if (!area) return false;
                const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(area), 'value')?.set;
                if (setter) setter.call(area, '写入文件 mock-write-demo');
                area.dispatchEvent(new Event('input', { bubbles: true }));
                await new Promise((r) => setTimeout(r, 150));
                area.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true }));
                return true;
              })()`);
              if (!sent) {
                saveGlobalSettings({ permissionMode: 'build' });
                return { sent: false };
              }

              // 等这轮跑完
              const deadline = Date.now() + 25000;
              for (;;) {
                const running = await win.webContents.executeJavaScript(
                  "[...document.querySelectorAll('button')].some((b) => b.textContent.trim() === '停止')",
                );
                if (!running || Date.now() > deadline) break;
                await sleep(350);
              }

              await win.webContents.executeJavaScript(`(() => {
                const tab = [...document.querySelectorAll('button')].find(
                  (btn) => btn.textContent.trim() === '审阅',
                );
                tab?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
                return Boolean(tab);
              })()`);
              await sleep(500);

              const view = await win.webContents.executeJavaScript(`(() => {
                const lines = [...document.querySelectorAll('[data-diff-line]')];
                return {
                  hasReviewList: Boolean(document.querySelector('[data-review-list]')),
                  lineCount: lines.length,
                  addedLines: lines.filter((el) => el.textContent.startsWith('+')).length,
                  sample: lines.slice(0, 8).map((el) => el.textContent).join('⏎').slice(0, 220),
                  fileCard: document.body.innerText.includes('mock-write-demo.txt'),
                };
              })()`);

              // 逐 hunk 交互断言：拒绝 → 文件回退、状态与 decision 同步变化；再接受 → 恢复
              const interaction = await win.webContents.executeJavaScript(`(async () => {
                const wait = (ms) => new Promise((r) => setTimeout(r, ms));
                // 冒烟 profile 会累积历史记录，只认这一轮写的那个文件
                const card = () => [...document.querySelectorAll('[data-review-card]')]
                  .find((el) => el.textContent.includes('mock-write-demo.txt')) ?? null;
                const read = () => {
                  const node = card();
                  return {
                    decision: node?.querySelector('[data-review-hunk]')?.getAttribute('data-hunk-decision') ?? null,
                    state: node?.querySelector('[data-review-state]')?.getAttribute('data-review-state') ?? null,
                  };
                };
                const press = (kind) => {
                  card()?.querySelector('[data-review-decision="' + kind + '"]')
                    ?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
                };
                if (!card()) return { ok: false, reason: 'no-card' };
                const before = read();
                press('reject');
                await wait(800);
                const afterReject = read();
                press('accept');
                await wait(800);
                const afterAccept = read();
                return { ok: true, before, afterReject, afterAccept };
              })()`);

              const reviewScreenshot = join(outDir, 'desktop-smoke-review.png');
              writeFileSync(reviewScreenshot, (await captureWithRetry()).toPNG());

              // 切回「文件」页签，别影响后续截图
              await win.webContents.executeJavaScript(`(() => {
                const tab = [...document.querySelectorAll('button')].find(
                  (btn) => btn.textContent.trim() === '文件',
                );
                tab?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
                return true;
              })()`);
              saveGlobalSettings({ permissionMode: 'build' });
              return { sent: true, reviewScreenshot, ...view, interaction };
            },
            // 侧聊 + 终端：两个页签都要真数据
            tabsProbe: async () => {
              const clickTab = async (label) =>
                win.webContents.executeJavaScript(`(() => {
                  const tab = [...document.querySelectorAll('button')].find(
                    (btn) => btn.textContent.trim() === ${JSON.stringify(label)},
                  );
                  tab?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
                  return Boolean(tab);
                })()`);

              // 切到 Agent 探针那个线程（它有一条真实执行的 echo 命令记录）
              await win.webContents.executeJavaScript(`(async () => {
                const row = [...document.querySelectorAll('[data-thread-id]')].find(
                  (el) => el.textContent.includes('冒烟线程'),
                );
                row?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
                await new Promise((r) => setTimeout(r, 600));
                return Boolean(row);
              })()`);

              // 终端
              await clickTab('终端');
              await sleep(450);
              const terminal = await win.webContents.executeJavaScript(`(() => {
                const rows = [...document.querySelectorAll('[data-terminal-command]')];
                return {
                  hasList: Boolean(document.querySelector('[data-terminal-list]')),
                  hasEmptyState: Boolean(document.querySelector('[data-terminal-empty]')),
                  count: rows.length,
                  firstText: rows[0]?.innerText.replace(/\\s+/g, ' ').slice(0, 120) ?? null,
                };
              })()`);

              // 侧聊
              await clickTab('侧聊');
              await sleep(400);
              const sideSent = await win.webContents.executeJavaScript(`(async () => {
                const input = document.querySelector('[data-sidechat-input]');
                if (!input) return false;
                const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value')?.set;
                if (setter) setter.call(input, '用一个词概括这次改动');
                input.dispatchEvent(new Event('input', { bubbles: true }));
                await new Promise((r) => setTimeout(r, 150));
                document.querySelector('[data-sidechat-send]')?.dispatchEvent(
                  new MouseEvent('click', { bubbles: true }),
                );
                return true;
              })()`);

              let reply = '';
              for (let i = 0; i < 30; i += 1) {
                await sleep(400);
                reply = await win.webContents.executeJavaScript(
                  "document.querySelector('[data-sidechat-reply]')?.textContent ?? ''",
                );
                if (reply.trim()) break;
              }
              const sideError = await win.webContents.executeJavaScript(
                "document.querySelector('[data-sidechat-error]')?.textContent ?? null",
              );

              await clickTab('文件');
              await sleep(200);
              return {
                terminal,
                sideSent,
                sideReplyLength: reply.trim().length,
                sideSample: reply.trim().slice(0, 40),
                sideError,
              };
            },
            // 引用 / 追问：从已有回复带上下文提问
            quoteProbe: async () => {
              const wait = (ms) => new Promise((r) => setTimeout(r, ms));
              const before = await win.webContents.executeJavaScript(
                "document.querySelectorAll('[data-turn-id]').length",
              );

              const quoted = await win.webContents.executeJavaScript(`(async () => {
                const btn = document.querySelector('[data-quote-message]');
                if (!btn) return { clicked: false };
                btn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
                await new Promise((r) => setTimeout(r, 300));
                const chip = document.querySelector('[data-quote-chip]');
                return { clicked: true, chipText: chip ? chip.textContent.trim().slice(0, 60) : null };
              })()`);

              const followup = await win.webContents.executeJavaScript(`(async () => {
                const btn = document.querySelector('[data-followup-message]');
                if (!btn) return { clicked: false };
                btn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
                await new Promise((r) => setTimeout(r, 300));
                return {
                  clicked: true,
                  hasChip: Boolean(document.querySelector('[data-quote-chip]')),
                  focused: document.activeElement?.tagName ?? null,
                };
              })()`);

              const sent = await win.webContents.executeJavaScript(`(async () => {
                const area = document.querySelector('textarea');
                if (!area) return false;
                const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(area), 'value')?.set;
                if (setter) setter.call(area, '再解释一下这一段');
                area.dispatchEvent(new Event('input', { bubbles: true }));
                await new Promise((r) => setTimeout(r, 150));
                area.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true }));
                return true;
              })()`);

              await wait(1200);
              const deadline = Date.now() + 20000;
              for (;;) {
                const running = await win.webContents.executeJavaScript(
                  "[...document.querySelectorAll('button')].some((b) => b.textContent.trim() === '停止')",
                );
                if (!running || Date.now() > deadline) break;
                await wait(300);
              }
              await wait(400);

              const after = await win.webContents.executeJavaScript(`(() => {
                const turns = [...document.querySelectorAll('[data-turn-id]')];
                const last = turns[turns.length - 1];
                return {
                  count: turns.length,
                  lastPrompt: last ? last.innerText.replace(/\\s+/g, ' ').slice(0, 90) : null,
                  chipGone: !document.querySelector('[data-quote-chip]'),
                };
              })()`);

              return {
                ...quoted,
                followup,
                sent,
                turnsBefore: before,
                turnsAfter: after.count,
                lastPrompt: after.lastPrompt,
                chipCleared: after.chipGone,
              };
            },
            // 失败路径：mock 返回 401（鉴权错误，不可重试）→ 界面必须给出可读错误与重试按钮。
            // 不能再用 RETRY_ALWAYS（500）：重试已改为无上限，那一轮永远不会结束，探针会挂死。
            failureProbe: async () => {
              const typeAndSend = async (text) => {
                return win.webContents.executeJavaScript(`(async () => {
                  const area = document.querySelector('textarea');
                  if (!area) return false;
                  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(area), 'value')?.set;
                  if (setter) setter.call(area, ${JSON.stringify(text)});
                  area.dispatchEvent(new Event('input', { bubbles: true }));
                  await new Promise((r) => setTimeout(r, 120));
                  area.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true }));
                  return true;
                })()`);
              };

              // 上一轮可能还在流式：Composer 的 running 守卫会吞掉回车，先等空闲。
              // 停止按钮现在是图标按钮（没有「停止」文字），用 data 属性判断。
              const idleDeadline = Date.now() + 25000;
              for (;;) {
                const running = await win.webContents.executeJavaScript(
                  "Boolean(document.querySelector('[data-composer-stop]'))",
                );
                if (!running || Date.now() > idleDeadline) break;
                await sleep(350);
              }

              await typeAndSend('RETRY_AUTH 冒烟失败');

              let sawNotice = false;
              for (let i = 0; i < 20; i += 1) {
                await sleep(300);
                const has = await win.webContents.executeJavaScript(
                  "Boolean(document.querySelector('[data-stream-notice]'))",
                );
                if (has) {
                  sawNotice = true;
                  break;
                }
              }
              const deadline = Date.now() + 30000;
              let seenError = false;
              while (Date.now() < deadline) {
                await sleep(400);
                seenError = await win.webContents.executeJavaScript(
                  "Boolean(document.querySelector('[data-turn-error]'))",
                );
                if (seenError) break;
              }
              const detail = await win.webContents.executeJavaScript(`(() => {
                const card = document.querySelector('[data-turn-error]');
                return {
                  text: card ? card.innerText.replace(/\\s+/g, ' ').slice(0, 160) : null,
                  hasRetry: Boolean(document.querySelector('[data-retry-turn]')),
                  noticeCleared: !document.querySelector('[data-stream-notice]'),
                };
              })()`);
              return { seenError, sawNotice, ...detail };
            },
            agentProbe: async () => {
              const dir = join(tmpdir(), `agent-smoke-ws-${Date.now().toString(36)}`);
              mkdirSync(join(dir, 'src'), { recursive: true });
              writeFileSync(join(dir, 'README.md'), '# demo workspace\nhello agent\n', 'utf8');
              writeFileSync(join(dir, 'AGENTS.md'), '项目约定：动手前先读 README。\n', 'utf8');

              const thread = createAgentThread({ title: '冒烟线程', workspace: dir });
              setAgentWorkspace(thread.id, dir);
              sendToRenderer('app-server:event', {
                jsonrpc: '2.0',
                method: 'thread/started',
                params: { thread: threadView(thread) },
              });
              smokeFrames.length = 0;

              const started = await startRealTurn({
                threadId: thread.id,
                prompt: '请调用 echo 工具回显 hello',
              });
              const deadline = Date.now() + 30000;
              while (Date.now() < deadline && !smokeFrames.some((f) => f.method === 'turn/completed')) {
                await sleep(150);
              }

              const startedItems = smokeFrames
                .filter((f) => f.method === 'item/started')
                .map((f) => f.payload?.item?.type);
              const completed = smokeFrames.find((f) => f.method === 'turn/completed');
              const toolOutput = smokeFrames
                .filter((f) => f.method === 'item/completed' && f.payload?.item?.type === 'command')
                .map((f) => f.payload?.item?.output ?? '')
                .join('\n');
              const messageText = smokeFrames
                .filter((f) => f.method === 'item/delta' && String(f.payload?.itemId).includes('_m'))
                .map((f) => f.payload?.delta?.text ?? '')
                .join('');

              const chipAfterTurn = await win.webContents.executeJavaScript(
                "document.querySelector('[data-context-chip]')?.textContent.replace(/\\s+/g,' ').trim() ?? null",
              );
              const tree = workspaceTree(dir, 2, 50) ?? [];
              return {
                turnId: started.turn.id,
                status: completed?.payload?.turn?.status ?? 'timeout',
                itemTypes: [...new Set(startedItems)],
                messageLength: messageText.length,
                hasToolResult: /hello/.test(toolOutput),
                toolOutputLength: toolOutput.length,
                historyLength: (getAgentThread(thread.id)?.history ?? []).length,
                turnCount: (getAgentThread(thread.id)?.turns ?? []).length,
                treeNodes: tree.length,
                frames: smokeFrames.length,
                chipAfterTurn,
              };
            },
            uiSend: async () => {
              const sent = await win.webContents.executeJavaScript(`(async () => {
                const area = document.querySelector('textarea');
                if (!area) return { sent: false };
                const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(area), 'value')?.set;
                if (setter) setter.call(area, '冒烟：确认走真实模型');
                area.dispatchEvent(new Event('input', { bubbles: true }));
                await new Promise((r) => setTimeout(r, 150));
                area.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true }));
                return { sent: true };
              })()`);
              if (!sent.sent) return sent;
              const deadline = Date.now() + 25000;
              let reply = '';
              while (Date.now() < deadline) {
                await sleep(300);
                reply = await win.webContents.executeJavaScript(
                  "document.body.innerText.includes('【mock 回复】') ? 'mock' : ''",
                );
                if (reply) break;
              }
              const status = await win.webContents.executeJavaScript(`(() => {
                // 对话区顶部那条横栏已移除（「事件流接收中」文案随之消失），
                // 现在判断是否仍在流式：输入栏的停止按钮是否存在，这才是真实信号。
                const streaming = Boolean(document.querySelector('[data-composer-stop]'));
                return { running: streaming, chars: document.body.innerText.length };
              })()`);
              return { sent: true, usedRealProvider: reply === 'mock', ...status };
            },
          });

          // 5b) 真实模式（agent-state 持久化线程）下新建对话 → 必须能切回旧对话
          const realThreadSwitchProbe = await win.webContents.executeJavaScript(`(async () => {
            const rows = () => [...document.querySelectorAll('[data-thread-id]')];
            const activeId = () =>
              rows().find((el) => el.getAttribute('data-thread-active') === 'true')?.getAttribute('data-thread-id') ?? null;
            const count0 = rows().length;
            document.querySelector('[data-new-thread]')?.click();
            for (let i = 0; i < 15; i += 1) {
              await new Promise((r) => setTimeout(r, 200));
              if (rows().length > count0) break;
            }
            const created = activeId();
            const others = rows().filter((el) => el.getAttribute('data-thread-id') !== created);
            if (!others.length) return { found: false, rowCount: rows().length, created };
            const target = others[0];
            const targetId = target.getAttribute('data-thread-id');
            target.click();
            for (let i = 0; i < 20; i += 1) {
              await new Promise((r) => setTimeout(r, 200));
              if (activeId() === targetId) break;
            }
            return {
              found: true,
              rowCount: rows().length,
              created,
              targetId,
              afterSwitch: activeId(),
              moved: activeId() === targetId,
            };
          })()`);

          smokeUpstream?.kill();

          const finalState = snapshotState();

          // 5) 关窗竞态回归：销毁窗口后 mock 仍可能继续吐事件，主进程不得出现未捕获异常。
          // 这正是打包版第一次崩溃的位置（Object has been destroyed）。
          win.destroy();
          await sleep(900);

          const result = {
            screenshot,
            floatingScreenshot,
            lightScreenshot,
            ui,
            lightUi,
            closeRaceErrors: mainErrors.slice(),
            composerProbe,
            contextProbe,
            projectProbe,
            mcpProbe,
            overlayProbe,
            menusProbe,
            threadPinProbe,
            threadMgmtProbe,
            selectionScreenshot,
            browserProbe,
            browserToolsProbe,
            browserScreenshot,
            browserContentScreenshot,
            settingsProbe,
            modelFormProbe,
            providerSwitchProbe,
            newThreadProbe,
            threadSwitchProbe,
            realThreadSwitchProbe,
            modelProbe,
            settingsDiag,
            settingsScreenshot,
            themeChroma: { dark: darkChroma, light: lightChroma },
            floatingProbe: {
              on: floatingOn,
              off: floatingOff,
              floatSize: { width: floatBounds.width, height: floatBounds.height },
              restSize: { width: restBounds.width, height: restBounds.height },
              restoredSize: { width: restoredBounds.width, height: restoredBounds.height },
            },
            pinProbe: { on: pinOn, off: pinOff, raw },
            ...finalState,
          };
          // 黑白门禁：两个主题都必须零彩色像素（阈值 8/255，肉眼不可见级别）
          result.monochrome =
            darkChroma.chromaticPixels === 0 && lightChroma.chromaticPixels === 0;
          if (!result.monochrome) exitCode = 1;
          process.stdout.write(`SMOKE_RESULT ${JSON.stringify(result)}\n`);
        } catch (error) {
          process.stdout.write(`SMOKE_ERROR ${String(error)}\n`);
          exitCode = 1;
        } finally {
          // 兜底：app.exit 偶发被挂住（mock 子进程仍持有句柄），再补一刀硬退出，
          // 避免残留进程一直在后台渲染、占 GPU。
          setTimeout(() => process.exit(exitCode), 1200);
          app.exit(exitCode);
        }
      }, Number(process.env.SMOKE_DELAY ?? 5200));
    });
  }
}

app.whenReady().then(() => {
  server = startAppServer();
  createWindow();

  ipcMain.handle('app-server:request', (_event, { method, params }) => handleRequest(method, params));

  initAgentState(app.getPath('userData'));
  initMcp(app.getPath('userData'));
  initChangeLog(app.getPath('userData'));
  setChangeRecorder(recordChange);
  // DSH 插件声明：开发态扫仓库 plugins/，打包态扫 resources/plugins（打包时随 extraResource 落盘）。
  // 另外允许用户把自己的插件放进 userData/plugins，两者按 id 去重。
  initPlugins({
    dirs: [
      app.isPackaged ? join(process.resourcesPath, 'plugins') : resolve(ROOT, '..', '..', 'plugins'),
      join(app.getPath('userData'), 'plugins'),
    ],
    userDataDir: app.getPath('userData'),
  });
  // 浏览器多开：恢复上次的窗口列表（每个窗口的 partition 与指纹都持久化）
  initBrowserSessions({ userDataDir: app.getPath('userData') });

  // 浏览器窗口：多开的创建 / 关闭 / 切换 / 列表
  ipcMain.handle('browser/session/list', () => ({ ok: true, ...browserSessionsView() }));
  ipcMain.handle('browser/session/create', (_event, payload) => {
    try {
      const result = createBrowserSession({
        url: String(payload?.url ?? 'about:blank'),
        label: String(payload?.label ?? ''),
        presetId: String(payload?.preset ?? ''),
      });
      return result.ok ? { ok: true, ...result.view } : { ok: false, error: result.error, ...browserSessionsView() };
    } catch (error) {
      return { ok: false, error: errorText(error), ...browserSessionsView() };
    }
  });
  ipcMain.handle('browser/session/close', (_event, id) => {
    const result = closeBrowserSession(String(id ?? ''));
    return result.ok ? { ok: true, ...result.view } : { ok: false, error: result.error, ...browserSessionsView() };
  });
  ipcMain.handle('browser/session/activate', (_event, id) => {
    const result = activateBrowserSession(String(id ?? ''));
    return result.ok ? { ok: true, ...result.view } : { ok: false, error: result.error, ...browserSessionsView() };
  });
  // 渲染层把导航结果与标题回写，browser_tabs 才能报出真实页面
  ipcMain.handle('browser/session/sync', (_event, payload) => {
    updateBrowserSession(String(payload?.id ?? ''), {
      url: payload?.url,
      title: payload?.title,
    });
    return { ok: true };
  });
  ipcMain.handle('browser/session/ensure', () => {
    // 界面第一次打开浏览器页签时保证至少有一个窗口
    if (listBrowserSessions().length > 0) {
      broadcastBrowserSessions();
      return { ok: true, ...browserSessionsView() };
    }
    const result = createBrowserSession({ url: 'about:blank', label: '窗口 1' });
    return result.ok ? { ok: true, ...result.view } : { ok: false, error: result.error, ...browserSessionsView() };
  });

  // 审阅页：列出可决策的 hunk / 逐 hunk 接受或拒绝 / 整文件回滚 / 全盘接受
  ipcMain.handle('review:list', () => ({ ok: true, changes: listChanges() }));
  ipcMain.handle('review:decide', (_event, payload) =>
    decideHunks(String(payload?.id ?? ''), payload?.decisions ?? {}),
  );
  ipcMain.handle('review:rollback', (_event, id) => rollbackChange(String(id ?? '')));
  ipcMain.handle('review:accept-all', (_event, id) => acceptAll(String(id ?? '')));

  ipcMain.handle('mcp:list', () => ({ servers: listMcpServers() }));
  ipcMain.handle('mcp:add', (_event, input) => {
    try {
      return { ok: true, server: addMcpServer(input) };
    } catch (error) {
      return { ok: false, error: errorText(error) };
    }
  });
  ipcMain.handle('mcp:remove', (_event, id) => {
    removeMcpServer(String(id ?? ''));
    return { ok: true, servers: listMcpServers() };
  });
  ipcMain.handle('mcp:toggle', (_event, payload) => {
    try {
      setMcpEnabled(String(payload?.id ?? ''), Boolean(payload?.enabled));
      return { ok: true, servers: listMcpServers() };
    } catch (error) {
      return { ok: false, error: errorText(error) };
    }
  });
  ipcMain.handle('mcp:connect', async (_event, id) => {
    try {
      const snapshot = await connectMcp(String(id ?? ''));
      return { ok: true, snapshot, servers: listMcpServers() };
    } catch (error) {
      return { ok: false, error: errorText(error), servers: listMcpServers() };
    }
  });
  ipcMain.handle('mcp:probe', async (_event, input) => {
    try {
      return { ok: true, ...(await probeMcp(input)) };
    } catch (error) {
      return { ok: false, error: errorText(error) };
    }
  });

  // DSH 插件：声明列表 / 启用停用 / 用 MCP 入口真正接上工具
  ipcMain.handle('plugins:list', () => {
    try {
      return { ok: true, plugins: listPlugins() };
    } catch (error) {
      return { ok: false, plugins: [], error: errorText(error) };
    }
  });
  ipcMain.handle('plugins:toggle', (_event, payload) => {
    try {
      return {
        ok: true,
        plugins: setPluginEnabled(String(payload?.id ?? ''), Boolean(payload?.enabled)),
      };
    } catch (error) {
      return { ok: false, plugins: listPlugins(), error: errorText(error) };
    }
  });
  ipcMain.handle('plugins:connect', async (_event, id) => {
    const result = await connectPlugin(String(id ?? ''));
    return { ...result, servers: listMcpServers(), plugins: listPlugins() };
  });

  // 只允许 http(s)：防止 file:// 借浏览页读本机文件
  ipcMain.handle('shell:open-external', async (_event, url) => {
    const target = String(url ?? '');
    if (!/^https?:\/\//i.test(target)) return { ok: false };
    await shell.openExternal(target);
    return { ok: true };
  });

  ipcMain.handle('approval:respond', (_event, { id, verdict }) => {
    const settle = pendingApprovals.get(id);
    if (!settle) return { ok: false };
    settle(verdict === 'allow' ? 'allow' : 'deny');
    return { ok: true };
  });

  ipcMain.handle('thread/rename', (_event, payload) => {
    const view = renameAgentThread(String(payload?.threadId ?? ''), payload?.title);
    return view ? { ok: true, thread: view } : { ok: false, reason: 'unknown-thread' };
  });

  ipcMain.handle('thread/delete', (_event, payload) => {
    const ids = Array.isArray(payload?.threadIds) ? payload.threadIds : [];
    if (ids.length === 0) return { ok: false, reason: 'no-ids' };
    const result = deleteAgentThreads(ids);
    // 一条都没删到（Mock 线程不在持久化里）→ 明确告知，别把持久化列表回灌给渲染层
    if (result.removed === 0) return { ok: false, reason: 'unknown-thread' };
    return { ok: true, ...result };
  });

  ipcMain.handle('thread/pin', (_event, payload) => {
    const view = setAgentPinned(String(payload?.threadId ?? ''), Boolean(payload?.pinned));
    // Mock 模式的线程不在本地持久化里：明确告知，让渲染层保留本地置顶，不回滚
    return view ? { ok: true, thread: view } : { ok: false, reason: 'unknown-thread' };
  });

  // 手动排序：把 threadId 移到 beforeId 之前（beforeId 为空 = 末尾）
  ipcMain.handle('thread/move', (_event, payload) => {
    const threads = moveAgentThread({
      id: String(payload?.threadId ?? ''),
      beforeId: payload?.beforeId ? String(payload.beforeId) : null,
    });
    return threads ? { ok: true, threads } : { ok: false, reason: 'unknown-thread' };
  });

  ipcMain.handle('workspace:pick', async (_event, payload) => {
    const result = await dialog.showOpenDialog(win, {
      title: '选择项目目录',
      properties: ['openDirectory', 'createDirectory'],
    });
    if (result.canceled || !result.filePaths[0]) return { canceled: true };
    const dir = result.filePaths[0];
    const targetId = String(payload?.threadId ?? lastActiveThreadId ?? '');
    if (!targetId) return { canceled: false, path: dir, bound: false };
    const thread = setAgentWorkspace(targetId, dir);
    return { canceled: false, path: dir, bound: Boolean(thread) };
  });

  ipcMain.handle('workspace:set', (_event, { threadId, path }) => {
    // 项目路径可能是 ~/... 形式，统一展开成绝对路径再校验
    const raw = String(path ?? '');
    const target = raw.startsWith('~/') || raw.startsWith('~\\')
      ? join(homedir(), raw.slice(2))
      : raw;
    if (!target || !existsSync(target) || !statSync(target).isDirectory()) {
      return { ok: false, reason: 'not-a-directory' };
    }
    const thread = setAgentWorkspace(String(threadId ?? ''), target);
    // 区分两种失败：目录本身不可用 vs 这个线程不在持久化里（Mock 会话）
    return thread ? { ok: true, path: thread.workspace } : { ok: false, reason: 'unknown-thread' };
  });

  ipcMain.handle('workspace:thread', (_event, { threadId }) => {
    const thread = getAgentThread(String(threadId ?? ''));
    return { workspace: thread?.workspace ?? null };
  });

  ipcMain.handle('workspace:tree', (_event, { threadId }) => {
    const thread = getAgentThread(String(threadId ?? ''));
    if (!thread?.workspace) return { ok: false, reason: 'no-workspace', tree: [] };
    const tree = workspaceTree(thread.workspace, 3, 400);
    if (!tree) return { ok: false, reason: 'missing', tree: [] };
    return { ok: true, workspace: thread.workspace, tree };
  });

  // 输入栏 @ 上下文：给一份更深的扁平文件清单，供即时过滤（不把目录塞进搜索结果）
  ipcMain.handle('workspace:files', (_event, { threadId }) => {
    const thread = getAgentThread(String(threadId ?? ''));
    if (!thread?.workspace) return { ok: false, reason: 'no-workspace', files: [] };
    const tree = workspaceTree(thread.workspace, 6, 3000);
    if (!tree) return { ok: false, reason: 'missing', files: [] };
    return {
      ok: true,
      workspace: thread.workspace,
      files: tree.filter((node) => !node.dir).map((node) => ({ path: node.path, name: node.name })),
    };
  });

  // @ 引用的文件正文。走与 Agent 工具同一套路径沙箱，拒绝绝对路径 / .. / 符号链接逃逸。
  ipcMain.handle('workspace:read', (_event, { threadId, path }) => {
    const thread = getAgentThread(String(threadId ?? ''));
    if (!thread?.workspace) return { ok: false, reason: 'no-workspace', error: '当前会话还没有绑定工作区' };
    const resolved = safePath(thread.workspace, String(path ?? ''));
    if (!resolved.ok) return { ok: false, error: resolved.error };
    try {
      const size = statSync(resolved.path).size;
      if (size > 2 * 1024 * 1024) {
        return { ok: false, error: '文件超过 2 MiB，请让 Agent 用 read_file 分段读取' };
      }
      const text = readFileSync(resolved.path, 'utf8');
      return { ok: true, path: resolved.rel, text: text.slice(0, 65536), truncated: text.length > 65536 };
    } catch (error) {
      return { ok: false, error: errorText(error) };
    }
  });

  ipcMain.handle('model:state', () => ({ ...publicConfig(), realReady: isRealReady() }));

  // 全局设置：思考强度 / 权限档位 / 上下文窗口 / 对话引擎
  ipcMain.handle('model:save', (_event, patch) => {
    const next = saveGlobalSettings(patch ?? {});
    return { ...next, realReady: isRealReady() };
  });

  // 提供商增删改查：每个提供商自带独立密钥，互不覆盖
  ipcMain.handle('model:provider-save', (_event, payload) => {
    try {
      const result = saveProvider(payload ?? {});
      return {
        ok: true,
        config: { ...result.config, realReady: isRealReady() },
        providerId: result.providerId,
      };
    } catch (error) {
      return { ok: false, error: errorText(error) };
    }
  });
  ipcMain.handle('model:provider-remove', (_event, payload) => {
    try {
      const config = removeProvider(String(payload?.id ?? ''));
      return { ok: true, config: { ...config, realReady: isRealReady() } };
    } catch (error) {
      return { ok: false, error: errorText(error) };
    }
  });
  ipcMain.handle('model:provider-select', (_event, payload) => {
    try {
      const config = selectProvider(String(payload?.id ?? ''));
      return { ok: true, config: { ...config, realReady: isRealReady() } };
    } catch (error) {
      return { ok: false, error: errorText(error) };
    }
  });

  // 连通性测试：测指定提供商，用它自己的密钥（不传 id 则测当前生效的）
  ipcMain.handle('model:test', async (_event, payload) => {
    try {
      const providerId = String(payload?.providerId ?? '');
      const provider = providerId
        ? loadConfig().providers.find((item) => item.id === providerId)
        : null;
      const active = requestConfig();
      if (!provider && !active) throw new Error('没有可测试的提供商');
      const kind = provider?.kind ?? active.kind;
      const baseUrl = provider?.baseUrl ?? active.baseUrl;
      const model = payload?.model ?? active.model;
      const key = provider
        ? providerKey(provider.id)
        : active.apiKey;
      const message = await testConnection({ kind, baseUrl, model, apiKey: key });
      return { ok: true, message, encryptionAvailable: encryptionAvailable() };
    } catch (error) {
      return { ok: false, error: errorText(error) };
    }
  });

  // 清除某个提供商的密钥（省略 id 则清当前生效的）
  ipcMain.handle('model:clear', (_event, payload) => {
    try {
      const providerId = String(payload?.providerId ?? '') || loadConfig().activeProviderId;
      const result = saveProvider({ id: providerId, apiKey: '' });
      return { ok: true, config: { ...result.config, realReady: isRealReady() } };
    } catch (error) {
      return { ok: false, error: errorText(error) };
    }
  });

  // 把模型加入指定提供商下
  ipcMain.handle('model:add', (_event, entry) => {
    try {
      const result = addProviderModels({
        providerId: String(entry?.providerId ?? ''),
        models: [entry?.model ?? ''],
      });
      return { ok: true, config: { ...result.config, realReady: isRealReady() } };
    } catch (error) {
      return { ok: false, error: errorText(error) };
    }
  });

  // 切换模型：连带切换提供商，落位到该提供商的密钥
  ipcMain.handle('model:select', (_event, payload) => {
    try {
      const config = selectModel({
        providerId: String(payload?.providerId ?? ''),
        model: String(payload?.model ?? ''),
      });
      return { ok: true, config: { ...config, realReady: isRealReady() } };
    } catch (error) {
      return { ok: false, error: errorText(error) };
    }
  });

  ipcMain.handle('model:remove-saved', (_event, payload) => {
    try {
      const config = removeProviderModel({
        providerId: String(payload?.providerId ?? ''),
        model: String(payload?.model ?? ''),
      });
      return { ok: true, config: { ...config, realReady: isRealReady() } };
    } catch (error) {
      return { ok: false, error: errorText(error) };
    }
  });

  // 允许用表单里尚未保存的值去拉列表：用户往往先想看有哪些模型再决定保存
  ipcMain.handle('model:list', async (_event, override) => {
    const active = requestConfig();
    const provider = override?.providerId
      ? loadConfig().providers.find((item) => item.id === override.providerId)
      : null;
    const kind = override?.kind ?? provider?.kind ?? active?.kind ?? 'openai-compatible';
    const baseUrl = String(
      override?.baseUrl ?? provider?.baseUrl ?? active?.baseUrl ?? '',
    )
      .trim()
      .replace(/\/+$/, '');
    const key = String(override?.apiKey ?? '').trim() || (provider ? providerKey(provider.id) : active?.apiKey);
    try {
      const models = await listModels({ kind, baseUrl, apiKey: key });
      return { ok: true, models, kind };
    } catch (error) {
      return { ok: false, error: errorText(error) };
    }
  });

  // 管理弹窗的「检测可用模型」：拉一次端点清单并并入本地目录，之后开关可离线调整。
  ipcMain.handle('model:discover', async (_event, override) => {
    const active = requestConfig();
    const provider = override?.providerId
      ? loadConfig().providers.find((item) => item.id === override.providerId)
      : null;
    const kind = override?.kind ?? provider?.kind ?? active?.kind ?? 'openai-compatible';
    const baseUrl = String(
      override?.baseUrl ?? provider?.baseUrl ?? active?.baseUrl ?? '',
    )
      .trim()
      .replace(/\/+$/, '');
    const key = String(override?.apiKey ?? '').trim() || (provider ? providerKey(provider.id) : active?.apiKey);
    try {
      const models = await listModels({ kind, baseUrl, apiKey: key });
      // 检测到的模型归到「本次检测的那个提供商」下：同一 baseUrl 挂两个提供商也能各自成组
      const targetId = provider?.id ?? active?.providerId;
      const result = addProviderModels({
        providerId: targetId,
        models,
      });
      return {
        ok: true,
        models,
        added: result.added,
        total: result.total,
        config: { ...result.config, realReady: isRealReady() },
      };
    } catch (error) {
      return { ok: false, error: errorText(error) };
    }
  });

  ipcMain.handle('model:visibility', (_event, input) => {
    try {
      const config = setModelVisibility(input ?? {});
      return { ok: true, config: { ...config, realReady: isRealReady() } };
    } catch (error) {
      return { ok: false, error: errorText(error) };
    }
  });

  ipcMain.handle('window:state', () => snapshotState());

  ipcMain.handle('window:always-on-top', (_event, value) => applyAlwaysOnTop(value));

  ipcMain.handle('window:floating', (_event, value) => applyFloating(value));

  ipcMain.handle('window:minimize', () => win?.minimize());
  ipcMain.handle('window:toggle-maximize', () => {
    if (!win) return false;
    if (win.isMaximized()) win.unmaximize();
    else win.maximize();
    return win.isMaximized();
  });
  ipcMain.handle('window:close', () => win?.close());

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  // 冒烟要自己控制退出时机（关窗竞态测试需要在窗口销毁后继续观察 900ms）
  if (SMOKE) return;
  if (process.platform !== 'darwin') app.quit();
});

app.on('before-quit', () => {
  quitting = true;
  closeAllMcp();
  server?.stdin.end();
  server?.kill();
});
