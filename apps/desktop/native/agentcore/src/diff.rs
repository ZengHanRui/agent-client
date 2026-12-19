//! diff / rebuild 内核：逐条复刻 `electron/agent/diff.mjs` 的语义。
//!
//! 为什么要有原生版本：`computeChange` 的 LCS 是 O(n×m) 动态规划，1200 行文件在 V8 里
//! 约 20–25ms，而且每次 write_file / edit_file / 审阅重建都会跑一遍，全部落在主进程上。
//! 同样的 DP 在 Rust 里是 ~1–2ms，但**输出必须逐字段一致**（hunk 切分、上下文行数、
//! 平局时优先 delete 的编辑脚本、截断文案、换行标记），否则审阅页的逐 hunk 接受/拒绝
//! 会错位。所以这里不做任何「优化到语义不同」的改动（比如公共前后缀裁剪会改变平局
//! 选择），只把同样的算法换成原生实现。

pub const MAX_LINES: usize = 1500;
pub const CONTEXT: usize = 3;
pub const MAX_DIFF_CHARS: usize = 20000;
const MAX_RENDER_LINES: usize = 1200;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum OpKind {
    Keep,
    Delete,
    Insert,
}

impl OpKind {
    pub fn as_str(self) -> &'static str {
        match self {
            OpKind::Keep => "keep",
            OpKind::Delete => "delete",
            OpKind::Insert => "insert",
        }
    }

}

#[derive(Clone, Debug)]
pub struct Op {
    pub kind: OpKind,
    pub line: String,
    pub before_line: usize,
    pub after_line: usize,
    /// 所属 hunk 下标；-1 表示 hunk 之间的原文（只可能是 keep）
    pub hunk: i64,
}

pub struct HunkLine {
    /// `context` / `add` / `del`
    pub kind: &'static str,
    pub text: String,
}

pub struct Hunk {
    pub id: String,
    pub header: String,
    pub lines: Vec<HunkLine>,
}

pub struct Change {
    pub diff: String,
    pub additions: usize,
    pub deletions: usize,
    pub truncated: bool,
    pub hunks: Vec<Hunk>,
    pub ops: Vec<Op>,
    pub before_newline: bool,
    pub after_newline: bool,
}

/// 与 JS `splitLines` 一致：`\r\n` → `\n`，按 `\n` 切，末尾换行产生的空串不是一行内容。
pub fn split_lines(text: &str) -> Vec<String> {
    if text.is_empty() {
        return Vec::new();
    }
    let normalized = if text.contains("\r\n") {
        text.replace("\r\n", "\n")
    } else {
        text.to_string()
    };
    let mut lines: Vec<String> = normalized.split('\n').map(|line| line.to_string()).collect();
    if lines.last().map(|line| line.is_empty()).unwrap_or(false) {
        lines.pop();
    }
    lines
}

/// `/\r?\n$/` 等价于「以 `\n` 结尾」。
pub fn ends_with_newline(text: &str) -> bool {
    text.ends_with('\n')
}

/// LCS 表 → 编辑脚本。平局（`dp[i+1][j] >= dp[i][j+1]`）时优先 delete，与 JS 完全一致。
///
/// 内层循环是 1.44M 次（1200×1200）热迭代，所以先把行驻留成 u32 id 再比较（避免逐格字符串
/// 比较），并用 split_at_mut 拆出当前行/下一行的切片，让编译器省掉逐格边界检查。
fn lcs_ops(before: &[String], after: &[String]) -> Vec<(OpKind, String)> {
    use std::collections::HashMap;
    let n = before.len();
    let m = after.len();
    let stride = m + 1;

    let mut ids: HashMap<&str, u32> = HashMap::with_capacity(n + m);
    let mut next_id = 0u32;
    let mut before_ids = Vec::with_capacity(n);
    for line in before {
        let id = *ids.entry(line.as_str()).or_insert_with(|| {
            let value = next_id;
            next_id += 1;
            value
        });
        before_ids.push(id);
    }
    let mut after_ids = Vec::with_capacity(m);
    for line in after {
        let id = *ids.entry(line.as_str()).or_insert_with(|| {
            let value = next_id;
            next_id += 1;
            value
        });
        after_ids.push(id);
    }

    // 两条路径都只在 n,m ≤ MAX_LINES 时进入：LCS ≤ 1500，u16 不会溢出
    let mut dp = vec![0u16; (n + 1) * stride];
    for i in (0..n).rev() {
        let row = i * stride;
        let next = row + stride;
        let line_id = before_ids[i];
        let (head, tail) = dp.split_at_mut(next);
        let cur_row = &mut head[row..row + stride];
        let next_row = &tail[..stride];
        for j in (0..m).rev() {
            cur_row[j] = if line_id == after_ids[j] {
                next_row[j + 1] + 1
            } else {
                let down = next_row[j];
                let right = cur_row[j + 1];
                if down >= right {
                    down
                } else {
                    right
                }
            };
        }
    }

    let mut ops: Vec<(OpKind, String)> = Vec::with_capacity(n + m);
    let (mut i, mut j) = (0usize, 0usize);
    while i < n && j < m {
        if before[i] == after[j] {
            ops.push((OpKind::Keep, before[i].clone()));
            i += 1;
            j += 1;
        } else if dp[(i + 1) * stride + j] >= dp[i * stride + j + 1] {
            ops.push((OpKind::Delete, before[i].clone()));
            i += 1;
        } else {
            ops.push((OpKind::Insert, after[j].clone()));
            j += 1;
        }
    }
    while i < n {
        ops.push((OpKind::Delete, before[i].clone()));
        i += 1;
    }
    while j < m {
        ops.push((OpKind::Insert, after[j].clone()));
        j += 1;
    }
    ops
}

/// 给每个 op 标上 before/after 行号（都从 1 起）。
fn annotate(raw: Vec<(OpKind, String)>) -> Vec<Op> {
    let mut b_line = 1usize;
    let mut a_line = 1usize;
    let mut out = Vec::with_capacity(raw.len());
    for (kind, line) in raw {
        out.push(Op {
            kind,
            line,
            before_line: b_line,
            after_line: a_line,
            hunk: -1,
        });
        match kind {
            OpKind::Keep => {
                b_line += 1;
                a_line += 1;
            }
            OpKind::Delete => b_line += 1,
            OpKind::Insert => a_line += 1,
        }
    }
    out
}

/// 有改动的区域 + 前后 CONTEXT 行，切成互不重叠的 hunk 区间。
fn build_ranges(annotated: &[Op]) -> Vec<(usize, usize)> {
    let len = annotated.len();
    if len == 0 {
        return Vec::new();
    }
    let mut keep = vec![false; len];
    for (index, op) in annotated.iter().enumerate() {
        if op.kind == OpKind::Keep {
            continue;
        }
        let from = index.saturating_sub(CONTEXT);
        let to = (index + CONTEXT).min(len - 1);
        for slot in keep.iter_mut().take(to + 1).skip(from) {
            *slot = true;
        }
    }
    let mut ranges = Vec::new();
    let mut cursor = 0usize;
    while cursor < len {
        if !keep[cursor] {
            cursor += 1;
            continue;
        }
        let mut end = cursor;
        while end + 1 < len && keep[end + 1] {
            end += 1;
        }
        ranges.push((cursor, end));
        cursor = end + 1;
    }
    ranges
}

fn hunk_from_range(annotated: &[Op], start: usize, end: usize, index: usize) -> Hunk {
    let slice = &annotated[start..=end];
    let before_count = slice.iter().filter(|op| op.kind != OpKind::Insert).count();
    let after_count = slice.iter().filter(|op| op.kind != OpKind::Delete).count();
    // 纯新增/纯删除的 hunk 起始行应为 0（-0,0），否则编辑器会以为从第 1 行开始
    let before_start = if before_count == 0 {
        0
    } else {
        slice[0].before_line
    };
    let after_start = if after_count == 0 {
        0
    } else {
        slice[0].after_line
    };
    let lines = slice
        .iter()
        .map(|op| HunkLine {
            kind: match op.kind {
                OpKind::Keep => "context",
                OpKind::Insert => "add",
                OpKind::Delete => "del",
            },
            text: op.line.clone(),
        })
        .collect();
    Hunk {
        id: format!("h{}", index),
        header: format!(
            "@@ -{},{} +{},{} @@",
            before_start, before_count, after_start, after_count
        ),
        lines,
    }
}

/// 与 JS `String.prototype.slice(0, MAX_DIFF_CHARS)` 一致：按 UTF-16 码元截断。
fn truncate_utf16(text: &str, max_units: usize) -> String {
    let mut units = 0usize;
    for (byte_index, ch) in text.char_indices() {
        let width = ch.len_utf16();
        if units + width > max_units {
            return text[..byte_index].to_string();
        }
        units += width;
    }
    text.to_string()
}

fn render_diff(path: &str, hunks: &[Hunk], truncated: bool) -> String {
    let mut lines: Vec<String> = Vec::with_capacity(hunks.len() * 4 + 2);
    lines.push(format!("--- a/{}", path));
    lines.push(format!("+++ b/{}", path));
    let mut emitted = 0usize;
    for (index, hunk) in hunks.iter().enumerate() {
        if truncated && index == 0 {
            lines.push("@@ 文件较大，按整块替换展示 @@".to_string());
        } else {
            lines.push(hunk.header.clone());
        }
        for line in &hunk.lines {
            let prefix = match line.kind {
                "add" => '+',
                "del" => '-',
                _ => ' ',
            };
            let mut row = String::with_capacity(line.text.len() + 1);
            row.push(prefix);
            row.push_str(&line.text);
            lines.push(row);
        }
        emitted += hunk.lines.len();
        if emitted > MAX_RENDER_LINES {
            lines.push("…（diff 过长，已截断）".to_string());
            break;
        }
    }
    let joined = lines.join("\n");
    truncate_utf16(&joined, MAX_DIFF_CHARS)
}

/// 计算一次完整变更：与 `computeChange(beforeText, afterText, path)` 输出逐字段一致。
pub fn compute_change(before_text: &str, after_text: &str, path: &str) -> Change {
    let before = split_lines(before_text);
    let after = split_lines(after_text);
    let before_newline = ends_with_newline(before_text);
    let after_newline = ends_with_newline(after_text);
    let truncated = before.len() > MAX_LINES || after.len() > MAX_LINES;

    let (annotated, ranges): (Vec<Op>, Vec<(usize, usize)>) = if truncated {
        // 整块替换：一个 hunk，删掉全部原文、插入全部新文
        let mut raw: Vec<(OpKind, String)> = Vec::with_capacity(before.len() + after.len());
        for line in &before {
            raw.push((OpKind::Delete, line.clone()));
        }
        for line in &after {
            raw.push((OpKind::Insert, line.clone()));
        }
        let annotated = annotate(raw);
        let ranges = if annotated.is_empty() {
            Vec::new()
        } else {
            vec![(0, annotated.len() - 1)]
        };
        (annotated, ranges)
    } else {
        let raw = if before.is_empty() && !after.is_empty() {
            after
                .iter()
                .map(|line| (OpKind::Insert, line.clone()))
                .collect()
        } else if after.is_empty() && !before.is_empty() {
            before
                .iter()
                .map(|line| (OpKind::Delete, line.clone()))
                .collect()
        } else {
            lcs_ops(&before, &after)
        };
        let annotated = annotate(raw);
        let ranges = build_ranges(&annotated);
        (annotated, ranges)
    };

    let additions = annotated
        .iter()
        .filter(|op| op.kind == OpKind::Insert)
        .count();
    let deletions = annotated
        .iter()
        .filter(|op| op.kind == OpKind::Delete)
        .count();
    if additions == 0 && deletions == 0 {
        return Change {
            diff: String::new(),
            additions: 0,
            deletions: 0,
            truncated: false,
            hunks: Vec::new(),
            ops: Vec::new(),
            before_newline,
            after_newline,
        };
    }

    let hunks: Vec<Hunk> = ranges
        .iter()
        .enumerate()
        .map(|(index, &(start, end))| hunk_from_range(&annotated, start, end, index))
        .collect();
    let mut ops = annotated;
    for (index, &(start, end)) in ranges.iter().enumerate() {
        for op in ops.iter_mut().take(end + 1).skip(start) {
            op.hunk = index as i64;
        }
    }
    let diff = render_diff(path, &hunks, truncated);
    Change {
        diff,
        additions,
        deletions,
        truncated,
        hunks,
        ops,
        before_newline,
        after_newline,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashSet;

    fn kinds(change: &Change) -> Vec<&'static str> {
        change.ops.iter().map(|op| op.kind.as_str()).collect()
    }

    #[test]
    fn split_lines_handles_crlf_and_trailing_newline() {
        assert!(split_lines("").is_empty());
        assert_eq!(split_lines("a\nb\n"), vec!["a", "b"]);
        assert_eq!(split_lines("a\r\nb\r\n"), vec!["a", "b"]);
        assert_eq!(split_lines("\n"), vec![""]);
        assert_eq!(split_lines("a\n\nb"), vec!["a", "", "b"]);
        assert!(ends_with_newline("a\n"));
        assert!(ends_with_newline("a\r\n"));
        assert!(!ends_with_newline("a"));
    }

    #[test]
    fn identical_text_has_no_change() {
        let change = compute_change("a\nb\nc\n", "a\nb\nc\n", "x.txt");
        assert_eq!(change.additions, 0);
        assert_eq!(change.deletions, 0);
        assert!(change.hunks.is_empty());
        assert!(change.ops.is_empty());
        assert_eq!(change.diff, "");
        assert!(!change.truncated);
        assert!(change.before_newline && change.after_newline);
    }

    #[test]
    fn pure_insert_and_pure_delete_use_zero_start() {
        let added = compute_change("", "a\nb\n", "x.txt");
        assert_eq!(added.additions, 2);
        assert_eq!(added.hunks.len(), 1);
        assert_eq!(added.hunks[0].header, "@@ -0,0 +1,2 @@");
        assert_eq!(kinds(&added), vec!["insert", "insert"]);

        let deleted = compute_change("a\nb\n", "", "x.txt");
        assert_eq!(deleted.deletions, 2);
        assert_eq!(deleted.hunks[0].header, "@@ -1,2 +0,0 @@");
        assert_eq!(kinds(&deleted), vec!["delete", "delete"]);
    }

    #[test]
    fn single_line_edit_produces_context_hunk() {
        let before = "1\n2\n3\n4\n5\n6\n7\n8\n9\n10\n";
        let after = "1\n2\n3\n4\nFIVE\n6\n7\n8\n9\n10\n";
        let change = compute_change(before, after, "x.txt");
        assert_eq!(change.additions, 1);
        assert_eq!(change.deletions, 1);
        assert_eq!(change.hunks.len(), 1);
        // 注意：delete 与 insert 在 annotated 里是相邻两条非 keep，上下文各向外扩 3 行，
        // 所以切片是 2..8 共 8 行（与 JS buildRanges 的行为一致）
        assert_eq!(change.hunks[0].header, "@@ -2,7 +2,7 @@");
        assert_eq!(change.hunks[0].lines.len(), 8);
        assert_eq!(change.hunks[0].lines[2].kind, "context");
        assert_eq!(change.hunks[0].lines[2].text, "4");
        assert_eq!(change.hunks[0].lines[3].kind, "del");
        assert_eq!(change.hunks[0].lines[3].text, "5");
        assert_eq!(change.hunks[0].lines[4].kind, "add");
        assert_eq!(change.hunks[0].lines[4].text, "FIVE");
        assert_eq!(change.hunks[0].lines[5].text, "6");
        assert!(change.diff.contains("--- a/x.txt"));
        assert!(change.diff.contains("+++ b/x.txt"));
        assert!(change.diff.contains(" 4\n-5\n+FIVE\n 6"));
        // hunk 之外的原文 hunk = -1
        assert_eq!(change.ops[0].hunk, -1);
        assert_eq!(change.ops[1].hunk, 0);
    }

    #[test]
    fn tie_break_prefers_delete_like_js() {
        // before=["a","b"], after=["b","a"]：LCS 长度相同，JS 的 `>=` 让平局先 delete 再 insert
        let change = compute_change("a\nb\n", "b\na\n", "x.txt");
        assert_eq!(kinds(&change), vec!["delete", "keep", "insert"]);
        assert_eq!(change.deletions, 1);
        assert_eq!(change.additions, 1);
    }

    #[test]
    fn distant_edits_produce_separate_hunks_with_ids() {
        let mut before = Vec::new();
        for i in 0..40 {
            before.push(format!("line {}", i));
        }
        let mut after = before.clone();
        after[2] = "changed 2".to_string();
        after[30] = "changed 30".to_string();
        let change = compute_change(
            &format!("{}\n", before.join("\n")),
            &format!("{}\n", after.join("\n")),
            "x.txt",
        );
        assert_eq!(change.hunks.len(), 2);
        assert_eq!(change.hunks[0].id, "h0");
        assert_eq!(change.hunks[1].id, "h1");
        assert_eq!(change.additions, 2);
        assert_eq!(change.deletions, 2);
        // 第 2 行改动 → hunk0 从第 0 行开始（2-3=0，clamp 到 0）
        assert!(change.hunks[0].header.starts_with("@@ -1,6 +1,6 @@"));
        // ops 里被改的 insert 属于各自 hunk
        assert_eq!(
            change
                .ops
                .iter()
                .find(|op| op.kind == OpKind::Insert && op.line == "changed 30")
                .unwrap()
                .hunk,
            1
        );
    }

    #[test]
    fn too_many_lines_falls_back_to_whole_block_replace() {
        let before: String = (0..1501)
            .map(|i| format!("line {}\n", i))
            .collect::<Vec<_>>()
            .join("");
        let after = before.replace("line 1500\n", "line 1500 changed\n");
        let change = compute_change(&before, &after, "big.txt");
        assert!(change.truncated);
        assert_eq!(change.hunks.len(), 1);
        assert_eq!(change.hunks[0].lines.len(), 3002);
        assert_eq!(change.additions, 1501);
        assert_eq!(change.deletions, 1501);
        assert!(change.diff.starts_with("--- a/big.txt\n+++ b/big.txt\n@@ 文件较大，按整块替换展示 @@"));
    }

    #[test]
    fn render_diff_cuts_at_max_chars() {
        // 长行：整段渲染远超 20000 字符，最终按 UTF-16 码元硬截断（截断标记在 20000 之外）
        let before: String = (0..1501)
            .map(|i| format!("before line {} padding padding padding\n", i))
            .collect::<Vec<_>>()
            .join("");
        let after: String = (0..1501)
            .map(|i| format!("after line {} padding padding padding\n", i))
            .collect::<Vec<_>>()
            .join("");
        let change = compute_change(&before, &after, "big.txt");
        assert!(change.truncated);
        assert_eq!(change.diff.encode_utf16().count(), MAX_DIFF_CHARS);
    }

    #[test]
    fn render_diff_marks_long_line_count() {
        // 行数多但每行很短：emitted 超过 1200 行就追加截断标记并停手
        let before: String = (0..1501).map(|_| "a\n").collect::<Vec<_>>().join("");
        let after: String = (0..1501).map(|_| "b\n").collect::<Vec<_>>().join("");
        let change = compute_change(&before, &after, "big.txt");
        assert!(change.truncated);
        assert!(change.diff.contains("…（diff 过长，已截断）"), "{}", change.diff);
        assert!(change.diff.encode_utf16().count() < MAX_DIFF_CHARS);
    }
}
