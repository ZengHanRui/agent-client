# 插件目录（DSH 兼容层）

把 DSH / DeepSeek Harness 生态的插件目录放在这里，客户端启动时会扫描并归一化登记。

也可以完全不碰文件系统：打开界面的 **插件 → 市场**，从内置精选或远程注册源一键安装，
安装结果就是本目录下的 `<id>/plugin.json`。

## 插件市场

| 来源 | 内容 | 是否可删 |
|---|---|---|
| **内置精选** | 12 个插件，覆盖检索 / 逆向 / 开发 / 数据 / 自动化 / 知识 / 界面七类，离线可见 | 不可删（随版本发布） |
| **远程注册源** | 任意 HTTP(S) 上的 JSON 索引，用 `PLUGIN_REGISTRY_URL`（逗号分隔）或界面「＋ 添加源」接入 | 界面里可删，写入 `data/plugin-registries.json` |

注册源 JSON 接受两种形态：

```json
{ "plugins": [ { "id": "acme-tools", "name": "ACME 工具", "version": "1.0.0",
                "tools": [ { "name": "do_thing", "parameters": { } } ] } ] }
```

```json
[ { "id": "acme-tools", "manifest": { "id": "acme-tools", "tools": [ ] } } ]
```

条目字段与本地清单同义（`id` / `name` / `version` / `apiVersion` / `tools` /
`engines.dsh` / `description` / `author` / `homepage` / `keywords` / `category`）；
给出 `manifest` 时按原样落盘，否则由条目字段生成清单。

### 安装语义

1. 校验 id：只允许 `[A-Za-z0-9][A-Za-z0-9._-]{0,63}`，非法 id 在市场里标红且拒绝安装；
2. 写入 `plugins/<id>/plugin.json`，随后**热重载**注册表，工具立即可用；
3. 同版本重复安装是幂等的；版本变化才重写目录；
4. 卸载只删「通过市场安装」的目录（记录在 `data/plugin-installs.json`），
   手放插件一律拒绝并返回 409；
5. 注册源被移除后，已安装插件仍会回填一条「来源已移除」条目，保证还能卸载。

安装**不会**执行任何插件代码：清单只描述工具签名，调用时走 `tools[].endpoint`
的 HTTP 桥接；没配端点则返回 `bridge: "unconfigured"` 的结构化结果。
所以「安装成功」不等于「工具能干活」——界面上会用「桥接：已声明 / 待配置」标出来。

## 支持的「所有版本」

清单字段在不同 host 版本里叫法不一致，归一化层（`apps/server/src/plugins/normalize.ts`）接受以下全部写法：

| 归一化字段 | 接受的原始字段 |
|---|---|
| `id` | `id` / `pluginId` / `cordis.id` / `name` |
| `name` | `displayName` / `title` / `name` / `label` |
| `version` | `pluginVersion` / `plugin_version` / `version` |
| `declaredHostRanges` | `dshVersion` / `harnessVersion` / `api_version` / `apiVersion` / `compatible` / `compatibleWith` / `compatibleReleases` / `testedReleases` / `compatibility.dsh` / `engines.dsh` / `engines['@deepseek-ai/dsh']` / `peerDependencies['@deepseek-ai/dsh']` / `dsh.version` / `dsh.hostRange` |
| `tools` | 顶层 `tools` / `capabilities.tools` / `contributes.tools` / `dsh.tools`，每项参数支持 `parameters` / `inputSchema` / `schema` / `arguments` |
| `extensionPoints` | `extensionPoints` / `taps` / `hooks` / `capabilities.extensionPoints` |

清单文件名支持 `plugin.json` / `manifest.json` / `dsh-plugin.json` / `package.json`。

**协议代际**：`legacy`（只有 version）→ `v1`（0.1.x，api_version）→ `v2`（0.2.x，apiVersion + peerRanges）→ `v3`（engines + capabilities）→ `unknown`。全部登记，全部保留诊断信息。

## 版本协商规则

DSH 社区的真实痛点是「host 一升级，旧插件全被 `incompatible-version` 拒绝，甚至拖崩主程序」。本客户端反过来做：

1. **未声明 host 范围** → `unverified`，照常登记、隔离运行，绝不拒绝加载。
2. **范围命中当前 host（`0.2.2`）** → `compatible`。
3. **范围明确冲突** → `incompatible`，只禁用该插件的工具，清单与诊断仍在，可在面板做**精确 host 版本豁免**（不做范围放行）。
4. **范围写法解析不了** → `unverified`，不把语法问题当成不兼容。
5. **单个插件 JSON 损坏** → 只把它标成 `load_error`，其余插件与主程序照常启动。

范围语法支持 `*`、`>=`、`>`、`<=`、`<`、`=`、`^`（0.x 按同 minor）、`~`、`a - b` 及空格分隔的多子句。

## 安全边界（重要）

DSH 插件与 host 同进程、同 OS 用户、同凭据运行，社区里已有「装插件 ≈ 用 sudo 跑别人的脚本」的提醒。因此本客户端：

- **只读取 JSON 声明**，绝不 `require` / `eval` / `spawn` 插件目录里的 JS、Python 或可执行文件；
- 工具执行统一走 **HTTP 桥接端点**（清单里 `tools[].endpoint`）；未配置时返回结构化占位结果 `bridge: "unconfigured"`，不会假执行；
- 工具名带 `dsh__<pluginId>__` 前缀，避免与内置工具冲突；热重载时回收已注册工具，不留残留；
- 桥接调用 8 秒超时，失败只影响本次调用。

## 内置示例

| 目录 | 代际 | 预期判定 |
|---|---|---|
| `dsh-echo-legacy/` | legacy | `unverified`（无 host 声明） |
| `dsh-kb-v1/` | v1 | `incompatible`（声明 0.1 范围），可豁免 |
| `dsh-search-v2/` | v2 | `compatible` |
| `dsh-context-v3/` | v3 | `compatible` |

## 相关 API

`GET /api/plugins` · `GET /api/plugins/versions` · `POST /api/plugins/reload` · `POST /api/plugins/toggle` · `POST /api/plugins/exempt` · `POST /api/plugins/invoke`

市场：`GET /api/plugins/market` · `POST /api/plugins/market/install` ·
`POST /api/plugins/market/uninstall` · `POST /api/plugins/market/registries` ·
`DELETE /api/plugins/market/registries/:id`
