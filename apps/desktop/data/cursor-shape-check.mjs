/**
 * 虚拟鼠标形状回归检查。
 *
 * 背景：Agent 在「浏览器」页签里的虚拟光标，最早用 CSS 边框三角画
 * （`border-left + border-bottom + rotate(-30deg)`）。那套写法只能得到一个
 * 直角在左上角的白三角，转 30° 后是个斜楔形，看着根本不像鼠标指针。
 * 现在改成 SVG path 轮廓。本脚本从 browser.mjs 里抽出真实的 cursorScript，
 * 在真实页面里执行，断言产出的是 SVG 指针而不是旧的三角 div。
 *
 *   node data/cursor-shape-check.mjs
 *   → CURSOR_SHAPE_OK  （失败时打印具体断言）
 *
 * 顺带产出一张 PNG（%TEMP%/agent-cursor-shape.png），用于人工确认观感。
 */
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';

const require = createRequire(import.meta.url);
const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const SOURCE = join(ROOT, 'electron', 'agent', 'browser.mjs');

const failures = [];
const check = (ok, label, detail) => {
  if (ok) {
    console.log(`  ✓ ${label}`);
  } else {
    console.log(`  ✗ ${label}${detail === undefined ? '' : ` → ${JSON.stringify(detail)}`}`);
    failures.push(label);
  }
};

// ── 1. 从源码里抽出 cursorScript（花括号配平，不用正则截断） ─────────────────
const code = readFileSync(SOURCE, 'utf8');
const SIGNATURE = 'function cursorScript(data) {';
const start = code.indexOf(SIGNATURE);
if (start < 0) {
  console.error(`✗ 在 ${SOURCE} 里找不到 cursorScript`);
  process.exit(1);
}
let depth = 0;
let end = -1;
for (let i = start + SIGNATURE.length - 1; i < code.length; i += 1) {
  if (code[i] === '{') depth += 1;
  else if (code[i] === '}') {
    depth -= 1;
    if (depth === 0) {
      end = i + 1;
      break;
    }
  }
}
if (end < 0) {
  console.error('✗ cursorScript 花括号不配平');
  process.exit(1);
}
const fnSource = code.slice(start, end);

// 源码级断言：不能回退到 CSS 边框三角
check(!/border-left:\s*10px solid/.test(fnSource), '不再使用 CSS 边框三角画指针');
check(/createElementNS\(/.test(fnSource), '指针用 SVG 命名空间创建');

// ── 2. 在真实页面里执行，并把断言结果通过 document.title 回传 ────────────────
const work = mkdtempSync(join(tmpdir(), 'cursor-check-'));
const pagePath = join(work, 'page.html');
const shotPath = join(work, 'shot.png');

writeFileSync(
  pagePath,
  `<!doctype html>
<html><head><meta charset="utf-8"><style>
  body { margin:0; background:#fff; font-family: system-ui, sans-serif; color:#111; }
  .page { padding: 26px 30px; }
  h1 { font-size: 15px; margin: 0 0 10px; }
  p { font-size: 12px; color:#555; margin: 0 0 6px; max-width: 320px; }
  a { color:#0a58ca; font-size: 12px; }
</style></head>
<body>
<div class="page">
  <h1>白底真实页面</h1>
  <p>虚拟光标由 browser.mjs 的 cursorScript 直接注入。</p>
  <a href="#">一个普通链接</a>
</div>
<script>
${fnSource}
eval(cursorScript({ x: 70, y: 58, action: 'click', label: 'click' }));
window.__probe = (function () {
  var root = document.getElementById('__agent_virtual_cursor__');
  if (!root) return { ok: false, reason: 'no root' };
  var svg = root.querySelector('svg');
  var path = root.querySelector('svg path');
  return {
    ok: true,
    hasSvg: !!svg,
    hasPath: !!path,
    d: path ? path.getAttribute('d') : null,
    strokeWidth: path ? path.getAttribute('stroke-width') : null,
    fill: path ? path.getAttribute('fill') : null,
    size: svg ? svg.getAttribute('width') + 'x' + svg.getAttribute('height') : null,
    tagNames: Array.prototype.map.call(root.children, function (n) { return n.tagName.toLowerCase(); }),
    legacyTriangle: !!root.querySelector('div[style*="border-left"]'),
    rootPointerEvents: getComputedStyle(root).pointerEvents,
    rootZIndex: getComputedStyle(root).zIndex,
    labelText: root.lastElementChild ? root.lastElementChild.textContent : null
  };
})();
document.title = JSON.stringify(window.__probe);
</script>
</body></html>`,
  'utf8',
);

const electronPath = require('electron');
// ELECTRON_RUN_AS_NODE 必须整个删掉，不能置空字符串：Chromium 只看「变量是否存在」，
// 置空会让 electron.exe 退化成纯 node，于是 require('electron') 直接失败。
const childEnv = { ...process.env };
delete childEnv.ELECTRON_RUN_AS_NODE;
const run = spawnSync(electronPath, [join(HERE, 'shot-page.cjs'), pagePath, shotPath, '520', '240'], {
  encoding: 'utf8',
  env: childEnv,
});

const stdout = `${run.stdout ?? ''}`;
const titleLine = stdout.split(/\r?\n/).find((line) => line.startsWith('PROBE_TITLE '));
if (!titleLine) {
  console.error('✗ 页面没有回传断言结果（Electron 渲染失败）');
  console.error(stdout.split(/\r?\n/).slice(-8).join('\n'));
  console.error(`${run.stderr ?? ''}`.split(/\r?\n/).slice(-8).join('\n'));
  process.exit(1);
}

let probe;
try {
  probe = JSON.parse(titleLine.slice('PROBE_TITLE '.length));
} catch {
  console.error(`✗ 断言结果不是合法 JSON：${titleLine}`);
  process.exit(1);
}

console.log('== 虚拟光标形状 ==');
check(probe.ok === true, '光标根节点已注入', probe);
check(probe.hasSvg === true, '指针是 <svg>', probe.tagNames);
check(probe.hasPath === true, '指针有 <path> 轮廓', probe);
check(probe.legacyTriangle === false, '没有残留 CSS 三角 div', probe.tagNames);
check(typeof probe.d === 'string' && probe.d.split('L').length >= 7, '轮廓是带尾巴的多段路径', probe.d);
check(probe.fill === '#fff', '填充为白色（黑白主题一致）', probe.fill);
check(Number(probe.strokeWidth) >= 1.2, '描边够粗，白底也看得见', probe.strokeWidth);
check(probe.rootPointerEvents === 'none', '光标不吃鼠标事件', probe.rootPointerEvents);
check(probe.rootZIndex === '2147483647', '光标在最上层', probe.rootZIndex);
check(typeof probe.labelText === 'string' && probe.labelText.includes('click'), '动作标签可见', probe.labelText);

if (failures.length > 0) {
  console.error(`\n✗ 失败 ${failures.length} 项：${failures.join(' / ')}`);
  process.exit(1);
}
console.log(`\nCURSOR_SHAPE_OK  (截图：${shotPath})`);
