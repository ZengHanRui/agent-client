# AGENT Client

本地优先的桌面 AI Agent 工作区：Electron + React 18 + TypeScript，接自己的模型 Key，读写项目文件、跑命令、开浏览器，全部在这台机器上完成。

**单用户 · 只监听 `127.0.0.1` · 无云同步 · 无遥测**。模型请求直连你自己的服务商，密钥用系统密钥链（Electron `safeStorage`）加密后存本地。

```
输入框 → turn/start → 主进程 → 你的模型 API（流式）→ 工具调用 → 工作区 / 浏览器
```

---

## 1. 特性

**模型接入**
- OpenAI 兼容 / Anthropic / Ollama 三类协议；每个提供商独立端点、独立密钥、独立模型清单
- 保存即自动探测该端点的全部模型并入库；切提供商时模型与密钥一起对齐
- 思考强度映射到 `reasoning_effort` / `thinking.budget_tokens` / Ollama `think`
- 失败重试固定 1 秒间隔、无次数上限，点停止立即中断

**本地 Agent**
- 文件读写、改文件、列目录、正则搜索、执行命令（全部限制在当前对话绑定的项目目录内，越界路径直接拒绝）
- 写文件产生逐行 diff，进「审阅」页签：逐块接受 / 拒绝、整文件回滚
- 权限三档：`Plan`（只读）/ `Build`（每步审批）/ `Auto`（放行，沙箱仍生效）
- 跨对话工具：列出其它对话、读历史、向别的对话提问
- MCP 服务器接入（stdio / SSE），DSH 插件声明式加载

**内置浏览器**
- 真实内嵌浏览器（独立 session），Agent 用真实输入事件点击、输入、滚动、拖拽
- **多开**：每个窗口独立 `partition`（Cookie / localStorage / 缓存互不可见），最多 8 个
- **指纹**：UA、UA-CH、platform、languages、时区、screen、硬件并发、WebGL vendor/renderer、Canvas/Audio 噪声、插件列表、`window.chrome` 对齐同一份自洽画像；同一窗口内稳定，多开窗口之间两两不同
- **拟人**：贝塞尔轨迹、按压停留、输入节奏、滚动分档
- 虚拟光标叠加在页面上，用户全程看得见 Agent 在点哪里

**界面**
- 纯黑白双主题（无任何彩色强调色，语法高亮是自定义单色主题）
- 左栏线程按置顶 / 最近 / 分组三段排列，支持多选批量删除
- 默认只有一个本地项目（`local`），不再预置三个示例项目；工作目录由输入框下方的「选择目录」绑定
- 右栏工作台页签：文件 / 侧聊 / 审阅 / 浏览器（shell 只给 AI 用：Agent 的命令走每会话常驻的 Rust shell，不提供人工终端页签）
- 上下文用量真实 token 计数（未拿到 usage 时按字符估算并标 `≈`）

**内置 MCP 服务器（默认启用、自动连接，模型直接调用）**
- `内置 · 时间`：`now` 当前本地时间 / UTC / Unix 毫秒 / 时区
- `内置 · 网页抓取`：`fetch_url` 抓取 http/https 网页或接口正文（HTML 去标签、提取标题、过长截断）
- `内置 · 长期记忆`：`remember` / `recall` / `list` / `forget`，落盘到 `userData/mcp-memory.json`，跨会话保留
- 三个服务器由 `builtin-mcp/server.mjs`（extraResource 随包分发）提供，工具以 `mcp__builtin-*__*` 自动进入模型工具表，
  系统提示会提示何时该选哪个；设置 → MCP 里可停用或查看状态

**性能（原生 Rust 部件，缺失时全部自动回落纯 JS，功能不受影响）**
- 代码搜索走 `native/agentscan`：分层并行遍历 + 句柄 stat + 整文件预筛，2258 个文件 615ms → 92ms；
  `glob` 与 `tree` 同样原生；常驻会话（`--serve`）省掉每次 ~10ms 进程启动（tree 19ms → ~3ms）
- 命令执行走 `native/agentshell`：从零实现的完整 shell（词法/管道/重定向/通配/内建），
  AI 的 `run_command` 每会话一个常驻 `--serve` 进程（`cd`/`export` 跨调用保留）
- diff / 审阅走 `native/agentcore`：LCS 动态规划、hunk 切分与统一 diff 渲染在常驻子进程里算
  （1200 行 3% 改动 26ms → 6ms 级）；`read_file` 的二进制探测 + 行裁剪 + 行号格式化同样原生
- 启动首屏：Markdown/shiki 与设置弹窗懒加载（首屏预加载 JS 1.06MB → ~480KB），
  Mock app-server 按需懒启动、握手本地直回（热启动到会话内容 ~0.5s）

---

## 2. 快速开始

需要 **Node.js 20+**。

```bash
npm install
npm run dev:desktop          # Vite 热更新 + Electron 窗口
```

首次运行需要 Electron 运行时（约 100MB）。国内网络走镜像：

```bash
ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/ node node_modules/electron/install.js
```

常用命令：

```bash
npm start                    # 启动桌面端（缺构建产物会先构建）
npm run build                # typecheck + 生产构建 → apps/desktop/dist
npm run dev:server           # 只起后端 API（:3001），调试 /api 用
npm run lint                 # ESLint
npm run dist:win             # 打包 Windows 免安装目录版
```

打包产物在 `apps/desktop/release/AGENT-Client-win32-x64/`，整个目录约 360MB（Electron 运行时占绝大部分），必须整目录拷贝。未做代码签名，首次运行会被 SmartScreen 拦一次。

### 发布新版本

版本号单一来源是 `apps/desktop/package.json`（主进程 / 渲染层 / MCP client / 关于页都读它），**每次发新 Release 都要升版本、打新 tag，不再覆盖旧 tag 或旧资产**：

```bash
npm run version:bump -- 0.2.1     # 同步根/workspace/package-lock 版本号
npm run build && npm run dist:win
# 把 release/AGENT-Client-win32-x64 压成 release/AGENT-Client-<version>-win32-x64.zip
git tag -a v<version> -m "v<version>" && git push origin refs/tags/v<version>
# 在 GitHub 创建新 Release v<version> 并上传对应 zip
```

### 原生部件（可选）

`agentscan`（grep/glob/tree）、`agentshell`（内置 shell）、`agentcore`（diff/read）都是 Rust 写的，
缺失时自动回落到纯 JS / 系统 shell，功能不受影响。

```bash
npm run build:native         # 需要 Rust 工具链；产物 apps/desktop/native/bin/{agentscan,agentshell,agentcore}.exe
```

---

## 3. 架构

```
apps/desktop             Electron 桌面端（GUI + Agent 运行时）
  electron/main.mjs      主进程：窗口、IPC、持久化、Agent 调度
  electron/agent/        工具层、模型协议、浏览器、指纹、diff、原生客户端（native-core/native-scan/ai-shell）
  electron/preload.cjs   contextBridge → 渲染层 API
  src/                   React 18 + Vite + Tailwind（纯黑白双主题）
  native/agentscan       Rust：grep / glob / tree（--serve 常驻）
  native/agentshell      Rust：完整 shell（-c / --serve / REPL）
  native/agentcore       Rust：diff / read（--serve 常驻）
apps/server              Fastify + sql.js 后端（可选，桌面端不依赖）
packages/shared          共享类型
```

**三层桥接**：`preload.cjs`（contextBridge）→ `src/types.ts`（`DesktopApi`）→ `src/lib/bridge.ts`（浏览器预览时用内置兜底实现）。

**一轮对话**：`Composer.send()` → `bridge.request('turn/start')` → `ipcRenderer.invoke` → `main.handleRequest()` → `agent/runtime.runTurn()` → 流式 HTTP → 工具调用。事件形状两端一致：`turn/started → item/started → item/delta → item/completed → turn/completed`。

**工具层是纯 Node**（`electron/agent/tools.mjs`），副作用通过注入：`setChangeRecorder`（变更记录）、`setScanBinary`（原生扫描器）、`setThreadBridge`（跨对话）。

---

## 4. 验证

```bash
npm run typecheck && npm run lint && npm run build
npm run smoke                # 隐藏窗口离屏渲染，真实 UI 全链路断言，不弹窗
npm run check                # 跨平台统一检查（纯 Node，Windows 也可用；-- --no-gui 跳过截图检查）

# 需要两个终端：先 npm run mock:upstream 与 npm run start:server
npm run verify:agent && npm run verify:loop && npm run verify:fs
npm run verify:standard && npm run verify:retry && npm run verify:agent-ui && npm run verify:team
```

专项探针（在 `apps/desktop` 下执行）：

| 命令 | 覆盖 |
| --- | --- |
| `node data/native-grep-parity.mjs` | 原生 grep/glob 与 JS 实现的命中集合逐条一致（32 项） |
| `node data/native-core-check.mjs` | 原生 diff/read/扫描会话与 JS 逐字段一致 + 回落与自动重启（43 项） |
| `node scripts/probes/probe-startup.mjs <exe>` | 启动耗时拆解：CDP 就绪 / 导航 / 侧栏 / 输入栏 / 会话内容各里程碑（ms） |
| `node data/history-trim-check.mjs` | 发模型前的历史裁剪：大 write_file 后不产生空 messages、工具调用/结果成对、当前回合保留（20 项） |
| `node data/provider-retry-check.mjs` | 上游 400/401 也按固定 1s 无限重试、用户中止立即停止（9 项） |
| `node data/mcp-builtin-check.mjs` | 内置 MCP 服务器（时间/网页抓取/长期记忆）自动启用、自动连接、工具可调用（20 项） |
| `node scripts/probe-browser.mjs [exe]` | 浏览器多开、partition 隔离、每个 guest 的真实指纹值（24 项） |
| `node data/browser-human-fingerprint-check.mjs` | 拟人轨迹/节奏、指纹自洽、会话解析（44 项） |
| `node data/browser-capture-check.mjs` | 截图链路：CDP 优先、原生回落、双失败可读报错（17 项） |
| `node data/external-url-guard-check.mjs` | 外部链接白名单：仅 http(s) 交给系统 shell（12 项） |
| `node --import tsx data/project-switch-check.mjs` | 项目切换：点项目不凭空造会话、删掉的会话不复活（16 项） |
| `node data/thread-tools.test.mjs` | 跨对话工具：列线程 / 读历史 / 提问 / 重试间隔（本地 mock 上游） |
| `node scripts/bench-grep.mjs` | JS 串行 / 原生 / 端到端三条路径耗时对比 |

`npm run check`（根目录执行）是跨平台的统一入口：依次跑 `highlight-check`、`cursor-shape-check`、`browser-capture-check`、`browser-human-fingerprint-check`、`external-url-guard-check`、`project-switch-check`（`node --import tsx`）、`thread-tools.test`，逐条打印 `✓/✗`，任一失败即退出码 1；`npm run check -- --no-gui` 跳过需要显示器的 `cursor-shape-check`（CI 用）。

> Windows 上 `verify:all.sh` 不可用（脚本只支持 Linux/macOS/WSL），按上面顺序逐条跑，或直接 `npm run check`。

---

## 5. 安全模型

- **路径沙箱**：所有文件工具先 `resolve` 再校验是否落在会话工作区内，拒绝 `..`、绝对路径逃逸与符号链接逃逸；读/写各 2MiB 上限
- **权限档位**：`Plan` 直接拒绝写操作，`Build` 逐次弹审批（超时/拒绝/中止一律不执行），`Auto` 放行但沙箱与上限仍然生效
- **命令执行**：环境变量过滤 key/token/secret/password，输出截断 20KB，默认 30s 超时
- **密钥**：由设置页写入，`safeStorage` 加密后存本地；`GET /api/settings` 不回显明文
- **网络**：服务端只绑定回环地址，无遥测、无云同步

---

## 6. 许可

[Apache License 2.0](LICENSE)

第三方依赖与插件清单各自遵循其原始许可，见 `plugins/` 内各目录的说明。
