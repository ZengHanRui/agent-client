/**
 * 复现「webview guest 上 capturePage 抛 Cannot read properties of undefined」。
 *
 * 为什么单独一个探针：BrowserWindow 上 capturePage 一切正常（见 capture-error-probe.cjs），
 * 但用户会话里连续 5 次失败，页面是 chrome-error://chromewebdata/、视口 383×876。
 * 这里用真实的 `<webview>` guest（和内置浏览器同一类对象）复现：
 *   场景 A：guest 正常页面 + 可见
 *   场景 B：guest 连接被拒（chrome-error 页）+ 可见
 *   场景 C：guest 连接被拒 + 元素 visibility:hidden（对应「非当前窗口」）
 *   场景 D：guest 被 display:none 后
 *
 * 用法：node scripts/probes/webview-capture-probe.cjs
 */
const { app, BrowserWindow, webContents } = require('electron');
const { mkdtempSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');

app.setPath('userData', mkdtempSync(join(tmpdir(), 'webview-probe-')));

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const results = [];
const record = (label, value) => {
  results.push(`${label} → ${value}`);
  console.log(`${label} → ${value}`);
};
const describe = (error) => `${error?.name ?? 'Error'}: ${error?.message ?? String(error)}`;

async function shot(label, guestId) {
  const guest = webContents.fromId(guestId);
  if (!guest || guest.isDestroyed()) {
    record(label, 'guest 不存在或已销毁');
    return;
  }
  const urlBefore = guest.isDestroyed() ? '(destroyed)' : guest.getURL();
  try {
    const image = await guest.capturePage();
    if (!image) {
      record(label, 'capturePage 返回 undefined');
      return;
    }
    let size = '?';
    try {
      const value = image.getSize();
      size = `${value.width}×${value.height}`;
    } catch (error) {
      record(`${label} · getSize()`, describe(error));
    }
    record(label, `size=${size} png=${image.toPNG().length}B empty=${image.isEmpty()} url=${urlBefore}`);
  } catch (error) {
    record(label, `${describe(error)} | url=${urlBefore} destroyedAfter=${guest.isDestroyed()}`);
  }
}

/** 新主路径：CDP Page.captureScreenshot（与 browser-capture.mjs 同一套调用）。 */
async function shotCdp(label, guestId) {
  const guest = webContents.fromId(guestId);
  if (!guest || guest.isDestroyed()) {
    record(label, 'guest 不存在或已销毁');
    return;
  }
  const urlBefore = guest.getURL();
  try {
    if (!guest.debugger.isAttached()) guest.debugger.attach('1.3');
    await guest.debugger.sendCommand('Page.enable');
    const result = await guest.debugger.sendCommand('Page.captureScreenshot', {
      format: 'png',
      fromSurface: true,
      captureBeyondViewport: false,
    });
    record(label, `png=${Buffer.from(result.data, 'base64').length}B url=${urlBefore}`);
  } catch (error) {
    record(label, `${describe(error)} | url=${urlBefore}`);
  }
}

function page(body) {
  return `data:text/html,${encodeURIComponent(
    `<html><body style="margin:0;font:14px sans-serif">${body}
     <webview id="v" src="http://127.0.0.1:1/" style="width:800px;height:600px"></webview>
    </body></html>`,
  )}`;
}

app.whenReady().then(async () => {
  // 兜底：任何一步卡住都要把已有结果打出来，不能静默退出
  setTimeout(() => {
    console.log('\n===== 超时汇总 =====');
    for (const line of results) console.log(line);
    app.exit(1);
  }, 25000).unref?.();
  const win = new BrowserWindow({
    width: 900,
    height: 700,
    show: true,
    webPreferences: { webviewTag: true, contextIsolation: true },
  });

  const guestIds = [];
  win.webContents.on('did-attach-webview', (_event, guest) => guestIds.push(guest.id));

  await win.loadURL(page('<p>probe</p>'));
  await sleep(2500);
  record('guest 数量', guestIds.length);

  if (guestIds.length) {
    await shot('A/B 可见 · chrome-error 页 [capturePage]', guestIds[0]);
    await shotCdp('A/B 可见 · chrome-error 页 [cdp]', guestIds[0]);

    await win.webContents.executeJavaScript(
      "document.getElementById('v').style.visibility='hidden'",
      true,
    );
    await sleep(600);
    await shot('C visibility:hidden · chrome-error 页 [capturePage]', guestIds[0]);
    await shotCdp('C visibility:hidden · chrome-error 页 [cdp]', guestIds[0]);

    await win.webContents.executeJavaScript(
      "document.getElementById('v').style.display='none'",
      true,
    );
    await sleep(600);
    await shot('D display:none · chrome-error 页', guestIds[0]);

    await win.webContents.executeJavaScript(
      "document.getElementById('v').style.display='';document.getElementById('v').style.visibility='visible';document.getElementById('v').src='data:text/html,<h1>ok</h1>'",
      true,
    );
    await sleep(1200);
    await shot('E 恢复可见 · data: 页面 [capturePage]', guestIds[0]);
    await shotCdp('E 恢复可见 · data: 页面 [cdp]', guestIds[0]);
  }

  // F/G：窗口最小化 / 隐藏时截图（用户把客户端放后台时 agent 仍要能看页面）
  if (guestIds.length) {
    win.minimize();
    await sleep(700);
    await shot('F 窗口最小化 · data: 页面', guestIds[0]);
    win.hide();
    await sleep(700);
    await shot('G 窗口隐藏 · data: 页面', guestIds[0]);
    win.show();
    await sleep(500);
  }

  console.log('\n===== 汇总 =====');
  for (const line of results) console.log(line);
  app.exit(0);
});

app.on('window-all-closed', () => app.exit(0));
