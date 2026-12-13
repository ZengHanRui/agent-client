import type { NormalizedToolCall } from '@agent/shared';
import { env } from '../config/env.js';
import { getRawSettings } from '../db/repositories/settings.js';
import { getAdapter } from '../providers/registry.js';
import type { LlmMessage } from '../providers/types.js';
import { secretStore } from '../security/SecretStore.js';
import { executeToolCalls } from '../tools/executor.js';
import { registerTool } from '../tools/registry.js';
import {
  agentToolDefinitions,
  allowedToolNames,
  getPreset,
  skillMetadataPrompt,
} from './core.js';

/**
 * 子 Agent：对应 opencode 的 General / Explore 子代理。
 * 由主 Agent 通过 `agent__spawn` 工具派生，跑一个独立的多步工具循环，
 * 只把最终结论回注主对话上下文（避免把中间过程全塞进主上下文）。
 *
 * 防递归：子 Agent 的工具集里永远剔除 `agent__spawn`。
 */

export interface SubagentInput {
  task: string;
  agentId?: string;
  sessionId: string;
  messageId: string;
  signal?: AbortSignal;
}

export interface SubagentResult {
  ok: boolean;
  agentId: string;
  task: string;
  rounds: number;
  result: string;
  toolCalls: string[];
  error?: string;
}

export async function runSubagent(input: SubagentInput): Promise<SubagentResult> {
  const preset = getPreset(input.agentId ?? 'general');
  const settings = getRawSettings();
  const toolNames = allowedToolNames(preset.id).filter((n) => n !== 'agent__spawn');
  const tools = agentToolDefinitions(preset.id, []).filter(
    (t) => t.name !== 'agent__spawn',
  );

  const history: LlmMessage[] = [{ role: 'user', content: input.task }];
  const systemPrompt = [preset.systemPrompt, skillMetadataPrompt()]
    .filter(Boolean)
    .join('\n\n');

  const controller = new AbortController();
  const timeout = setTimeout(
    () => controller.abort(new Error('SUBAGENT_TIMEOUT')),
    env.upstreamTimeoutMs * 2,
  );
  timeout.unref?.();
  input.signal?.addEventListener('abort', () => controller.abort(new Error('PARENT_ABORTED')), {
    once: true,
  });

  let text = '';
  let rounds = 0;
  const usedTools: string[] = [];

  try {
    if (
      settings.baseUrl.length === 0 ||
      settings.model.length === 0 ||
      secretStore.read().length === 0
    ) {
      return {
        ok: false,
        agentId: preset.id,
        task: input.task,
        rounds: 0,
        result: '',
        toolCalls: [],
        error: '未配置模型 API，子 Agent 无法执行（已确认事实缓存仍可用）',
      };
    }

    const adapter = getAdapter(settings.kind);
    for (let round = 1; round <= preset.maxRounds; round += 1) {
      rounds = round;
      let roundText = '';
      let calls: NormalizedToolCall[] = [];
      let aborted = false;

      for await (const event of adapter.stream({
        baseUrl: settings.baseUrl,
        apiKey: secretStore.read(),
        model: settings.model,
        messages: history,
        tools,
        temperature: preset.temperature ?? 0.7,
        systemPrompt,
        // 子 Agent 不继承主会话的思考强度：派生调用可能很多，
        // 默认 off 避免把一次任务放大成多次高成本推理。
        reasoningEffort: 'off',
        signal: controller.signal,
      })) {
        if (event.type === 'text_delta') {
          text += event.text;
          roundText += event.text;
        } else if (event.type === 'tool_calls') {
          calls = event.calls;
        } else if (event.type === 'error') {
          if (event.code === 'ABORTED') aborted = true;
          else throw new Error(`[${event.code}] ${event.message}`);
        } else if (event.type === 'done') {
          // 继续，等下一轮判断
        }
        if (aborted) break;
      }
      if (aborted) break;
      if (calls.length === 0) break;

      history.push({ role: 'assistant', content: roundText, toolCalls: calls });
      // 子 Agent 的工具记录落到同一会话，round 用 1000+ 偏移避免与主循环混淆
      const executed = await executeToolCalls({
        calls,
        messageId: input.messageId,
        sessionId: input.sessionId,
        round: 1000 + round,
        enabledTools: toolNames,
      });
      for (const item of executed) {
        usedTools.push(item.call.name);
        history.push({
          role: 'tool',
          content: item.resultText,
          toolCallId: item.call.id,
        });
      }
    }
    return {
      ok: true,
      agentId: preset.id,
      task: input.task,
      rounds,
      result: text.trim() || '(子 Agent 未产生文本输出)',
      toolCalls: usedTools,
    };
  } catch (error) {
    return {
      ok: false,
      agentId: preset.id,
      task: input.task,
      rounds,
      result: text.trim(),
      toolCalls: usedTools,
      error: error instanceof Error ? error.message : String(error),
    };
  } finally {
    clearTimeout(timeout);
  }
}

/** 注册 `agent__spawn` 工具；只在主 Agent 预设允许时暴露。 */
export function registerSubagentTool(): void {
  registerTool({
    name: 'agent__spawn',
    description:
      '派生一个子 Agent 去独立完成多步骤研究或代码探索任务，返回精简结论。适合把复杂任务拆开并行处理。可指定 agentId（general / explore / compaction / plan）。',
    parameters: {
      type: 'object',
      properties: {
        task: { type: 'string', description: '交给子 Agent 的具体任务' },
        agentId: {
          type: 'string',
          description: '子 Agent 预设 ID，默认 general',
          enum: ['general', 'explore', 'compaction', 'plan', 'build', 'ask'],
        },
      },
      required: ['task'],
    },
    async execute(args: Record<string, unknown>): Promise<unknown> {
      const task = typeof args.task === 'string' ? args.task : '';
      const agentId = typeof args.agentId === 'string' ? args.agentId : 'general';
      if (!task.trim()) return { ok: false, error: 'task 不能为空' };
      // sessionId / messageId 由调用上下文注入；工具层拿不到时使用占位值，
      // 保证工具记录仍能落库且不破坏外键。
      const ctx = currentToolContext();
      const result = await runSubagent({
        task,
        agentId,
        sessionId: ctx.sessionId,
        messageId: ctx.messageId,
        signal: ctx.signal,
      });
      return {
        ...result,
        note: '子 Agent 的中间工具记录已写入本会话（round 1000+），此处只回注最终结论',
      };
    },
  });
}

// 工具执行发生在 AgentLoop 内部；用一个模块级上下文把会话信息传递进来，
// 避免改动 ToolHandler 的通用签名。
interface ToolContext {
  sessionId: string;
  messageId: string;
  signal?: AbortSignal;
}
let toolContext: ToolContext = { sessionId: '', messageId: '' };

export function setSubagentContext(ctx: ToolContext): void {
  toolContext = ctx;
}
function currentToolContext(): ToolContext {
  return toolContext;
}
