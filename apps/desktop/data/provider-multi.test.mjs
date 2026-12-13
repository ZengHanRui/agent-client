/**
 * 多提供商回归测试：验证「不同提供商、同一 API、互不覆盖」。
 *
 * 覆盖的真实缺陷（旧结构）：
 *  1. 全局只有一把 keySealed —— 保存第二个提供商会顶掉第一个的密钥；
 *  2. modelKey = kind|baseUrl|model 不含提供商身份 —— 同一端点挂两个提供商，
 *     同名模型被去重丢弃，第二个提供商根本表达不出来；
 *  3. selectSavedModel 只还原 kind/baseUrl/model，不还原密钥 ——
 *     切回第一个模型时带着第二个的密钥去请求 → 401。
 *
 * 本测试直接跑在 Electron 主进程里（用真实 safeStorage 加密落盘），
 * 所以验证的是「密钥真的分开存了、切回去真的拿到自己的那把」。
 */
import { app } from 'electron';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const results = [];
function check(name, condition, detail = '') {
  results.push({ name, ok: Boolean(condition), detail });
  console.log(`${condition ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
}

// 冒烟式的独立 profile，避免碰用户真实配置
const profile = mkdtempSync(join(tmpdir(), 'provider-test-'));
app.setPath('userData', profile);

const {
  saveProvider,
  removeProvider,
  selectProvider,
  selectModel,
  addProviderModels,
  listProviders,
  findProvider,
  providerKey,
  requestConfig,
  publicConfig,
  loadConfig,
  saveGlobalSettings,
  isRealReady,
  modelKey,
} = await import('../electron/model-config.mjs');

try {
  // ── 1. 同一端点挂两个提供商（旧结构根本无法表达的场景）──
  const endpoint = 'https://api.example.com/v1';
  const createdA = saveProvider({ name: '主号', kind: 'openai-compatible', baseUrl: endpoint, apiKey: 'sk-AAAA1111' });
  const createdB = saveProvider({ name: '备用号', kind: 'openai-compatible', baseUrl: endpoint, apiKey: 'sk-BBBB2222' });

  const providers = listProviders();
  check('同一端点可以挂两个提供商', providers.length === 2, `实际 ${providers.length} 个`);

  const ids = providers.map((item) => item.id);
  check('两个提供商的 id 不同', ids[0] !== ids[1], ids.join(' | '));
  check('新建返回的 providerId 正确', createdA.providerId === ids[0] && createdB.providerId === ids[1],
    `${createdA.providerId} / ${createdB.providerId}`);
  check('两个提供商端点相同但各自独立', providers[0].baseUrl === providers[1].baseUrl);

  // ── 2. 两把密钥各自独立存储 ──
  const keyA = providerKey(ids[0]);
  const keyB = providerKey(ids[1]);
  check('提供商 A 拿到自己的密钥', keyA === 'sk-AAAA1111', String(keyA));
  check('提供商 B 拿到自己的密钥', keyB === 'sk-BBBB2222', String(keyB));
  check('两把密钥互不覆盖', keyA !== keyB);

  // ── 3. 同名模型挂在不同提供商下，各自成条 ──
  addProviderModels({ providerId: ids[0], models: ['gpt-4o', 'deepseek-chat'] });
  addProviderModels({ providerId: ids[1], models: ['gpt-4o', 'deepseek-chat'] });
  const view = publicConfig();
  const gptEntries = view.models.filter((item) => item.model === 'gpt-4o');
  check(
    '同名模型在两个提供商下各有一条',
    gptEntries.length === 2,
    `实际 ${gptEntries.length} 条：${gptEntries.map((e) => e.providerId).join(', ')}`,
  );
  check(
    '两条记录的 providerId 不同',
    gptEntries[0]?.providerId !== gptEntries[1]?.providerId,
  );

  // ── 4. 切换模型会连带切换提供商，并落位到该提供商的密钥 ──
  selectModel({ providerId: ids[1], model: 'gpt-4o' });
  let active = requestConfig();
  check('切到 B 后生效端点正确', active?.baseUrl === endpoint, String(active?.baseUrl));
  check('切到 B 后生效模型正确', active?.model === 'gpt-4o', String(active?.model));
  check('切到 B 后用的是 B 的密钥', active?.apiKey === 'sk-BBBB2222', String(active?.apiKey));

  selectModel({ providerId: ids[0], model: 'gpt-4o' });
  active = requestConfig();
  check('切回 A 后生效模型仍是 gpt-4o', active?.model === 'gpt-4o', String(active?.model));
  check('切回 A 后用的是 A 的密钥（关键断言）', active?.apiKey === 'sk-AAAA1111', String(active?.apiKey));

  // ── 5. 切换提供商本身 ──
  selectProvider(ids[1]);
  active = requestConfig();
  check('切提供商后密钥跟着换', active?.apiKey === 'sk-BBBB2222', String(active?.apiKey));
  check('切提供商后模型对齐到该提供商', active?.model === 'gpt-4o', String(active?.model));

  // ── 6. 密钥确实加密落盘（磁盘上没有明文）──
  const { readFileSync } = await import('node:fs');
  const raw = readFileSync(join(profile, 'model-config.json'), 'utf8');
  check('磁盘上没有明文密钥 A', !raw.includes('sk-AAAA1111'));
  check('磁盘上没有明文密钥 B', !raw.includes('sk-BBBB2222'));
  check('磁盘上有密文字段', raw.includes('keySealed'));

  // ── 7. 全局设置与提供商解耦 ──
  saveGlobalSettings({ reasoningEffort: 'high', permissionMode: 'auto', contextWindow: 256000 });
  const after = publicConfig();
  check('思考强度已保存', after.reasoningEffort === 'high', after.reasoningEffort);
  check('权限档位已保存', after.permissionMode === 'auto', after.permissionMode);
  check('改全局设置不动提供商密钥', providerKey(ids[0]) === 'sk-AAAA1111');
  check('改全局设置不动生效模型', requestConfig()?.model === 'gpt-4o');

  // ── 8. 删除提供商连带清掉它的模型 ──
  const before = publicConfig().models.length;
  removeProvider(ids[1]);
  const afterRemove = publicConfig();
  check('删除提供商后模型数减少', afterRemove.models.length < before, `${before} → ${afterRemove.models.length}`);
  check(
    '被删提供商的模型不再存在',
    !afterRemove.models.some((item) => item.providerId === ids[1]),
  );
  check('另一个提供商完好', providerKey(ids[0]) === 'sk-AAAA1111');
  check('删除后仍可用', isRealReady(), `activeModel=${requestConfig()?.model}`);

  // ── 9. 旧结构迁移 ──
  const legacy = {
    kind: 'openai-compatible',
    baseUrl: 'https://legacy.example.com/v1',
    model: 'legacy-model',
    keySealed: null,
    savedModels: [
      { kind: 'openai-compatible', baseUrl: 'https://legacy.example.com/v1', model: 'legacy-model' },
    ],
    modelCatalog: [
      {
        kind: 'openai-compatible',
        baseUrl: 'https://legacy.example.com/v1',
        model: 'legacy-model',
        provider: 'legacy.example.com',
        visible: true,
      },
    ],
  };
  // 用独立模块实例验证迁移：直接改盘上文件再重新读取
  const { writeFileSync } = await import('node:fs');
  writeFileSync(
    join(profile, 'model-config.json'),
    JSON.stringify({ ...legacy, keySealed: legacy.keySealed }, null, 2),
    'utf8',
  );
  // 清掉内存缓存：模拟进程重启
  const cacheBuster = join(profile, 'model-config.json');
  // loadConfig 有内存缓存，这里通过另起一个模块实例来强制重读
  const fresh = await import(`../electron/model-config.mjs?fresh=${Date.now()}`);
  const migrated = fresh.publicConfig();
  check('旧配置迁移出 1 个提供商', migrated.providers.length === 1, `${migrated.providers.length}`);
  check('旧配置的模型被迁移', migrated.models.some((item) => item.model === 'legacy-model'));
  check(
    '旧配置的端点被保留',
    migrated.providers[0]?.baseUrl === 'https://legacy.example.com/v1',
    String(migrated.providers[0]?.baseUrl),
  );
  check('旧结构没有 providerId 的模型也能算出 key', Boolean(modelKey({ kind: 'openai-compatible', baseUrl: 'x', model: 'y' })));

  const failed = results.filter((item) => !item.ok);
  console.log(`\nPROVIDER_TEST ${failed.length === 0 ? 'OK' : 'FAIL'} (${results.length - failed.length}/${results.length})`);
  console.log(JSON.stringify(results.map((r) => ({ n: r.name, ok: r.ok })), null, 2));
  process.exitCode = failed.length === 0 ? 0 : 1;
} catch (error) {
  console.error('PROVIDER_TEST_ERROR', error);
  process.exitCode = 1;
} finally {
  try {
    rmSync(profile, { recursive: true, force: true });
  } catch {
    /* 忽略 */
  }
  setTimeout(() => process.exit(process.exitCode ?? 0), 200);
}
