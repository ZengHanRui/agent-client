import { all, run } from '../client.js';

/** app_meta 是最轻量的键值表，用来放「不属于 provider 配置」的本机偏好。 */
export function getMeta(key: string): string | null {
  const row = all<{ value: string }>(
    'SELECT value FROM app_meta WHERE key = ?',
    [key],
  )[0];
  return row?.value ?? null;
}

export function setMeta(key: string, value: string): void {
  run('INSERT OR REPLACE INTO app_meta (key, value) VALUES (?, ?)', [key, value]);
}
