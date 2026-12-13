// 把一个本地 HTML 渲染成 PNG，并回读 document.title（用作页面内断言通道）。
// 用法：electron.exe shot-page.cjs <html> <out.png> [width] [height]
//
// 注意：必须用软件 GPU 参数。本机 Electron 的 GPU 进程会以 exit_code=5 退出，
// 不兜底就 FATAL: GPU process isn't usable 直接退出，拿不到任何画面。
const { app, BrowserWindow } = require('electron');
const { writeFileSync, mkdtempSync } = require('node:fs');
const { join, resolve } = require('node:path');
const { tmpdir } = require('node:os');

const [htmlArg, outArg, wArg, hArg] = process.argv.slice(2);

// 隔离 userData：否则会与正在运行的 Electron 实例抢 GPU 缓存目录
app.setPath('userData', mkdtempSync(join(tmpdir(), 'shot-')));
app.disableHardwareAcceleration();
app.commandLine.appendSwitch('no-sandbox');
app.commandLine.appendSwitch('disable-gpu');
app.commandLine.appendSwitch('in-process-gpu');
app.commandLine.appendSwitch('disable-gpu-sandbox');

app.whenReady().then(async () => {
  const win = new BrowserWindow({
    width: Number(wArg || 700),
    height: Number(hArg || 300),
    show: false,
    webPreferences: { backgroundThrottling: false },
  });
  await win.loadFile(resolve(htmlArg));
  await new Promise((done) => setTimeout(done, 500));
  const image = await win.webContents.capturePage();
  const png = image.toPNG();
  writeFileSync(resolve(outArg), png);
  console.log(`PROBE_TITLE ${win.webContents.getTitle()}`);
  console.log(`SHOT_OK ${outArg} bytes=${png.length}`);
  app.exit(0);
});
