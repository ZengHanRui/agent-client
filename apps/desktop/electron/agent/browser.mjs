/**
 * 浏览器虚拟鼠标 —— 让 Agent 真正操作「浏览器」页签里的 webview。
 *
 * 设计要点：
 *  - 全部在主进程完成。webview 的 guest webContents 也在主进程，用 sendInputEvent
 *    注入的是 Chromium 级真实输入事件（会触发页面正常的 click/input/keydown），
 *    不是用 executeJavaScript 伪造 DOM 事件——后者对 React 受控组件、可信事件校验都无效。
 *  - 页面「可见内容」靠 executeJavaScript 提取可交互元素与坐标（snapshot），
 *    模型是文本的，先给结构化清单再按坐标/选择器点击，比塞一张图片更实用。
 *  - 每次鼠标动作都广播 browser/cursor，渲染层叠加一个真实的虚拟光标；
 *    browser/focus 会把工作台自动切到浏览器页签，用户能全程看见 Agent 在做什么。
 *  - 写操作统一走 checkPermission，受 Plan/Build/Auto 档位约束，不绕过审批体系。
 *  - 多开：每个会话是独立 partition + 独立指纹，工具用 `session` 参数指定窗口。
 *  - 拟人：轨迹走贝塞尔、按压有停留、输入有节奏（见 human.mjs）。
 */
import { app, webContents } from 'electron';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { checkPermission } from './tools.mjs';
import {
  activateSession,
  closeSession,
  createSession,
  getSession,
  guestSessionId,
  listSessions,
  resolveSession,
  updateSession,
} from './browser-sessions.mjs';
import { humanClick, humanDrag, humanMove, humanScroll, humanType, sleep, setCursor } from './human.mjs';
import { captureGuest, readPageState } from './browser-capture.mjs';
const fail = (message) => ({ ok: false, error: message });
const ok = (output, meta) => ({ ok: true, output, ...(meta ? { meta } : {}) });

let emitToRenderer = () => {};

/** 由 main.mjs 注入，复用已有的 app-server:event 通道，不新增 IPC。 */
export function setBrowserEmitter(fn) {
  emitToRenderer = typeof fn === 'function' ? fn : () => {};
}

function notify(method, params) {
  try {
    emitToRenderer('app-server:event', { jsonrpc: '2.0', method, params });
  } catch {
    /* 窗口已关：不影响工具本身的结果 */
  }
}

/** 找某个会话的内嵌浏览器 guest。webview 卸载时 getType() 会变，故每次重新查。 */
function getGuestFor(sessionId) {
  const guests = webContents
    .getAllWebContents()
    .filter((item) => !item.isDestroyed() && item.getType() === 'webview');
  if (!sessionId) return guests[0] ?? null;
  return guests.find((item) => guestSessionId(item) === sessionId) ?? null;
}

/**
 * 工具调用前把工作台切到浏览器页签并等 webview 挂载。
 * 用户可能在别的工作台页签上，此时 BrowserTab 没挂载、guest 根本不存在。
 */
async function ensureGuest(sessionId, timeoutMs = 8000) {
  notify('browser/focus', sessionId ? { sessionId } : {});
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const guest = getGuestFor(sessionId);
    if (guest) return guest;
    await sleep(120);
  }
  return null;
}

/** 解析参数里的窗口，并保证它有可操作的 guest。 */
async function withSession(input) {
  const resolved = resolveSession(input);
  if (!resolved.ok) return { error: resolved.error };
  const { session } = resolved;
  if (session.id) activateSession(session.id);
  const guest = await ensureGuest(session.id);
  if (!guest) {
    return { error: `「${session.label}」的页面还没挂载，请先在界面上打开浏览器页签` };
  }
  return { session, guest };
}

/**
 * 把虚拟光标画进 guest 页面本身。webview 是原生嵌入层，渲染层的 HTML overlay
 * 未必能盖在它上面；注入一个 position:fixed 的 DOM 节点最可靠。
 * 用 DOM API + CSSOM 设置样式（不走 innerHTML 的 style 属性），避免被页面 CSP 拦下。
 */
function cursorScript(data) {
  const payload = JSON.stringify(data);
  return `(function () {
  const d = ${payload};
  const ID = '__agent_virtual_cursor__';
  const host = document.body || document.documentElement;
  if (!host) return false;
  let root = document.getElementById(ID);
  if (!root || !root.isConnected) {
    root = document.createElement('div');
    root.id = ID;
    const s = root.style;
    s.position = 'fixed'; s.left = '0'; s.top = '0';
    s.zIndex = '2147483647'; s.pointerEvents = 'none';
    s.transition = 'opacity .35s ease'; s.opacity = '1';
    s.fontFamily = 'system-ui, -apple-system, sans-serif';
    host.appendChild(root);
  }
  function node(tag, css, text) {
    const n = document.createElement(tag);
    n.style.cssText = css;
    if (text !== undefined) n.textContent = text;
    return n;
  }
  // 指针箭头用 SVG 轮廓，不用 CSS 边框三角：border-left + border-bottom 只能画出
  // 一个直角在左上角的直角三角形（再 rotate(-30deg) 就是个斜楔形），看着不像鼠标。
  // 这里的 path 是经典指针形状：尖点在 (0,0)、左边垂直、右下带一条尾巴。
  const SVGNS = 'http://www.w3.org/2000/svg';
  function arrow() {
    const svg = document.createElementNS(SVGNS, 'svg');
    svg.setAttribute('width', '13');
    svg.setAttribute('height', '20');
    svg.setAttribute('viewBox', '0 0 12 18');
    svg.setAttribute('aria-hidden', 'true');
    // 阴影只用来把白色箭头从浅色页面上「抬」起来；描边 1.3 是白底/黑底都可读的折中值。
    svg.style.cssText =
      'position:absolute;left:0;top:0;display:block;overflow:visible;pointer-events:none;' +
      'filter:drop-shadow(0 0.5px 1.2px rgba(0,0,0,.55));';
    const path = document.createElementNS(SVGNS, 'path');
    path.setAttribute('d', 'M0 0 L0 14 L3.6 11 L6.2 17.4 L8.6 16.4 L6 10 L10 10 Z');
    path.setAttribute('fill', '#fff');
    path.setAttribute('stroke', '#000');
    path.setAttribute('stroke-width', '1.3');
    path.setAttribute('stroke-linejoin', 'round');
    svg.appendChild(path);
    return svg;
  }
  root.style.transform = 'translate(' + d.x + 'px,' + d.y + 'px)';
  root.replaceChildren();
  root.appendChild(arrow());
  if (d.action === 'click' || d.action === 'drag') {
    root.appendChild(node('div',
      'position:absolute;left:-10px;top:-10px;width:20px;height:20px;border:2px solid #fff;' +
      'border-radius:50%;box-shadow:0 0 0 1px #000;'));
  }
  root.appendChild(node('div',
    'position:absolute;left:14px;top:16px;white-space:nowrap;padding:2px 6px;background:#000;color:#fff;' +
    'border:1px solid #fff;border-radius:3px;font-size:11px;line-height:16px;',
    String(d.label || d.action) + ' · ' + Math.round(d.x) + ',' + Math.round(d.y)));
  root.style.opacity = '1';
  clearTimeout(root.__agentHideTimer);
  root.__agentHideTimer = setTimeout(function () { root.style.opacity = '0'; }, 3200);
  return true;
})()`;
}

/**
 * 广播一次光标动作：界面状态条 + guest 页面内的可见箭头。
 * x/y 为负表示纯键盘/滚动动作，只更新状态条，不画箭头。
 */
async function paintCursor(guest, x, y, action, label) {
  const at = Date.now();
  notify('browser/cursor', { x, y, action, label, at });
  if (x < 0 || y < 0) return;
  try {
    await guest.executeJavaScript(cursorScript({ x, y, action, label }), true);
  } catch {
    // 页面正在导航或已销毁：输入事件仍然生效，只是这一帧没画出来
  }
}

// ── 工具定义 ────────────────────────────────────────────────────────────────

export const BROWSER_TOOL_DEFS = [
  {
    name: 'browser_snapshot',
    description:
      '读取浏览器当前页面：标题、URL、正文摘要、视口内可交互元素清单（每项带编号、文本和可点击坐标）。被浮层盖住的元素会标 ⚠ 并注明是谁盖的——这些位置直接点会点空，要先关闭浮层。操作页面前先调用它，操作后再调用一次确认结果。',
    parameters: {
      type: 'object',
      properties: {
        maxItems: { type: 'number', description: '最多列出多少可交互元素，默认 80' },
        includeText: { type: 'boolean', description: '是否附带正文摘要，默认 true' },
      },
    },
  },
  {
    name: 'browser_open',
    description: '让浏览器页签导航到新网址（只允许 http/https）。会同步地址栏。',
    parameters: {
      type: 'object',
      properties: { url: { type: 'string', description: '完整网址或域名；纯文本会走 Bing 搜索' } },
      required: ['url'],
    },
  },
  {
    name: 'browser_move',
    description: '把虚拟鼠标移动到指定坐标，不点击。用于让用户看清接下来要点哪里。',
    parameters: {
      type: 'object',
      properties: {
        x: { type: 'number', description: '相对浏览器视口的横坐标（CSS 像素）' },
        y: { type: 'number', description: '相对浏览器视口的纵坐标' },
      },
      required: ['x', 'y'],
    },
  },
  {
    name: 'browser_click',
    description:
      '点击页面。可直接给 x/y 坐标，也可用 selector、text（按可见文本匹配）或 index（browser_snapshot 里的编号）自动定位元素。用后三种方式时，如果目标被浮层遮挡会直接报错并告诉你是谁盖的——先关浮层再点，不要反复盲点。',
    parameters: {
      type: 'object',
      properties: {
        x: { type: 'number' },
        y: { type: 'number' },
        selector: { type: 'string', description: 'CSS 选择器，例如 #submit' },
        text: { type: 'string', description: '按按钮/链接可见文本模糊匹配' },
        index: { type: 'number', description: 'browser_snapshot 返回的元素编号' },
        button: { type: 'string', description: 'left / right / middle，默认 left' },
        clickCount: { type: 'number', description: '1 单击 / 2 双击，默认 1' },
      },
    },
  },
  {
    name: 'browser_type',
    description:
      '向当前焦点输入文本（逐字符真实键盘事件，支持中文）。可先用 selector/text 定位输入框，clear=true 会先全选再清空。',
    parameters: {
      type: 'object',
      properties: {
        text: { type: 'string' },
        selector: { type: 'string', description: '可选，先点击这个选择器再输入' },
        targetText: { type: 'string', description: '可选，先点击含这段文本的元素再输入' },
        clear: { type: 'boolean', description: '输入前先 Ctrl+A 并删除原内容' },
      },
      required: ['text'],
    },
  },
  {
    name: 'browser_key',
    description:
      '按一个键：Enter / Tab / Escape / Backspace / Space / ArrowDown 等，也支持单字符。modifiers 可带 ctrl、shift、alt、meta。',
    parameters: {
      type: 'object',
      properties: {
        key: { type: 'string' },
        modifiers: { type: 'array', items: { type: 'string' }, description: '如 ["ctrl"]' },
      },
      required: ['key'],
    },
  },
  {
    name: 'browser_scroll',
    description: '在指定坐标滚动滚轮，dy 为正向下、负向上；不给坐标则用视口中心。',
    parameters: {
      type: 'object',
      properties: {
        dy: { type: 'number', description: '垂直滚动量，默认 -360（向上）' },
        dx: { type: 'number', description: '水平滚动量，默认 0' },
        x: { type: 'number' },
        y: { type: 'number' },
      },
    },
  },
  {
    name: 'browser_drag',
    description: '按住左键从一点拖到另一点，用于滑块、划选、拖拽排序。',
    parameters: {
      type: 'object',
      properties: {
        fromX: { type: 'number' },
        fromY: { type: 'number' },
        toX: { type: 'number' },
        toY: { type: 'number' },
        steps: { type: 'number', description: '中间移动步数，默认 8' },
      },
      required: ['fromX', 'fromY', 'toX', 'toY'],
    },
  },
  {
    name: 'browser_screenshot',
    description: '截取浏览器页签当前画面保存为 PNG，返回文件路径与尺寸（页面内容，不是整个窗口）。',
    parameters: {
      type: 'object',
      properties: { path: { type: 'string', description: '可选，保存路径；默认存到用户数据目录' } },
    },
  },
  {
    name: 'browser_eval',
    description:
      '在页面上下文执行一段 JavaScript（用 return 返回结果）。仅在 snapshot / 点击 / 输入无法达成目标时使用；此操作会经过权限审批。',
    parameters: {
      type: 'object',
      properties: { script: { type: 'string', description: 'JS 代码，可用 return 返回值' } },
      required: ['script'],
    },
  },
  {
    name: 'browser_tabs',
    description:
      '列出所有已打开的浏览器窗口（多开）：窗口名、会话 id、标题、网址、指纹画像、是否是当前窗口。要同时访问多个网站时先看这里，再用 session 参数指定窗口。',
    parameters: { type: 'object', properties: {} },
  },
  {
    name: 'browser_close',
    description: '关闭一个浏览器窗口（会话），释放它的 Cookie 隔离环境。',
    parameters: {
      type: 'object',
      properties: {
        session: { type: 'string', description: '要关闭的窗口：窗口名、会话 id 或序号；省略则关当前窗口' },
      },
    },
  },
];

/**
 * 每个操作类工具都接受 `session`，指向要操作哪个浏览器窗口。
 * 用统一注入而不是逐个手写，避免以后加工具时漏掉。
 */
const SESSION_PARAM = {
  type: 'string',
  description: '目标浏览器窗口：窗口名（如「窗口 2」）、会话 id 或序号（1 起）；省略则用当前激活窗口',
};
for (const def of BROWSER_TOOL_DEFS) {
  if (def.name === 'browser_tabs' || def.name === 'browser_close') continue;
  def.parameters.properties.session = SESSION_PARAM;
  if (def.name === 'browser_open') {
    def.parameters.properties.newTab = {
      type: 'boolean',
      description: 'true 时新开一个独立窗口（独立 Cookie 与指纹）再打开该网址；默认在指定窗口内导航',
    };
    def.parameters.properties.label = { type: 'string', description: '新窗口的名字，默认「窗口 N」' };
    def.parameters.properties.preset = {
      type: 'string',
      description: '新窗口的指纹画像：chrome-win11 / chrome-win10 / edge-win11 / chrome-mac；默认按会话 id 稳定分配',
    };
  }
}

export const BROWSER_TOOL_NAMES = new Set(BROWSER_TOOL_DEFS.map((tool) => tool.name));

// ── 页面读取 ────────────────────────────────────────────────────────────────

const INTERACTIVE_SELECTOR =
  'a,button,input,textarea,select,[role="button"],[role="link"],[contenteditable="true"],[tabindex]:not([tabindex="-1"])';

/**
 * 注入 snapshot / point 两个脚本的公共逻辑。
 *
 * 为什么必须有：页面上大量元素看着在，其实被浮层压着——登录遮罩、Cookie 提示、
 * 固定头部、弹窗背景。getBoundingClientRect 只给几何盒，不知道「这个点到底谁能收到
 * 点击」，于是 Agent 按中心坐标点下去，事件落在遮罩上，页面毫无反应，用户看到的就是
 * 「点不动」。这里统一用 elementFromPoint 做命中检测：中心被盖住就试四个内缩点，
 * 全被盖住就把「谁盖的」明确告诉模型，让它先关浮层，而不是盲点。
 *
 * 另一个一致性要求：snapshot 的编号与 point 的编号必须由同一个 __agentList 产出。
 * 之前两边过滤条件不同（一边只取视口内，一边扫全文档，且 opacity 判定不一致），
 * 长页面一滚动，「第 12 项」在两边就是两个不同元素，点下去自然点错。
 */
const PAGE_HELPERS = `
  function __agentDescribe(node) {
    if (!node || !node.tagName) return '';
    var desc = node.tagName.toLowerCase();
    if (node.id) desc += '#' + node.id;
    else if (typeof node.className === 'string' && node.className.trim()) {
      desc += '.' + node.className.trim().split(/\\s+/).slice(0, 2).join('.');
    }
    var label = node.getAttribute ? (node.getAttribute('aria-label') || '') : '';
    var text = String(label || node.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 24);
    if (text) desc += '「' + text + '」';
    return desc;
  }
  function __agentHits(el, x, y) {
    var hit = document.elementFromPoint(x, y);
    if (!hit) return false;
    return hit === el || el.contains(hit);
  }
  function __agentPoint(el, r, vw, vh) {
    var ix = Math.min(14, Math.max(2, r.width / 4));
    var iy = Math.min(14, Math.max(2, r.height / 4));
    var cx = r.left + r.width / 2;
    var cy = r.top + r.height / 2;
    var cands = [
      [cx, cy],
      [r.left + ix, r.top + iy],
      [r.right - ix, r.top + iy],
      [r.left + ix, r.bottom - iy],
      [r.right - ix, r.bottom - iy]
    ];
    for (var i = 0; i < cands.length; i += 1) {
      var x = Math.round(Math.min(Math.max(cands[i][0], 1), vw - 1));
      var y = Math.round(Math.min(Math.max(cands[i][1], 1), vh - 1));
      if (__agentHits(el, x, y)) return { x: x, y: y, blockedBy: '' };
    }
    var bx = Math.round(Math.min(Math.max(cx, 1), vw - 1));
    var by = Math.round(Math.min(Math.max(cy, 1), vh - 1));
    return { x: bx, y: by, blockedBy: __agentDescribe(document.elementFromPoint(bx, by)) || '未知浮层' };
  }
  function __agentList(selector, limit) {
    var vw = innerWidth, vh = innerHeight, out = [];
    var nodes = document.querySelectorAll(selector);
    for (var i = 0; i < nodes.length; i += 1) {
      if (limit && out.length >= limit) break;
      var el = nodes[i];
      var r = el.getBoundingClientRect();
      if (r.width < 3 || r.height < 3) continue;
      if (r.bottom < -40 || r.top > vh + 40) continue;
      var cs = getComputedStyle(el);
      if (cs.visibility === 'hidden' || cs.display === 'none' || Number(cs.opacity) === 0) continue;
      out.push({ el: el, rect: r });
    }
    return out;
  }
  function __agentScrollTo(el) {
    var de = document.documentElement;
    var prev = de.style.scrollBehavior;
    de.style.scrollBehavior = 'auto';
    try { el.scrollIntoView({ block: 'center', inline: 'center' }); } catch (_) {}
    de.style.scrollBehavior = prev;
  }
`;

/** 在 guest 里跑：列出视口内可见、可交互的元素及其可点击坐标。 */
function snapshotScript(maxItems) {
  return `(function () {
  ${PAGE_HELPERS}
  var limit = ${Math.max(1, Math.min(200, Number(maxItems) || 80))};
  var selector = ${JSON.stringify(INTERACTIVE_SELECTOR)};
  var vw = innerWidth, vh = innerHeight;
  var list = __agentList(selector, limit);
  var items = [];
  for (var i = 0; i < list.length; i += 1) {
    var el = list[i].el, r = list[i].rect;
    var text = String(
      el.getAttribute('aria-label') || el.getAttribute('placeholder') ||
      el.innerText || el.value || el.getAttribute('title') || ''
    ).replace(/\\s+/g, ' ').trim().slice(0, 70);
    var label = el.getAttribute('type') || el.getAttribute('role') || '';
    var p = __agentPoint(el, r, vw, vh);
    items.push({
      i: i,
      tag: el.tagName.toLowerCase() + (label ? '[' + label + ']' : ''),
      text: text,
      x: p.x,
      y: p.y,
      w: Math.round(r.width),
      h: Math.round(r.height),
      blocked: p.blockedBy || '',
    });
  }
  return {
    title: document.title || '',
    url: location.href,
    viewport: { w: vw, h: vh },
    scroll: { x: Math.round(scrollX), y: Math.round(scrollY) },
    text: String(document.body && document.body.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 4000),
    items: items,
  };
})()`;
}

/** 在 guest 里跑：把 selector / text / index / 坐标解析成一个真实可点的视口内坐标。 */
function pointScript(input) {
  const spec = JSON.stringify({
    x: Number.isFinite(Number(input?.x)) ? Number(input.x) : null,
    y: Number.isFinite(Number(input?.y)) ? Number(input.y) : null,
    selector: input?.selector ? String(input.selector) : null,
    text: input?.text || input?.targetText ? String(input.text || input.targetText) : null,
    index: Number.isInteger(Number(input?.index)) ? Number(input.index) : null,
    selectorAll: INTERACTIVE_SELECTOR,
  });
  return `(function () {
  ${PAGE_HELPERS}
  var s = ${spec};
  var el = null;
  if (s.selector) {
    try { el = document.querySelector(s.selector); } catch (_) { return { error: '选择器无效：' + s.selector }; }
    if (!el) return { error: '没找到选择器：' + s.selector };
  } else if (s.text) {
    var needle = s.text.toLowerCase();
    var list = __agentList(s.selectorAll, 0);
    var best = null, bestLen = Infinity;
    for (var i = 0; i < list.length; i += 1) {
      var node = list[i].el;
      var t = String(node.innerText || node.value || node.getAttribute('aria-label') || node.getAttribute('placeholder') || '').trim();
      if (!t.toLowerCase().includes(needle)) continue;
      if (t.length < bestLen) { best = node; bestLen = t.length; }
    }
    if (!best) return { error: '视口内没找到含「' + s.text + '」的可交互元素；可先 browser_snapshot 看清单，或 browser_scroll 后再试' };
    el = best;
  } else if (s.index !== null) {
    var all = __agentList(s.selectorAll, 0);
    el = all[s.index] ? all[s.index].el : null;
    if (!el) return { error: '编号 ' + s.index + ' 已失效（页面滚动或改版了），请重新 browser_snapshot' };
  } else if (s.x === null || s.y === null) {
    return { error: '需要 x/y 坐标、selector、text 或 index 之一' };
  }
  if (el) {
    __agentScrollTo(el);
    var r = el.getBoundingClientRect();
    var p = __agentPoint(el, r, innerWidth, innerHeight);
    return {
      x: p.x,
      y: p.y,
      matched: el.tagName.toLowerCase() + (el.id ? '#' + el.id : ''),
      blockedBy: p.blockedBy || '',
    };
  }
  var px = Math.round(s.x), py = Math.round(s.y);
  return { x: px, y: py, matched: '坐标', hit: __agentDescribe(document.elementFromPoint(px, py)) };
})()`;
}

async function resolvePoint(guest, input) {
  const point = await guest.executeJavaScript(pointScript(input), true);
  if (!point || point.error) return { error: point?.error ?? '无法解析目标位置' };
  return {
    x: point.x,
    y: point.y,
    matched: point.matched,
    blockedBy: point.blockedBy || '',
    hit: point.hit || '',
  };
}

// ── 输入注入 ────────────────────────────────────────────────────────────────

const KEY_CODES = {
  enter: 'Return', return: 'Return', tab: 'Tab', esc: 'Escape', escape: 'Escape',
  backspace: 'Backspace', delete: 'Delete', space: 'Space', ' ': 'Space',
  up: 'Up', down: 'Down', left: 'Left', right: 'Right',
  arrowup: 'Up', arrowdown: 'Down', arrowleft: 'Left', arrowright: 'Right',
  home: 'Home', end: 'End', pageup: 'PageUp', pagedown: 'PageDown',
  '\n': 'Return', '\t': 'Tab',
};

function normalizeModifiers(list) {
  const map = { ctrl: 'control', control: 'control', shift: 'shift', alt: 'alt', meta: 'meta', cmd: 'meta', command: 'meta' };
  const out = [];
  for (const item of Array.isArray(list) ? list : []) {
    const key = map[String(item).toLowerCase()];
    if (key && !out.includes(key)) out.push(key);
  }
  return out;
}

function sendKey(guest, key, modifiers = []) {
  const raw = String(key ?? '');
  const keyCode = KEY_CODES[raw.toLowerCase()] ?? (raw.length === 1 ? raw : raw);
  const mods = normalizeModifiers(modifiers);
  const base = { keyCode, modifiers: mods };
  guest.sendInputEvent({ ...base, type: 'keyDown' });
  if (raw.length === 1 || raw === ' ') {
    guest.sendInputEvent({ ...base, type: 'char', text: raw === ' ' ? ' ' : raw });
  }
  guest.sendInputEvent({ ...base, type: 'keyUp' });
}

function sendText(guest, text) {
  // 逐字符 + 节奏 + 偶发修正，见 human.mjs
  return humanType(guest, text);
}

/**
 * 拟人点击：贝塞尔轨迹 + 悬停停顿 + 可变按压时长。
 * 轨迹每三步画一次虚拟光标，既看得见路径，又不会给页面塞几十次 executeJavaScript。
 */
async function moveAndClick(guest, x, y, { button = 'left', clickCount = 1, label = '点击' } = {}) {
  await humanClick(guest, { x, y }, {
    button,
    clickCount,
    onStep: (sx, sy) => (sx < 0 || sy < 0 ? Promise.resolve() : paintCursor(guest, sx, sy, 'move', label)),
  });
  await paintCursor(guest, x, y, 'click', label);
}

// ── 执行 ────────────────────────────────────────────────────────────────────

function normalizeUrl(input) {
  const trimmed = String(input ?? '').trim();
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  if (/^[\w.-]+\.[a-z]{2,}(\/|$)/i.test(trimmed)) return `https://${trimmed}`;
  return `https://www.bing.com/search?q=${encodeURIComponent(trimmed)}`;
}

function describe(name, input) {
  const tab = input.session ? ` @${input.session}` : '';
  switch (name) {
    case 'browser_open':
      return input.newTab ? `新开浏览器窗口并打开 ${normalizeUrl(input.url)}` : `打开网页 ${normalizeUrl(input.url)}${tab}`;
    case 'browser_tabs': return '列出浏览器窗口';
    case 'browser_close': return `关闭浏览器窗口${tab || '（当前）'}`;
    case 'browser_click': return `点击 ${input.selector || input.text || (input.index !== undefined ? `元素 #${input.index}` : `(${input.x}, ${input.y})`)}${tab}`;
    case 'browser_type': return `输入 ${String(input.text ?? '').slice(0, 40)}${tab}`;
    case 'browser_key': return `按键 ${input.key}${input.modifiers?.length ? ` + ${input.modifiers.join('+')}` : ''}${tab}`;
    case 'browser_scroll': return `滚动页面 dy=${input.dy ?? -360}${tab}`;
    case 'browser_drag': return `拖拽 (${input.fromX},${input.fromY}) → (${input.toX},${input.toY})${tab}`;
    case 'browser_eval': return `执行页面脚本 ${String(input.script ?? '').slice(0, 60)}${tab}`;
    case 'browser_screenshot': return `截取浏览器画面${tab}`;
    case 'browser_move': return `移动虚拟鼠标到 (${input.x}, ${input.y})${tab}`;
    default: return `读取页面 ${name}${tab}`;
  }
}

function formatSnapshot(snap, includeText) {
  const blockedCount = snap.items.filter((item) => item.blocked).length;
  const lines = [
    `标题：${snap.title || '(无)'}`,
    `网址：${snap.url}`,
    `视口：${snap.viewport.w}×${snap.viewport.h}　滚动：${snap.scroll.x},${snap.scroll.y}`,
  ];
  if (includeText && snap.text) lines.push(`正文摘要：${snap.text.slice(0, 1200)}`);
  lines.push(
    `可交互元素（编号 标签 文本 @ 可点击坐标，共 ${snap.items.length} 项${blockedCount ? `，其中 ${blockedCount} 项被浮层遮挡` : ''}）：`,
  );
  for (const item of snap.items) {
    lines.push(
      `[${item.i}] ${item.tag} ${item.text ? `「${item.text}」` : '(无文本)'} @ (${item.x},${item.y})` +
        (item.blocked ? ` ⚠被 ${item.blocked} 遮挡` : ''),
    );
  }
  if (!snap.items.length) lines.push('(视口内没有可交互元素，可先 browser_scroll 或 browser_open 打开目标页)');
  // 加载失败页 / 空白页上的「0 元素」不是页面本身没有内容，而是根本没用目标网页。
  // 不把这件事说清楚，模型会反复截图、反复找元素，白烧一轮又一轮。
  if (/^chrome-error:\/\//.test(snap.url)) {
    lines.push(
      `注意：当前是 Chromium 的加载失败页（${snap.url}），目标网站并没有打开——` +
        '检查网址是否能访问（离线/被墙/端口不通都会这样），换一个能打开的地址再操作。',
    );
  } else if (snap.url === 'about:blank' || snap.url === '') {
    lines.push('注意：当前是空白页，还没有导航到任何地址。用 browser_open 打开目标网页。');
  }
  if (blockedCount) {
    lines.push(
      `注意：带 ⚠ 的 ${blockedCount} 个元素现在被浮层盖住，按坐标点会打在那个浮层上、页面没有反应。` +
        '先关掉浮层（browser_key key=Escape，或点浮层里的关闭按钮），再重新 browser_snapshot。',
    );
  }
  return lines.join('\n');
}

/**
 * 执行一个浏览器工具。
 * @param {string} name
 * @param {object} input
 * @param {{approve?: Function, permissionMode?: string, signal?: AbortSignal}} ctx
 */
export async function runBrowserTool(name, input = {}, ctx = {}) {
  if (!BROWSER_TOOL_NAMES.has(name)) return fail(`未知浏览器工具：${name}`);
  if (ctx.signal?.aborted) return fail('任务已中止');

  const denied = await checkPermission(name, ctx, {
    command: describe(name, input),
    summary: describe(name, input),
    tool: name,
  });
  if (denied) return denied;

  // 窗口清单：不需要 guest，纯注册表查询
  if (name === 'browser_tabs') {
    const all = listSessions();
    if (!all.length) {
      return ok('还没有打开任何浏览器窗口。用 browser_open 并传 newTab=true 可以开一个（每个窗口有独立 Cookie 与指纹）。');
    }
    const activeId = all.find((item) => item.id === (resolveSession().session?.id ?? ''))?.id ?? '';
    const lines = [`共 ${all.length} 个浏览器窗口（每个窗口独立 Cookie / localStorage / 指纹）：`];
    all.forEach((item, index) => {
      lines.push(
        `[${index + 1}] ${item.label}${item.id === activeId ? ' ← 当前' : ''}\n` +
          `    会话 id：${item.id}\n` +
          `    标题：${item.title || '(未加载)'}\n` +
          `    网址：${item.url || 'about:blank'}\n` +
          `    指纹：${item.fingerprint.name} · ${item.fingerprint.screen.width}×${item.fingerprint.screen.height}` +
          ` · ${item.fingerprint.hardwareConcurrency} 核 · ${item.fingerprint.timezone}`,
      );
    });
    lines.push('操作时用 session 参数指定窗口（窗口名 / 会话 id / 序号都可以）。');
    return ok(lines.join('\n'));
  }

  if (name === 'browser_close') {
    const resolved = resolveSession(input.session);
    if (!resolved.ok) return fail(resolved.error);
    const label = resolved.session.label;
    notify('browser/close', { sessionId: resolved.session.id });
    const result = closeSession(resolved.session.id);
    if (!result.ok) return fail(result.error);
    return ok(`已关闭「${label}」，剩余 ${result.view.sessions.length} 个窗口`);
  }

  if (name === 'browser_open') {
    const url = normalizeUrl(input.url);
    if (!/^https?:\/\//i.test(url)) return fail('只允许 http/https 网页');

    let session = null;
    if (!input.newTab) {
      const resolved = resolveSession(input.session);
      session = resolved.ok ? resolved.session : null;
    }
    if (!session) {
      // 没指定窗口 / 要求新开 / 一个窗口都没有：新建一个独立会话
      const created = createSession({ url, label: input.label, presetId: input.preset });
      if (!created.ok) return fail(created.error);
      session = getSession(created.session.id);
    } else {
      activateSession(session.id);
      updateSession(session.id, { url });
      // 由渲染层驱动地址栏与 <webview src>，保证 React state、地址栏、guest 三者一致
      notify('browser/navigate', { sessionId: session.id, url });
    }

    const guest = await ensureGuest(session.id, 12000);
    if (!guest) return fail(`「${session.label}」的页面还没挂载，请先在界面上打开浏览器页签`);
    const target = url.split('#')[0];
    const beforeUrl = guest.getURL();
    const deadline = Date.now() + 15000;
    let navigated = false;
    while (Date.now() < deadline) {
      const current = guest.getURL();
      // 停在加载失败页就别再等了：这已经是一个确定的失败结果，不是「还没加载完」
      if (/^chrome-error:\/\//.test(current)) break;
      if (
        current &&
        current !== 'about:blank' &&
        (current.startsWith(target.slice(0, 48)) || (beforeUrl && current !== beforeUrl))
      ) {
        navigated = true;
        break;
      }
      await sleep(150);
    }
    const finalUrl = guest.getURL() || url;
    updateSession(session.id, { url: finalUrl, title: guest.getTitle() });
    // 以前不管成没成功都返回「已打开」，模型会以为页面已经就位，接着截图/找元素全落空。
    if (/^chrome-error:\/\//.test(finalUrl)) {
      return fail(
        `导航到 ${url} 失败：页面停在浏览器加载失败页（${finalUrl}）。` +
          '常见原因：离线、被墙、DNS/证书错误或端口不通；换一个能访问的地址再试。',
      );
    }
    if (!navigated) {
      return fail(
        `导航未完成：目标是 ${url}，但页面仍停在 ${finalUrl || 'about:blank'}（15 秒内没跳过去，可能加载超时或被拦截）。`,
      );
    }
    return ok(`已在「${session.label}」打开 ${finalUrl}`);
  }

  const target = await withSession(input.session);
  if (target.error) return fail(target.error);
  const { session, guest } = target;
  const tabTag = `「${session.label}」`;

  try {
    switch (name) {
      case 'browser_snapshot': {
        let snap;
        try {
          snap = await guest.executeJavaScript(snapshotScript(input.maxItems), true);
        } catch (error) {
          const state = await readPageState(guest);
          return fail(
            `${tabTag}读取页面失败：${String(error?.message ?? error)}\n` +
              `页面现状：${state.url || '未知'}（可能是正在加载、已被关闭，或停留在加载失败页）`,
          );
        }
        return ok(`${tabTag}\n${formatSnapshot(snap, input.includeText !== false)}`);
      }

      case 'browser_move': {
        const x = Math.round(Number(input.x));
        const y = Math.round(Number(input.y));
        if (!Number.isFinite(x) || !Number.isFinite(y)) return fail('x/y 必须是数字');
        await humanMove(guest, { x, y }, {
          onStep: (sx, sy) => paintCursor(guest, sx, sy, 'move', '移动'),
        });
        setCursor(guest, x, y);
        await paintCursor(guest, x, y, 'move', '移动');
        return ok(`虚拟鼠标已移动到 (${x}, ${y})`);
      }

      case 'browser_click': {
        const point = await resolvePoint(guest, input);
        if (point.error) return fail(point.error);
        const explicit = Number.isFinite(Number(input.x)) && Number.isFinite(Number(input.y));
        // 按 selector / text / index 定位时，命中检测说「上面盖着一层」就不要硬点：
        // 点下去事件落在遮罩上，看起来就是「点了没反应」，还不如直接告诉模型先关浮层。
        if (point.blockedBy && !explicit) {
          return fail(
            `「${point.matched}」被浮层覆盖（该位置最上层是 ${point.blockedBy}），直接点会点空。` +
              '先关掉这个浮层（browser_key key=Escape，或点浮层里的关闭按钮），再重新 browser_snapshot；' +
              '浮层关不掉时可用 browser_eval 直接对该元素调用 click()。',
          );
        }
        const button = ['left', 'right', 'middle'].includes(input.button) ? input.button : 'left';
        const clickCount = input.clickCount === 2 ? 2 : 1;
        await moveAndClick(guest, point.x, point.y, {
          button,
          clickCount,
          label: `${clickCount === 2 ? '双击' : '点击'} ${point.matched}`,
        });
        const hitNote = point.hit ? `；该坐标最上层是 ${point.hit}` : '';
        const warn = point.blockedBy ? `；注意：该位置被 ${point.blockedBy} 覆盖，点击可能不生效` : '';
        return ok(
          `${tabTag}已${clickCount === 2 ? '双击' : '点击'} ${point.matched} @ (${point.x}, ${point.y})${hitNote}${warn}；当前网址 ${guest.getURL()}`,
        );
      }

      case 'browser_type': {
        if (input.selector || input.targetText) {
          const point = await resolvePoint(guest, { selector: input.selector, text: input.targetText });
          if (point.error) return fail(point.error);
          if (point.blockedBy) {
            return fail(
              `输入框「${point.matched}」被浮层覆盖（最上层是 ${point.blockedBy}），焦点拿不到。` +
                '先关掉浮层再输入。',
            );
          }
          await moveAndClick(guest, point.x, point.y, { label: `聚焦 ${point.matched}` });
        }
        if (input.clear) {
          sendKey(guest, 'a', ['ctrl']);
          sendKey(guest, 'Backspace');
          await sleep(60);
        }
        const text = String(input.text ?? '');
        if (!text) return fail('输入内容为空');
        await sendText(guest, text);
        await paintCursor(guest, -1, -1, 'type', `输入 ${text.slice(0, 20)}`);
        return ok(`${tabTag}已输入 ${Array.from(text).length} 个字符`);
      }

      case 'browser_key': {
        const key = String(input.key ?? '');
        if (!key) return fail('key 不能为空');
        sendKey(guest, key, input.modifiers);
        await sleep(80);
        return ok(`${tabTag}已按键 ${key}`);
      }

      case 'browser_scroll': {
        const vp = await guest.executeJavaScript('({w:innerWidth,h:innerHeight})', true);
        const x = Number.isFinite(Number(input.x)) ? Math.round(Number(input.x)) : Math.round(vp.w / 2);
        const y = Number.isFinite(Number(input.y)) ? Math.round(Number(input.y)) : Math.round(vp.h / 2);
        const dy = Number.isFinite(Number(input.dy)) ? Number(input.dy) : -360;
        const dx = Number.isFinite(Number(input.dx)) ? Number(input.dx) : 0;
        setCursor(guest, x, y);
        await humanScroll(guest, { x, y, dy, dx });
        await paintCursor(guest, -1, -1, 'scroll', `滚动 ${dy > 0 ? '下' : '上'} @ (${x},${y})`);
        await sleep(220); // 等页面把滚动渲染出来，下一次 snapshot 才拿到新内容
        return ok(`${tabTag}已滚动 dy=${dy}, dx=${dx}；滚动后元素编号会变，请重新 browser_snapshot`);
      }

      case 'browser_drag': {
        const fromX = Math.round(Number(input.fromX));
        const fromY = Math.round(Number(input.fromY));
        const toX = Math.round(Number(input.toX));
        const toY = Math.round(Number(input.toY));
        if (![fromX, fromY, toX, toY].every(Number.isFinite)) return fail('拖拽坐标必须是数字');
        await humanDrag(guest, { x: fromX, y: fromY }, { x: toX, y: toY }, {
          onStep: (x, y) => paintCursor(guest, x, y, 'drag', '拖拽中'),
        });
        return ok(`${tabTag}已拖拽 (${fromX},${fromY}) → (${toX},${toY})`);
      }

      case 'browser_screenshot': {
        const shot = await captureGuest(guest);
        if (shot.error) {
          return fail(
            `${tabTag}截图失败：${shot.error}\n` +
              `页面现状：${shot.state.url || '未知'} · 视口 ${shot.state.w}×${shot.state.h}` +
              `${shot.state.errorPage ? '（这是浏览器的加载失败页，画面里只有错误提示）' : ''}\n` +
              '建议：先确认页面地址可访问（browser_open 到能打开的网址），等加载完成再截图；' +
              '如果是白屏，可以先用 browser_snapshot 看元素清单。',
          );
        }
        let target = input.path ? String(input.path) : '';
        if (!target) {
          const dir = join(app.getPath('userData'), 'agent-browser-shots');
          mkdirSync(dir, { recursive: true });
          target = join(dir, `shot-${Date.now()}.png`);
        }
        try {
          writeFileSync(target, shot.png);
        } catch (error) {
          return fail(`${tabTag}截图已生成但写盘失败：${String(error?.message ?? error)}`);
        }
        const warning = shot.state.errorPage
          ? `；注意：当前是加载失败页（${shot.state.url}），画面里只有浏览器错误提示，不是目标网页`
          : '';
        return ok(
          `${tabTag}截图已保存：${target}（${shot.state.w}×${shot.state.h}，${Math.round(shot.png.length / 1024)}KB，来源 ${shot.via}）${warning}`,
        );
      }

      case 'browser_eval': {
        const script = String(input.script ?? '').trim();
        if (!script) return fail('script 不能为空');
        const value = await guest.executeJavaScript(`(async () => { ${script} })()`, true);
        const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2) ?? String(value);
        return ok(String(text).slice(0, 8000));
      }

      default:
        return fail(`未实现的浏览器工具：${name}`);
    }
  } catch (error) {
    return fail(`浏览器操作失败：${error?.message ?? String(error)}`);
  }
}
