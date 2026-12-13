import type { SettingsDto, UpdateSettingsRequest } from '@agent/shared';
import { all, rawRun, transaction, run } from '../client.js';

type ProviderKind = 'openai-compatible' | 'anthropic' | 'ollama';

interface SettingsRow {
  base_url: string;
  api_key: string;
  model: string;
  kind: string;
  research_mode: number;
  updated_at: string | null;
}

export interface RawSettings {
  baseUrl: string;
  apiKey: string;
  model: string;
  kind: ProviderKind;
  researchMode: boolean;
  updatedAt: string | null;
}

function toKind(value: string): ProviderKind {
  return value === 'anthropic' || value === 'ollama'
    ? value
    : 'openai-compatible';
}

export function getRawSettings(): RawSettings {
  const row = all<SettingsRow>(
    'SELECT base_url, api_key, model, kind, research_mode, updated_at FROM settings WHERE id = 1',
  )[0];
  if (!row) {
    return {
      baseUrl: '',
      apiKey: '',
      model: '',
      kind: 'openai-compatible',
      researchMode: false,
      updatedAt: null,
    };
  }
  return {
    baseUrl: row.base_url,
    apiKey: row.api_key,
    model: row.model,
    kind: toKind(row.kind),
    researchMode: row.research_mode === 1,
    updatedAt: row.updated_at,
  };
}

export function keyTail(apiKey: string): string | null {
  return apiKey.length === 0 ? null : apiKey.slice(-4);
}

export function getSettings(): SettingsDto {
  const raw = getRawSettings();
  return {
    baseUrl: raw.baseUrl,
    kind: raw.kind,
    model: raw.model,
    hasApiKey: raw.apiKey.length > 0,
    keyTail: keyTail(raw.apiKey),
    researchMode: raw.researchMode,
    updatedAt: raw.updatedAt,
  };
}

/** apiKey 省略表示保持原值；显式传 '' 表示清除。 */
export function updateSettings(input: UpdateSettingsRequest): SettingsDto {
  const current = getRawSettings();
  const nextKey = input.apiKey === undefined ? current.apiKey : input.apiKey;
  const nextResearchMode = input.researchMode ?? current.researchMode;
  const now = new Date().toISOString();
  transaction(() => {
    rawRun(
      `UPDATE settings
          SET base_url = ?, api_key = ?, model = ?, kind = ?, research_mode = ?, updated_at = ?
        WHERE id = 1`,
      [
        input.baseUrl,
        nextKey,
        input.model,
        input.kind,
        nextResearchMode ? 1 : 0,
        now,
      ],
    );
  });
  return getSettings();
}

export function writeApiKey(apiKey: string): void {
  run('UPDATE settings SET api_key = ?, updated_at = ? WHERE id = 1', [
    apiKey,
    new Date().toISOString(),
  ]);
}
