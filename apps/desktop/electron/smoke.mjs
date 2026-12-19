import { app, webContents } from 'electron';
import { mkdirSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

/**
 * --smoke 模式的全部 UI 探针与断言（从 main.mjs 拆出）。
 * ctx 显式传入主进程内部的窗口状态、探针函数与运行时依赖；行为与原实现保持一致：
 * 输出 SMOKE_RESULT / SMOKE_ERROR 到 stdout，并用 app.exit 退出。
 */
export async function runSmoke(ctx) {
  const {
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
    getLastActiveThreadId,
    errorText,
    addMcpServer,
    connectMcp,
    callMcpTool,
    removeMcpServer,
  } = ctx;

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
            const beforeActive = activeId();
            // 必须点「另一个」项目：点当前已选项目本来就该什么都不变
            const target = rows[rows.length - 1];
            const projectId = target.getAttribute('data-project-id');
            const before = performance.now();
            target.dispatchEvent(new MouseEvent('click', { bubbles: true }));
            await new Promise((r) => setTimeout(r, 1200));
            const notice = document.querySelector('[data-stream-notice]');
            const afterIds = threadIds();
            // 侧栏只显示当前项目的会话：切完项目后列表里不能出现别的项目的线程
            const activeThreadIds = [...document.querySelectorAll('[data-thread-id]')].map((el) =>
              el.getAttribute('data-thread-id'),
            );
            const projectOf = {};
            for (const el of [...document.querySelectorAll('[data-thread-id]')]) {
              projectOf[el.getAttribute('data-thread-id')] = el.getAttribute('data-thread-project') ?? null;
            }
            return {
              found: true,
              projectId,
              afterThreadIds: activeThreadIds,
              afterProjects: [...new Set(Object.values(projectOf))],
              elapsedMs: Math.round(performance.now() - before),
              notice: notice ? notice.textContent.trim() : null,
              // 点项目必须真的换对话：要么切到该项目已有对话，要么新建一条
              beforeActive,
              afterActive: activeId(),
              switched: activeId() !== beforeActive,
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
            // 侧栏现在只显示当前项目的会话：先切到会话最多的项目，保证「删一条 + 批量删两条」都有得删
            for (const btn of [...document.querySelectorAll('[data-project-id]')]) {
              if (rows().length >= 3) break;
              btn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
              await wait(500);
            }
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
              // 权限档位必须能从 requestConfig() 里读到：漏了它，界面选「自动」也会落回 build 弹审批，
              // browser_open 会被直接拒（用户侧表现：「打开浏览器的请求被拒绝了」）。
              saveGlobalSettings({ permissionMode: 'auto' });
              const configPermissionMode = requestConfig()?.permissionMode ?? null;
              saveGlobalSettings({ permissionMode: 'build' });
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
                permissionModeFromConfig: configPermissionMode,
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
            // 侧栏只显示当前项目的会话：当前项目会话不够两条时，先切到有会话的项目
            const ensureTwo = async () => {
              if (rows().length >= 2) return;
              for (const btn of [...document.querySelectorAll('[data-project-id]')]) {
                btn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
                await new Promise((r) => setTimeout(r, 500));
                if (rows().length >= 2) return;
              }
            };
            await ensureTwo();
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
              const activeThreadId = getLastActiveThreadId();
              if (activeThreadId) setAgentWorkspace(activeThreadId, dir);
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
            let others = rows().filter((el) => el.getAttribute('data-thread-id') !== created);
            if (!others.length) {
              for (const btn of [...document.querySelectorAll('[data-project-id]')]) {
                btn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
                await new Promise((r) => setTimeout(r, 500));
                others = rows().filter((el) => el.getAttribute('data-thread-active') !== 'true');
                if (others.length) break;
              }
            }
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
}
