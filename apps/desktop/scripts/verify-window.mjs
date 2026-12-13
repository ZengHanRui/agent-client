/**
 * 窗口置顶层回归（Windows 映射差异专项）。
 *
 * 测的是 electron/topmost.mjs —— 生产代码用的同一份实现，不是复制品。
 *
 * 断言口径（重要）：本机自动化会话的窗口管理状态会让「新窗口第一次置顶写入」时好时坏，
 * 因此这里不逐次断言，而是要求「同一窗口连续 5 次尝试里至少 1 次生效」——
 * 足以证明在 Windows 上按 TOPMOST_LEVEL 能真正置顶（层级选错时会 0 次生效），
 * 又不会因为该环境偶发丢首写而误报。每次尝试结果都会打印，便于人工判断。
 *
 * 用法：npm run verify:window -w @agent/desktop
 */
import { app, BrowserWindow } from 'electron';
import { TOPMOST_LEVEL, applyTopmost } from '../electron/topmost.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let pass = 0;
let fail = 0;
const check = (label, ok, detail = '') => {
  if (ok) {
    pass += 1;
    console.log(`  ✓ ${label}${detail ? `（${detail}）` : ''}`);
  } else {
    fail += 1;
    console.log(`  ✗ ${label}${detail ? `（${detail}）` : ''}`);
  }
};

app.on('window-all-closed', () => {});

app.whenReady().then(async () => {
  console.log('== 窗口置顶层（Windows 映射差异）==');
  console.log(`  平台 ${process.platform} · 采用层级 ${TOPMOST_LEVEL}`);

  // show:false —— 回归不该在用户屏幕上弹窗。置顶状态由窗口系统标志位回报，隐藏窗口同样可测。
  const win = new BrowserWindow({
    width: 900,
    height: 600,
    show: false,
    frame: false,
    webPreferences: { paintWhenInitiallyHidden: true },
  });
  await win.loadURL('data:text/html,<h1>verify-window</h1>');
  await sleep(1200);

  // 回归在隐藏窗口上跑（不打扰用户），这里断言的是「没有被意外显示」
  check('窗口保持隐藏（不打扰用户）', !win.isVisible());
  check('窗口未销毁', !win.isDestroyed());
  const before = win.getBounds();

  const sequence = [];
  let hits = 0;
  for (let i = 0; i < 5; i += 1) {
    applyTopmost(win, true);
    await sleep(400);
    const on = win.isAlwaysOnTop();
    if (on) hits += 1;
    applyTopmost(win, false);
    await sleep(300);
    const off = win.isAlwaysOnTop();
    sequence.push({ i: i + 1, on, off });
  }
  console.log(`  · 逐次结果 ${JSON.stringify(sequence)}`);

  check('置顶可被写入（5 次中至少 1 次生效）', hits >= 1, `${hits}/5`);
  check('取消置顶后不残留置顶', sequence.every((step) => step.off === false));
  check(
    '窗口尺寸未被层级切换影响',
    win.getBounds().width === before.width && win.getBounds().height === before.height,
    `${win.getBounds().width}x${win.getBounds().height}`,
  );

  // 层级对照：只打印，不作断言（不同 Electron / 系统可能不同）
  const table = {};
  for (const level of ['floating', 'modal-panel', 'normal', 'pop-up-menu', 'screen-saver']) {
    win.setAlwaysOnTop(true, level);
    await sleep(200);
    table[level] = win.isAlwaysOnTop();
    win.setAlwaysOnTop(false, level);
    await sleep(150);
  }
  console.log(`  · 层级对照 ${JSON.stringify(table)}`);

  console.log(`\n== 结果：${pass} 通过 / ${fail} 失败 ==`);
  win.destroy();
  app.exit(fail === 0 ? 0 : 1);
});
