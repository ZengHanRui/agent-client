/**
 * 外部链接白名单回归：只有 http(s) 能交给系统 shell。
 * 复现过的 bug：打开抖音时页面弹出 `bitbrowser://...`，主窗口没做协议校验，
 * shell.openExternal 把它交给 Windows，弹「你的设备需要一个新应用才能打开此链接」。
 *
 * 用法：node data/external-url-guard-check.mjs
 */
import { isAllowedExternalUrl } from '../electron/url-guard.mjs';

const allow = [
  'https://www.douyin.com/',
  'http://127.0.0.1:3999/health',
  'HTTPS://EXAMPLE.COM/x?y=1',
];
const deny = [
  'bitbrowser://open?url=https://www.douyin.com',
  'weixin://dl/chat',
  'file:///C:/Windows/System32/calc.exe',
  'javascript:alert(1)',
  'ms-settings:privacy',
  'mailto:a@b.com',
  '',
  null,
  undefined,
];

let pass = 0;
const failures = [];
for (const url of allow) {
  if (isAllowedExternalUrl(url)) pass += 1;
  else failures.push(`应放行却被拦：${url}`);
}
for (const url of deny) {
  if (!isAllowedExternalUrl(url)) pass += 1;
  else failures.push(`应拦截却放行：${String(url)}`);
}

console.log(`${pass} 通过 / ${failures.length} 失败`);
if (failures.length) {
  for (const item of failures) console.log(`  - ${item}`);
  process.exit(1);
}
console.log('EXTERNAL_URL_GUARD_OK');
