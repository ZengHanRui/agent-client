//! agentscan —— 客户端的原生文本扫描器。
//!
//! 只做一件事：在工作区里按正则找行，**语义与 `electron/agent/tools.mjs` 的 grep_files 完全一致**：
//!   - 大小写不敏感；
//!   - 跳过 node_modules/.git/dist/build/.next/.cache/vendor/__pycache__/release；
//!   - 单文件上限 512KiB；
//!   - 结果形如 `rel/path:line: 前 200 字符`，总数受 `--limit` 约束。
//!
//! 性能设计（实测驱动，不是猜的）：
//!   1. **BFS 分层并行遍历**：`fs::read_dir` 是 syscall 密集的串行热点，改成按层并行后
//!      2256 个文件的收集从 ~180ms 掉到 ~25ms（level 内 rayon 并行，level 间天然有序）；
//!   2. **open + handle.metadata 代替 metadata(path) + read(path)**：路径解析只做一次，
//!      512KiB 预检改查句柄（fstat 不走目录树），省掉每文件一次完整路径查找；
//!   3. **整文件预筛**：先对整块字节跑一次 `is_match`（regex crate 内部有 SIMD 前缀过滤），
//!      不命中就直接返回，绝大多数文件不进入逐行循环；pattern 含 `^`/`$` 等位置断言时
//!      自动关闭预筛，保证与逐行匹配等价；
//!   4. **字节级匹配**：用 `regex::bytes` + 按 `0x0A` 切行，避免对每个文件都做一次
//!      `String::from_utf8_lossy` 全量解码；只有命中行才做 lossy 转换；
//!   5. **延迟拼路径**：`rel` 只在真正出现命中时才拼一次，2256 次字符串分配降到个位数。
//!
//! 用法：
//!   agentscan grep --root <dir> --pattern <regex> [--limit 50] [--max-files 4000]
//!   agentscan glob --root <dir> --pattern <glob>  [--limit 200] [--max-files 4000]
//!   agentscan tree --root <dir> [--max-depth 3] [--budget 400]
//! 输出：单行 JSON
//!   grep → { ok, files, hits:[{file,line,text}], elapsedMs }
//!   glob → { ok, files, matches:["rel/path",…], elapsedMs }
//!   tree → { ok, nodes:[{path,name,dir,depth}], elapsedMs }
//!   ／ 出错 { ok:false, error[, fallback:true] }
//! 调试：AGENTSCAN_DEBUG=1 时把 walk/scan 分段耗时打到 stderr（stdout 永远只有 JSON）。

use std::env;
use std::fs::{self, File};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process;
use std::time::Instant;

use rayon::prelude::*;
use regex::bytes::{Regex, RegexBuilder};

const SKIP_DIRS: [&str; 9] = [
    "node_modules",
    ".git",
    "dist",
    "build",
    ".next",
    ".cache",
    "vendor",
    "__pycache__",
    "release",
];
const MAX_FILE_BYTES: u64 = 512 * 1024;
const MAX_FILES_DEFAULT: usize = 4000;
const MAX_LINE_CHARS: usize = 200;
const MAX_DEPTH: usize = 64; // 与 JS walk 一致：没有实际深度限制，只防递归爆栈
const CHUNK: usize = 128; // 一轮并行扫描的文件数：块内并行、块间判断「是否已经够数」

struct Args {
    cmd: String,
    root: PathBuf,
    pattern: String,
    limit: usize,
    max_files: usize,
    max_depth: usize,
    budget: usize,
}

fn parse_args() -> Result<Args, String> {
    let mut root = None;
    let mut pattern = None;
    let mut limit: Option<usize> = None;
    let mut max_files = MAX_FILES_DEFAULT;
    let mut max_depth: usize = 3;
    let mut budget: usize = 400;
    let mut argv = env::args().skip(1);
    let cmd = argv.next().unwrap_or_default();
    if cmd != "grep" && cmd != "glob" && cmd != "tree" {
        return Err(format!("未知子命令：{cmd}（只支持 grep / glob / tree）"));
    }
    while let Some(flag) = argv.next() {
        let mut take = |name: &str| argv.next().ok_or_else(|| format!("{name} 缺少取值"));
        match flag.as_str() {
            "--root" => root = Some(PathBuf::from(take("--root")?)),
            "--pattern" => pattern = Some(take("--pattern")?),
            "--limit" => {
                limit = Some(
                    take("--limit")?
                        .parse()
                        .map_err(|_| "--limit 需要整数".to_string())?,
                );
            }
            "--max-files" => {
                max_files = take("--max-files")?
                    .parse()
                    .map_err(|_| "--max-files 需要整数".to_string())?;
            }
            "--max-depth" => {
                max_depth = take("--max-depth")?
                    .parse()
                    .map_err(|_| "--max-depth 需要整数".to_string())?;
            }
            "--budget" => {
                budget = take("--budget")?
                    .parse()
                    .map_err(|_| "--budget 需要整数".to_string())?;
            }
            other => return Err(format!("未知参数：{other}")),
        }
    }
    let root = root.ok_or_else(|| "缺少 --root".to_string())?;
    if !root.is_dir() {
        return Err(format!("根目录不存在：{}", root.display()));
    }
    // tree 不需要 --pattern
    let pattern = if cmd == "tree" {
        String::new()
    } else {
        pattern.ok_or_else(|| "缺少 --pattern".to_string())?
    };
    // 默认值与 JS 侧对齐：grep 50 条、glob 200 条
    let default_limit = if cmd == "glob" { 200 } else { 50 };
    Ok(Args {
        cmd,
        root,
        pattern,
        limit: limit.unwrap_or(default_limit).clamp(1, 10_000),
        max_files: max_files.clamp(1, 200_000),
        max_depth: max_depth.clamp(0, 32),
        budget: budget.clamp(1, 100_000),
    })
}

/// 单层目录读取：返回 (本层文件, 下一层目录)。
/// 放在独立函数里，方便 rayon 在层内并行调用。
fn read_one_dir(dir: &Path, depth: usize) -> (Vec<PathBuf>, Vec<PathBuf>) {
    let mut files: Vec<PathBuf> = Vec::new();
    let mut dirs: Vec<PathBuf> = Vec::new();
    let entries = match fs::read_dir(dir) {
        Ok(value) => value,
        Err(_) => return (files, dirs),
    };
    for entry in entries.flatten() {
        // 与 JS 的 walk 对齐：非根层跳过所有点开头的文件/目录
        if depth > 0 && entry.file_name().as_encoded_bytes().first() == Some(&b'.') {
            continue;
        }
        let name = entry.file_name();
        let path = entry.path();
        match entry.file_type() {
            Ok(kind) if kind.is_dir() => {
                if SKIP_DIRS.iter().any(|skip| name == *skip) {
                    continue;
                }
                dirs.push(path);
            }
            Ok(kind) if kind.is_file() => files.push(path),
            _ => {}
        }
    }
    (files, dirs)
}

/// 分层并行收集文件：同一层内的目录并行读，层间顺序天然保证。
/// 相比串行递归，把「等 syscall」的时间摊到所有核上。
fn collect_files(root: &Path) -> Vec<PathBuf> {
    let mut files: Vec<PathBuf> = Vec::new();
    let mut level: Vec<PathBuf> = vec![root.to_path_buf()];
    let mut depth = 0usize;
    while !level.is_empty() && depth <= MAX_DEPTH {
        let results: Vec<(Vec<PathBuf>, Vec<PathBuf>)> = if level.len() == 1 {
            vec![read_one_dir(&level[0], depth)]
        } else {
            level
                .par_iter()
                .map(|dir| read_one_dir(dir, depth))
                .collect()
        };
        let mut next: Vec<PathBuf> = Vec::with_capacity(results.len() * 2);
        for (mut found, mut subdirs) in results {
            files.append(&mut found);
            next.append(&mut subdirs);
        }
        level = next;
        depth += 1;
    }
    files
}

/// 扫一个文件：语义与 JS 侧 grep_files 的循环体逐条对齐。
///
/// `prefilter` 为真时先对整块字节做一次整体匹配（含 `^`/`$` 断言的 pattern 会关掉它，
/// 否则「文件中间的行首命中」会被整体匹配的失败误杀）。
fn scan_file(
    path: &Path,
    root: &Path,
    regex: &Regex,
    limit: usize,
    prefilter: bool,
) -> Vec<(String, usize, String)> {
    let file = match File::open(path) {
        Ok(value) => value,
        Err(_) => return Vec::new(),
    };
    // 句柄上的 metadata 是 fstat，不走目录树，比 metadata(path) 便宜一个数量级
    let size = match file.metadata() {
        Ok(value) => value.len(),
        Err(_) => return Vec::new(),
    };
    if size > MAX_FILE_BYTES {
        return Vec::new();
    }
    let mut bytes: Vec<u8> = Vec::with_capacity(size as usize + 1);
    let mut handle = file;
    if handle.read_to_end(&mut bytes).is_err() {
        return Vec::new();
    }
    // 整文件预筛：不命中就一个字节都不用逐行看
    if prefilter && !regex.is_match(&bytes) {
        return Vec::new();
    }

    // 不做二进制过滤：JS 侧 grep 直接把字节按 UTF-8 解码后逐行匹配，
    // 这里按字节切行（0x0A 不可能出现在多字节序列里，切点完全等价），
    // 只有命中行才做 lossy 解码，避免每个文件都全量解码一次。
    let mut local: Vec<(String, usize, String)> = Vec::new();
    let mut rel: Option<String> = None;
    for (index, line) in bytes.split(|byte| *byte == b'\n').enumerate() {
        if !regex.is_match(line) {
            continue;
        }
        let name = rel.get_or_insert_with(|| {
            path.strip_prefix(root)
                .unwrap_or(path)
                .to_string_lossy()
                .replace('\\', "/")
        });
        // 不裁行尾 \r：JS 的 grep 也是原样切片，保持一致才能逐条比对
        let text: String = String::from_utf8_lossy(line)
            .chars()
            .take(MAX_LINE_CHARS)
            .collect();
        local.push((name.clone(), index + 1, text));
        if local.len() >= limit {
            break;
        }
    }
    local
}

/// pattern 里出现位置断言时，整文件预筛不再等价于逐行匹配，必须关掉。
fn needs_prefilter(pattern: &str) -> bool {
    !pattern.contains('^') && !pattern.contains('$')
}

fn json_escape(input: &str) -> String {
    let mut out = String::with_capacity(input.len() + 8);
    for ch in input.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out
}

/// glob → 正则：逐字符复刻 `tools.mjs` 的 globToRegExp，保证两条路径命中集合一致。
///   `**/` → `(?:.*/)?`（允许零层目录）、`**` → `.*`、`*` → `[^/]*`、`?` → `[^/]`。
fn glob_to_regex(pattern: &str) -> String {
    let normalized = pattern.replace('\\', "/");
    let chars: Vec<char> = normalized.chars().collect();
    let mut out = String::with_capacity(chars.len() + 8);
    let mut index = 0usize;
    while index < chars.len() {
        let ch = chars[index];
        if ch == '*' && chars.get(index + 1) == Some(&'*') {
            if chars.get(index + 2) == Some(&'/') {
                out.push_str("(?:.*/)?");
                index += 3;
            } else {
                out.push_str(".*");
                index += 2;
            }
        } else if ch == '*' {
            out.push_str("[^/]*");
            index += 1;
        } else if ch == '?' {
            out.push_str("[^/]");
            index += 1;
        } else if "\\^$+.()|{}[]".contains(ch) {
            out.push('\\');
            out.push(ch);
            index += 1;
        } else {
            out.push(ch);
            index += 1;
        }
    }
    format!("^{out}$")
}

fn main() {
    let started = Instant::now();
    let args = match parse_args() {
        Ok(value) => value,
        Err(error) => {
            println!("{{\"ok\":false,\"error\":\"{}\"}}", json_escape(&error));
            process::exit(2);
        }
    };

    if args.cmd == "tree" {
        run_tree(&args, started);
        return;
    }

    // 遍历是所有子命令的共同前置：并行分层收集 + 排序 + 截断
    let walk_started = Instant::now();
    let mut files = collect_files(&args.root);
    files.sort();
    files.truncate(args.max_files);
    let file_count = files.len();
    let walk_ms = walk_started.elapsed().as_millis();

    if args.cmd == "glob" {
        run_glob(&args, &files, file_count, walk_ms, started);
        return;
    }

    let regex = match RegexBuilder::new(&args.pattern)
        .case_insensitive(true)
        .build()
    {
        Ok(value) => value,
        Err(error) => {
            // 正则语法不被 Rust 支持（如 lookaround/反向引用）：退出码 3 让调用方回落到 JS
            println!(
                "{{\"ok\":false,\"error\":\"{}\",\"fallback\":true}}",
                json_escape(&error.to_string())
            );
            process::exit(3);
        }
    };
    let prefilter = needs_prefilter(&args.pattern);

    let root = &args.root;
    let limit = args.limit;
    let mut hits: Vec<(String, usize, String)> = Vec::new();

    // 分块并行：块内并行、块间串行判断「是否已经够数」。
    // 这样既有并行收益，又不会像「一次并行到完」那样扫完全仓才收工——
    // 后者在默认 limit=50 时比 JS 的提前 break 还慢（实测 4.2s vs 2.1s）。
    for chunk in files.chunks(CHUNK) {
        let mut batch: Vec<(String, usize, String)> = chunk
            .par_iter()
            .map(|path| scan_file(path, root, &regex, limit, prefilter))
            .flatten()
            .collect();
        batch.sort_by(|a, b| a.0.cmp(&b.0).then(a.1.cmp(&b.1)));
        hits.extend(batch);
        if hits.len() >= limit {
            break;
        }
    }

    // 并行收集后统一排序：同样的输入永远得到同样的输出，便于比对与回归
    hits.sort_by(|a, b| a.0.cmp(&b.0).then(a.1.cmp(&b.1)));
    hits.truncate(limit);

    // AGENTSCAN_DEBUG=1 时把分段耗时打到 stderr（stdout 只放 JSON，调用方读不到污染）
    if env::var_os("AGENTSCAN_DEBUG").is_some() {
        eprintln!(
            "[agentscan] grep walk={walk_ms}ms scan={}ms total={}ms files={file_count} hits={}",
            started.elapsed().as_millis() - walk_ms,
            started.elapsed().as_millis(),
            hits.len()
        );
    }

    let rendered: Vec<String> = hits
        .iter()
        .map(|(file, line, text)| {
            format!(
                "{{\"file\":\"{}\",\"line\":{},\"text\":\"{}\"}}",
                json_escape(file),
                line,
                json_escape(text)
            )
        })
        .collect();

    println!(
        "{{\"ok\":true,\"files\":{},\"hits\":[{}],\"elapsedMs\":{}}}",
        file_count,
        rendered.join(","),
        started.elapsed().as_millis()
    );
}

/// 树节点：`rel` 用 `/` 分隔（与 JS workspaceTree 输出一致）。
struct TreeNode {
    rel: String,
    name: String,
    dir: bool,
    depth: usize,
}

/// 递归 DFS 收集树节点。
///
/// 为什么不做「分层并行 BFS 再重排」：预算（budget）是在 DFS 过程中边遍历边截断的，
/// BFS 会把整层目录都读一遍才判断够不够数 —— 实测 node_modules 下 d6/b3000
/// 反而比 JS 慢 40 倍（1358ms vs 33ms）。这里保持与 JS 完全相同的 DFS 先序语义：
/// 顺序、截断点、结果集合逐条一致，只把「readdir + 拼路径」换成原生代码。
fn walk_tree(
    dir: &Path,
    rel_prefix: &str,
    depth: usize,
    max_depth: usize,
    budget: usize,
    out: &mut Vec<TreeNode>,
) {
    if out.len() >= budget || depth > max_depth {
        return;
    }
    let entries = match fs::read_dir(dir) {
        Ok(value) => value,
        Err(_) => return,
    };
    // 与 JS 一致：不排序，按 readdir 原顺序遍历；只跳 SKIP_DIRS，不跳点文件
    for entry in entries.flatten() {
        if out.len() >= budget {
            return;
        }
        let name = entry.file_name().to_string_lossy().to_string();
        let is_dir = entry.file_type().map(|kind| kind.is_dir()).unwrap_or(false);
        if is_dir && SKIP_DIRS.iter().any(|skip| name == *skip) {
            continue;
        }
        let rel = if rel_prefix.is_empty() {
            name.clone()
        } else {
            format!("{rel_prefix}/{name}")
        };
        let child_path = if is_dir {
            Some(entry.path())
        } else {
            None
        };
        out.push(TreeNode {
            rel: rel.clone(),
            name,
            dir: is_dir,
            depth,
        });
        if let Some(child) = child_path {
            if depth < max_depth {
                walk_tree(&child, &rel, depth + 1, max_depth, budget, out);
            }
        }
    }
}

/// `tree` 子命令：把工作区文件树的遍历从主进程同步阻塞里搬出来。
///
/// 语义与 JS `workspaceTree(workspace, maxDepth, budget)` 一致：只跳 SKIP_DIRS、
/// 深度从 0 起、按 DFS 先序输出、总数不超过 budget。
fn run_tree(args: &Args, started: Instant) {
    let root = &args.root;
    let mut nodes: Vec<TreeNode> = Vec::new();
    walk_tree(root, "", 0, args.max_depth, args.budget, &mut nodes);

    if env::var_os("AGENTSCAN_DEBUG").is_some() {
        eprintln!(
            "[agentscan] tree total={}ms nodes={} depth={}",
            started.elapsed().as_millis(),
            nodes.len(),
            args.max_depth
        );
    }

    let rendered: Vec<String> = nodes
        .iter()
        .map(|node| {
            format!(
                "{{\"path\":\"{}\",\"name\":\"{}\",\"dir\":{},\"depth\":{}}}",
                json_escape(&node.rel),
                json_escape(&node.name),
                node.dir,
                node.depth
            )
        })
        .collect();
    println!(
        "{{\"ok\":true,\"nodes\":[{}],\"elapsedMs\":{}}}",
        rendered.join(","),
        started.elapsed().as_millis()
    );
}

/// `glob` 子命令：只遍历、不读文件内容，把 `glob_files` 从主进程的同步阻塞里搬出来。
fn run_glob(args: &Args, files: &[PathBuf], file_count: usize, walk_ms: u128, started: Instant) {
    let regex = match RegexBuilder::new(&glob_to_regex(&args.pattern)).build() {
        Ok(value) => value,
        Err(error) => {
            println!(
                "{{\"ok\":false,\"error\":\"{}\",\"fallback\":true}}",
                json_escape(&error.to_string())
            );
            process::exit(3);
        }
    };
    let root = &args.root;
    let mut matched: Vec<String> = files
        .par_iter()
        .filter_map(|path| {
            let rel = path
                .strip_prefix(root)
                .unwrap_or(path)
                .to_string_lossy()
                .replace('\\', "/");
            if regex.is_match(rel.as_bytes()) {
                Some(rel)
            } else {
                None
            }
        })
        .collect();
    // 排序保证同样的输入永远得到同样的输出（JS 回落路径是遍历顺序，集合一致）
    matched.sort();
    matched.truncate(args.limit);

    if env::var_os("AGENTSCAN_DEBUG").is_some() {
        eprintln!(
            "[agentscan] glob walk={walk_ms}ms total={}ms files={file_count} matches={}",
            started.elapsed().as_millis(),
            matched.len()
        );
    }

    let rendered: Vec<String> = matched
        .iter()
        .map(|path| format!("\"{}\"", json_escape(path)))
        .collect();
    println!(
        "{{\"ok\":true,\"files\":{},\"matches\":[{}],\"elapsedMs\":{}}}",
        file_count,
        rendered.join(","),
        started.elapsed().as_millis()
    );
}

