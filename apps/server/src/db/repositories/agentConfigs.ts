import { randomUUID } from 'node:crypto';
import type {
  AgentConfig,
  ReasoningEffort,
  UpdateAgentConfigBody,
} from '@agent/shared';
import { all, one, rawRun, run, transaction } from '../client.js';

interface ConfigRow {
  id: string;
  name: string;
  system_prompt: string;
  model: string | null;
  temperature: number;
  max_rounds: number;
  enabled_tools: string;
  reasoning_effort: ReasoningEffort;
  is_default: number;
  created_at: string;
  updated_at: string;
}

const COLUMNS = `id, name, system_prompt, model, temperature, max_rounds,
                 enabled_tools, reasoning_effort, is_default, created_at, updated_at`;

function parseEffort(raw: string): ReasoningEffort {
  return raw === 'low' || raw === 'medium' || raw === 'high' ? raw : 'off';
}

function parseTools(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === 'string')
      : [];
  } catch {
    return [];
  }
}

function toDto(row: ConfigRow): AgentConfig {
  return {
    id: row.id,
    name: row.name,
    systemPrompt: row.system_prompt,
    model: row.model,
    temperature: Number(row.temperature),
    maxRounds: Number(row.max_rounds),
    enabledTools: parseTools(row.enabled_tools),
    reasoningEffort: parseEffort(row.reasoning_effort),
    isDefault: Number(row.is_default) === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function getConfig(id: string): AgentConfig | null {
  const row = one<ConfigRow>(`SELECT ${COLUMNS} FROM agent_configs WHERE id = ?`, [
    id,
  ]);
  return row ? toDto(row) : null;
}

export function getDefaultConfig(): AgentConfig {
  const row = one<ConfigRow>(
    `SELECT ${COLUMNS} FROM agent_configs WHERE is_default = 1 LIMIT 1`,
  );
  if (row) return toDto(row);
  // 兜底：迁移异常时即时补一条
  const id = randomUUID();
  const now = new Date().toISOString();
  transaction(() => {
    rawRun(
      `INSERT INTO agent_configs (${COLUMNS}) VALUES (?, '默认配置', '', NULL, 0.7, 8, '["*"]', 'off', 1, ?, ?)`,
      [id, now, now],
    );
  });
  const created = getConfig(id);
  if (!created) throw new Error('默认配置创建失败');
  return created;
}

/** 每个新会话复制一份默认配置，改默认不影响历史会话。 */
export function cloneDefaultConfig(): AgentConfig {
  const source = getDefaultConfig();
  const id = randomUUID();
  const now = new Date().toISOString();
  transaction(() => {
    rawRun(
      `INSERT INTO agent_configs
         (id, name, system_prompt, model, temperature, max_rounds, enabled_tools,
          reasoning_effort, is_default, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
      [
        id,
        source.name,
        source.systemPrompt,
        source.model,
        source.temperature,
        source.maxRounds,
        JSON.stringify(source.enabledTools),
        source.reasoningEffort,
        now,
        now,
      ],
    );
  });
  const created = getConfig(id);
  if (!created) throw new Error('会话配置快照创建失败');
  return created;
}

export function updateConfig(
  id: string,
  input: UpdateAgentConfigBody,
): AgentConfig | null {
  const current = getConfig(id);
  if (!current) return null;
  const now = new Date().toISOString();
  const merged: Omit<AgentConfig, 'createdAt' | 'updatedAt' | 'isDefault' | 'id'> = {
    name: input.name ?? current.name,
    systemPrompt: input.systemPrompt ?? current.systemPrompt,
    model: input.model === undefined ? current.model : input.model,
    temperature: input.temperature ?? current.temperature,
    maxRounds: input.maxRounds ?? current.maxRounds,
    enabledTools: input.enabledTools ?? current.enabledTools,
    reasoningEffort: input.reasoningEffort ?? current.reasoningEffort,
  };
  transaction(() => {
    rawRun(
      `UPDATE agent_configs
          SET name = ?, system_prompt = ?, model = ?, temperature = ?,
              max_rounds = ?, enabled_tools = ?, reasoning_effort = ?, updated_at = ?
        WHERE id = ?`,
      [
        merged.name,
        merged.systemPrompt,
        merged.model,
        merged.temperature,
        merged.maxRounds,
        JSON.stringify(merged.enabledTools),
        merged.reasoningEffort,
        now,
        id,
      ],
    );
  });
  return getConfig(id);
}

export function listConfigs(): AgentConfig[] {
  return all<ConfigRow>(
    `SELECT ${COLUMNS} FROM agent_configs ORDER BY is_default DESC, created_at ASC`,
  ).map(toDto);
}

/** 删除会话时一并清掉它独占的配置快照（默认配置不动）。 */
export function deleteConfigIfOrphan(id: string | null): void {
  if (!id) return;
  const config = getConfig(id);
  if (!config || config.isDefault) return;
  const used = one<{ n: number }>(
    'SELECT COUNT(*) AS n FROM sessions WHERE agent_config_id = ?',
    [id],
  );
  if ((used?.n ?? 0) === 0) {
    run('DELETE FROM agent_configs WHERE id = ?', [id]);
  }
}
