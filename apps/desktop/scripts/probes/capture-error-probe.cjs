/**
 * 复现「capturePage 在错误页 / 隐藏窗口上抛 Cannot read properties of undefined」。
 *
 * 背景：用户在会话里让 agent 截图，连续 5 次拿到
 *   Cannot read properties of undefined (reading 'width')
 * 且页面停在 chrome-error://chromewebdata/。这里用最小 Electron 场景确认
 * 到底是「Electron 的 capturePage 在错误页上失败」还是「我们自己的代码读错了对象」。
 *
 * 用法：node scripts/probes/capture-error-probe.cjs
 */
const { app, BrowserWindow } = require('electron');
const { mkdtempSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');

app.setPath('userData', mkdtempSync(join(tmpdir(), 'capture-probe-')));

const results = [];
const record = (label, value) => {
  results.push(`${label} → ${value}`);
  console.log(`${label} → ${value}`);
};

function describe(error) {
  return `${error?.name ?? 'Error'}: ${error?.message ?? String(error)}`;
}

async function shot(win, label) {
  try {
    const image = await win.webContents.capturePage();
    if (!image) {
      record(label, 'capturePage 返回 undefined（不是抛错）');
      return;
    }
    let size = '?';
    try {
      const value = image.getSize();
      size = `${value.width}×${value.height}`;
    } catch (error) {
      record(`${label} · getSize()`, describe(error));
    }
    const png = image.toPNG();
    record(label, `size=${size} png=${png.length}B empty=${image.isEmpty()}`);
  } catch (error) {
    record(label, describe(error));
  }
}

app.whenReady().then(async () => {
  // 场景 1：隐藏窗口 + 正常页面
  const hidden = new BrowserWindow({ show: false, width: 900, height: 700 });
  await hidden.loadURL('data:text/html,<h1>ok</h1>').catch(() => {});
  await new Promise((resolve) => setTimeout(resolve, 400));
  await shot(hidden, '隐藏窗口 · data: 页面');

  // 场景 2：隐藏窗口 + 连接被拒（chrome-error 页）
  const broken = new BrowserWindow({ show: false, width: 900, height: 700 });
  await broken.loadURL('http://127.0.0.1:1/').catch((error) => {
    record('broken.loadURL 失败（预期）', describe(error).slice(0, 80));
  });
  await new Promise((resolve) => setTimeout(resolve, 1200));
  record('broken.url', broken.webContents.getURL());
  await shot(broken, '隐藏窗口 · chrome-error 页');

  // 场景 3：同一错误页，改成可见窗口
  broken.show();
  await new Promise((resolve) => setTimeout(resolve, 600));
  await shot(broken, '可见窗口 · chrome-error 页');

  // 场景 4：窗口被销毁后
  const doomed = new BrowserWindow({ show: false, width: 400, height: 300 });
  await doomed.loadURL('data:text/html,<h1>x</h1>').catch(() => {});
  doomed.destroy();
  try {
    const image = await doomed.webContents.capturePage();
    record('已销毁窗口', image ? '返回图像' : '返回 undefined');
  } catch (error) {
    record('已销毁窗口', describe(error));
  }

  console.log('\n===== 汇总 =====');
  for (const line of results) console.log(line);
  app.exit(0);
});

app.on('window-all-closed', () => app.exit(0));
