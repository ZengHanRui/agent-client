/**
 * 提供商切换链路复现：在「用户真实配置的副本」上跑 model-config 的真实函数。
 *
 * 目的：判断点「启用」之后到底是
 *   a) 抛错（提供商不存在 / 解密失败 / persist 失败），还是
 *   b) 正常返回但 activeProviderId 没变。
 *
 * 绝不写用户原始配置：先把 model-config.json 复制到临时 userData 再操作。
 */
import { app } from 'electron';
import { copyFileSync, existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const realDir = join(process.env.APPDATA, '@agent', 'desktop');
const realFile = join(realDir, 'model-config.json');
const tmp = mkdtempSync(join(tmpdir(), 'provider-probe-'));
copyFileSync(realFile, join(tmp, 'model-config.json'));
app.setPath('userData', tmp);

app.whenReady().then(async () => {
  const mod = await import('../electron/model-config.mjs');
  const before = mod.publicConfig();
  console.log('—— 切换前 ——');
  console.log('activeProviderId:', before.activeProviderId);
  for (const p of before.providers) {
    console.log(`  ${p.id} | ${p.name} | ${p.baseUrl} | active=${p.active} | keys=${p.hasKey} | models=${p.modelCount}`);
  }

  const target = before.providers.find((p) => !p.active);
  if (!target) {
    console.log('没有第二个提供商，无法复现');
    app.exit(2);
    return;
  }

  console.log(`\n—— 调用 selectProvider(${target.id}) ——`);
  let result = null;
  try {
    result = mod.selectProvider(target.id);
    console.log('调用成功，返回 activeProviderId:', result.activeProviderId);
    for (const p of result.providers) console.log(`  ${p.id} | active=${p.active}`);
  } catch (error) {
    console.log('调用抛错：', error instanceof Error ? error.message : String(error));
  }

  // 落盘是否真的发生：对比副本文件内容
  const disk = JSON.parse(readFileSync(join(tmp, 'model-config.json'), 'utf8'));
  console.log('\n—— 落盘检查 ——');
  console.log('文件里有 providers 数组:', Array.isArray(disk.providers));
  console.log('文件 activeProviderId:', disk.activeProviderId);

  // 关键分歧点：合成出来的 provider id 是否每次启动都变
  const again = mod.publicConfig();
  console.log('\n—— 二次读取 ——');
  console.log('activeProviderId:', again.activeProviderId);
  console.log('providers:', again.providers.map((p) => `${p.id}(active=${p.active})`).join(', '));

  console.log(existsSync(join(tmp, 'model-config.json')) ? '' : '（配置文件消失）');
  app.exit(0);
});
