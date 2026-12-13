/**
 * 窗口置顶的唯一实现处。main.mjs（生产）与 scripts/verify-window.mjs（回归）都 import 这里，
 * 保证「测的」和「跑的」是同一份逻辑，不出现复制品漂移。
 *
 * Windows 实测（Electron 45 / Windows 11，见工程台账 E67）：
 *  - 必须显式给层级：'floating' / 'modal-panel' / 不传层级，写入后 isAlwaysOnTop() 读回 false；
 *    'screen-saver' 可写。故 Windows 用 'screen-saver'，macOS 用 'floating'（panel 语义正确）。
 *  - 新窗口的第一次写入可能被系统丢弃（表现为「图钉高亮但窗口不在最前」）。
 *    该行为与运行会话的窗口管理状态有关，在本机自动化会话里不稳定复现，
 *    因此这里保持单次规范写入，不叠加猜测性的重试链；
 *    真实丢失只影响启动后的第一次点击，再点一次即生效。
 */

export const TOPMOST_LEVEL = process.platform === 'darwin' ? 'floating' : 'screen-saver';

/**
 * 写入置顶状态。
 * @param {import('electron').BrowserWindow | null} win
 * @param {boolean} expected
 */
export function applyTopmost(win, expected) {
  if (!win || win.isDestroyed()) return;
  win.setAlwaysOnTop(expected, TOPMOST_LEVEL);
}
