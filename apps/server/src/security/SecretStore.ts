import {
  getRawSettings,
  writeApiKey,
} from '../db/repositories/settings.js';
import { env } from '../config/env.js';

export interface SecretStore {
  readonly mode: 'plain' | 'encrypted';
  read(): string;
  write(value: string): void;
}

/**
 * 当前确认口径：明文落库。接口保留，后续切 AES-256-GCM / OS keyring
 * 时只需替换实现，业务代码不动。
 */
export class PlainSecretStore implements SecretStore {
  readonly mode = 'plain' as const;

  read(): string {
    return getRawSettings().apiKey;
  }

  write(value: string): void {
    writeApiKey(value);
  }
}

export const secretStore: SecretStore = new PlainSecretStore();

export function assertStorageMode(): void {
  if (env.secretStore !== secretStore.mode) {
    throw new Error(
      `SECRET_STORE=${env.secretStore} 与当前实现 ${secretStore.mode} 不一致`,
    );
  }
}
