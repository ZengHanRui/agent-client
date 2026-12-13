/**
 * 截图抓取（纯逻辑，不依赖 electron 模块，便于直接用 node 跑回归）。
 *
 * 为什么要单独一层：`browser_screenshot` 原先直接 `guest.capturePage()`，在 webview guest 上
 * 会随机抛 `UnknownVizError`（合成器还没产出帧），用户侧表现为「连续 5 次截图都失败」，
 * Agent 因此完全看不到画面。这里把抓图策略抽出来：
 *   1. 先走 CDP `Page.captureScreenshot`（DevTools 渲染管线，不经过那条失败路径）；
 *   2. 再回落 Electron `capturePage()`；
 *   3. 都失败就返回可读错误 + 页面现状，绝不把异常抛成未捕获错误。
 *
 * 回归：`node data/browser-capture-check.mjs`（假 guest，覆盖三条分支与错误页识别）。
 */
import { sleep } from './human.mjs';

const CDP_ATTEMPTS = 4;
const NATIVE_ATTEMPTS = 3;
const RETRY_GAP_MS = 180;

/** 页面现状：截图失败时给可读诊断，成功时判断「是不是错误页」。 */
export async function readPageState(guest) {
  try {
    const value = await guest.executeJavaScript(
      '({url: location.href, w: innerWidth, h: innerHeight, title: document.title})',
      true,
    );
    const url = String(value?.url ?? '');
    return {
      url,
      title: String(value?.title ?? ''),
      w: Math.round(Number(value?.w) || 0),
      h: Math.round(Number(value?.h) || 0),
      // chrome-error:// 是 Chromium 的加载失败页；about:blank 是刚建的空窗口
      errorPage: url.startsWith('chrome-error://') || url === 'about:blank',
    };
  } catch {
    return { url: '', title: '', w: 0, h: 0, errorPage: false };
  }
}

/**
 * 抓一张 PNG。返回 { png, state, via } 或 { error, state }。
 * 调用方负责写盘与拼提示，这里不做 IO。
 */
export async function captureGuest(guest) {
  const state = await readPageState(guest);
  const errors = [];

  // 1) CDP 路径（指纹注入本来就挂着 debugger，这里复用同一个会话，不重复 attach）
  try {
    if (!guest.debugger.isAttached()) guest.debugger.attach('1.3');
    await guest.debugger.sendCommand('Page.enable');
    for (let attempt = 0; attempt < CDP_ATTEMPTS; attempt += 1) {
      try {
        const result = await guest.debugger.sendCommand('Page.captureScreenshot', {
          format: 'png',
          fromSurface: true,
          captureBeyondViewport: false,
        });
        if (result?.data) {
          return { png: Buffer.from(result.data, 'base64'), state, via: 'cdp' };
        }
        errors.push(`cdp#${attempt + 1}: 返回空数据`);
      } catch (error) {
        errors.push(`cdp#${attempt + 1}: ${String(error?.message ?? error)}`);
      }
      await sleep(RETRY_GAP_MS);
    }
  } catch (error) {
    errors.push(`cdp attach: ${String(error?.message ?? error)}`);
  }

  // 2) Electron 原生路径
  for (let attempt = 0; attempt < NATIVE_ATTEMPTS; attempt += 1) {
    try {
      const image = await guest.capturePage();
      if (image && !image.isEmpty()) {
        return { png: image.toPNG(), state, via: 'capturePage' };
      }
      errors.push(`capturePage#${attempt + 1}: 空图像`);
    } catch (error) {
      errors.push(`capturePage#${attempt + 1}: ${String(error?.message ?? error)}`);
    }
    await sleep(RETRY_GAP_MS);
  }

  return { error: errors.join('；') || '未知原因', state };
}
