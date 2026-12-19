/**
 * 外部链接白名单。
 *
 * 为什么单独一个模块：主窗口、webview guest、`shell:open-external` 三处都要过同一道闸，
 * 之前只有 guest 和 IPC 两处做了 http(s) 校验，主窗口的 `setWindowOpenHandler`
 * 直接把 url 丢给 `shell.openExternal` —— 打开抖音时页面弹出 `bitbrowser://...`
 * 链接，被 Windows 接管后弹了「你的设备需要一个新应用才能打开此链接」。
 *
 * 规则：只放行 http / https；其它协议（bitbrowser://、weixin://、file://、javascript:…）
 * 一律不交给系统。回归：`node data/external-url-guard-check.mjs`。
 */
export function isAllowedExternalUrl(url) {
  return /^https?:\/\//i.test(String(url ?? '').trim());
}
