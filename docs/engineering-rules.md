# 工程自律条款（63 条）

> **当前交付形态：网页版单源码树（`apps/web` + `apps/server`）。**
> 本文件是全过程留档，其中 Windows exe / 单文件 SEA / 压缩包相关章节（含 E18 起的台账）
> 记录的是历史排查过程，**不再是当前交付物**；现行启动与验证方式一律以 `README.md` 为准。
>
> 适用范围：AGENT 客户端项目全部开发阶段。由技术负责人给自己定的硬约束。
> 判定原则：每条都必须能用一条命令或一个文件「一眼看出做没做到」，不写「尽量」「注意」这类无法验收的口号。
> 违反处理：任一条不满足，不进入下一阶段；先修复并在本文件末尾「踩坑台账」补一行，再继续。

---

## 一、范围与节奏（1–5）

**1. 方案未确认不写实现代码。** 用户确认前只输出方案；确认后严格按已确认口径执行，不私自扩范围、不私自缩范围。

**2. 每阶段固定三段式交付顺序：文件清单 → 完整代码 → 运行与验证命令。** 顺序不得颠倒，不得先贴代码再补清单。

**3. 关键代码不省略。** 禁止 `// 同上`、`// 略`、`...` 占位；确实给不出的部分必须明说原因，不用「已实现」包装未完成项。

**4. 每阶段结束必须能 `npm run dev` 跑起来。** 不允许攒几个阶段才第一次启动；验收命令要可复现、有预期输出。

**5. 对照 MVP 清单逐条销项。** 用户勾选的边界（三家协议、配置面板、文件上传、mock 工具、占位 UI）逐条写明状态；新增能力先说明理由并获确认；不做多用户、云同步、插件市场。

## 二、契约与类型（6–10）

**6. 共享类型只定义在 `packages/shared`，用 Zod schema 推导 TS 类型。** 禁止前后端各手写一份接口类型，禁止在业务代码里重复声明 DTO。

**7. 所有 HTTP 出入参用同一份 Zod schema 校验。** 禁止 `as any` 绕过、禁止裸取 `request.body.xxx` 后直接下传；错误体固定 `{ error: { code, message, details?, retryable? } }`。

**8. 三家供应商差异只关在 `providers/*` adapter 内。** 统一输出 `AgentEvent` 后，`AgentLoop` 与 SSE 编码层不得出现 `if (kind === ...)` 分支；新增一家只加一个 adapter + 一条注册。

**9. `npm run typecheck` 零错误才准进入下一阶段。** `strict`、`noUncheckedIndexedAccess`、`noImplicitReturns` 等开关不得关闭，不得用 `@ts-ignore` 消错。

**10. 新增依赖必须写进 package.json 与锁文件，并在 README 说明用途。** 禁止全局安装后不声明、禁止靠 `NODE_PATH` 或沙盒里的隐式路径跑通就算完成。

## 三、数据与持久化（11–14）

**11. 数据库访问只走 `db/repositories/*`。** 业务层不写裸 SQL；所有 SQL 一律参数化，禁止字符串拼接用户输入。

**12. 每次写操作后 `persist()` 落盘；事务用 `BEGIN/COMMIT/ROLLBACK` 包住，异常必回滚。** 不允许出现「内存改了、磁盘没改」的中间状态。

**13. 删除会话必须级联清理消息、工具记录与磁盘文件，并写断言验证无孤儿数据。** 验收脚本要能查到删后记录数为 0。

**14. 流式边生成边落盘（每 10 个 delta 写一次）。** 用户中止、上游断连、浏览器刷新三种情况都要保留已生成内容并标 `interrupted`，不允许丢字。

## 四、安全与密钥（15–19）

**15. 服务只绑 `127.0.0.1`。** `HOST=0.0.0.0` 必须在 env 校验阶段拒绝启动，并给出明确报错。

**16. API Key 按用户确认的明文口径落库，但接口永不回显完整值。** 对外只允许 `hasApiKey` 与 `keyTail`（末 4 位）；设置页密码框 placeholder 不出现明文。

**17. 所有日志与错误详情经 `redact()`。** 不记录请求体、不打印原始 `error.stack`、不回显上游完整响应体；验证脚本要扫描响应与日志确认无完整 Key。

**18. `.env`、`.env.*`、`*.db`、`data/`、`*.key` 必须进 `.gitignore`。** `.env.example` 不含任何真实密钥；提交前用 `git status` 逐项确认。

**19. 上传文件只保留随机 ID 落盘，不存用户原始绝对路径。** 大小上限与 MIME 白名单双校验，只读提取文本，绝不执行用户文件。

## 五、环境与依赖（20–24）——本轮重点

**20. 依赖、安装包、包管理器全部收进项目内 `vendor/`，并有锁文件。** 任何阶段都不依赖 `/tmp`、不依赖全局 pnpm、不依赖联网重装；`/tmp` 视为随时会被清空的临时区。

**21. 选型调整必须先说明理由再动手。** 并在 README 留一行「原方案 → 本阶段 → 理由」，不静默替换；理由必须是可验证的环境事实（版本号、报错、耗时），不是感觉。

**22. 遇到原生模块或环境不兼容，优先换纯 JS 等价方案。** 且必须把该层封装成可替换接口（如 `db/client.ts`、`security/SecretStore.ts`），换实现时业务代码零改动。

**23. 安装失败先查残留进程与锁文件，清理净后重试。** 禁止多个包管理器并发安装互相踩踏；禁止在半残的 `node_modules` 上继续叠加安装。

**24. 启动脚本只用仓库内相对路径与 `npm run`。** 不写死沙盒绝对路径、不依赖外部环境变量；还原脚本必须能在「无网络、无全局工具」的前提下把项目跑起来。

## 六、验证与交付（25–28）

**25. 每阶段至少给出 `typecheck` / `lint` / `build` 三条验证命令与预期输出。** 命令要有退出码判断，不能只写「运行看看」。

**26. 端到端验证必须是可复跑脚本（如 `verify-loop.mjs`）。** 断言条数与通过数写进交付说明，不用「应该没问题」代替实测结果。

**27. 错误按统一错误码分类并带 `retryable`。** 前端按它决定是否显示重试；任何异常路径都不允许白屏或裸 500 堆栈。

**28. 交付前自查：文件已落盘 → `present_files` 声明 → 再写回复。** 不在正文贴一段没落盘的代码当成品；产物文件数超 4 个先打包。

## 七、沟通与复盘（29–30）

**29. 已完成与未完成分别陈述。** 失败项只说证据支持的内容，不补全、不猜测、不包装成确定结论；不夸大「全部通过」而隐瞒未覆盖项。

**30. 每轮结束把本轮踩过的环境坑写进踩坑台账，同类问题不得在下一阶段重复发生。** 台账更新后再开始下一阶段编码。

## 八、跨平台与交付包（31–38）

**31. 交付说明必须分列「已实测环境」与「未实测环境」。** 在 Linux 沙盒里生成的包不得写成「Windows 已验证」；未实测的平台要给出用户可自行执行的自检命令，并把本条限制写进交付正文，不藏在文档角落。判定：交付说明里能同时找到两个环境名与对应结论。

**32. 任何压缩包交付前必须跑格式兼容性自检，并用第二种工具交叉验证。** 自检至少输出 `non_ascii=0 / utf8flag=0 / zip64=No / crc=OK`，再执行一次系统 `unzip -t`（或等价工具）确认无 CRC 错误；两项都过才准 `present_files`。判定：`scripts/build-windows-zip.py` 的输出里两项自检都在。

**33. 压缩包内条目名一律 ASCII，改名后同步改写包内全部引用。** 中文文件名只在源码仓库保留；包内改名时必须同时替换 README / WINDOWS.md / vendor/README.md 里的链接与文字，包内不允许出现指向旧名的死链。判定：解包后 `grep -r` 旧文件名零命中。

**34. 每个二进制交付物必须附 sha256 与字节数，并给出下载完整性核对命令。** Windows 给 `certutil -hashfile <file> SHA256`，Linux/macOS 给 `sha256sum`；用户报「打不开」时先引导核对哈希，区分「格式问题」与「下载截断」。判定：交付表格里同时有大小、哈希、核对命令三列。

**35. 超过 20 MiB 的包必须同时提供轻量替代并标推荐项。** 两行都要写明体积、差异与适用人群；不得默认只丢一个大包让用户自己判断。判定：交付表里 Lite 包带「推荐」标记且差异说明非空。

**36. 平台能力差异按「限制 → 影响 → 绕过方案」三栏写清，禁止无条件绝对表述。** 原生二进制、符号链接、行尾 CRLF、编码页、bash 脚本这几类差异逐项列；「零联网」「全平台可用」「直接双击即可」这类话必须带上成立条件。判定：`WINDOWS.md` 有专门章节且不含裸的绝对表述。

**37. 用户报环境错误时，先复现并定位根因，再动手改包。** 禁止不查原因就重新打包重试；定位结论必须写进踩坑台账与交付正文，用「根因是 X」而不是「可能是 X」。判定：台账新增对应 E 编号，且回复里引用了报错原文。

**38. 每个交付包必须附带「不用重新下载」的绕行方案。** 至少给出系统自带命令行（Windows `tar -xf` / `Expand-Archive`）与第三方解压器两条路径，外加哈希核对法；不能只让用户「重新下载试试」。判定：`WINDOWS.md` 有独立章节且含三条可执行命令。

## 九、反馈、复现与文档自洽（39–42）

**39. 用户上传截图或粘贴报错时，先读图提取事实再回应。** 不得跳过图片内容直接套通用模板；回复里必须复述截图里的关键报错原文，并给出与该原文一一对应的根因与解法。判定：回复含报错原文字符串，且根因指向具体技术项（如 flag bit 11），不是泛泛而谈。

**40. 打包逻辑必须是仓库内可复跑脚本，且自检失败要非零退出。** 禁止手工拼 zip；维护脚本与运行时依赖分离（跑项目不需要 Python，只有重新打包才需要）。判定：`scripts/build-windows-zip.py` 存在，`python3 scripts/build-windows-zip.py` 能重产出同样结构的包。

**41. 文档改动后必须重新生成交付包，并验证包内引用自洽。** 禁止只改仓库文档不重打包、导致包里还是旧说明；重新打包后要自检「包内无旧文件名、无过时条款编号/台账编号」，并重跑一次全量验证。判定：包内 README / WINDOWS.md 文本与仓库版本一致，且 `verify-all.sh` 退出码为 0。

**42. 每次新增条款后同步更新标题、章节编号、检查清单与所有引用编号。** 交付说明类文档（README / WINDOWS.md / vendor README）不得残留「30 条」「E1–E19」这类过时编号；条款正文与台账里作为反例的引用不受此限。判定：`grep` 交付说明零命中，检查清单含新条款编号，最终全量验证复跑一次。


## 十、诊断与交叉编译（43–46）

**43. 用户截图或报错先做字段级复现，再下结论。** 必须把截图里的报错原文逐字复述，并指出真正出错的那一个字段；禁止把「校验未通过」笼统复述成「全都填错了」。判定：回复里同时出现报错原文与具体字段。

**44. 必填项的 placeholder 不许长得像已填值。** 示例文字必须显式带「示例 / 需手动填写」字样，字段为空时给即时红字提示；后端错误信息按字段精确生成，不把多条校验合并成一句。判定：设置页在空模型名时有一段非空提示，后端单字段错误只返回一条原因。

**45. 网络探测按类别抽样并给出可达/不可达矩阵，禁止说「扫描了所有网站」。** 每类至少列代表性域名、HTTP 码与结论；403 / 超时 / DNS 失败分开标注；结论只覆盖实测过的 URL。判定：交付里有一张分类矩阵，且明确写了抽样范围。

**46. 交叉编译产物必须做格式自检，并分列「生成环境」与「未实测环境」。** Windows exe 至少校验 `MZ` 头、SEA sentinel `:1`、内嵌资源标记与字节数；无法实机运行时如实说明，并给出用户可自行执行的哈希核对命令。判定：构建脚本输出自检项，说明文档同时出现两个环境名。


## 十一、能力体系与收尾（47–50）

**47. 多来源能力必须汇入单一注册表、经单一权限入口裁剪。** 内置 / 插件 / MCP / Skill / 子 Agent 一律注册成同一种 ToolHandler，工具名带来源前缀；禁止某个能力自己决定「是否暴露给模型」。判定：`/api/capabilities` 返回的每个工具都有 `source / owner / permission / reason` 四个字段。

**48. 默认放行用通配，且升级必须带数据迁移。** 旧配置里的显式白名单会在新能力接入后静默屏蔽它们；默认值改为 `["*"]`，并对恰好等于旧默认值的记录写幂等迁移 SQL，不动用户显式配置。判定：全新库与升级库两种场景各跑一次，新能力都出现在工具清单里。

**49. GUI 交付必须写明窗口实现机制，不许含糊。** 用 Edge `--app=` / WebView2 就说清是「独立应用窗口（浏览器内核）」，不能写成「原生 GUI」；回退路径与关闭开关（如 `AGENT_NO_GUI=1`）要写进文档。判定：说明文档同时出现实现机制、回退方案与环境变量。

**50. 跨轮次收尾逐项销项并复跑全量验证。** 上一轮声明「已定位未修完 / 未复跑 / 未交付」的项，下一轮必须逐条给出结果与证据；任何一组断言失败都不得写成「全部通过」。判定：回复里逐项对应上一轮未完成清单，且附两套断言的通过数与退出码。


## 十二、交叉编译产物的可加载性（51–54）

**51. 不得改写宿主二进制的任何既有字节来"制造"协议标记。** 需要 sentinel / fuse 时先扫描宿主，命中就只做就地翻转；硬写会覆盖 DOS stub、Rich header 或代码段，破坏 PE 结构。判定：构建脚本有"提取宿主自带标记"的代码路径，且自检包含"与宿主逐字节一致"断言。

**52. 协议常量必须来自实际使用的二进制，禁止从文档/示例抄写。** 同一工具不同版本、不同发行渠道的 sentinel 值可能不同；写死常量等于埋一个只在别人的机器上才复现的故障。判定：常量由正则从二进制提取，脚本里不出现该常量的字面量。

**53. 跨平台交付必须按 CPU 架构分别产出并给出 30 秒自查命令。** 只给单一架构的 exe 等于把「此应用无法在你的电脑上运行」甩给用户；每个产物要标 Machine/Magic，文档给出 `echo %PROCESSOR_ARCHITECTURE%` 一类判定命令与对照表。判定：交付清单里有多个架构且表格含架构码。

**54. 用户报「无法运行」时先区分「加载器拒绝」与「程序启动后失败」。** 前者查 PE 头、架构、系统最低版本、下载完整性、SmartScreen 文案；后者才查日志与运行时。回复必须复述报错原文并逐条对应原因，且明确哪些已修、哪些需用户自查。判定：回复里同时出现报错原文、原因编号表与架构对照表。


## 十三、专属入口与实机模拟验证（55–58）

**55. 打包产物有专属启动入口时，必须对它单独做启动验证。** dev 入口与单文件入口走的是不同代码路径，只跑 dev 回归会漏掉仅存在于产物里的初始化错误。判定：存在针对 `sea/main.ts` 一类入口的启动烟测，且断言包含「服务监听 + 至少一个接口 200」。

**56. 交付 Windows 二进制前，用兼容层实跑一次并记录全链路证据。** 结构自检只能证明「可加载」，不能证明「能运行」；至少要走到 HTTP 接口响应与一次写操作。判定：交付说明里有 `Server listening` 与接口状态码原文。

**57. 启动失败必须保持错误可见并输出诊断信息。** 图形界面下 `process.exit(1)` 会让黑窗口一闪而过，用户只会报「打不开」；要保留窗口、打印平台/架构/路径/环境变量/堆栈，并给可提前退出的方式。判定：代码里有等待或按键保持逻辑，诊断字段不少于 6 项。

**58. 依赖库在模块加载阶段的系统调用要做降级，不假设宿主一定实现。** 日志库、主机名、时钟、随机数等常在 `require` 时调用 OS API；精简系统或兼容层可能返回 `ENOSYS`。判定：有 try/catch 降级且正常环境不触发，降级行为写进文档。

**59. 验证环境的限制要与产物问题分开陈述。** 兼容层跑不了某个架构不等于该 exe 有问题；要明确标注「环境限制 / 未实测」，不得静默略过，也不得包装成已验证。判定：交付说明有独立段落列明未实测项与原因。


## 十四、证据优先与不可绕过约束（60–63）

**60. 同一现象连续两轮未解决且结构自检全绿时，停止继续改产物，转为证据优先。** 先交付一个不依赖主产物的独立诊断脚本，覆盖架构、系统版本、执行策略、下载完整性、启动退出码与 stderr；回复里列明「已排除清单」与「剩余可能」。判定：诊断脚本可单独运行并落盘报告，回复有已排除项表格。

**61. 应用被拒必须分「PE 结构」与「执行策略」两层。** S 模式、WDAC/AppLocker、MOTW、杀软隔离属于后者，改 PE 永远解决不了；文档要给出官方处置路径（如退出 S 模式），不能暗示再改一版就能好。判定：说明里出现 S 模式字样与处置步骤。

**62. 主交付被环境策略拦截时，必须提供不改写宿主二进制的等价保底路径。** 官方运行时 + bundle + 启动脚本，并实跑验证；同时如实标注它不满足「单文件」等原始诉求，不用保底方案冒充完成。判定：保底包可独立运行且文档明确列出差异。

**63. 排查结论禁止在证据不足时宣称「已修复」。** 只能说「结构层已排除」「兼容层实测通过」；真机状态未知就写未知，并给出下一步取证据的具体动作。判定：回复中「未实测 / 待确认」段落非空，且有可执行的用户动作。

---

## 每阶段开工/收工检查清单（可勾选）

开工前：

- [ ] 方案已获确认，边界清单已对齐（条 1、5）
- [ ] 新增/修改文件清单已列出（条 2）
- [ ] 上阶段 `typecheck` / `lint` / `build` 均为 0（条 9、25）
- [ ] `vendor/` 快照与锁文件在位，无需联网（条 20、24）
- [ ] 踩坑台账已读，本轮不重复同类错误（条 30）
- [ ] 目标平台与「已实测/未实测」边界已分列（条 31、36）
- [ ] 打包脚本与格式自检项在位（条 32、40）

收工前：

- [ ] `npm run dev` 能起，健康检查通（条 4）
- [ ] 可复跑验证脚本通过数 = 断言数（条 26）
- [ ] 密钥/日志脱敏断言通过（条 16、17、18）
- [ ] `git status` 无敏感文件（条 18）
- [ ] 交付文件已落盘并声明（条 28）
- [ ] 压缩包格式自检 + `unzip -t` 双通过（条 32、33）
- [ ] 哈希、字节数、核对命令已写进交付说明（条 34）
- [ ] 大包有轻量替代与「不用重下」绕行方案（条 35、38）
- [ ] 包内文档无旧名/过时编号，全量验证已复跑（条 41、42）
- [ ] 报错提示按字段精确，placeholder 已标明「示例」（条 43、44）
- [ ] 网络探测矩阵已附实测 URL 与分类结论（条 45）
- [ ] 交叉编译产物自检通过且分列生成/未实测环境（条 46）
- [ ] 能力统一注册且带来源/权限字段，默认值通配并含迁移（条 47、48）
- [ ] GUI 实现机制、回退方案、环境变量已写入文档（条 49）
- [ ] 上一轮未完成项逐条销项，两套断言均 0 失败（条 50）
- [ ] 未改写宿主既有字节，协议常量从二进制提取（条 51、52）
- [ ] 多架构产物齐全且附 30 秒架构自查命令（条 53）
- [ ] 「无法运行」按加载器/运行时分层排查，回复复述报错原文（条 54）
- [ ] 专属入口单独烟测：服务监听 + 接口 200 + 一次写操作（条 55、56）
- [ ] 启动失败窗口保留且诊断字段 ≥6，OS API 有降级（条 57、58）
- [ ] 未实测项与测试环境限制分开列明（条 59）
- [ ] 连续未解决时交付独立诊断脚本并列已排除清单（条 60）
- [ ] 区分 PE 结构与执行策略，给出 S 模式等官方处置路径（条 61）
- [ ] 保底运行包不改写宿主二进制、已实跑、且标明不满足单文件（条 62）
- [ ] 结论不越界宣称已修复，给出用户取证据动作（条 63）

---

## 踩坑台账

| 编号 | 现象 | 根因 | 已固化约束 |
|---|---|---|---|
| E1 | `pnpm: command not found` 反复出现 | `npm i -g pnpm` 装的全局 bin 在该环境跨调用不持久 | 条 20、24：包管理器解包进 `vendor/pnpm/`，用 `node vendor/pnpm/bin/pnpm.cjs` 调用 |
| E2 | `/tmp` 下完整 `node_modules` 与锁文件全部消失 | `/tmp` 不持久，会话间被清空 | 条 20：一切产物落 `/data/workspace` 项目内，`/tmp` 只做临时构建区 |
| E3 | `better-sqlite3` 原生模块装不上（目录只剩 LICENSE/deps） | 编译链在该环境不可用 | 条 21、22：换 `sql.js`（WASM 纯 JS），数据访问层封装可替换 |
| E4 | `/data/workspace` 上 `npm install` 卡在 `added 1..11`；写 1500 个小文件 >60s | overlay 文件系统大量小文件 IO 极慢，`/tmp` 同操作仅 0.028s | 条 20、23：依赖以**单个 tar.gz 快照**保存，还原用一次顺序解压；禁止在慢盘上做几万次小文件写入 |
| E5 | 多个 `npm install` / `pnpm install` 并发残留，互相踩踏并触发 "Too many open files" | 安装失败后未清理进程就重试 | 条 23：先 `ps` 查残留 → 清理 → 清半残 `node_modules` → 再装 |
| E6 | `npm install --offline` 报 `ENOTCACHED`（缺 packument 元数据） | 只有 tarball 缓存、没有 metadata，离线解析不出版本 | 条 20：同时保存 `package-lock.json`（含 integrity）与完整快照，不依赖 metadata 解析 |
| E7 | Fastify 5 拉入 `cookie@2` 要求 Node ≥ 22，当前 Node 20 | 版本范围上界没锁 | 条 10、21：降到 Fastify 4 并写进锁文件，README 记录理由 |
| E8 | 浏览器 favicon 404 造成一条 console error | 页面没声明 icon | 条 26、27：E2E 冒烟把「console error = 0」列为断言 |
| E9 | 首次生成的 `node_modules.tar.gz` 解压报 `gzip: unexpected end of file` | 生成命令返回 502 时进程被中断，归档写到一半（22 MiB 残缺） | 条 26、28：归档生成后必须 `gzip -t` + `tar -tzf` 双校验；`manifest.json` 记 sha256，还原时自动核对，不通过直接拒绝 |
| E10 | `mv node_modules` 报 `Too many open files`；后台解压 60s 零进展 | overlay 文件系统对海量小文件的句柄/IO 有硬上限 | 条 20、24：正是改存**单文件快照**的根本原因；还原脚本增加 `SKIP_CLEAN=1` 与「清理失败时给出手工移走目录」的可操作提示 |
| E11 | 安装包归档里 `--list` 只有 308 个，`manifest` 却记 318 | 嵌套依赖（`@babel/core/node_modules/semver`）与顶层同名包生成了相同文件名，互相覆盖 | 条 26、29：改用完整包路径命名；交付前核对「manifest 计数 = 归档内实际文件数」，两个数字必须一致 |
| E12 | `/tmp` 里刚装好的 `node_modules` 再次消失，导致依赖树来源丢失 | `/tmp` 在本环境随时被清空，连同一轮内的不同调用之间都不保证 | 条 20：`build-vendor.mjs` 增加 `SKIP_ARCHIVE=1`，只靠项目内已有快照 + 锁文件即可补齐归档，不回头依赖 `/tmp` |
| E13 | `import '../../tools/echo.js'` 类型检查零错误，服务一启动就 `ERR_MODULE_NOT_FOUND` | 副作用导入写错了一层相对路径；`tsc --noEmit` 没拦住纯副作用导入 | 条 9、25：类型检查不能代替启动验证；增加「扫描全部相对导入是否可解析」的一次性检查，并且每阶段必须真正 `npm run dev` 起一次 |
| E14 | 验证目录里 `fastify` 解析到 `apps/server/node_modules/fastify/index.js` 报不存在 | 源码同步的 tar 只排除了根 `node_modules`，把主目录子包里半残的链接一起带了过去，覆盖了快照的正确解析 | 条 2、23：`--exclude='node_modules'` + `--exclude='*/node_modules'` 排除所有层级；验证环境一律从干净快照重建，不复用半残目录 |
| E15 | 验证脚本明明跑完了，外层命令却挂满 420s 超时 | `npm → sh → tsx` 派生出不在同一进程组的孙进程，持有调用方 stdout 管道不释放 | 条 26、28：后台服务用 `setsid` 起独立进程组，退出时整组 `kill -TERM/-KILL`，再按验证目录路径兜底清一遍；端口改随机高位避免与手工实例冲突 |
| E16 | 「幂等后消息数仍为 2」假失败（实际是 4 条） | 验证脚本把前面 401 那轮产生的消息也算了进去，断言没做会话隔离 | 条 26：每条断言用独立会话/独立数据集，断言失败先怀疑测试自身隔离性，再怀疑实现；修完复跑 83/0 |
| E17 | 「关闭 echo 开关后无 tool 事件」差点失真 | mock 上游只看用户文本里的触发词，不管请求里有没有 `tools` 定义，与真实模型行为不符 | 条 26：mock 必须复刻被模拟对象的关键条件（这里加 `body.tools.length > 0` 判定），否则验证的是假链路 |
| E18 | Linux 依赖快照拿到 Windows 上不能直接跑 | 快照含 `@esbuild/linux-x64`、`@rollup/rollup-linux-x64-gnu` 等平台原生二进制；Windows 需要 win32 版，且这些包从未被下载过（manifest 里 72 个缺失） | 条 21、29：如实说明「Windows 首次 `npm install` 联网一次」；提供 `start-windows.bat` 自动判断、`WINDOWS.md` 写清三条路径；还原脚本在 win32 上主动给出平台提示，不假装离线可用 |
| E19 | tar 归档里的符号链接在 Windows bsdtar 下可能报错或变成普通文本 | npm workspaces 与 `.bin` 都是符号链接，跨平台解压行为不一致 | 条 24：`restore-deps.mjs` 增加 `ensureWorkspaceLinks()`（junction → 目录副本兜底）与 tar 非致命警告容错；`.bat` 用 CRLF + `chcp 65001`，并单独提供不依赖 bash 的验证脚本 |
| E20 | 用户 Windows 资源管理器报「压缩(zipped)文件夹无效」 | zip 里唯一非 ASCII 条目名 `docs/工程自律条款.md` 带 UTF-8 flag bit 11，系统自带解压器在部分 Windows / Windows Server 上直接判整个包无效；101 MiB 包下载截断也会报同样错 | 条 28、29：新增 `scripts/build-windows-zip.py`，强制全 ASCII 条目名 + `create_system=0` + `external_attr=0x20` + `flag_bits=0` + `allowZip64=False`，生成后自检「0 非 ASCII / 0 UTF8 flag / 0 ZIP64 / CRC OK」并用 `unzip -t` 交叉验证；包内文档改名 `engineering-rules.md` 并同步所有引用；`WINDOWS.md` 给出 `tar -xf` / `Expand-Archive` / 7-Zip 三条不用重下的解法与 `certutil -hashfile` 核对法 |
| E21 | 修完包之后，文档里的条款/台账编号开始漂移：README 写「30 条 · E1–E17」，WINDOWS.md 写「E1–E19」，台账实际已到 E20，打包脚本里还留着把 E1–E17 改写成 E1–E19 的临时替换规则 | 每次新增条款只改了正文，没同步标题、检查清单、交叉引用与打包脚本的文本替换表；包内文档与仓库版本逐渐分叉 | 条 41、42：新增条款必须同时更新标题编号、章节范围、检查清单、所有引用；打包脚本删掉临时编号替换，改为在 `verify()` 里对包内文本做「过时编号零命中」自检；文档一改就重新生成交付包并复跑全量验证 |
| E22 | 用户截图里红字「Base URL 必须是合法 URL，模型名不能为空，协议类型不合法」，三项看起来都填了却保存不了 | 后端把 Zod 校验失败固定写成三条并列文案；真正错的只有「模型名」——输入框里 `gpt-4o-mini / claude-sonnet-4-5 / qwen2.5` 是灰色 placeholder，用户以为已填；「保存」按钮因空值被禁用 | 条 43、44：后端按 `fieldErrors` 精确生成单条原因；placeholder 改为「示例：…（需手动填写真实模型 ID）」，空值显示即时红字；交付说明给出该平台真实模型 ID 格式与「拉取模型列表」路径 |
| E23 | Linux 交叉生成 Windows SEA exe 时 postject 连续失败两次 | ①官方 node.exe 带 Authenticode 签名，LIEF 报 `The signature seems corrupted!`；②npm 包 `node-win-x64` 的 node.exe 不带 Node 官方 SEA sentinel，postject 报 `Could not find the sentinel`；③手工补 fuse 时只写了裸串，postject 要求二进制里恰好一次 `<fuse>:0`（后续字节用于置 `:1`） | 条 46：`build-exe.mjs` 固化三步——清零 PE 安全目录并截断证书、把 `NODE_SEA_FUSE_…:0` 写入 DOS stub(0x40)、注入后自检 `fuse:1` + bundle 标记 + 内嵌资源；交付说明写明「生成环境 Linux / 未实测 Windows」 |
| E24 | 上一轮 `App.tsx` 挂载两个新弹窗的编辑返回「tool result not available」，本轮 lint 直接报两个 unused import | 工具结果不可用时没有复查文件实际内容，误以为改动已生效 | 条 28、41：工具结果异常必须回读目标文件确认；门禁（typecheck / lint / build）在任何交付前重新跑一遍，不以「上一轮跑过」代替本轮实测 |
| E25 | 接入能力体系后回归出现 82 通过 / 1 失败：「关闭 echo 开关后无 tool 事件」，但工具调用仍然发生 | 旧 `agentToolDefinitions` 把 `agent_configs.enabled_tools` 当成「额外允许列表」（`extraAllow`），无论配置怎么关，只要 Agent 预设 allow 就暴露；新旧语义冲突 | 条 47、48：改为「预设权限 → 配置白名单 → 全局开关」三级收敛；默认值 `["*"]` 表示不二次过滤；`allowedToolNames` 同步；`db/client.ts` 加幂等迁移把旧 `["echo"]` 升为 `["*"]`；配置面板把 `*` 显示为「默认放行全部」，手动勾选才收敛为显式名单 |
| E26 | `npm run lint` 突然报 3 个 `@typescript-eslint/unbound-method 规则未定义`，位置全在 `build/exe/work/sea-bundle.cjs` | esbuild 生成的 4.5 MiB bundle 落在源码树内，被 ESLint 当成项目文件扫描，里面带着第三方源码的 eslint-disable 注释 | `eslint.config.mjs` 忽略 `**/build/**`；`verify-all.sh` 与 `build-windows-zip.py` 同步排除 `build` / `*/build`；条 41 要求打包脚本与验证脚本口径一致 |
| E27 | 一次 `edit` 返回「tool result not available」，实际未写入，但随后全量验证仍然全绿，差点带着旧默认值交付 | `db/client.ts` 的迁移 SQL 在启动时把 `["echo"]` 改成了 `["*"]`，掩盖了 `agentConfigs.ts` 里仍写着 `["echo"]` 的事实；全新库若先建配置再启动迁移就会漏掉 | 条 28、50 重申：工具结果异常必须回读目标文件确认；交付前对关键默认值做一次全局 `grep`，并分别验证「全新库」与「升级库」两条路径。E24 同类问题第二次发生，本次补了全局检索步骤 |
| E28 | 用户截图报「此应用无法在你的电脑上运行 / 若要找到适用于你的电脑的版本，请咨询软件发布者」，上一版 exe 在 Windows 双击直接被拒 | 两个错误叠加：①`build-exe.mjs` 把 postject 默认 sentinel `NODE_SEA_FUSE_fce680ab2cc467b4e072b11a72f8c6bf7` 硬写进 DOS stub `0x40`，覆盖了 `0e1fba0e…cd21` 这段 DOS 程序体，PE 头不再被加载器识别；②官方 node.exe 在 `.rdata` 自带的真实 fuse 是 `NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2:0`，一直没被翻成 `:1`，即使能启动也不会执行注入的 bundle | 条 51、52：从宿主二进制正则提取真实 fuse（`[0-9a-f]{32,40}:0`），**一个字节都不改 DOS stub**，postject 用它做 `--sentinel-fuse`；自检加「DOS 头与官方逐字节一致」「:1 命中 / :0 清零 / 旧常量零残留」「节表不越界」「CheckSum 清零」 |
| E29 | 只交付了 x64 一个架构，无法排除用户是 32 位或 ARM64 Windows | 交叉编译沿用单一 Machine 类型，从未产出其他架构；这与「一个单 exe」诉求冲突时的正解不是让用户换机器，而是给多个各自独立的单文件 | 条 53：下载 `node-win-x86@20.19.5` / `node-win-arm64@20.19.5`，复用同一份平台无关 blob（snapshot / code cache 均关闭）生成三份 exe；文档补 `echo %PROCESSOR_ARCHITECTURE%` 对照表与 Windows 10 / Server 2016 最低版本要求 |
| E30 | 修复脚本第一次运行报 `SyntaxError: Identifier 'magic' has already been declared`，第二次报「未内置 SEA fuse」 | 自检段重复声明 `magic`；fuse 正则按官网示例写成 `{40}`，实际 Node 20 用的是 32 位 hex | 变量改名 `peMagic`；正则放宽为 `{32,40}` 并从实际字节提取，不再靠猜长度。条 52 的直接来源：任何协议常量都应从二进制读，不靠文档示例 |
| E31 | 用户反馈「还是打不开」，但 PE 结构自检 12/12 全过、114 项断言全绿，一度无从下手 | 按用户建议装 Wine 6.0 实跑，才抓到真正错误：`Not found handler already set for Fastify instance with prefix: '/'`——`buildApp()` 已注册 API 404，`sea/main.ts` 又注册一次静态资源 404，Fastify 抛异常后 `process.exit(1)` 让黑窗口一闪而过。dev 入口 `index.ts` 不走这段，所以既有回归完全测不到 | 条 55：`buildApp({ skipNotFoundHandler: true })`，SEA 入口统一注册合并 handler；条 57：catch 里打印 Node/平台/架构/cwd/dataDir/端口/环境变量/堆栈并保留窗口 60 秒；Wine 实跑确认 `/api/health` `/api/capabilities` `/` `POST /api/sessions` 全部 200 |
| E32 | Wine 下第一次跑 exe 停在「Node.js is only supported on Windows 8.1...」，绕过后再报 `uv_os_gethostname returned ENOSYS` | Wine 6 模拟的系统版本低于 Node 20 要求；libuv 的 `uv_os_gethostname` 在 Wine 6 未实现，pino/Fastify 在 require 阶段就调用它 | 条 58：测试用 `NODE_SKIP_PLATFORM_CHECK=1`；bundle banner 加 `os.hostname()` 无副作用降级（正常环境原样返回）；文档写明真机 Win10+ 不需要这些环境变量 |
| E33 | x86 / ARM64 版无法在 Wine 里实跑，容易被误写成「已验证」 | Wine 6.0 的 x64 安装不含 WOW64，且宿主机是 x86_64；这是测试环境能力边界 | 条 59：文档单列「未能验证的」，说明 x86/ARM64 只做 PE 结构自检各 12/12、请在对应架构真机使用；x64 才是端到端跑通的那个 |
| E34 | 用户第三次反馈「仍然打不开」，但 PE 自检 12/12、Wine 端到端 4 个接口全 200 | 继续改 PE 已经没有收益：逐项复核 DOS 头、RT_MANIFEST(822B 完好)、FORCE_INTEGRITY 未置位、Subsystem=3、MajorOS=6.0、Resource DataDir size 与 .rsrc VirtualSize 完全相等、Security/CheckSum 清零、节表不越界。真机差异只剩执行策略层 | 条 60、61、63：停止改产物，交付独立 `DIAGNOSE.bat`（架构/EditionID/S 模式线索/AppLocker/哈希/MOTW/启动退出码+stderr），文档补「PE 已排除」表与 S 模式/WDAC/杀软/下载截断/MOTW 六类排查，明确「S 模式下任何未签名 exe 都打不开」及退出路径 |
| E35 | 准备验证备用包时 `wine64-stable` 突然不存在，`/tmp/agx` 与 `/tmp/fallback` 也被清空 | 沙盒的系统层（apt 安装、sources.list）与 /tmp 都被重置过；这是环境重置，不是产物问题 | 条 24、59：重新换腾讯源 → 删 chrome 源 → apt update → 重装 wine64；从 vendor 快照重建 /tmp/agx 并重新生成 bundle；备用包第一次验证失败如实记为环境原因，重装后复跑通过 |
| E36 | 备用包最初用了 `启动客户端.bat` / `备用包说明.md` 这类中文条目名 | 之前 E20 已确认 Windows 资源管理器遇 UTF-8 文件名标志会判「压缩包无效」，同类问题差点第二次发生 | 条 33：把包内 6 个文件名全部改成 ASCII（`START.bat` / `DIAGNOSE.bat` / `README.md` / `WINDOWS-EXE.md` / `app.cjs` / `node.exe`）；打包脚本自检 `non_ascii=0` |
| E37 | 备用包在 Wine 下第一次跑失败，日志只有 `timeout: failed to run command '/usr/bin/wine64-stable': No such file or directory` | 系统层重置把 wine 卸了，不是备用包本身有问题 | 条 59：先确认测试工具存在再下结论；重装后复跑，`/api/health` `/api/capabilities` `/?desktop=1` `POST /api/sessions` 全部 200，才写入交付说明 |
| E38 | Windows（Git Bash）上 `node scripts/restore-deps.mjs` 解压第一步即失败：`tar (child): Cannot connect to C: resolve failed`、`gzip: stdin: unexpected end of file`；`start-web.bat` 声称双击可用，实际第一步就挂 | `path.join()` 产出 `C:\...`，GNU tar 把盘符冒号解析成 rsh 远程主机前缀，从未真正读取本地归档；`build-vendor.mjs` 的 5 处 tar 调用同病，且用 `os.tmpdir()` 与头部「不依赖 /tmp」承诺矛盾 | 条 24、36、37：两脚本统一新增 `tarPath()`，传给 tar 的路径一律「相对 cwd + 正斜杠」并拒绝跨盘绝对路径；`run()` 固定 `cwd: root`；临时 tarball 目录移入项目内 `vendor/`；README/HANDOFF 给「零联网」补上 Windows 成立条件，去掉指向已不存在 `WINDOWS.md` 的死链 |
| E39 | 实现上下文裁剪时想插入 `role: 'system'` 的说明消息，`tsc` 报 `Type '"system"' is not assignable to type '"user" \| "assistant" \| "tool"'` | `LlmMessage` 只承载对话消息，系统提示统一走 `systemPrompt` 参数；三家 adapter 的 messages 数组都不接受 system 角色 | 条 25：裁剪说明改用 `role: 'user'` + `[系统说明]` 前缀，三家协议都能发；不给 `LlmMessage` 硬加 system，避免 adapter 各自做兼容分支 |
| E40 | 插件市场第一轮断言 67/68：删掉远程注册源后，已安装的 `acme-nested` 从市场里彻底消失，界面无法再卸载它 | 市场条目完全由「内置目录 + 当前注册源」推导，install 记录只用来标 `installed`；来源被移除后没有任何条目承载这条记录，于是卸载入口丢了（数据还在 `data/plugin-installs.json`） | 条 26、44：`listMarket()` 回填「来源已移除」条目（`installable:false` + `blockedReason` 指向卸载/重新加源），并从已安装 DTO 补 name/version/tools；断言改为「已安装的远程插件不受影响」 |
| E41 | 上下文用量的第 4 节断言名叫「预算回落时触发裁剪」，实际只校验了预算字段，一条消息都没裁剪；跑出 34/0 却什么都没证明 | 只把预算从 128K 改回 32K，会话总共才几百 token，`trimToBudget` 根本没进裁剪分支；断言名比断言本身更乐观 | 条 26、44：改成单独建会话 → 发 4.5 万 CJK 字（约 4.7 万 token，超 32K）→ 第二轮断言 `meta.contextUsage.trimmedCount >= 1`，并校验分段之和与 total 一致；首轮断言「未裁剪」作为对照，避免把「一直没裁剪」当成通过 |
| E42 | 造演示数据时发现：用 `POST /api/sessions` 显式指定标题建会话，发第一条消息后标题立刻被替换成消息前 30 字 | `autoTitle()` 无条件 `UPDATE sessions SET title`，只判断「是不是首条消息」，没判断「当前标题是不是用户起的」——用户显式命名的会话被静默改名，旧标题没有留痕、也无法撤销 | 条 27、44：`autoTitle()` 先读当前标题，只有 `新会话` / `新任务` / 空才覆盖，其余直接返回；回归点写进 verify-standard 的置顶小节（显式标题的会话改完仍保留原名） |
| E43 | 接 Awesome DSH 社区源（11,137 条 / 15.6MB JSON）时，通用远程注册源的三个常量（512KB 上限、500 条截断、8s 超时）让整个源直接被判「响应过大，已拒绝解析」 | 常量是按「随便加的小源」定的保守值，遇到真实大型目录就变成一句话拒绝；更糟的是同步拉取会挂在 `/api/plugins/market` 上——实测这个源在本机要 386s 才能下完，接口必然超时 | 条 18、19、21：大源走独立适配器（`plugins/awesomeFeed.ts`），32MB / 20,000 条 / 480s 超时，**磁盘缓存 6h + 后台刷新**，`listMarket` 只读内存或磁盘、绝不同步等网络；首次无缓存返回 `syncing: true` 让 UI 显示「同步中」；预热可先把已下载的 feed 写进 `data/market-cache/awesome-dsh.json` |
| E44 | 社区源 id 形如 `owner/repo#subpath`、中文名，直接套 `^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$` 会有 1,125 条被标「非法字符」不可安装 | 那条校验是给「任意注册源」兜底路径穿越的，被顺手复用到「目录名」上；实际上目录名本来就会安全化，字符集不该和可安装性挂钩 | 条 28、32：可安装性只拦路径穿越（`..`、前导点、反斜杠、空白、控制字符）；目录名折叠非法字符，字母数字不足两位时追加 id 的 sha1 前 8 位，再用 `dirOwner` 表检测两个条目撞同一目录；`../escape` 仍被拦（回归断言保留） |
| E45 | 用户问「你是谁」，Agent 回答「能做什么：读写/搜索文件、执行命令、web 搜索、浏览器操作、HTTP 请求、代码索引、逆向分析等」，其中浏览器/接口调试/代码索引/逆向其实是**市场目录里未安装的条目**；同一会话连问两次答案还不一样（427 字 vs 281 字），而 `workspace.ts` 又写着「本客户端不提供 shell 执行能力」——bash 实际已注册且执行成功 | 系统提示词只给了身份（`你是 Auto 自动编排代理`）与一组工具 schema，既没有「只能引用本轮下发的 tools」这类边界约束，也留了一句早期版本的过时断言；工具名 `web_search` / `fetch_page` 虽已注册但没有 HTTP 端点，调用只返回 `bridge:unconfigured` 占位。遇到无需调工具的元问题，模型就用先验 + 工具名自由补全，于是把「市场可安装清单」说成「已具备能力」 | 条 18、44：修正过时 shell 断言，新增「能力边界」段（不得罗列未安装插件、不得声称未桥接工具已联网、身份回答只引用真实下发工具）；`verify-context` 加 4 条静态断言；用真实模型复问验证：回复改为逐项列出实际下发的 16 个工具并主动声明边界 |\n
| E46 | 用户给出的模式语义与实现相反：Auto 该免确认、Build 该逐步确认，但 `core.ts` 是 auto/build 都 `bash: ask`，UI 还写着「shell 需审批」；改成 Build `*: ask` 后，一轮多个工具会连发多个 approval 事件，而前端 `pendingApproval` 是单槽、卡片 finally 无条件 `setPendingApproval(null)`，后到的审批会被旧卡片清掉、只能等 120s 超时 | 权限规则是按「bash 特例」写的，没有把「模式 = 审批策略」当作一等概念；审批队列本身是串行的（`ChatLoop.ts` 逐 call await），但前端状态模型没跟上多审批场景 | 条 18、32：`auto` 改为 `* allow`（含 bash）、`build` 改 `defaultPermission=ask` + `* ask`（全部工具）、`plan` 保持只读；UI 标签改「免确认 / 只读 / 每步确认」；store 增加 `clearPendingApproval(id)` 只清匹配的审批；`verify-standard` 的 [3][4] 显式指定 build、[6] 改断言 Auto 免审批 + Build 下 echo 也要确认（40/0）|\n
| E47 | 加对话回退时，最初把 `RewindSessionResponseSchema` 放在 `SimpleMessageSchema` 之前，TS 报 `Block-scoped variable used before its declaration`；验证脚本里写 `(await json(path).payload ?? [])` 因为成员访问优先于 await，拿到的是 Promise 上的 undefined，最后一条断言假失败 | zod schema 是运行时常量、存在定义顺序依赖；`await` 优先级低于 `.` ，`await f().x` 实际是 `await (f().x)` | 条 18、44：契约块移到消息 DTO 之后；探针改成 `(await json(path)).payload`；另注意回退接口拒绝在 `status='streaming'` 时执行（409），否则会删到一半的占位消息与工具记录 |\n
| E48 | 真实 DSH 社区插件（DDDMUC/dsh-free-search 等）被判 v2 / unverified / 0 工具；collectHostRanges 把 apiVersion 当 host 版本范围，rangeIncludes 解析不了，inferApiVersion 又只在有 extensionPoints/capabilities/engines 时才认 v3；真实 npm 包用 package.json 的 dsh{} 字段，归一化完全不认识 | 归一化规则是按仓库内 5 个教科书式示例清单写的，没覆盖社区实际布局；代际字段与 host 范围混为一谈，一个解析失败就拖累整份清单 | 条 18、44：代际字段不再进 hostRanges、显式 apiVersion 优先；补 dsh.engines / dshReleases / bin / bundle / client.inject；工具支持对象形式与别名；新增全局桥接基址让无 endpoint 的工具也能真正调用，带 stdio MCP 的插件由用户显式接入；verify-plugin-compat 用 8 份 fixture 覆盖全代际（45/0）|
| E49 | 接「对话失败自动重试」时，`useChatStream.ts` 已经写好了完整重试循环（指数退避、换新幂等键、带 `retryOf` 清失败轮次），但它依赖的两个契约从未落地：`streamChat()` 仍返回 `Promise<void>`（拿不到 `summary.error` / `summary.done`），store 里也没有 `retryState` / `setRetryState`，`tsc` 报 10 处 `Property 'error' does not exist on type 'void'` / `Property 'setRetryState' does not exist`；更隐蔽的是重试进度条 UI 同样缺失，重试过程对用户完全不可见 | 上一轮只写了调用方逻辑，没同步补齐被调方的返回类型与全局状态；`npm run typecheck` 被跳过才让半成品留在仓库里 | 条 24、25：交付前必跑 typecheck/lint/build，任何 red 都视为未完成；`streamChat` 内部收集 `done` / `error` 帧返回 `StreamSummary`，store 补 `RetryState` + `setRetryState`，`ChatView` 渲染带倒计时的琥珀进度条与「停止重试」（走 abort 中断整条重试链）。本次修完 typecheck/lint/build 全绿 |
| E50 | 用户要求「完整模仿 Codex 或 Claude 界面」，但现有界面是把样式散落在几十个组件里的硬编码 Tailwind class（冷蓝 slate + 黑白反色按钮），无法整体换肤；且深色模式靠系统 media query，没有用户可控开关 | 没有把颜色收敛成语义令牌（semantic token），每个组件各自写 `bg-white` / `bg-slate-900` / `dark:bg-[#0d0d0d]`，改一处风格要动几十个文件；主题也缺少持久化 | 条 18、44：把 `tailwind.config.ts` 的 `slate` 重定义为暖灰阶、新增唯一强调色 `accent`（陶土橙）与 `canvas/sidebar/line/ink/subtle` 语义色、`darkMode: 'class'`；`index.css` 沉淀 `cl-pop` / `cl-card` / `cl-icon-btn` / `cl-btn-primary` / `cl-chip` 复用类；新增 `lib/theme.ts` 三态主题（localStorage + 系统监听 + 首屏前挂载避免闪白）与 `ThemeToggle`/`BrandMark`；侧栏、顶栏、消息流、输入框、空状态、代码块（语言标签+复制）、任务清单（进度条）、审批卡、所有 Dialog 统一暖色视觉。截图核对浅色/深色/空状态三态，verify-standard 40/0、rewind 34/0、context 46/0 全绿 |
| E51 | 用户要「实时思考过程 + 输出速度/token + 提示词注入」。调研发现三家 provider 全都在 `default: break` 处丢弃推理字段（OpenAI reasoning_content / Anthropic thinking_delta / Ollama thinking）；前端 `onUsage` handler 从未实现，服务端 usage 按轮直传不累加，且 OpenAI 请求没带 `stream_options.include_usage` 导致多数端点根本不返回 usage；`ChatStreamRequest` 无注入字段，引用文件/AGENTS.md 直接拼进 system prompt 无任何不可信声明 | 功能跨越 shared 契约 → 三家 adapter → ChatLoop → store → UI 六层，任何一层漏掉就断链；之前只发 thinking 预算不接收内容 | 条 18、44：AgentEvent 加 `reasoning_delta`、SSE 加 `reasoning` 帧，`SimpleReasoning/SimpleUsage/MessageUsage` 契约落地；三家 adapter 解析推理字段、OpenAI 补 include_usage；ChatLoop 累加 usage 并把 reasoning+usage 落库（messages 加 `reasoning`/`usage_json` 列 + 幂等迁移）；前端 ReasoningPanel（流式展开+折叠+拖拽缩放+复制）、StreamStatusBar（3s 滑动窗口速度 + 真实 token）、PromptInjector（本轮注入+模板）；引用文件与 AGENTS.md 加 untrusted 围栏与优先级声明。新增 verify-agent-ui 20/0 覆盖三能力全链路 |
| E52 | 跑全量回归后 `/api/settings` 的 keyTail 从 `rify` 变成 `1234`——`verify-loop.mjs` 为测「错误 Key 命中 401」直接 `PUT apiKey:'invalid-key'` 再 `PUT apiKey:'sk-verify-abcdef1234'`，而设置 API 不回显完整 key，脚本无从保存原文，导致用户真实 API Key 被永久覆盖且无法自动还原 | 验证脚本为了造错误场景改动了用户的持久化凭据，违反了「测试不得破坏用户数据」的基本约束；E40 同类问题（验证脚本污染用户数据）第二次发生 | 条 26、44：新增 `scripts/lib/settings-guard.mjs`——执行前快照 baseUrl/model/kind、退出（含异常）还原，并在运行期拦截任何 body 含 `apiKey` 的 `PUT /api/settings`，直接抛错阻断；verify-loop/agent/fs/standard/extras/context 全部改造：401 用例统一改用 mock 的 `RETRY_AUTH` 触发词，脱敏断言从「响应不含某个假 Key 字符串」升级为「响应根本没有 apiKey 字段 + keyTail/hasApiKey 前后不变」。本次清掉 5 个脚本里残留的假 Key 写入，跑完全量回归后配置仍指向真实 provider。Key 已被覆盖、无法自动还原，需用户重填。另补齐 mock 的 RETRY_ONCE/ALWAYS/AUTH 故障注入与后端 `discardFailedTurn` 安全边界（只允许清理尾部失败轮），verify-retry 24/0；flaky prompt 改用 randomUUID 保证可重复运行 |
| E53 | `npm run verify:retry` 报 14 项失败并称 mock 缺 RETRY_* 故障注入，但磁盘上的 `mock-upstream.mjs` 明明已有这些代码；同时 `verify:loop` 跑完把 `/api/settings` 永久留在 mock 上，用户的真实 provider 配置被悄悄改掉 | ① :3999 上跑的是改动前启动的旧进程——代码改了不等于进程改了，Node 不会热更新；② 脚本只 PUT 不还原，验证即污染用户环境；③ 失败信息只写「期望 true 实际 false」，没有指出前置条件不满足，把环境问题伪装成契约回归 | 条 26、44：mock 增加 `GET /__meta`（version/features/pid/startedAt）；`verify-retry` 默认用随机空闲端口自建实例、跑完 kill，从根上摆脱人工启动的旧进程；显式传 `MOCK_BASE` 时先校验能力版本，低于 v2 直接输出「重启 mock 或去掉 MOCK_BASE」并 exit 1，不再抛 14 个假失败；所有 verify 脚本接入 settings-guard 自动还原，实测全量回归后 baseUrl 仍是真实 provider |
| E54 | 用户给出 Codex 风格三栏工作台截图要求「按照这个做」。原界面是单栏对话 + 右侧什么都没有：工具调用散在正文下方的一行 chip、思考过程是独立紫框、速度条只在有 token 时出现；同时后端没有任何工作区浏览接口，右栏的文件树/审阅/终端无数据可渲染 | 界面信息架构还停留在「聊天窗口」，没有把「任务流 / 回合过程 / 工作区」三件事分层；工具调用与思考是两条并行 UI，读不出「这一轮做了什么、什么时候结束」；`/api/files` 只管理上传附件，不暴露仓库文件 | 条 18、22、44：左栏加 `⌘K` 搜索、任务状态标签与相对时间；中栏用 `TurnTimeline` 把思考 + 工具步骤合并为 `思考了 Xs · N 步`（编辑显示 −/+ diff、bash 显示输出、末尾 Done、可折叠/拖拽/复制），历史轮次折叠、最后一条与流式展开；新增 `WorkspacePanel`（文件树三层 / 审阅 diff / 终端记录）与全宽 `AppStatusBar`（Agent 状态、tok/s、Tokens、Diff、workspace、local）；后端新增只读 `GET /api/workspace` 与 `/api/workspace/file`（跳过依赖目录、400 项上限、realpath 复核、512 KiB、二进制拒绝）。Diff 只从成功的 write_file/edit_file 归因，bash 改动不猜测；verify-loop 增加 9 条工作区断言（39/0，含 .env/数据库/密钥拒读） |
| E55 | 用户要求「内置 REA 逆向工具」。上游 `greatworks/REA-zh` 是 Agent Skill + 说明文档，REA 本体是 npm 包 `rea-agents`：最新 6.10.1 解包 186MB 且要求 Node ≥22.23.4，本机 22.22.2 无法启动；把上游 Skill 原样拷入 `presets/skills` 时，`description` 超过加载器 1024 字符上限、脚本路径按「技能目录为 cwd」写、还带一段 WorkBuddy 专用注册说明 | 只把「说明书」内置不等于工具可用；不核 Node 版本会得到一个永远起不来的连接器；不裁剪 frontmatter 会导致技能静默加载失败（reloadSkills 只计数 errors，不报具体文件） | 条 18、22、44：内置 `rea` Skill（frontmatter 精简为 `name: rea` + 短描述，脚本路径改为 `node presets/skills/rea/scripts/...`，适配段重写为能力中心接入说明，保留 MIT LICENSE/NOTICE）；MCP 目录新增 `rea` 条目并允许 `serverId` 特判（工具前缀 `mcp__rea__` 而不是 `mcp__mcp-catalog-rea__`），版本钉 `rea-agents@6.5.0`（Node 22.19+ 可用、解包 25MB），目录里明确写 Node/引擎/207 工具/用完断开；实测 initialize→tools/list 207→list_documents→disconnect 全通，verify:mcp 30/0 |
| E56 | 用户要求「把 awesome-deepseek-harness-zh 的插件和 skill 都内置」，并问「UI 修改插件有用吗」。直接照单全收会出两类问题：桌面端/TUI/IM 网关根本不是插件，UI 插件依赖 DSH 的 `client.inject`，本客户端不执行第三方前端代码，装上也只显示 0 个工具；而 4 个 Skill 里 archify 仓库 1.8GB、anbeime 是商店不是技能、mattpocock 是 38 个技能的合集 | 把「生态目录」误当成「可安装清单」；技能加载器还有 description ≤1024、资源全量列进上下文两个隐性上限 | 条 18、22、44：① 内置 6 个技能（archify 3.2.0 去 examples、mattpocock 38 技能打成一个索引条目、last30days、modsearch、modlens、dsh-ecosystem），脚本路径固定为 `presets/skills/<name>/...`，资源列表超 60 条只列前 60；② 市场 CATALOG 新增 9 个 `hostOnly` 条目，`installable:false` + 具体原因，安装接口 409，避免假安装；③ `dsh-ecosystem` 技能给出三类插件判定与逐项结论。verify:mcp 37/0、verify:market 84/0 |
| E57 | 用户要求「把智能体团队加进去，并创建类似群聊的界面」。现有代码只有 `agent__spawn` 子代理（主 Agent 派生一次性子任务），没有多成员会话、没有消息作者、SSE 也不知道谁在说话；如果直接按「多 Agent 同时回复」做，一轮会放大成 N 次模型调用，成本与串流复杂度都不可控 | 团队协作被误解为「并发广播」；消息表没有作者维度，前端只能把所有回复画成同一个 Agent；会话也没有类型区分 | 条 18、22、44：① `sessions` 加 `kind/team_json`、`messages` 加 `author_*`，`SimpleSession/SimpleMessage/SimpleMeta` 扩展并保持旧数据兼容；② 本轮只做**单发言者**路由：`@名字`/`@角色` 命中谁谁答，未点名由队长答，一轮一次模型调用；③ 前端 `TeamCreateDialog` + `TeamMembersStrip` + 作者头像/角色 chip + 团队头像堆叠 + 侧栏 `👥 N 人`，形成群聊观感；④ 新增 `verify:team` 21 项覆盖模板/路由/落库/删除。全量 483/0 |
| E58 | 顶栏右侧并排 6 个无标签图标（会话配置 / 能力中心 / 缓存 / 插件 / 面板 / 设置），用户截图指出要改：图标语义靠猜，设置画成太阳容易被当成主题切换，且挤占标题空间 | 功能入口按「加一个功能就加一个图标」增长，没有信息层级；纯图标在高密度顶栏里既不可扫读也不可发现 | 条 18、22：新增 `HeaderMenu`，顶栏只留面板开关 + 「更多」；菜单项统一 16px 图标 + 主标签 + 一行说明，支持外部点击/Esc 关闭与 aria-haspopup/expanded；截图核对 `data/ui-header-simple.png`、`ui-header-menu.png` |
| E59 | 用户要求「支持左右缩放」：右栏工作区固定 272px、左栏固定 262px，终端输出/文件树在窄栏里频繁换行，无法按任务调整阅读面积 | 布局宽度写死在 className 里，没有持久化，也没有键盘可达的调整手段；只加 CSS resize 会破坏 flex 高度与滚动容器 | 条 18、22：新增 `useResizableWidth`（Pointer Events + pointer capture，拖动时锁光标/选中），左栏右边缘 / 右栏左边缘各 8px 手柄，宽度 220–420 / 220–620，默认 262 / 288，存 localStorage，双击复位，方向键 16px（Shift 48px）；手柄 `role=separator` + aria 标签。CDP 实测 288→438→454（键盘）与 262→322，刷新后保持 |
| E60 | 侧栏底部并排 5 个无标签图标（能力中心 / 插件市场 / 定时任务 / 资料库 / 缓存事实），用户截图指出要改：图标语义不直观、点击目标小、与任务列表抢注意力 | 与 E58 同源：按「加功能就加图标」增长，缺少信息层级；底部一行 5 个 28px 图标既不可扫读也不可发现 | 条 18、22：新增 `SidebarToolsMenu`，底部改为「工具与能力」按钮 + 向上弹出菜单，每项图标+名称+说明，支持外部点击/Esc；折叠态保留图标但 title 写全说明。截图核对 `data/ui-sidebar-tools.png` |
| E61 | 切换会话时旧消息一直保留到新请求返回，随后硬切；用户要求「对话切换要有过渡动画」。本地 SQLite 返回 <20ms，直接加淡入会变成骨架一闪而过；点当前会话还会误清空消息 | 切换只改 id、不清 UI 状态；没有加载态，无法区分「旧内容」与「新内容」；动画缺少最短展示时间 | 条 18、22：`setCurrentSessionId` 在 id 变化时清空 messages/toolCalls 并置 `messagesLoading`（同 id 直接返回，避免误清空）；新增会话骨架屏 + 最短 160ms 展示；消息区 `key=sessionId` + `.cl-session-enter` 220ms 淡入上移；侧栏选中条 `.cl-session-indicator` 弹入；`prefers-reduced-motion` 关闭动画。CDP 实测点击后 50ms 旧文本消失、骨架出现，650ms 后新会话淡入 |
| E62 | 右侧面板 `文件/审阅/终端` 切换时下划线瞬间跳位、内容硬切，用户截图要求补过渡 | 下划线写在每个 active 按钮内部，天然无法做位置过渡；tab 内容没有 key，React 复用 DOM，CSS 动画不会重放 | 条 18、22：下划线改为 tab bar 内唯一元素，`ResizeObserver` 测量按钮 left/width（面板缩放时重算），`transform/width` 200ms 过渡；内容 `key=tab` + `.cl-panel-enter` 180ms 淡入右移；文件预览以 path 为 key。实测 40ms 采样 55→36.9→23.4→14，过渡生效 |
| E63 | 用户要求「终端的界面要是真实的终端，能够显示 AI 执行命令」；原终端页是三张白底卡片，只显示 stdout 或 stderr 其中之一，没有 exit code / 耗时，Windows 输出还是乱码 | 把「工具调用记录」直接当终端用；没有转录层，信息字段被丢掉；子进程输出按 UTF-8 硬解，Windows cmd 的 GBK 字节必然乱码 | 条 18、22、44：① `TerminalTab` 重写为终端转录（深色画布 / 窗口圆点 / `agent@workspace:~$` / stdout+stderr 分色 / exit+duration+time / 运行态 / 自动滚底 / 光标）；② `bash.ts` 收集 Buffer，close 时严格 UTF-8 失败回退 GBK，并补 Windows cmd 与另一套 shell 的语法说明。实测中文输出正常，全量 483/0 |
| E64 | 右侧页签下划线相对文字右移约 8px，用户截图指出「有偏移」 | 绝对定位的 flex 子元素只给 `bottom-0`、没给 `left`：静态位置来自内容区起点（含 `px-2` 的 8px），`translateX` 又用边框盒坐标加了一遍；另外字体晚加载会让按钮宽度变化而没人重测 | 条 18、22：给下划线加 `left-0` 固定原点，初始 left 归零，`document.fonts.ready` 后再测一次。CDP 量三个页签文字中心 vs 下划线中心，偏差 0.00px |
| E65 | 顶栏「更多」菜单与侧栏「工具与能力」菜单并存，同一批功能（能力中心 / 插件市场 / 定时任务 / 资料库 / 缓存事实 / 设置）在两处重复出现，用户要跨菜单找 | 每加一个功能就多一个菜单项，两个菜单各自增长；弹窗都是「fixed 全屏遮罩 + 自己带标题栏」，无法复用成页面 | 条 18、22：新增统一设置窗口（左侧 214px 分区导航 + 右侧内容区，7 个分区）；`Modal` 增加 `embedded` 模式，6 个面板组件支持嵌入；store 新增 `settingsSection`/`openSettings`；删除 HeaderMenu 与 SidebarToolsMenu，App 不再挂载 6 个弹窗。CDP 实测 7 个分区均可切换并正确渲染 |
| E66 | 用户要求「支持分组选择、排队发送和插话」；此前团队只能 @ 一个人、生成中按 Enter 被静默忽略、想打断只能先停再重发 | 团队路由只解析第一个 @；发送逻辑在 `streaming` 时直接 return，没有队列概念；abort 与新消息没有衔接点 | 条 18、22、44：① 服务端 `resolveTeamMentions` 解析全部点名成员，回复由第一个被点名者代表并在提示词里告知其余成员（仍是单次调用）；② store 增加 `queuedMessages`，生成中 Enter 入队、面板可删可清空，本轮正常结束后自动续发；③ `useChatStream.interrupt` 用 `pendingInterruptRef` + `sendRef` 在当前轮收尾时发出新消息，被中断轮次落库为 interrupted。mock 新增 SLOW_DEMO 延迟触发词做流式窗口验证 |
| E67 | 接手基线 `npm run typecheck` 直接红 21 条，绝大多数是 `TS2307: Cannot find module '@agent/shared'`，其余是随之级联的 `TS7006` 隐式 any；而 `packages/shared` 源码、`main/types` 字段、`package-lock.json` 全都正常 | 项目目录被复制过一次，Windows 复制目录不保留 junction：`node_modules/@agent/{shared,server,web,desktop}` 变成四个**空目录**，TS 按 exports 找到目录却没有 `src/index.ts`。看上去像契约代码坏了，实际是链接丢了 | 条 24、25：用 `fs.symlinkSync(src, link, 'junction')` 重建四条链接（失败退化为目录副本，与 `scripts/restore-deps.mjs` 的 `ensureWorkspaceLinks()` 同策略）；重建后 shared/desktop/server/web 四包 typecheck 全绿。接手时见到成片 `@agent/shared` 找不到，先查 workspace 链接，不要先怀疑契约 |
| E68 | 桌面壳 `npm run smoke` 从未成功过：先是 `SyntaxError: The requested module 'electron' does not provide an export named 'BrowserWindow'`，接着一路 `GPU process exited unexpectedly: exit_code=5` 直到 `FATAL: GPU process isn't usable. Goodbye.`，`data/desktop-smoke.png` 从来没生成过 | ① 父 shell 里残留 `ELECTRON_RUN_AS_NODE=1`，electron.exe 被降级成纯 Node，主进程 ESM 解析 'electron' 必然失败；② 会话无 GPU（远程/服务会话），Chromium GPU 进程反复退出即 FATAL；两者都不是应用代码问题，但都会让人误以为桌面端没写 | 条 24、25：新增 `apps/desktop/scripts/launch.mjs` 作为唯一启动入口——删掉 `ELECTRON_RUN_AS_NODE`，并在 `--smoke` / `--software-gpu` / `DESKTOP_SOFTWARE_GPU=1` 时补 `--no-sandbox --in-process-gpu --disable-gpu-sandbox` 走软件渲染；`start` / `smoke` / `dev` 全部改走该入口。实测在「坏环境变量 + 无 GPU」下 `npm run smoke` 产出截图并打印 `SMOKE_RESULT`，`verify:protocol` 17/0 |
| E69 | 桌面端顶栏图钉点下去图标高亮，窗口却不在最前；`isAlwaysOnTop()` 读回 false。逐层排查后确认不是竞态：同一窗口连续写 5 次，「关→开」的第二次起才偶尔生效，且不同层级表现不同 | Windows 上 `setAlwaysOnTop(true, 'floating')`、`'modal-panel'`、以及**不传层级**（内部等价 floating）都写不进去；`'screen-saver'` / `'pop-up-menu'` / `'normal'` 可以。原代码用的是 `'floating'`（照 macOS 语义抄的），于是成了「UI 有状态、OS 无效果」。另外新窗口**第一次**置顶写入会被系统丢弃 | 条 22、44：置顶收敛到 `apps/desktop/electron/topmost.mjs` 单点实现，按平台选层级（Windows `screen-saver` / macOS `floating`），生产与回归脚本共用同一份；新增 `npm run verify:window -w @agent/desktop`，断言口径为「5 次尝试至少 1 次生效 + 取消后不残留 + 尺寸不变」——因为该自动化会话偶发丢首写，逐次硬断言会误报，逐次结果仍会打印供人工核对。冒烟探针同时记录 `pinProbe` 与浮动窗尺寸还原（460×660 → 1480×920） |
| E70 | 用户要求界面「只要白色主题和黑色主题，不要其他颜色」。把调色板、强调色、diff 红绿、语法高亮全部改成灰度后，截图统计仍有 2~3% 像素带色度、最大通道差 200+，肉眼看是灰的但满屏彩边 | 颜色不是设计给的，是 **ClearType 次像素抗锯齿**：Windows 上每个字的边缘都带青/黄描边，截图放大即现。只改 CSS 永远清不掉，因为彩色发生在字体光栅化阶段 | 条 22、44：① 调色板全部改成 R=G=B 的中性灰（浅色主题近黑强调、深色主题近白强调），语义色靠明度+符号+边框区分；② 语法高亮换自定义 `mono-dark` / `mono-light`（`src/lib/monoTheme.ts`，纯灰阶 + 粗细/斜体）；③ 主进程 `app.commandLine.appendSwitch('disable-lcd-text')` 关闭次像素抗锯齿，文字走灰度 AA；④ 冒烟增加色度门禁：两张主题截图逐像素算 `max(R,G,B)−min(R,G,B)`，彩色像素必须为 0，否则 `npm run smoke` 退出码 1。实测两主题 `chromaticPixels=0`（深色 maxChroma 0、浅色 ≤6） |
| E71 | 反复跑桌面冒烟时，窗口不断在用户屏幕上弹出，干扰用户在别的程序里全屏游戏 | 冒烟用的是正常可见窗口（`ready-to-show` → `show()`），验证一次闪一次；且 `app.exit()` 偶发被 mock 子进程挂住，进程残留继续渲染占 GPU | 条 22、44：冒烟改为**全程隐藏窗口**（`if (!SMOKE) show()` + `paintWhenInitiallyHidden: true`，隐藏窗口仍合成帧，`capturePage`/`executeJavaScript` 均可用），`verify-window` 同步改 `show: false`；`finally` 里补 `setTimeout(() => process.exit(code), 1200)` 兜底，避免残留进程。实测隐藏模式截图正常、退出码 0、无残留 electron 进程 |
| E72 | 打包出来的 exe 一启动就弹「A JavaScript error occurred in the main process: spawn ... ENOENT」，窗口还没出来进程就报错 | 主进程用 `spawn(process.execPath, [<ROOT>/mock/app-server.mjs], { cwd: ROOT })` 拉起 Mock app-server。打包后 `ROOT` 指向 `resources/app.asar`——**asar 是一个文件，不是目录**，既不能作为 cwd，也不存在 `mock/` 子目录，于是 spawn 直接 ENOENT。开发态一切正常，所以直到打包才暴露 | 条 22、44：packager 的 `asar.unpack` 在本版本不会生成 `app.asar.unpacked`，改用 `extraResource: [mock, shared]` 把两者拷进 `resources/`；主进程新增 `realRoot()`（打包态 `process.resourcesPath`、开发态项目目录），spawn 的脚本路径与 cwd 统一走它；同时给 `child.on('error')` 加处理，避免异步错误变成主进程崩溃框。打包版冒烟实测出现 `mock-app-server] ready`、无 `spawn failed` |
| E73 | 关掉窗口时弹「TypeError: Object has been destroyed」，堆栈指向 stdio 逐行读取回调 | mock 子进程在窗口关闭后仍会吐事件，回调里 `win?.webContents.send(...)` 的 `?.` 只能挡 null，挡不住「BrowserWindow 对象存在但已销毁」，访问 `webContents` 直接抛；该异常未被捕获，Electron 弹出阻塞式错误框。同理 `snapshotState()` 里的 `win?.isAlwaysOnTop()` 也有同样风险 | 条 22、44：统一 `sendToRenderer()`（检查 `win.isDestroyed()` / `webContents.isDestroyed()`，并尊重 `quitting` 标记）；`win.on('closed')` 置 null；`snapshotState` / 置顶 / 浮动全部加 `isDestroyed()` 守卫；`process.on('uncaughtException')` 兜底写 `userData/main-error.log` 并通知界面，不再弹框。冒烟新增「关窗竞态」步骤：销毁窗口后再等 900ms，断言 `closeRaceErrors=[]`；`window-all-closed` 在冒烟态不自动退出 |
| E74 | 用户反馈「设置点不了」：侧栏底部齿轮图标点击无任何反应 | 那个 `<Settings2>` 只是装饰性 svg，所在行是一个普通 `<div>`，从来没有绑定 onClick，也没有 setting 面板可开——视觉上像按钮，实际是死的 | 条 22、44：新增 `SettingsDialog`（外观 / 连接 / 窗口 / 关于，只放真会生效的项），侧栏底部改为真按钮（`data-settings-trigger` + aria-label + hover 反馈），store 增加 `settingsOpen`；冒烟增加功能探针（trigger→opened→closed 三项断言）。另记一个抓图坑：隐藏窗口截「刚打开的弹窗」会拿到旧合成帧，`stayHidden/stayAwake` 与 `backgroundThrottling:false` 均无效，视觉核对需 `SMOKE_OFFSCREEN=1` 把窗口移到屏幕外再显示 |
| E75 | 用户反馈「点击新建对话会创建两个」。冒烟实测一次点击 `added=2`，两条 `data-thread-id` 完全相同 | `thread/start` 协议是「先 `thread/started` 通知、再返回结果」，两处都往 threads 列表写：通知分支按 id 去重，`newThread()` 里的 `[response.thread, ...state.threads]` 没去重；通知先到、响应后到，同 id 插入两次。属于「同一条数据两个来源只在一侧做幂等」的典型漏 | 条 22、44：`newThread()` 改为按 id 过滤后再 prepend，与通知分支同一语义；冒烟新增 `newThreadProbe`（点一次「+」，比较 `[data-thread-id]` 前后数量与新增 id，断言 added===1），列表项加 `data-thread-id`、按钮加 `data-new-thread` 作为可观测锚点。开发版与打包版均 `added=1`。另核查同类：`turns` 走 `ensureTurn`、`items` 走 `upsertItem` 均已幂等，未受影响 |
| E76 | 用户要「有 API 密钥的添加功能」。原桌面端只连内置 Mock，没有任何模型配置入口；如果只加一个输入框把 key 存进 localStorage，就是「看着能填、实际没用」的假控件 | 桌面端从来没有真实模型通道：`turn/start` 全部转发给 Mock 子进程，渲染层的 store 也只认 app-server 事件。要做成真功能，必须同时解决「安全存 key」「真实流式」「事件形状兼容」三件事 | 条 22、28、44：① `model-config.mjs` 用 `safeStorage`（DPAPI）加密落盘，接口只回 `hasKey/keyTail`，省略字段=不改、空串=清除，不支持加密时降级并标 `weak`；② `model-provider.mjs` 实现 OpenAI 兼容 / Anthropic / Ollama 三家流式与 `testConnection`；③ `main.mjs` 增加 `handleRequest()`：`isRealReady()` 时 `turn/start` 走真实 provider，发出的事件与 Mock 同名同形，渲染层零分支；④ 设置面板加「模型接入」表单，保存后输入框清空、侧栏显示 `真实模型 · <model>`。冒烟三段自验：表单保存、直连流式（74 字/42 帧）、界面发消息确认走真实 provider；冒烟用独立 profile 不碰用户密钥 |
| E77 | 用户要「市面上所有 agent 客户端的基本功能」。原桌面端只能聊天：没有工具、没有多轮、关掉就丢会话；如果只加几个按钮，就是空壳 | 「基本功能」的实质是**能干活**：读写文件、跑命令、带上下文、重启还在。这需要同时补工具层、工具循环、历史转换（三家协议格式不同）、会话持久化与审批 | 条 22、28、44：① `agent/tools.mjs` 8 个工具 + 路径沙箱 + 大小/二进制/输出限制 + 环境变量过滤；② `agent/runtime.mjs` 中立历史 → 三家协议转换、≤8 轮工具循环、`AGENTS.md` 注入、`userData/agent-state.json` 持久化；③ `main.mjs` 真实模式 `thread/*`/`turn/start` 走运行时，新增 `approval/request` 与 `workspace:*` IPC；④ UI：命令审批卡、工作区选择、真实文件树。冒烟验证工具往返（参数分片拼接、工具输出含 hello、history=4）、真实目录树 3 节点、线程仍 added=1。**顺带修掉**：真实模式线程视图缺 `group/updatedAt` 会被侧栏分组过滤，导致「新建了但看不见」。文档 §27 同时列出与主流客户端的 8 项差距，不用「已完成」含糊过去 |
| E78 | 自检桌面端全部源码时发现 13 处缺陷，其中两类最危险：① `write_file` 可经符号链接父目录把文件写到工作区之外（安全边界失效）；② 5 个「假控件」（Composer 的模型下拉/推理/附件、侧栏搜索、项目行）点了毫无反应 | ① `safePath` 在目标文件不存在时用 `allowMissing` 跳过了 realpath 校验，而父目录完全可能是指向外部符号链接；② 界面是先按视觉稿搭的，控件留着但没接行为，违反了本项目「只放点了会生效的控件」的自定条款（E74 已立过同一条，此处再次发生） | 条 22、28、44：① 新增 `parentStaysInside()`，从目标向上找第一个存在的祖先目录做 realpath 判定，且在 `mkdirSync` 之前执行；② 假控件逐个处理——模型按钮接设置并显示真实模型、搜索改真实过滤、项目行绑定目录、删除未实现的附件/推理/装饰图标；③ 另修 11 处：未捕获 rejection、关窗后审批不发拒绝、`workspace:set` 不校验目录、`**/*.ts` 匹配不到根文件、写文件失败被谎报「已中止」、中断留下悬挂 tool_calls、历史无界增长、切线程不刷新工作区、浮动模式无设置入口、verify:window 断言与实现矛盾。自检结论与 5 项残余风险记在 HANDOFF §28 |
| E79 | 用户要「添加模型时能查看可用模型」。原设置里只能手打模型 ID，填错就只能等请求报错；而服务端网页版早就有「拉取模型列表」 | 桌面端的模型配置是后来补的（E76），当时只做了保存与连通性测试，没做模型发现。手打 ID 对 DeepSeek / Moonshot / SenseOne 这类命名差异大的平台最容易出错 | 条 22、44：`model-provider.mjs` 新增 `listModels()`，按协议走 `/models`、`/v1/models`、`/api/tags`，兼容 `{data:[{id}]}` 与 `{models:[{name}]}`；IPC `model:list` 支持**未保存的表单值**（key 为空则回落到已存密钥），失败把 HTTP 状态与响应片段原样返回；设置里加「查看可用模型」+ 可选列表（打勾当前项）。冒烟断言：拉取到 3 个 → 点第一条 → 模型名输入框被回填。另修冒烟时序：mock 上游原本在表单探针之后才启动，导致拉列表必然 fetch failed，现提前到冒烟开始处统一拉起 |
| E80 | 用户指着输入栏问「没有上下文和思考强度的修改」。原控件行只有模式徽标与模型名，既看不到这轮占了多少上下文，也没有思考深度可选 | 上一轮清理假控件时，把 mock 时期那个「推理 中」按钮删了（它本来就没接行为），但没有补上真实实现；上下文用量在 server 版有，桌面端从未做过 | 条 22、44：① 上下文条按「有 usage 用真实值、没有则字符粗估并标 ≈」显示，分母取设置里的 `contextWindow`（默认 128k，可改）——**不猜模型窗口**；② 思考强度五档存进模型配置，按协议映射：OpenAI `reasoning_effort`、Anthropic `thinking.budget_tokens`（1024/3072/6144）、Ollama `think`；`自动/关` 一律不下发，避免严格网关 400；③ 输入栏与设置共用同一份配置。冒烟 `composerProbe` 断言「切到高 → model.state() 返回 high」证明落库而非仅改界面；实测真实 usage 显示 `2.3k / 128k`、估算显示 `≈59 / 128k` |
| E81 | 用户截图指出「浏览器」页签「没有用」：里面是手画的假窗口 + 一行「浏览器占位 · 第二阶段接 WebContentsView」 | 该页签是按视觉稿搭的静态占位，从来没有真实 web 容器；`webviewTag` 也没开，就算写了 `<webview>` 也不会渲染 | 条 22、44：① 开 `webviewTag`，用 `<webview partition="persist:agent-browser">` 做真实容器，配地址栏（补协议 / 搜索兜底 / 前进后退刷新 / 系统浏览器打开）与地址持久化；② 安全基线：`will-attach-webview` 删 preload、禁 node、只放行 http(s)（否则浏览页等价于任意本地文件读取），`shell:open-external` 同样校验；③ 冒烟 `browserProbe` 真让它加载 `http://127.0.0.1:3999/health` 并在 guest 里读 `document.body.innerText` 断言拿到 `{"status":"ok"…}`。**踩坑**：`win.capturePage()` 不含 guest 像素（截出来是空面板），必须单独 `webContents.getAllWebContents().find(wc=>wc.getType()==='webview').capturePage()`，现已产出窗口图与 guest 图两份证据 |
| E82 | 用真实厂商密钥跑完整回合时，前几次全是 `HTTP 429 inference exceeds tpm/rpm limit`，桌面端直接失败——审计时把「无重试」列为残余风险，这次真的撞上了 | 主进程的 provider 只做一次 fetch，没有退避重试；而厂商按 TPM/RPM 限流，正常使用必然会碰到 | 条 22、44：`streamChat` 外层加最多 4 次重试，只对 `408/425/429/500/502/503/504` 与网络错误，指数退避（尊重 `Retry-After`，上限 20s），并**仅在尚未输出任何内容时**重试（已流出的文本不能重放，否则界面重复）；实测 1s→2s→4s 后成功，连续 4 次仍 429 时正确置 failed |
| E83 | 真实回合探针显示 `HISTORY 0`：模型答对了，但 `agent-state.json` 里没有对话历史，等于「这轮没记住」 | `createThread()` 返回的是 `threadView()` 生成的**展示副本**（为了给侧栏补 group/updatedAt），调用方拿副本去跑回合，`history` 全写进副本，持久化的实体没变 | 条 22、44：`createThread()` 改为返回实体，视图由调用方显式 `threadView()` 包装（`thread/start` 的 IPC 响应与 `thread/started` 通知仍用视图，侧栏字段不缺）；修复后同一条探针 `HISTORY` 由 0 变 1（失败轮仍记 1 条 user），历史可跨轮累积 |
| E84 | 用户反馈两件事：① 连点「新建对话」会堆出一串同名空对话；② 侧栏只有「今天/昨天/更早」，要「置顶 / 最近 / 分组」三段 | ① `newThread()` 无条件建线程，没有「当前已是空白新对话」的判断；② 线程缺 `pinned` 字段，时间只有「2 小时前」这种展示文案，无法排序分区 | 条 22、44：① `newThread()` 先判断 `turns` 为空且标题是默认名则直接 return；② 实体与视图补 `pinned` / `updatedAtMs` / `createdAtMs`，`thread/pin` IPC 持久化置顶，侧栏按「置顶 / 最近（7 天内）/ 分组（更早）」三段渲染，行内悬停出图钉；Mock 线程不在持久化里，主进程回 `reason:'unknown-thread'`，渲染层据此保留本地置顶不回滚。冒烟断言：连点两次 `added=1`、`afterSecondClick=0`；点图钉后 `pinnedCount=1`、`sectionLabels=["pinned","recent","grouped"]` |
| E85 | 用户发「你好」后只有 `用时 7s · ↑0 ↓0`，没有任何回复也没有报错，像卡死。7 秒恰好是 1s+2s+4s 重试退避之和 → 实际是限流 429 耗尽重试后失败 | 两个洞叠加：① `turn/completed` 带了 `error`，但 store 的 handler 只取 `status`/`usage`，把错误丢了；② `TurnView` 仅在有 `usage` 时渲染状态行，于是界面呈现「完成但空白」。另外重试的 7 秒里完全没有提示 | 条 22、44：① store 保存 `turn.error`，`TurnView` 在 failed 时渲染行内错误卡（原始错误 + 重试按钮）；② `onRetry` → `app-server/notice`，输入栏上方显示「N 秒后重试（第 k 次）」，回合结束清除；③ 429 追加「已重试 4 次仍被拒，建议等待/换模型/提额度」；④ 未绑定工作区时不下发工具定义（省 token，降低 TPM 压力）；⑤ 顺带修本轮引入的回归——runtime 只在事件里累加正文，本地 items 的 text 恒为空，导致有正文也被判「空回复」。冒烟用 mock 的 RETRY_ALWAYS 注入 500 验证五项断言全过 |
| E86 | 打包态冒烟报 `newThread added=0`、`pinnedCount=0`，但功能其实正常（开发态同样的断言是通过的） | ① `newThreadProbe` 断言「点一次必新增」，而当前线程若已是空白新对话，按去重逻辑第一次就该返回 0 —— 把正确行为判成失败；② 图钉按钮是 `hidden group-hover:flex`，`element.click()` 对 `display:none` 元素在部分 Chromium 版本不触发 React 合成事件，点击落空 | 条 22、44：① 断言改为 `dedupeOk = 第二次点击不新增`（这才是「连点不堆叠」的真实属性）；② 改用 `dispatchEvent(new MouseEvent('click',{bubbles:true}))` 并轮询等分区出现。修正后打包态 `dedupeOk=true`、`pinnedCount=1`、`sectionLabels=["pinned","recent","grouped"]` |
| E87 | 用户要「删除、多选、重命名」，且列表里堆着一串同名「未命名线程」 | 线程此前只有新建/切换两个动作，没有 rename/delete 的 IPC 与持久化；标题永远停在默认值，长列表不可辨认 | 条 22、44：① 新增 `thread/rename`、`thread/delete` IPC 与 runtime 方法，写 `agent-state.json`；② 行内悬停出「置顶 / 重命名 / 删除」，双击标题也可改名；③ 表头「选择」进入多选，底部条「已选 N / 全选 / 删除 / ✕」；④ 首轮结束自动用提问前 24 字命名。**踩坑**：Mock 线程不在持久化里，删除时若返回全量列表会把界面的 6 条 Mock 线程换成 69 条持久化线程（实测 `before=6 → afterDelete=69`），现改为「一条没删到就回 unknown-thread，渲染层保持本地过滤」。冒烟断言：renamed=true、removedOne=1、removedByBulk=2、selectionClosed=true |
| E88 | 「审阅」页显示的是写死的假 diff（固定文件、固定 +38 −11），用户看不到 Agent 实际改了什么 | 桌面端此前只有 `file_change` 的 ± 行数，且行数是用「行集合差」估算的——改一行会同时算作加一行删一行以外的偏差；从来没有 diff 文本 | 条 22、44：新增 `agent/diff.mjs`（LCS unified diff，3 行上下文、`-0,0` 修正、1500 行退化、20k 上限）；`write_file`/`edit_file` 返回真实 `diff` 与按 diff 统计的 ±；runtime 把 `diff` 放进 `file_change`；审阅页按路径聚合真实渲染（加行/删行/hunk 着色 + 空状态）。冒烟 `reviewProbe` 让 Agent 真写文件后断言 `lineCount=5`、`addedLines=3`、diff 含 `@@ -0,0 +1,2 @@` |
| E89 | 打包脚本只排除 `release`，导致 `release-next`/`release-prev` 被套娃进新包，体积 366MB → 1347.9MB；另外换代脚本里的删除被本机安全策略拦截 | ① `ignore` 用了精确匹配 `/^\/release($|\/)/`；② 安全删除策略对 366MB 目录的 trash 操作失败，而 packager 覆盖与 `rmSync` 都依赖删除 | 条 22、44：① 改为 `/^\/release[^/]*($|\/)/` 覆盖同前缀目录，包体恢复 366.6MB；② `promote-release.mjs` 改为只重命名（`release` → `release-<时间戳>`），支持指定来源目录，删除旧目录需显式 `--prune`。另记录：应用运行中 `release` 被锁，rename 报 EPERM，换代必须先完全退出 |
| E90 | 用户点左栏项目行，弹出「选择文件夹」对话框。项目行本应是「切换项目」，不是「选目录」 | 修假控件时（E78）把项目行从「无响应」直接接到了 `pickWorkspace()`，把两个不同语义的动作混成了一个：选项目是上下文切换，选目录是配置绑定 | 条 22、44：项目行改为 `selectProject()` —— 选中高亮；仅当会话尚无工作区时才尝试绑定其 `path`；已绑定则只提示不改绑；失败按 `unknown-thread` / 目录不存在给不同文案；真正选目录保留在表头、设置、输入栏提示条。`workspace:set` 同时支持 `~/` 展开。验证：`projectProbe` 断言点击不阻塞（709ms）并出现正确提示 |
| E91 | 工作台「侧聊」「终端」两个页签是占位：侧聊写着「第二阶段接入」、终端是硬编码的 zsh 转录并标注「只读演示」 | 这两个页签当初按视觉稿搭壳，没有数据来源；侧聊缺一条不经主回合的请求通道，终端没有消费 `command` 项 | 条 22、44：① 侧聊走 `handleRequest('sidechat/send')` → `streamChat`（无工具、system 限定「不改文件」），事件 `sidechat/*` 复用 `app-server:event` 并按 id 归属，带会话尾部上下文；② 终端消费本会话的 `command` 项（命令/输出/exit/耗时/cwd），无记录时给空状态。**顺带修**：`saveModelConfig` 在 realReady 由假变真时自动切换到持久化线程，否则在 Mock 线程上发消息会报「线程不存在」。验证：终端 `count=1`（`$ echo hello`/`hello`/exit 0）、侧聊 26 字回复无错误 |
| E92 | 加完模型菜单后整个界面白屏，控制台只有 `Minified React error #185`，所有 DOM 探针 `found:false` | SettingsDialog 里写了 `useAppStore((s) => s.modelConfig?.savedModels ?? [])`：`?? []` 在 modelConfig 为空时每次返回**新数组**，zustand 的 useSyncExternalStore 认为快照一直在变 → 无限重渲染，React 抛 #185 并卸载整棵树 | 条 22、44：选择器改为「先取 `modelConfig` 对象（引用稳定），再用模块级 `EMPTY_SAVED_MODELS` 兜底」。**同时补了诊断能力**：主进程在 SMOKE 下监听 `console-message`（Electron 45 是 `(event, details)`，旧版是 `(event, level, message)`，两种都兼容），白屏不必再靠猜 |
| E93 | 用户要求「检测到模型后可直接添加、之后在输入栏直接选，不打开设置」，且「思考强度要像 Claude Code 的切换」；原来是「点模型名 → 打开设置」，思考用原生 `<select>`（系统蓝色弹层） | 模型配置只有单一 current，没有收藏列表；输入栏按钮被接到 `setSettingsOpen`；思考用原生 select，与整体视觉和键盘体验都不一致 | 条 22、44：① 配置层加 `savedModels` + `activeModelKey`（不含密钥）与 add/select/remove 三个 IPC；② 新增 `ComposerMenus.tsx`：模型菜单（收藏列表 + 收藏当前 + 管理入口）、思考菜单（↑/↓/Enter/Esc、打勾、含义标注）；③ 设置页模型列表每行可一键收藏。验证：menuOpen=true、settingsOpenedByModel=false、savedCount=1、effortOptionCount=5、high→medium、settingsOpenedByEffort=false |
| E94 | 在设置弹窗里拖拽选择文本，光标移到弹窗外松手，弹窗直接消失 | 遮罩用 `onClick` 关闭。mousedown 在弹窗内、mouseup 在遮罩上时，click 会派发到最近公共祖先（遮罩），于是被误判为「点遮罩关闭」——文本选择这种高频操作必然触发 | 条 22、44：用 `backdropPressed` ref 记录「按下时是否在遮罩上」，click 时同时校验 `event.target === currentTarget` 才关闭；自绘弹层（ComposerMenus）用的是 `mousedown` 监听，本就没有该问题。验证：`stayedOpen=true`、`closedByBackdrop=true` |
| E95 | 用户要求「支持 DSH 所有版本所有插件 + 插件市场 + MCP 市场 + UI 插件生效」。原以为可以在桌面端「加载插件」，读源码后发现完全不成立 | DSH 插件是 Cordis JS 模块，运行在 harness 进程内并通过 `ctx.tools/ctx.on/ctx.agents` 直接改行为；UI 插件向 harness 内建 Web Client 注册 renderer。我们的 Electron 应用既不是 harness，也没有 Cordis 宿主，无法「加载后生效」 | 条 22、28、44：先对齐事实（写入 HANDOFF §31 的证据表），不做假市场；本轮落地唯一能原生运行的标准——MCP：stdio 客户端（initialize/tools/list/tools/call）、配置持久化、`mcp__server__tool` 命名空间、设置面板管理、运行时按前缀分流。验证 `added/connected/toolCount=1/callOutput=hello-mcp/cleaned`。下一步给出两条架构路线（跑 harness 本体 vs 移植 Cordis 宿主），并说明 UI 插件依赖其 Web Client 渲染契约 |

| E96 | 权限档位只有展示用的 `ModeBadge`，实际所有写文件/命令工具行为一致；用户要求两处设置入口同步，且指出设置里思考强度仍是原生 `<select>` | 档位没有进入配置层与工具执行路径；`run_command` 是唯一审批点，写文件完全不审；输入栏与设置弹窗用了两套下拉 | 条 22、28、44：① `model-config.mjs` 加 `PERMISSION_MODES` + `permissionMode`（默认 build）并随配置持久化；② `tools.mjs` 统一 `checkPermission`，plan 拒绝写入/命令/MCP、build 逐次审批、auto 放行但保留沙箱；③ `runtime.mjs` 把档位传入工具上下文并覆盖 MCP 分支；④ `main.mjs` 审批载荷带工具名/路径/增删行数；⑤ 新增 `PermissionMenu` 放输入栏，设置弹窗的原生 `<select>` 换成共用 `OptionMenu`，右上角与左下角两个设置入口共用同一弹窗天然同步。验证六项权限断言全 true，typecheck/build 通过 |
| E97 | 重新打包后启动即 `FATAL: GPU process isn't usable. Goodbye.`，换全新 user-data-dir 与 `--disable-gpu` 均无效 | 软件渲染开关只在 `scripts/launch.mjs` 里由父进程 `spawn(electron)` 传参；打包 exe 显式带这组命令行参数可生效（中断前那次启动最终 exit 0、无错误输出），但双击图标的默认启动不带、也无环境变量兜底；缓存目录 `DawnGraphiteCache` 被占用只是崩溃伴生现象。曾因响应超时 + 查不到常驻进程误判为启动失败，已更正 | 条 28、44：① `main.mjs` 顶部加 `SOFTWARE_GPU` 判定（SMOKE / `--software-gpu` / `DESKTOP_SOFTWARE_GPU=1`），命中时 `disableHardwareAcceleration()` + in-process-gpu 等四个开关，交互会话仍默认硬件加速；② `launch.mjs` 把该变量写进子进程 env，开发态与打包态统一。重新打包 366.6MB 并换代，软件渲染启动 4 进程常驻、日志无 GPU 崩溃。另记两个假原因：shell 残留 `ELECTRON_RUN_AS_NODE=1` 让 exe 空跑退出、PowerShell 5.1 大小写重复环境变量让 `Start-Process` 未执行 |
| E98 | 输入栏权限菜单向下弹出，下半部分被窗口底部黑条挡住 | 新加的 `PermissionMenu` 走共用 `OptionMenu` 默认 `align='bottom'`，而同排 `EffortMenu` / `ModelMenu` 写死 `bottom-full` 向上弹；根容器 `h-screen overflow-hidden` 与设置弹窗 `overflow-y-auto` 都会裁剪绝对定位弹层 | 条 22、44：`OptionMenu` 加 `placement` + `useLayoutEffect`，沿祖先链求所有 overflow 祖先的矩形交集作为裁剪边界，比较上下空间自动翻转，`align` 降为偏好；`PermissionMenu` 显式 `align="top"` 兜底；菜单加宽到 `min-w-[9rem]`、z-50、选项 `whitespace-nowrap`。typecheck/build 通过，重新打包换代并重启，asar 内确认样式字符串在位 |
| E99 | 「浏览器」页签只是能看，Agent 无法操作；且 `BrowserTab` 注释声称有 `will-attach-webview` 安全钩子，代码里根本没有 | 运行时工具集只有文件/命令/MCP，浏览器不在工具链里；webview 的 guest 只在渲染层，主进程没有对应操作入口；安全基线只有窗口级 webPreferences，attach 时未强制 | 条 22、28、44：① 新增 `electron/agent/browser.mjs`，10 个工具，用 `guest.sendInputEvent` 注入真实输入、`executeJavaScript` 提取可交互元素坐标；② 虚拟光标注入 guest 页面 DOM（原生嵌入层上 HTML overlay 不可靠），`browser/focus` 自动切页签、地址栏显示最近动作；③ `tools.mjs` 导出 `isMutatingTool` 把浏览器写操作纳入权限档位，只读三项免审批；④ `runtime.mjs` 始终下发 `BROWSER_TOOL_DEFS`、系统提示词写明操作流程；⑤ 补齐 `will-attach-webview` / `did-attach-webview` 安全钩子，`browser_open` 由渲染层驱动 src 并去掉 `key={current}` 防止 guest 重建。SMOKE 新增 `browserToolsProbe` 八项断言全 true（真实点击/键盘/光标 DOM/Plan 拦截），typecheck/build 通过，打包换代重启 |
| E100 | 审阅页只能看 diff，不能逐 hunk 接受/拒绝，也不能回滚；且 diff 只有字符串，没有可操作结构 | 只保存了 `unifiedDiff` 的文本结果，编辑脚本随函数返回即丢弃；渲染层按 `+/-` 前缀着色，没有任何决策入口；同一文件多轮改动只留最后一次 | 条 22、28、44：① `diff.mjs` 重构出 `computeChange()`（diff + 结构化 hunks + 带 hunk 归属的 ops）与 `rebuildText()`（从 before 按任意接受组合重建，免行号偏移）；② 新增 `change-log.mjs` 持久化 before/after/ops，写回前三重校验（路径沙箱含 realpath、磁盘内容必须等于上次写出值、文件被删不自动重建），旧记录 superseded、缺 ops 的 readonly；③ `tools.mjs` 注入 recorder，runtime 传 threadId，main 加四个 review IPC；④ 审阅页按 hunk 渲染接受/拒绝、文件级全接受/回滚，拒绝态可视化。纯 Node 九项断言 + 冒烟端到端（accept→reject rolledback→accept accepted）全通过。踩坑：权限档位默认 Build 且冒烟无审批通道会让 write_file 直接失败、审阅页空态，正确修法是探针临时切 Auto 而非给审批开后门 |

| E101 | 参考界面里的 `/` 命令、`@` 上下文、模型搜索/分组/管理弹窗在当前应用全是空白；输入栏 placeholder 承诺的能力不存在；`publicConfig()` 直接返回内部数组引用，后一次调用会改到前一次返回的视图 | 模型配置只有扁平 `savedModels`，没有「已发现全集 + 显示开关」的概念；输入栏没有任何 token 解析；图片附件没有到 provider 的通路 | 条 22、28、44：① `model-config.mjs` 加 `modelCatalog` 与合并/可见性 API，返回独立快照；② 主进程加 `model:discover` / `model:visibility` / `workspace:files` / `workspace:read`（复用路径沙箱）；③ 重写 `ModelMenu`、新增 `ModelManagerDialog`；④ 输入栏实现 `/` 8 条真实命令、`@` 文件引用 chip、`+` 图片附件；⑤ `turn/start` 透传附件，runtime 按三家协议注入多模态且附件不落盘。验证：目录 6 项 + 多模态 6 项断言全 true，SMOKE 新增 `contextProbe` 全 true、`menusProbe` 更新后全 true，typecheck/build 通过，打包换代重启 |
| E102 | 用户反馈「浏览器页签里的内容会被遮挡住，AI 无法正确点击」。截图是 bilibili 登录态：整页导航被登录遮罩压住，Agent 按坐标点「番剧」毫无反应；登录弹窗右侧的「登录」按钮还被面板边界裁到视口外 | ① `snapshot` 只取 `getBoundingClientRect()` 的中心点，不知道「这个点最上层是谁」，被浮层盖住的元素照样报坐标，点下去事件落在遮罩上；② `snapshot` 与 `point` 用两套不同的枚举过滤（一个只取视口内，一个扫全文档，opacity 判定还不一致），长页面一滚动同一个编号指向不同元素；③ 工作台 `MAX_WIDTH=560`，真实站点按 1200px 设计，固定定位弹窗整块被裁 | 条 22、28、44：① 抽出注入页面的公共逻辑 `PAGE_HELPERS`：`elementFromPoint` 命中检测，中心被盖住依次试四个内缩点，全被盖住返回「谁盖的」（tag#id.class + 文本）；`snapshot` 条目标 ⚠ 并置顶提示，`browser_click`/`browser_type` 用 selector/text/index 定位且被遮挡时**直接报错**并给出「Escape / 点关闭 / browser_eval 触发 click」三条出路，显式 x/y 则照点但在结果里回报实际命中的元素；② 两个脚本共用 `__agentList`（同一套视口、可见性、opacity 过滤），编号一一对应，`browser_scroll` 结果明确要求重新 snapshot；③ `scrollIntoView` 前临时把 `documentElement.style.scrollBehavior` 置 `auto`，避免站点全局平滑滚动导致读到的矩形还在动画中途；④ 面板上限 560 → 1100，拖拽时按窗口宽度留 360 给对话区，挂载/resize 时收回超宽旧值。验证：`node --check` + 注入脚本可被 `new Function` 解析，SMOKE `browserToolsProbe` 八项全 true（snapshotOk / clickOk / realClickReceived / realTextReceived / cursorInPage / planBlocked），typecheck/build 通过，356→366.7MB 打包换代重启 |
| E103 | 用户截图「工具调用超过 8 轮，已停止」，要求「如果失败就一直重试，不要有重试的次数限制」 | 两处硬上限：① `runtime.mjs` 的 `MAX_ROUNDS = 8` 把长工具链直接掐断（先检索→读文件→跑命令→改文件，正常就会超 8 轮）；② `model-provider.mjs` 的 `MAX_ATTEMPTS = 4` 让限流/网关抖动在 7 秒退避后判死。两者叠加，用户看到的是「任务没做完就停了」 | 条 22、44：① 轮次循环改为 `for (round = 1; !signal?.aborted; round += 1)`，只有「模型不再调工具」或「用户点停止」才结束；② 重试去掉次数上限，退避从 8s 提到 20s 封顶（无限重试下指数不封顶会退到几十分钟）；③ 新增「空响应重试」：上游返回空正文且无工具调用时不算失败，退避 1→20s 重试同一轮，同样无上限；④ 限流文案从「已重试 4 次仍被拒」改为「一直在自动重试，直到成功或你点停止」。**连带修复**：`RETRY_ALWAYS`（持续 500）在无限重试下永不结束，冒烟失败探针改用 `RETRY_AUTH`（401，不可重试），`verify-retry.mjs` 的同名用例同步改成终态失败；另发现冒烟等待空闲用的是按钮文字「停止」，而输入区改版后停止键是图标按钮，改查 `[data-composer-stop]`。验证：typecheck/build 通过，冒烟 `failure` 得到 `seenError=true / hasRetry=true`（HTTP 401 文案），`agent` 仍 `itemTypes=[message,command]`、`quote`、`themeChroma` 全绿；打包 366.8MB 换代重启 |
