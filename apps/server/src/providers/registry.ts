import type { ProviderKind } from '@agent/shared';
import { openaiCompatibleAdapter } from './openaiCompatible.js';
import { anthropicAdapter } from './anthropic.js';
import { ollamaAdapter } from './ollama.js';
import type { ProviderAdapter } from './types.js';

const adapters: Record<ProviderKind, ProviderAdapter> = {
  'openai-compatible': openaiCompatibleAdapter,
  anthropic: anthropicAdapter,
  ollama: ollamaAdapter,
};

export function getAdapter(kind: ProviderKind): ProviderAdapter {
  const adapter = adapters[kind];
  if (!adapter) throw new Error(`未注册的供应商类型: ${kind}`);
  return adapter;
}

export function listProviderKinds(): ProviderKind[] {
  return Object.keys(adapters) as ProviderKind[];
}

/** 正在进行的流式请求，key = sessionId:clientRequestId。 */
const active = new Map<string, AbortController>();

export function activeKey(sessionId: string, clientRequestId: string): string {
  return `${sessionId}:${clientRequestId}`;
}

export function registerAbort(
  sessionId: string,
  clientRequestId: string,
  controller: AbortController,
  dispose: () => void,
): () => void {
  const key = activeKey(sessionId, clientRequestId);
  active.set(key, controller);
  return () => {
    if (active.get(key) === controller) active.delete(key);
    dispose();
  };
}

export function abortChat(sessionId: string, clientRequestId: string): boolean {
  const controller = active.get(activeKey(sessionId, clientRequestId));
  if (!controller) return false;
  controller.abort(new Error('USER_ABORT'));
  return true;
}
