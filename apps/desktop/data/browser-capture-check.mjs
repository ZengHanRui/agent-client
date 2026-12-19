/**
 * 截图链路回归：`captureGuest` 的三条分支 + 错误页识别。
 *
 * 为什么需要：用户会话里 `browser_screenshot` 连续 5 次报
 *   Cannot read properties of undefined (reading 'width')
 * 页面停在 chrome-error://chromewebdata/，Agent 完全看不到画面。
 * 真机复现（scripts/probes/webview-capture-probe.cjs）确认：webview guest 的 `capturePage()`
 * 会随机抛 UnknownVizError（合成器还没产出帧）。这里用假 guest 把新逻辑钉死：
 *   A. CDP 成功 → 直接用 base64 PNG，不碰 capturePage
 *   B. CDP 全失败 → 回落 capturePage 成功
 *   C. 两条都失败 → 返回可读错误 + 页面现状，绝不抛未捕获异常
 *   D. chrome-error / about:blank 被识别为「错误页」
 *
 * 用法：node data/browser-capture-check.mjs
 */
import { captureGuest, readPageState } from '../electron/agent/browser-capture.mjs';

let pass = 0;
const failures = [];
function check(name, ok, detail = '') {
  if (ok) {
    pass += 1;
    console.log(`  ✓ ${name}`);
  } else {
    failures.push(`${name}${detail ? ` — ${detail}` : ''}`);
    console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

/** 假 guest：debugger 与 capturePage 的行为由参数决定。 */
function fakeGuest({ cdp = 'ok', native = 'ok', url = 'https://example.com/' } = {}) {
  const calls = { attach: 0, captureScreenshot: 0, capturePage: 0 };
  let attached = false;
  return {
    calls,
    executeJavaScript: async () => ({ url, w: 1280, h: 800, title: 'demo' }),
    debugger: {
      isAttached: () => attached,
      attach: () => {
        calls.attach += 1;
        attached = true;
      },
      sendCommand: async (method) => {
        if (method === 'Page.enable') return {};
        if (method !== 'Page.captureScreenshot') throw new Error(`unexpected ${method}`);
        calls.captureScreenshot += 1;
        if (cdp === 'ok') return { data: Buffer.from('PNGDATA').toString('base64') };
        throw new Error('UnknownVizError');
      },
    },
    capturePage: async () => {
      calls.capturePage += 1;
      if (native === 'ok') {
        const png = Buffer.from('NATIVEPNG');
        return { isEmpty: () => false, toPNG: () => png };
      }
      if (native === 'empty') return { isEmpty: () => true, toPNG: () => Buffer.alloc(0) };
      throw new Error('Object has been destroyed');
    },
  };
}

console.log('== A. CDP 成功 ==');
{
  const guest = fakeGuest();
  const shot = await captureGuest(guest);
  check('走 CDP 路径', shot.via === 'cdp', JSON.stringify(shot.via));
  check('PNG 内容正确', shot.png.toString() === 'PNGDATA', String(shot.png));
  check('只 attach 一次 debugger', guest.calls.attach === 1, String(guest.calls.attach));
  check('不调用 capturePage', guest.calls.capturePage === 0, String(guest.calls.capturePage));
  check('带回页面现状', shot.state.w === 1280 && shot.state.h === 800, JSON.stringify(shot.state));
}

console.log('== B. CDP 失败，回落 capturePage ==');
{
  const guest = fakeGuest({ cdp: 'fail' });
  const shot = await captureGuest(guest);
  check('回落 capturePage', shot.via === 'capturePage', JSON.stringify(shot.via));
  check('PNG 内容正确', shot.png.toString() === 'NATIVEPNG', String(shot.png));
  check('CDP 重试 4 次', guest.calls.captureScreenshot === 4, String(guest.calls.captureScreenshot));
}

console.log('== C. 两条都失败 ==');
{
  const guest = fakeGuest({ cdp: 'fail', native: 'fail' });
  const shot = await captureGuest(guest);
  check('返回错误而不是抛异常', typeof shot.error === 'string' && shot.error.length > 0, JSON.stringify(shot.error));
  check('错误里同时包含两条路径的原因', /cdp/.test(shot.error) && /capturePage/.test(shot.error), shot.error);
  check('仍然带回页面现状', shot.state.url === 'https://example.com/', JSON.stringify(shot.state));
}

console.log('== C2. capturePage 返回空图像也算失败 ==');
{
  const guest = fakeGuest({ cdp: 'fail', native: 'empty' });
  const shot = await captureGuest(guest);
  check('空图像不当作成功', Boolean(shot.error), JSON.stringify(shot.via ?? null));
}

console.log('== D. 错误页识别 ==');
{
  const err = await readPageState(fakeGuest({ url: 'chrome-error://chromewebdata/' }));
  check('chrome-error 判定为错误页', err.errorPage === true, JSON.stringify(err));
  const blank = await readPageState(fakeGuest({ url: 'about:blank' }));
  check('about:blank 判定为错误页', blank.errorPage === true, JSON.stringify(blank));
  const normal = await readPageState(fakeGuest({ url: 'https://example.com/' }));
  check('正常页面不误判', normal.errorPage === false, JSON.stringify(normal));
}

console.log('== E. executeJavaScript 抛错时不炸 ==');
{
  const guest = fakeGuest();
  guest.executeJavaScript = async () => {
    throw new Error('Cannot find default execution context');
  };
  const state = await readPageState(guest);
  check('读不到页面现状时返回空壳', state.url === '' && state.errorPage === false, JSON.stringify(state));
  const shot = await captureGuest(guest);
  check('截图仍可成功（CDP 正常）', shot.via === 'cdp', JSON.stringify(shot.via ?? shot.error));
}

console.log(`\n${pass} 通过 / ${failures.length} 失败`);
if (failures.length) {
  for (const item of failures) console.log(`  - ${item}`);
  process.exit(1);
}
console.log('BROWSER_CAPTURE_OK');
