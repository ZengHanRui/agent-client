import type { FastifyInstance } from 'fastify';
import {
  SetAgentRequestSchema,
  ToggleSkillRequestSchema,
  ToggleToolRequestSchema,
  UpsertMcpServerRequestSchema,
  type CapabilitiesOverview,
} from '@agent/shared';
import {
  AGENT_PRESETS,
  capabilityToolDtos,
  currentAgentId,
  listSkills,
  readSkillFileForUi,
  reloadSkills,
  setCurrentAgentId,
  setSkillEnabled,
  setToolEnabled,
  skillSummary,
} from '../../capabilities/core.js';
import {
  callMcpTool,
  connectMcpServer,
  disconnectMcpServer,
  listMcpServers,
  removeMcpServer,
  upsertMcpServer,
} from '../../capabilities/mcp.js';
import {
  installMcpFromCatalog,
  listMcpCatalog,
} from '../../capabilities/mcpCatalog.js';
import { HOST_VERSION, SUPPORTED_API_VERSIONS } from '../../plugins/compat.js';
import { listPlugins, reloadPlugins } from '../../plugins/registry.js';
import { AppError } from '../errors.js';

function bad(message: string, details?: unknown): never {
  throw new AppError('INVALID_REQUEST', message, 400, details);
}

export async function registerCapabilityRoutes(
  app: FastifyInstance,
): Promise<void> {
  /** 一次性拉全量能力视图，前端能力中心只请求这一个接口。 */
  app.get('/api/capabilities', async (): Promise<CapabilitiesOverview> => {
    const agentId = currentAgentId();
    return {
      agents: AGENT_PRESETS,
      currentAgentId: agentId,
      tools: capabilityToolDtos(agentId),
      mcpServers: listMcpServers(),
      skills: listSkills(),
      plugins: listPlugins(),
      hostVersion: HOST_VERSION,
    };
  });

  app.get('/api/capabilities/versions', async () => ({
    hostVersion: HOST_VERSION,
    supportedApiVersions: SUPPORTED_API_VERSIONS,
    skills: skillSummary(),
  }));

  /** 重新扫描内嵌/用户目录里的 skills 与 plugins。 */
  app.post('/api/capabilities/reload', async () => ({
    skills: reloadSkills(),
    plugins: reloadPlugins(),
  }));

  app.post('/api/capabilities/agent', async (request) => {
    const parsed = SetAgentRequestSchema.safeParse(request.body);
    if (!parsed.success) bad('缺少 agentId', parsed.error.flatten());
    return setCurrentAgentId(parsed.data.agentId);
  });

  app.post('/api/capabilities/tool-toggle', async (request) => {
    const parsed = ToggleToolRequestSchema.safeParse(request.body);
    if (!parsed.success) bad('缺少 name / enabled', parsed.error.flatten());
    setToolEnabled(parsed.data.name, parsed.data.enabled);
    return { ok: true, tools: capabilityToolDtos() };
  });

  app.post('/api/capabilities/skill-toggle', async (request) => {
    const parsed = ToggleSkillRequestSchema.safeParse(request.body);
    if (!parsed.success) bad('缺少 name / enabled', parsed.error.flatten());
    setSkillEnabled(parsed.data.name, parsed.data.enabled);
    return { ok: true, skills: listSkills() };
  });

  app.get('/api/capabilities/skill/:name', async (request) => {
    const { name } = request.params as { name: string };
    const body = readSkillFileForUi(name);
    if (!body) throw new AppError('NOT_FOUND', `Skill 不存在或已停用: ${name}`, 404);
    return { name, body };
  });

  // ── MCP ──────────────────────────────────────────────────────────────

  app.get('/api/mcp', async () => ({ servers: listMcpServers() }));

  /** 内置连接器目录：模板 + 是否已添加，不在启动时 spawn。 */
  app.get('/api/mcp/catalog', async () => ({ entries: listMcpCatalog() }));

  app.post('/api/mcp/catalog/:id/install', async (request) => {
    const { id } = request.params as { id: string };
    try {
      return await installMcpFromCatalog(id);
    } catch (error) {
      throw new AppError(
        'NOT_FOUND',
        error instanceof Error ? error.message : '未知的内置连接器',
        404,
      );
    }
  });

  app.put('/api/mcp', async (request) => {
    const parsed = UpsertMcpServerRequestSchema.safeParse(request.body);
    if (!parsed.success) bad('MCP server 参数不合法', parsed.error.flatten());
    const data = parsed.data;
    if (data.transport === 'stdio' && !data.command?.trim()) {
      bad('stdio 传输必须填写 command');
    }
    if (data.transport === 'http' && !data.url?.trim()) {
      bad('HTTP 传输必须填写 url');
    }
    return upsertMcpServer({
      ...data,
      id: data.id ?? `mcp-${Date.now().toString(36)}`,
      name: data.name,
      transport: data.transport,
      args: data.args,
      headers: data.headers,
      enabled: data.enabled,
    });
  });

  app.delete('/api/mcp/:id', async (request) => {
    const { id } = request.params as { id: string };
    if (!removeMcpServer(id)) throw new AppError('NOT_FOUND', `MCP server 不存在: ${id}`, 404);
    return { ok: true, id };
  });

  app.post('/api/mcp/:id/connect', async (request) => {
    const { id } = request.params as { id: string };
    return connectMcpServer(id);
  });

  app.post('/api/mcp/:id/disconnect', async (request) => {
    const { id } = request.params as { id: string };
    const dto = disconnectMcpServer(id);
    if (!dto) throw new AppError('NOT_FOUND', `MCP server 不存在: ${id}`, 404);
    return dto;
  });

  /** 手动试跑 MCP 工具，不经过模型。 */
  app.post('/api/mcp/:id/call', async (request) => {
    const { id } = request.params as { id: string };
    const body = request.body as { toolName?: string; arguments?: Record<string, unknown> } | null;
    if (typeof body?.toolName !== 'string' || !body.toolName) {
      bad('缺少 toolName');
    }
    return callMcpTool(id, body.toolName, body.arguments ?? {});
  });
}
