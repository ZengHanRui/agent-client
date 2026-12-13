import type { FastifyInstance } from 'fastify';
import {
  UpdateSettingsRequestSchema,
  type ModelsResponse,
  type SettingsDto,
  type TestConnectionResponse,
} from '@agent/shared';
import { getRawSettings, getSettings, updateSettings } from '../../db/repositories/settings.js';
import { getAdapter, listProviderKinds } from '../../providers/registry.js';
import { AppError } from '../errors.js';

function probeOptions() {
  const raw = getRawSettings();
  return { baseUrl: raw.baseUrl, apiKey: raw.apiKey, model: raw.model };
}

export async function registerSettingsRoutes(
  app: FastifyInstance,
): Promise<void> {
  app.get('/api/settings', async (): Promise<SettingsDto> => getSettings());

  app.put('/api/settings', async (request): Promise<SettingsDto> => {
    const parsed = UpdateSettingsRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      const fields = parsed.error.flatten().fieldErrors;
      const parts: string[] = [];
      if (fields.baseUrl) parts.push('API Base URL 必须是合法的 http(s) 地址（且不要带空格）');
      if (fields.kind) parts.push('协议类型不合法，只能选 OpenAI 兼容 / Anthropic / Ollama');
      if (fields.model) parts.push('模型名不能为空（输入框里的灰色文字只是示例，需要你手动填写或点「拉取模型列表」选一个）');
      if (fields.apiKey) parts.push('API Key 长度不合法');
      if (parts.length === 0) parts.push('设置参数不合法');
      throw new AppError('INVALID_REQUEST', parts.join('；'), 400, fields);
    }
    return updateSettings(parsed.data);
  });

  app.post('/api/settings/test', async (): Promise<TestConnectionResponse> => {
    const raw = getRawSettings();
    if (raw.baseUrl.length === 0 || raw.model.length === 0) {
      return {
        ok: false,
        code: 'INVALID_CONFIG',
        message: '请先填写 API Base URL 与模型名',
      };
    }
    return getAdapter(raw.kind).test(probeOptions());
  });

  app.get('/api/settings/models', async (): Promise<ModelsResponse> => {
    const raw = getRawSettings();
    if (raw.baseUrl.length === 0) {
      return { models: [], source: 'static', message: '请先填写 API Base URL' };
    }
    try {
      const models = await getAdapter(raw.kind).models(probeOptions());
      return { models, source: 'remote' };
    } catch (error) {
      const models =
        raw.kind === 'anthropic'
          ? await getAdapter('anthropic').models(probeOptions())
          : [];
      return {
        models,
        source: 'static',
        message: `拉取模型列表失败：${error instanceof Error ? error.message : 'unknown'}`,
      };
    }
  });

  app.get('/api/settings/kinds', async () => ({
    kinds: listProviderKinds(),
  }));
}
