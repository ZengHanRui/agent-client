import { BrowserWindow, app, dialog, ipcMain, shell } from 'electron';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import { appendFileSync, existsSync, readFileSync, statSync, watch, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { applyTopmost } from './topmost.mjs';
import { initMainLog, logMain } from './main-log.mjs';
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
import { safePath, setChangeRecorder, setScanBinary, setShellBinary, workspaceTree, workspaceTreeNative } from './agent/tools.mjs';
import { isAllowedExternalUrl } from './url-guard.mjs';
import { runBrowserTool, setBrowserEmitter } from './agent/browser.mjs';
import { closeAiShell, closeAllAiShells, configureAiShell } from './agent/ai-shell.mjs';
import { closeNativeCore, configureNativeCore } from './agent/native-core.mjs';
import { closeNativeScan } from './agent/native-scan.mjs';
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
  startAll as startAllMcp,
} from './mcp/manager.mjs';
import {
  connectPlugin,
  initPlugins,
  listPlugins,
  setPluginEnabled,
} from './plugins.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
// 版本号单一来源：apps/desktop/package.json（打包后在 app.asar/package.json）
const APP_VERSION = String(createRequire(import.meta.url)('../package.json').version ?? '0.0.0');
const ROOT = resolve(__dirname, '..');
// 原生扫描器：打包态在 resources/bin，开发态在 native/bin；不存在就自动走 JS 实现
setScanBinary(
  app.isPackaged
    ? join(process.resourcesPath, 'bin', 'agentscan.exe')
    : join(ROOT, 'native', 'bin', 'agentscan.exe'),
);
// 内置 Rust shell：打包态 resources/bin，开发态 native/bin；缺失时 run_command 回落系统 shell
const SHELL_BIN = app.isPackaged
  ? join(process.resourcesPath, 'bin', 'agentshell.exe')
  : join(ROOT, 'native', 'bin', 'agentshell.exe');
setShellBinary(SHELL_BIN);
// AI 的 run_command 走每线程常驻的 agentshell --serve 会话（cwd / env 跨调用保持）
configureAiShell(SHELL_BIN);
// 原生计算核心（diff / rebuild / read）：打包态 resources/bin，开发态 native/bin；
// 缺失时各调用点自动回落纯 JS 实现
configureNativeCore(
  app.isPackaged
    ? join(process.resourcesPath, 'bin', 'agentcore.exe')
    : join(ROOT, 'native', 'bin', 'agentcore.exe'),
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

// ── 界面缩放（文字大小）：持久化在 userData/ui-settings.json，启动时直接作为窗口初始 zoomFactor ──
const UI_SCALE_MIN = 0.8;
const UI_SCALE_MAX = 1.6;
function clampUiScale(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 1;
  return Math.min(UI_SCALE_MAX, Math.max(UI_SCALE_MIN, Math.round(n * 100) / 100));
}
function readUiScale() {
  try {
    const raw = JSON.parse(readFileSync(join(app.getPath('userData'), 'ui-settings.json'), 'utf8'));
    return clampUiScale(raw?.uiScale ?? 1);
  } catch {
    return 1;
  }
}
function writeUiScale(uiScale) {
  try {
    writeFileSync(
      join(app.getPath('userData'), 'ui-settings.json'),
      `${JSON.stringify({ uiScale }, null, 2)}\n`,
      'utf8',
    );
  } catch {
    /* 写不进去不影响当前会话 */
  }
}

// ── 工作区实时监听：右栏文件列表不靠刷新按钮，文件变化后自动更新 ──
let workspaceWatcher = null;
let workspaceWatchTimer = null;
let watchedWorkspace = null;

function stopWorkspaceWatcher() {
  if (workspaceWatchTimer) {
    clearTimeout(workspaceWatchTimer);
    workspaceWatchTimer = null;
  }
  try {
    workspaceWatcher?.close();
  } catch {
    /* 已关闭 */
  }
  workspaceWatcher = null;
  watchedWorkspace = null;
}

/**
 * 监听当前工作区的文件变化（Windows 下 fs.watch recursive 可用），250ms 去抖后
 * 发 `workspace/changed` 事件给渲染层，文件树自动重载。工作区目录被删/不可监听时静默放弃。
 */
function watchWorkspace(workspace) {
  if (!workspace) {
    stopWorkspaceWatcher();
    return;
  }
  if (watchedWorkspace === workspace && workspaceWatcher) return;
  stopWorkspaceWatcher();
  try {
    const watcher = watch(workspace, { recursive: true }, () => {
      if (workspaceWatchTimer) clearTimeout(workspaceWatchTimer);
      workspaceWatchTimer = setTimeout(() => {
        workspaceWatchTimer = null;
        sendToRenderer('app-server:event', {
          jsonrpc: '2.0',
          method: 'workspace/changed',
          params: { workspace },
        });
      }, 250);
    });
    watcher.on('error', () => {
      if (workspaceWatcher === watcher) stopWorkspaceWatcher();
    });
    workspaceWatcher = watcher;
    watchedWorkspace = workspace;
  } catch {
    workspaceWatcher = null;
    watchedWorkspace = null;
  }
}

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
  logMain('error', 'uncaughtException:', text);
  try {
    appendFileSync(join(app.getPath('userData'), 'main-error.log'), `${new Date().toISOString()} ${text}\n`);
  } catch {
    /* 日志写不进去也不能再抛 */
  }
  sendToRenderer('app-server:event', { method: 'app-server/error', params: { message: text } });
});

process.on('unhandledRejection', (reason) => {
  const text = reason?.stack ?? String(reason);
  mainErrors.push(text);
  process.stderr.write(`[desktop] unhandledRejection: ${text}\n`);
  logMain('error', 'unhandledRejection:', text);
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
  // Mock app-server 按需启动：真实模式与只走本地 IPC 的启动阶段完全不需要这个子进程，
  // 懒启动省掉每次开客户端都起一个 Electron-as-node 子进程的开销（冷启动几百毫秒）
  if (!server) server = startAppServer();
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
    if (hooks.replyMenuProbe) result.replyMenu = await hooks.replyMenuProbe();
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

/**
 * 新会话继承工作目录。
 *
 * 为什么需要：工作区是「按线程」存的（thread.workspace），新建对话默认 workspace=null，
 * 而 runtime 在 workspace 为空时不下发文件/命令工具 —— 用户在默认项目下点「+」开新对话，
 * 问 AI「帮我创建个文件」，AI 根本没有 write_file 可用，只能回「无法创建文件」。
 * 继承顺序：同项目最近活跃的带目录线程 → 任意带目录线程 → 本进程最近一次绑定的目录。
 */
let lastBoundWorkspace = null;
function inheritedWorkspace(projectId) {
  const threads = listAgentThreads();
  const sameProject = threads.find((item) => item.workspace && (!projectId || item.projectId === projectId));
  if (sameProject?.workspace) return sameProject.workspace;
  const any = threads.find((item) => item.workspace);
  if (any?.workspace) return any.workspace;
  return lastBoundWorkspace;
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
/**
 * 把主界面某个对话的最近内容整理成纯文本，供侧聊引用。
 * 优先用主进程里的真实 thread 历史（含工具调用与文件改动），比渲染层传来的片段完整。
 */
function sideChatTranscript(threadId, fallback = '') {
  let thread = null;
  if (threadId) {
    try {
      thread = getAgentThread(String(threadId));
    } catch {
      thread = null;
    }
  }
  const lines = [];
  const turns = Array.isArray(thread?.turns) ? thread.turns.slice(-6) : [];
  for (const turn of turns) {
    for (const item of turn.items ?? []) {
      if (item.type === 'message' && String(item.text ?? '').trim()) {
        lines.push(`${item.role === 'user' ? '用户' : '助手'}：${String(item.text).trim()}`);
      } else if (item.type === 'command') {
        lines.push(`命令：${item.command} → ${String(item.output ?? '').replace(/\s+/g, ' ').slice(0, 400)}`);
      } else if (item.type === 'file_change') {
        lines.push(`文件改动：${item.path}（+${item.additions ?? 0} −${item.deletions ?? 0}）`);
      }
    }
  }
  let text = lines.join('\n');
  if (!text.trim()) text = String(fallback ?? '');
  if (text.length > 9000) text = `…（更早内容已截断）\n${text.slice(-9000)}`;
  return { text, title: thread?.title ?? '', workspace: thread?.workspace ?? null };
}

async function runSideChat(params) {
  const id = String(params?.id ?? `side_${Date.now().toString(36)}`);
  const messages = Array.isArray(params?.messages) ? params.messages : [];
  const transcript = sideChatTranscript(params?.threadId, params?.context);
  const context = transcript.text.slice(0, 9000);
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
            '你是侧栏助手，已连接主界面的当前对话：能看到它的最近消息、执行过的命令与文件改动。',
            '回答关于主对话、代码或改动的局部问题；只给结论与必要依据，不写文件、不执行命令、不改动主回合。',
            '输出风格：高效务实，最少文字承载最多信息；先给结论，再给依据，不要寒暄与套话。',
            transcript.title ? `主对话标题：${transcript.title}` : '',
            transcript.workspace ? `当前工作区：${transcript.workspace}` : '',
            context
              ? `主界面当前对话内容（最近几轮，已截断）：\n<conversation>\n${context}\n</conversation>`
              : '主界面当前对话还没有内容。',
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
  // 握手是静态能力声明，本地直接回：渲染层启动时的第一个请求不必等 app-server 子进程
  if (method === 'initialize') {
    return {
      serverInfo: { name: 'agent-client', version: APP_VERSION },
      capabilities: { threads: true, turns: true, streaming: true, workbench: true },
    };
  }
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
      const created = createAgentThread({
        title: params?.title,
        projectId: params?.projectId,
        workspace: params?.workspace ?? inheritedWorkspace(String(params?.projectId ?? '')),
      });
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
    // 打包态任务栏/窗口图标来自 exe 资源（打包时写入 build/icon.ico）；开发态显式指定
    icon: app.isPackaged ? undefined : join(ROOT, 'build', 'icon.png'),
    webPreferences: {
      preload: join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      // 用户自定义的文字大小（整个界面缩放）：启动第一帧就按保存值渲染，避免闪一下再放大
      zoomFactor: readUiScale(),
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
    // 只放行 http(s)：页面里任何自定义协议（bitbrowser://、weixin://、ms-*: 等）
    // 交给 shell.openExternal 都会触发 Windows 的「你的设备需要一个新应用才能打开此链接」弹窗，
    // 而且挡掉它没有任何损失——之前这里漏了白名单，打开抖音时就被页面弹了一次。
    if (isAllowedExternalUrl(url)) void shell.openExternal(url);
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
      if (isAllowedExternalUrl(url)) void shell.openExternal(url);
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
      setTimeout(() => {
        // smoke 模块只在冒烟模式才加载（约 1250 行），不拖慢正常启动的模块解析
        void import('./smoke.mjs').then(({ runSmoke }) =>
          runSmoke({
            win,
            ROOT,
            sleep,
            captureWithRetry,
            measureChroma,
            ensureMockUpstream,
            switchTheme,
            applyFloating,
            applyAlwaysOnTop,
            snapshotState,
            runModelProbe,
            runBrowserTool,
            requestConfig,
            saveGlobalSettings,
            setAgentWorkspace,
            createAgentThread,
            getAgentThread,
            threadView,
            workspaceTree,
            startRealTurn,
            sendToRenderer,
            smokeFrames,
            mainErrors,
            getLastActiveThreadId: () => lastActiveThreadId,
            errorText,
            addMcpServer,
            connectMcp,
            callMcpTool,
            removeMcpServer,
          }),
        );
      }, Number(process.env.SMOKE_DELAY ?? 5200));
    });
  }
}

app.whenReady().then(() => {
  // 先建窗口开始加载页面（启动耗时大头是渲染层首屏）；日志随后初始化，
  // Mock app-server 改成按需懒启动（见 request()），正常启动不再起那个子进程
  createWindow();
  initMainLog(join(app.getPath('userData'), 'logs'));

  ipcMain.handle('app-server:request', (_event, { method, params }) => handleRequest(method, params));

  // 文字大小（界面缩放）：主进程的 ui-settings.json 是唯一真源（启动时已作为 zoomFactor 生效）
  ipcMain.handle('ui:get-zoom', () => ({ factor: readUiScale() }));
  ipcMain.handle('ui:set-zoom', (_event, payload) => {
    const factor = clampUiScale(payload?.factor);
    writeUiScale(factor);
    try {
      if (win && !win.isDestroyed()) win.webContents.setZoomFactor(factor);
    } catch {
      /* 窗口已销毁：下次启动会按保存值生效 */
    }
    return { ok: true, factor };
  });

  initAgentState(app.getPath('userData'));
  initMcp(app.getPath('userData'), {
    builtinDir: app.isPackaged ? join(process.resourcesPath, 'builtin-mcp') : join(ROOT, 'builtin-mcp'),
  });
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
  // 所有 MCP 默认启动：内置 + 用户添加的已启用服务器随应用启动并行拉起（不阻塞首屏）；
  // 声明了 MCP 入口的已启用插件也自动接入并连接。
  void startAllMcp()
    .then((results) => {
      for (const item of results) {
        if (!item.ok) process.stderr.write(`[mcp] ${item.name} 启动失败：${String(item.error).slice(0, 200)}\n`);
      }
    })
    .catch((error) => process.stderr.write(`[mcp] 自动启动异常：${errorText(error)}\n`));
  for (const plugin of listPlugins()) {
    if (plugin.enabled && plugin.mcp) {
      void connectPlugin(plugin.id).catch(() => {});
    }
  }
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
    if (!isAllowedExternalUrl(target)) return { ok: false };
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
    for (const id of ids) closeAiShell(String(id));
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
    lastBoundWorkspace = dir;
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
    if (thread) lastBoundWorkspace = target;
    // 区分两种失败：目录本身不可用 vs 这个线程不在持久化里（Mock 会话）
    return thread ? { ok: true, path: thread.workspace } : { ok: false, reason: 'unknown-thread' };
  });

  ipcMain.handle('workspace:thread', (_event, { threadId }) => {
    const thread = getAgentThread(String(threadId ?? ''));
    if (thread?.workspace) watchWorkspace(thread.workspace);
    return { workspace: thread?.workspace ?? null };
  });

  ipcMain.handle('workspace:tree', async (_event, { threadId }) => {
    const thread = getAgentThread(String(threadId ?? ''));
    if (!thread?.workspace) return { ok: false, reason: 'no-workspace', tree: [] };
    watchWorkspace(thread.workspace);
    // 原生 tree（子进程）优先：主进程不再被同步 readdirSync 卡住；失败回落 JS
    const tree = (await workspaceTreeNative(thread.workspace, 3, 400)) ?? workspaceTree(thread.workspace, 3, 400);
    if (!tree) return { ok: false, reason: 'missing', tree: [] };
    return { ok: true, workspace: thread.workspace, tree };
  });

  // 输入栏 @ 上下文：给一份更深的扁平文件清单，供即时过滤（不把目录塞进搜索结果）
  ipcMain.handle('workspace:files', async (_event, { threadId }) => {
    const thread = getAgentThread(String(threadId ?? ''));
    if (!thread?.workspace) return { ok: false, reason: 'no-workspace', files: [] };
    const tree = (await workspaceTreeNative(thread.workspace, 6, 3000)) ?? workspaceTree(thread.workspace, 6, 3000);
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
  closeAllAiShells();
  closeNativeCore();
  closeNativeScan();
  stopWorkspaceWatcher();
  server?.stdin.end();
  server?.kill();
});
