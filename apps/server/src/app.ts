import Fastify, { type FastifyInstance } from 'fastify';
import { env } from './config/env.js';
import { initDb } from './db/client.js';
import {
  registerErrorHandler,
  registerNotFoundHandler,
} from './http/errors.js';
import { registerMiddleware } from './http/middleware.js';
import { createStaticFallback } from './http/static.js';
import { registerHealthRoutes } from './http/routes/health.js';
import { registerSettingsRoutes } from './http/routes/settings.js';
import { registerSessionRoutes } from './http/routes/sessions.js';
import { registerChatStreamRoutes } from './http/routes/chatStream.js';
import { registerAgentConfigRoutes } from './http/routes/agentConfigs.js';
import { registerFileRoutes } from './http/routes/files.js';
import { registerToolCallRoutes } from './http/routes/toolCalls.js';
import { registerPluginRoutes } from './http/routes/plugins.js';
import { registerFactRoutes } from './http/routes/facts.js';
import { registerCapabilityRoutes } from './http/routes/capabilities.js';
import { registerApprovalRoutes } from './http/routes/approvals.js';
import { registerScheduleRoutes } from './http/routes/schedules.js';
import { registerContextRoutes } from './http/routes/context.js';
import { registerWorkspaceRoutes } from './http/routes/workspace.js';
import { registerTeamRoutes } from './http/routes/teams.js';
import { registerResearchRoutes } from './http/routes/research.js';
import { assertStorageMode } from './security/SecretStore.js';
import { reloadPlugins } from './plugins/registry.js';
import { registerSkillTools, reloadSkills } from './capabilities/core.js';
import { registerSubagentTool } from './capabilities/subagent.js';
import './tools/echo.js'; // 启动时注册工具（副作用导入）
import './tools/fs.js'; // 工作区文件读写 / 检索工具
import './tools/todo.js'; // 多步任务清单
import './tools/bash.js'; // 受控 shell（需审批）

export async function buildApp(): Promise<FastifyInstance> {
  await initDb();
  assertStorageMode();
  // 能力装配顺序：内置 echo → Skill 工具 → 子 Agent 工具 → DSH 插件 → MCP（按需连接）
  // 插件/Skill 解析失败只影响单项，绝不阻断主程序启动
  registerSkillTools();
  registerSubagentTool();
  reloadSkills();
  reloadPlugins();

  const app = Fastify({
    logger: {
      level: env.logLevel,
      redact: [
        'req.headers.authorization',
        'req.headers.cookie',
        'req.headers["x-api-key"]',
      ],
    },
    disableRequestLogging: true,
    // 文件上传走 JSON + Base64，10MB 二进制展开后约 13.3MB，留足余量
    bodyLimit: 16 * 1024 * 1024,
    trustProxy: false,
  });

  registerErrorHandler(app);
  registerNotFoundHandler(app, createStaticFallback());
  registerMiddleware(app);

  await app.register(registerHealthRoutes);
  await app.register(registerSettingsRoutes);
  await app.register(registerSessionRoutes);
  await app.register(registerChatStreamRoutes);
  await app.register(registerAgentConfigRoutes);
  await app.register(registerFileRoutes);
  await app.register(registerToolCallRoutes);
  await app.register(registerPluginRoutes);
  await app.register(registerFactRoutes);
  await app.register(registerCapabilityRoutes);
  await app.register(registerApprovalRoutes);
  await app.register(registerScheduleRoutes);
  await app.register(registerContextRoutes);
  await app.register(registerWorkspaceRoutes);
  await app.register(registerTeamRoutes);
  await app.register(registerResearchRoutes);

  return app;
}
