import type { FastifyInstance } from 'fastify';
import {
  AddPluginRegistryRequestSchema,
  ExemptPluginRequestSchema,
  InstallPluginRequestSchema,
  PluginInvokeRequestSchema,
  RemovePluginRegistryRequestSchema,
  SetPluginEnabledRequestSchema,
  UninstallPluginRequestSchema,
} from '@agent/shared';
import {
  invokePluginTool,
  pluginDiagnostics,
  reloadPlugins,
  setPluginEnabled,
  setPluginExempt,
} from '../../plugins/registry.js';
import {
  MarketError,
  addRegistry,
  clearMarketCache,
  enrichInstalledCommunityPlugins,
  installFromMarket,
  listMarket,
  removeRegistry,
  uninstallFromMarket,
} from '../../plugins/market.js';
import { getPluginRuntime, setPluginRuntime } from '../../plugins/config.js';
import { planMcpForPlugin } from '../../plugins/mcpBridge.js';
import { listPlugins } from '../../plugins/registry.js';
import { connectMcpServer, upsertMcpServer } from '../../capabilities/mcp.js';
import { AppError } from '../errors.js';

/** 市场层抛出的错误带自己的错误码与状态；其余错误交给全局兜底。 */
function rethrowMarket(error: unknown): never {
  if (error instanceof MarketError) {
    throw new AppError(error.code, error.message, error.httpStatus);
  }
  throw error;
}

export async function registerPluginRoutes(app: FastifyInstance): Promise<void> {
  /** 插件清单 + 兼容诊断。启动时不因插件异常影响本接口返回。 */
  app.get('/api/plugins', async () => pluginDiagnostics());

  /** 支持的协议代际与 host 版本，供前端做兼容矩阵展示。 */
  app.get('/api/plugins/versions', async () => {
    const d = pluginDiagnostics();
    return { hostVersion: d.hostVersion, supportedApiVersions: d.supportedApiVersions };
  });

  /** 重新扫描 plugins/ 目录（热重载），返回成功/隔离计数。 */
  app.post('/api/plugins/reload', async () => reloadPlugins());

  /**
   * 插件运行时配置：全局桥接基址 + 宽松兼容模式。
   * 改完立刻热重载，让状态与工具挂载同步生效。
   */
  app.get('/api/plugins/runtime', async () => getPluginRuntime());

  app.put('/api/plugins/runtime', async (request) => {
    const body = (request.body ?? {}) as Record<string, unknown>;
    if (
      ('bridgeBaseUrl' in body && typeof body.bridgeBaseUrl !== 'string') ||
      ('permissiveCompat' in body && typeof body.permissiveCompat !== 'boolean')
    ) {
      throw new AppError('INVALID_REQUEST', 'bridgeBaseUrl 必须是字符串、permissiveCompat 必须是布尔值', 400);
    }
    let next;
    try {
      next = setPluginRuntime({
        ...(typeof body.bridgeBaseUrl === 'string'
          ? { bridgeBaseUrl: body.bridgeBaseUrl }
          : {}),
        ...(typeof body.permissiveCompat === 'boolean'
          ? { permissiveCompat: body.permissiveCompat }
          : {}),
      });
    } catch (error) {
      throw new AppError(
        'INVALID_REQUEST',
        error instanceof Error ? error.message : '桥接地址不合法',
        400,
      );
    }
    reloadPlugins();
    return next;
  });

  app.post('/api/plugins/toggle', async (request) => {
    const parsed = SetPluginEnabledRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      throw new AppError('INVALID_REQUEST', '缺少 id / enabled', 400, parsed.error.flatten());
    }
    const dto = setPluginEnabled(parsed.data.id, parsed.data.enabled);
    if (!dto) throw new AppError('NOT_FOUND', `插件不存在: ${parsed.data.id}`, 404);
    return dto;
  });

  /** 精确 host 版本豁免；不做范围放行。 */
  app.post('/api/plugins/exempt', async (request) => {
    const parsed = ExemptPluginRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      throw new AppError('INVALID_REQUEST', '缺少 id / exempt', 400, parsed.error.flatten());
    }
    const dto = setPluginExempt(parsed.data.id, parsed.data.exempt);
    if (!dto) throw new AppError('NOT_FOUND', `插件不存在: ${parsed.data.id}`, 404);
    return dto;
  });

  /** 手动试跑一个插件工具（不经过 LLM，用于诊断桥接）。 */
  app.post('/api/plugins/invoke', async (request) => {
    const parsed = PluginInvokeRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      throw new AppError('INVALID_REQUEST', '缺少 id / toolName', 400, parsed.error.flatten());
    }
    const result = await invokePluginTool(
      parsed.data.id,
      parsed.data.toolName,
      parsed.data.arguments,
    );
    if (!result) throw new AppError('NOT_FOUND', `插件不存在: ${parsed.data.id}`, 404);
    return result;
  });

  /** 重新补全已装社区插件的上游声明（只读 package.json 元数据）。 */
  app.post('/api/plugins/enrich-installed', async () =>
    enrichInstalledCommunityPlugins(),
  );

  /**
   * 把插件声明里的 stdio MCP 入口接入能力中心。
   * 仅在用户显式调用时创建配置；connect=true 才启动独立进程。
   */
  app.post<{ Params: { id: string } }>(
    '/api/plugins/:id/mcp',
    async (request) => {
      const id = request.params.id;
      const plugin = listPlugins().find((item) => item.id === id);
      if (!plugin) throw new AppError('NOT_FOUND', `插件不存在: ${id}`, 404);
      const plan = planMcpForPlugin(plugin);
      if (!plan) {
        throw new AppError(
          'INVALID_REQUEST',
          '该插件声明里没有 stdio MCP 入口；可先点「补全已装社区插件声明」',
          400,
        );
      }
      const body = (request.body ?? {}) as { connect?: unknown };
      const dto = upsertMcpServer(plan.config);
      if (body.connect !== true) {
        return { ...dto, note: plan.note, connected: false };
      }
      try {
        const connected = await connectMcpServer(dto.id);
        return { ...connected, note: plan.note, connected: connected.status === 'connected' };
      } catch (error) {
        return {
          ...dto,
          status: 'error' as const,
          error: error instanceof Error ? error.message : '连接失败',
          note: plan.note,
          connected: false,
        };
      }
    },
  );

  /** ───────── 插件市场 ───────── */

  /** 内置精选 + 远程注册源合并后的市场清单，附安装状态。只在打开市场时调用。 */
  app.get('/api/plugins/market', async () => listMarket());

  /** 安装：把清单落盘到 plugins/<id>/plugin.json，然后热重载注册表。 */
  app.post('/api/plugins/market/install', async (request) => {
    const parsed = InstallPluginRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      throw new AppError('INVALID_REQUEST', '缺少 id', 400, parsed.error.flatten());
    }
    try {
      return await installFromMarket(parsed.data.id, { force: parsed.data.force });
    } catch (error) {
      rethrowMarket(error);
    }
  });

  /** 卸载：只允许删除「通过市场安装」的目录，手放插件一律拒绝。 */
  app.post('/api/plugins/market/uninstall', async (request) => {
    const parsed = UninstallPluginRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      throw new AppError('INVALID_REQUEST', '缺少 id', 400, parsed.error.flatten());
    }
    try {
      return uninstallFromMarket(parsed.data.id);
    } catch (error) {
      rethrowMarket(error);
    }
  });

  /** 新增远程注册源；写入 data/plugin-registries.json，重启后仍在。 */
  app.post('/api/plugins/market/registries', async (request) => {
    const parsed = AddPluginRegistryRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      throw new AppError('INVALID_REQUEST', '注册源需要合法的 url', 400, parsed.error.flatten());
    }
    try {
      const status = addRegistry(parsed.data);
      clearMarketCache();
      return status;
    } catch (error) {
      rethrowMarket(error);
    }
  });

  app.delete('/api/plugins/market/registries/:id', async (request) => {
    const parsed = RemovePluginRegistryRequestSchema.safeParse(request.params);
    if (!parsed.success) {
      throw new AppError('INVALID_REQUEST', '缺少 id', 400, parsed.error.flatten());
    }
    try {
      removeRegistry(parsed.data.id);
      clearMarketCache();
      return { ok: true, id: parsed.data.id };
    } catch (error) {
      rethrowMarket(error);
    }
  });
}
