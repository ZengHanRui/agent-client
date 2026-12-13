/**
 * 像人一样操作：轨迹、节奏、停顿。
 *
 * 为什么需要：`sendInputEvent({type:'mouseMove', x, y})` 一步跳到目标点、
 * `mouseDown` 与 `mouseUp` 之间隔固定 45ms、输入时每个字符零间隔 ——
 * 这三件事在行为层面就是「机器」。站点侧的点击流分析、验证码风控、表单反爬
 * 看的正是这些：轨迹是否是直线、是否一次到位、按键间隔方差是否接近 0。
 *
 * 这里只做三件事，不改任何功能语义：
 *  1. 鼠标走二次贝塞尔曲线（带过冲与微抖动），分 8~22 步，每步 7~19ms；
 *  2. 按下前有 hover 停顿，按下与抬起之间有 45~135ms 的按压时长；
 *  3. 输入按字符节奏，词边界停顿更长，偶发「打错再退格」。
 */

const rand = (min, max) => min + Math.random() * (max - min);
const randInt = (min, max) => Math.round(rand(min, max));
const pick = (list) => list[Math.floor(Math.random() * list.length)];

export const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

/** 每个 guest 记住上一次落点，下一次移动从那里出发（不要总从 (0,0) 瞬移）。 */
const cursors = new Map();

export function getCursor(guest) {
  const key = guest.id;
  if (!cursors.has(key)) cursors.set(key, { x: randInt(120, 420), y: randInt(90, 320) });
  return cursors.get(key);
}

export function setCursor(guest, x, y) {
  cursors.set(guest.id, { x, y });
}

const easeInOut = (t) => (t < 0.5 ? 2 * t * t : 1 - (-2 * t + 2) ** 2 / 2);

/**
 * 二次贝塞尔 + 轻微过冲。控制点垂直于起终点连线偏移，
 * 偏移量随距离缩放，近距离时偏移小（人点近处不会甩大弧）。
 */
function bezierPoints(from, to, steps) {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const distance = Math.hypot(dx, dy) || 1;
  const bulge = Math.min(48, Math.max(6, distance * 0.12)) * (Math.random() < 0.5 ? -1 : 1);
  const cx = (from.x + to.x) / 2 - (dy / distance) * bulge;
  const cy = (from.y + to.y) / 2 + (dx / distance) * bulge;
  const points = [];
  for (let i = 1; i <= steps; i += 1) {
    const t = easeInOut(i / steps);
    const x = (1 - t) ** 2 * from.x + 2 * (1 - t) * t * cx + t ** 2 * to.x;
    const y = (1 - t) ** 2 * from.y + 2 * (1 - t) * t * cy + t ** 2 * to.y;
    points.push({ x: Math.round(x), y: Math.round(y) });
  }
  // 过冲：最后一小段先越过目标再回正，这是人手最常见的修正动作
  if (distance > 90 && Math.random() < 0.55) {
    const overshoot = Math.min(18, distance * 0.04);
    const ox = Math.round(to.x + (dx / distance) * overshoot);
    const oy = Math.round(to.y + (dy / distance) * overshoot);
    points.push({ x: ox, y: oy });
    points.push({ x: to.x, y: to.y });
  }
  return points;
}

/**
 * 把鼠标「走」到目标点。
 * @param {(x:number,y:number)=>Promise<void>} [onStep] 每步回调（用来画虚拟光标）
 */
export async function humanMove(guest, to, { onStep, steps } = {}) {
  const from = getCursor(guest);
  const distance = Math.hypot(to.x - from.x, to.y - from.y);
  if (distance < 2) {
    setCursor(guest, to.x, to.y);
    return;
  }
  const count = steps ?? Math.max(8, Math.min(22, Math.round(distance / 26)));
  const points = bezierPoints(from, to, count);
  for (let i = 0; i < points.length; i += 1) {
    const point = points[i];
    const isLast = i === points.length - 1;
    // 微抖动：真实鼠标坐标不是整格跳的。最后一点不抖，落点必须精确。
    const jitterX = !isLast && Math.random() < 0.35 ? randInt(-1, 1) : 0;
    const jitterY = !isLast && Math.random() < 0.35 ? randInt(-1, 1) : 0;
    const x = point.x + jitterX;
    const y = point.y + jitterY;
    guest.sendInputEvent({ type: 'mouseMove', x, y });
    if (onStep && (i % 3 === 0 || isLast)) await onStep(x, y);
    await sleep(rand(7, 19));
  }
  setCursor(guest, to.x, to.y);
}

/**
 * 点击：移过去 → 悬停 → 按下 → 保持 → 抬起。
 * `clickCount === 2` 时两次点击间隔压在 60~110ms，符合双击阈值。
 */
export async function humanClick(guest, point, { button = 'left', clickCount = 1, onStep } = {}) {
  await humanMove(guest, point, { onStep });
  await sleep(rand(110, 320));
  if (onStep) await onStep(point.x, point.y);

  const press = async () => {
    guest.sendInputEvent({ type: 'mouseDown', x: point.x, y: point.y, button, clickCount: 1 });
    await sleep(rand(45, 135));
    guest.sendInputEvent({ type: 'mouseUp', x: point.x, y: point.y, button, clickCount: 1 });
  };

  await press();
  if (clickCount === 2) {
    await sleep(rand(60, 110));
    guest.sendInputEvent({ type: 'mouseDown', x: point.x, y: point.y, button, clickCount: 2 });
    await sleep(rand(35, 90));
    guest.sendInputEvent({ type: 'mouseUp', x: point.x, y: point.y, button, clickCount: 2 });
  }
  await sleep(rand(80, 200));
}

/**
 * 逐字符输入。
 *  - 拉丁字符走 keyDown/char/keyUp，间隔 45~150ms；
 *  - 空格、标点后停 120~380ms（词边界）；
 *  - 中文没有键盘码，只发 char 事件，节奏略慢；
 *  - 约 4% 的概率「打错一个字母再退格」，这是人手输入的典型特征。
 */
export async function humanType(guest, text, { onStep, typoRate = 0.04 } = {}) {
  const chars = Array.from(String(text));
  for (let i = 0; i < chars.length; i += 1) {
    const ch = chars[i];
    const ascii = /^[\x20-\x7e]$/.test(ch);

    if (ascii && typoRate > 0 && Math.random() < typoRate && i < chars.length - 1) {
      const wrong = String.fromCharCode(97 + randInt(0, 25));
      guest.sendInputEvent({ type: 'keyDown', keyCode: wrong });
      guest.sendInputEvent({ type: 'char', keyCode: wrong, text: wrong });
      guest.sendInputEvent({ type: 'keyUp', keyCode: wrong });
      await sleep(rand(90, 220));
      guest.sendInputEvent({ type: 'keyDown', keyCode: 'Backspace' });
      guest.sendInputEvent({ type: 'keyUp', keyCode: 'Backspace' });
      await sleep(rand(70, 180));
    }

    const keyCode = ch === ' ' ? 'Space' : ch === '\n' ? 'Return' : ch === '\t' ? 'Tab' : ascii ? ch : 'Unidentified';
    if (ascii) guest.sendInputEvent({ type: 'keyDown', keyCode });
    guest.sendInputEvent({ type: 'char', keyCode, text: ch });
    if (ascii) guest.sendInputEvent({ type: 'keyUp', keyCode });

    if (onStep && i % 4 === 0) await onStep(-1, -1);
    const boundary = ch === ' ' || ch === ',' || ch === '.' || ch === '，' || ch === '。' || ch === '\n';
    await sleep(boundary ? rand(120, 380) : ascii ? rand(45, 150) : rand(70, 190));
  }
}

/**
 * 滚动：拆成 3~7 次滚轮事件，每次增量递减（人滚轮是「一档一档」的，且有惯性收尾）。
 */
export async function humanScroll(guest, { x, y, dy, dx = 0 }) {
  const total = Number(dy) || 0;
  const direction = total >= 0 ? 1 : -1;
  const magnitude = Math.abs(total);
  const notches = Math.max(3, Math.min(7, Math.round(magnitude / 120) + 2));
  let remaining = magnitude;
  let remainingX = Number(dx) || 0;
  for (let i = 0; i < notches; i += 1) {
    const left = notches - i;
    // 最后一档必须把余量一次性补齐：每档都要 round，随机抖动又让各档偏小，
    // 若靠 `remaining <= 0` 提前收尾就会少滚几十像素（页面停在半路，看起来像卡住）。
    const isLast = left === 1;
    const base = Math.max(1, Math.round(remaining / left));
    const delta = isLast ? remaining : Math.max(1, Math.round(base * rand(0.75, 1.25)));
    const applied = Math.min(remaining, delta);
    const stepX = isLast ? remainingX : Math.round(remainingX / left);
    remaining -= applied;
    remainingX -= stepX;
    guest.sendInputEvent({
      type: 'mouseWheel',
      x,
      y,
      deltaX: stepX,
      deltaY: applied * direction,
    });
    await sleep(rand(28, 85));
    if (remaining <= 0 && remainingX === 0) break;
  }
}

/** 两个动作之间的人为停顿。 */
export async function humanPause(min = 280, max = 1100) {
  await sleep(rand(min, max));
}

/** 悬停：把鼠标停在某点，让页面上的 hover 态真的触发。 */
export async function humanHover(guest, point, { onStep } = {}) {
  await humanMove(guest, point, { onStep });
  await sleep(rand(140, 420));
}

/** 拖拽：按下 → 分段移动（先慢后快再慢） → 抬起。 */
export async function humanDrag(guest, from, to, { onStep } = {}) {
  await humanMove(guest, from, { onStep });
  await sleep(rand(90, 200));
  guest.sendInputEvent({ type: 'mouseDown', x: from.x, y: from.y, button: 'left', clickCount: 1 });
  const distance = Math.hypot(to.x - from.x, to.y - from.y);
  const steps = Math.max(6, Math.min(34, Math.round(distance / 18)));
  for (let i = 1; i <= steps; i += 1) {
    const t = easeInOut(i / steps);
    const x = Math.round(from.x + (to.x - from.x) * t);
    const y = Math.round(from.y + (to.y - from.y) * t);
    guest.sendInputEvent({ type: 'mouseMove', x, y, button: 'left', buttons: 1 });
    if (onStep && (i % 3 === 0 || i === steps)) await onStep(x, y);
    await sleep(rand(10, 26));
  }
  await sleep(rand(80, 180));
  guest.sendInputEvent({ type: 'mouseUp', x: to.x, y: to.y, button: 'left', clickCount: 1 });
  setCursor(guest, to.x, to.y);
}

export { rand, randInt, pick };
