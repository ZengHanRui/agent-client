/**
 * unified diff 生成器 + 逐 hunk 重建（无第三方依赖）。
 *
 * 为什么要自己写且保留编辑脚本：
 *  - 「给用户看改了什么」只需要 diff 文本，但「逐 hunk 接受/拒绝」需要知道每个
 *    改动属于哪个 hunk、以及 hunk 之外的原文，才能精确重建任意接受组合的文件内容。
 *    解析 diff 字符串再反推行号会因偏移而错，所以生成 diff 时就把 LCS 编辑脚本留下。
 *  - 重建从 before 出发：接受的 hunk 保留 insert、丢掉 delete 的行；拒绝的 hunk
 *    反过来保留 delete 的行、丢掉 insert。天然不受行号偏移影响。
 *
 * 算法：经典 LCS 动态规划。超过 MAX_LINES 的超大文件退化为「整块替换」单 hunk
 * （明确标注），不静默丢内容。
 */

const MAX_LINES = 1500;
const CONTEXT = 3;
const MAX_DIFF_CHARS = 20000;

function splitLines(text) {
  if (!text) return [];
  const normalized = text.replace(/\r\n/g, '\n');
  // 末尾换行会 split 出一个空串；那是「文件以换行结束」的标记，不是一行内容
  const lines = normalized.split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  return lines;
}

const endsWithNewline = (text) => /\r?\n$/.test(text ?? '');

/** 空数组是 LCS 的边界情形，单独处理以省掉整张 dp 表。 */
function edgeOps(before, after) {
  if (before.length === 0 && after.length > 0) return after.map((line) => ({ type: 'insert', line }));
  if (after.length === 0 && before.length > 0) return before.map((line) => ({ type: 'delete', line }));
  return null;
}

/** LCS 表 → 编辑脚本（keep/delete/insert）。 */
function lcsTableOps(before, after) {
  const n = before.length;
  const m = after.length;
  // dp[i][j] = LCS(before[i:], after[j:]) 长度
  const dp = new Uint16Array((n + 1) * (m + 1));
  const at = (i, j) => i * (m + 1) + j;
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      dp[at(i, j)] =
        before[i] === after[j]
          ? dp[at(i + 1, j + 1)] + 1
          : Math.max(dp[at(i + 1, j)], dp[at(i, j + 1)]);
    }
  }

  const ops = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (before[i] === after[j]) {
      ops.push({ type: 'keep', line: before[i] });
      i += 1;
      j += 1;
    } else if (dp[at(i + 1, j)] >= dp[at(i, j + 1)]) {
      ops.push({ type: 'delete', line: before[i] });
      i += 1;
    } else {
      ops.push({ type: 'insert', line: after[j] });
      j += 1;
    }
  }
  while (i < n) ops.push({ type: 'delete', line: before[i++] });
  while (j < m) ops.push({ type: 'insert', line: after[j++] });
  return ops;
}

/** 给每个 op 标上 before/after 行号。 */
function annotate(ops) {
  let bLine = 1;
  let aLine = 1;
  return ops.map((op) => {
    const entry = { ...op, beforeLine: bLine, afterLine: aLine };
    if (op.type === 'keep') {
      bLine += 1;
      aLine += 1;
    } else if (op.type === 'delete') {
      bLine += 1;
    } else {
      aLine += 1;
    }
    return entry;
  });
}

/** 有改动的区域 + 前后 CONTEXT 行，切成互不重叠的 hunk 区间。 */
function buildRanges(annotated) {
  const keep = new Set();
  annotated.forEach((entry, index) => {
    if (entry.type === 'keep') return;
    for (let k = Math.max(0, index - CONTEXT); k <= Math.min(annotated.length - 1, index + CONTEXT); k += 1) {
      keep.add(k);
    }
  });
  const ranges = [];
  let cursor = 0;
  while (cursor < annotated.length) {
    if (!keep.has(cursor)) {
      cursor += 1;
      continue;
    }
    let end = cursor;
    while (end + 1 < annotated.length && keep.has(end + 1)) end += 1;
    ranges.push({ start: cursor, end });
    cursor = end + 1;
  }
  return ranges;
}

function hunkFromRange(annotated, range, index) {
  const slice = annotated.slice(range.start, range.end + 1);
  const beforeCount = slice.filter((op) => op.type !== 'insert').length;
  const afterCount = slice.filter((op) => op.type !== 'delete').length;
  // 纯新增/纯删除的 hunk 起始行应为 0（-0,0），否则编辑器会以为从第 1 行开始
  const beforeStart = beforeCount === 0 ? 0 : slice[0].beforeLine;
  const afterStart = afterCount === 0 ? 0 : slice[0].afterLine;
  return {
    id: `h${index}`,
    header: `@@ -${beforeStart},${beforeCount} +${afterStart},${afterCount} @@`,
    lines: slice.map((op) => ({
      type: op.type === 'keep' ? 'context' : op.type === 'insert' ? 'add' : 'del',
      text: op.line,
    })),
  };
}

function renderDiff(path, hunks, truncated) {
  const lines = [`--- a/${path}`, `+++ b/${path}`];
  let emitted = 0;
  for (const [index, hunk] of hunks.entries()) {
    lines.push(truncated && index === 0 ? '@@ 文件较大，按整块替换展示 @@' : hunk.header);
    for (const line of hunk.lines) {
      const prefix = line.type === 'add' ? '+' : line.type === 'del' ? '-' : ' ';
      lines.push(`${prefix}${line.text}`);
    }
    emitted += hunk.lines.length;
    if (emitted > 1200) {
      lines.push('…（diff 过长，已截断）');
      break;
    }
  }
  return lines.join('\n').slice(0, MAX_DIFF_CHARS);
}

/**
 * 计算一次完整变更：diff 文本 + 可操作的 hunk + 带 hunk 归属的编辑脚本。
 * @returns {{
 *   diff: string, additions: number, deletions: number, truncated: boolean,
 *   hunks: Array<{id:string,header:string,lines:Array<{type:string,text:string}>}>,
 *   ops: Array<{type:string,line:string,beforeLine:number,afterLine:number,hunk:number}>,
 *   beforeNewline: boolean, afterNewline: boolean
 * }}
 */
export function computeChange(beforeText, afterText, path = '') {
  const before = splitLines(beforeText);
  const after = splitLines(afterText);
  const beforeNewline = endsWithNewline(beforeText);
  const afterNewline = endsWithNewline(afterText);
  const truncated = before.length > MAX_LINES || after.length > MAX_LINES;

  let annotated;
  let ranges;
  if (truncated) {
    // 整块替换：一个 hunk，删掉全部原文、插入全部新文
    annotated = annotate([
      ...before.map((line) => ({ type: 'delete', line })),
      ...after.map((line) => ({ type: 'insert', line })),
    ]);
    ranges = annotated.length ? [{ start: 0, end: annotated.length - 1 }] : [];
  } else {
    annotated = annotate(edgeOps(before, after) ?? lcsTableOps(before, after));
    ranges = buildRanges(annotated);
  }

  const additions = annotated.filter((op) => op.type === 'insert').length;
  const deletions = annotated.filter((op) => op.type === 'delete').length;
  if (additions === 0 && deletions === 0) {
    return {
      diff: '', additions: 0, deletions: 0, truncated: false,
      hunks: [], ops: [], beforeNewline, afterNewline,
    };
  }

  const hunks = ranges.map((range, index) => hunkFromRange(annotated, range, index));
  // 每个 op 归属哪个 hunk；-1 表示 hunk 之间的原文（只可能是 keep）
  const tagged = annotated.map((op) => ({ ...op, hunk: -1 }));
  ranges.forEach((range, index) => {
    for (let i = range.start; i <= range.end; i += 1) tagged[i].hunk = index;
  });

  return {
    diff: renderDiff(path, hunks, truncated),
    additions,
    deletions,
    truncated,
    hunks,
    ops: tagged,
    beforeNewline,
    afterNewline,
  };
}

/**
 * 按任意接受/拒绝组合重建文件内容。
 * 从 before 出发：接受的 hunk 应用 insert、跳过 delete 的行；
 * 拒绝的 hunk 保留 delete 的行、跳过 insert。hunk 之外的原文始终保留。
 *
 * @param {Array} ops computeChange().ops
 * @param {Record<string,'accept'|'reject'>} decisions 键为 hunk id（h0/h1/…）
 * @param {{beforeNewline?:boolean, afterNewline?:boolean}} newline
 */
export function rebuildText(ops, decisions = {}, newline = {}) {
  const out = [];
  let anyAccepted = false;
  for (const op of ops) {
    const accepted = op.hunk < 0 || decisions[`h${op.hunk}`] !== 'reject';
    if (op.hunk >= 0 && accepted) anyAccepted = true;
    if (op.type === 'keep') out.push(op.line);
    else if (op.type === 'insert' && accepted) out.push(op.line);
    else if (op.type === 'delete' && !accepted) out.push(op.line);
  }
  const text = out.join('\n');
  const useNewline = anyAccepted ? newline.afterNewline : newline.beforeNewline;
  return useNewline ? `${text}\n` : text;
}

/** 兼容原有调用：只要 diff 文本与统计。 */
export function unifiedDiff(beforeText, afterText, path = '') {
  const { diff, additions, deletions, truncated } = computeChange(beforeText, afterText, path);
  return truncated ? { diff, additions, deletions, truncated } : { diff, additions, deletions };
}

export { CONTEXT, MAX_DIFF_CHARS, MAX_LINES };
