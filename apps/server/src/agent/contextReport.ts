import type { ContextUsage } from '@agent/shared';
import {
  agentToolDefinitions,
  currentAgentId,
  getPreset,
} from '../capabilities/core.js';
import { getConfig, getDefaultConfig } from '../db/repositories/agentConfigs.js';
import { getSession } from '../db/repositories/sessions.js';
import { listMessages } from '../db/repositories/messages.js';
import {
  buildSystemPromptParts,
  toLlmMessages,
  trimToBudget,
} from './context.js';
import { workspaceRootFor } from './workspaceRoot.js';
import { getContextBudget, measureContext } from './contextUsage.js';

/**
 * 会话当前的上下文占用（不发起一轮对话）。
 *
 * 与 ChatLoop 的口径保持一致：同一份系统提示词拼装、同一份工具清单、同一套裁剪规则。
 * 区别只有两点：引用文件未知（属于「下一条消息」），所以 files 段为 0；
 * systemPrompt 只用于保持一致性的断言，不参与返回。
 */
export function sessionContextUsage(sessionId: string): ContextUsage | null {
  const session = getSession(sessionId);
  if (!session) return null;

  const config =
    (session.agentConfigId ? getConfig(session.agentConfigId) : null) ??
    getDefaultConfig();
  const activeAgentId = currentAgentId();
  const preset = getPreset(activeAgentId);
  const combinedPrompt = [preset.systemPrompt, config.systemPrompt]
    .filter((part) => part.trim().length > 0)
    .join('\n\n');
  const parts = buildSystemPromptParts(combinedPrompt, [], workspaceRootFor(sessionId));

  const budget = getContextBudget();
  const trimmed = trimToBudget(
    toLlmMessages(listMessages(sessionId)),
    budget,
  );

  return measureContext({
    parts,
    tools: agentToolDefinitions(activeAgentId, config.enabledTools),
    messages: trimmed.messages,
    budget,
    trimmedCount: trimmed.dropped,
  });
}
