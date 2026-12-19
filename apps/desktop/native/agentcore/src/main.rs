//! agentcore —— 客户端的原生计算核心（常驻服务）。
//!
//! 为什么需要它：主进程里剩下的 CPU 热点都是「纯计算、数据量大、调用频繁」的部件 ——
//!   - diff：`computeChange` 的 LCS 动态规划（1200 行文件在 V8 里 20–25ms，每次 write_file /
//!     edit_file 都跑一遍，还阻塞主进程）；
//!   - read：`read_file` 的二进制探测 + 行裁剪 + 行号格式化（2MiB 文件要 split/map/join 一遍）。
//! 这些如果每次调用都新起进程，Windows 上 ~10ms 的进程启动会把收益吃光，所以做成
//! **常驻服务**（`--serve`）：stdin 逐请求读取，stdout 每条一行 JSON 并立即 flush，
//! 单次调用只剩 IPC 往返（< 1ms）。
//!
//! 协议（帧格式，避免把 2MiB 文本做 JSON 转义）：
//!   请求 = 一行 JSON 头 + 头里声明的原始字节负载（UTF-8，不转义）
//!     {"id":1,"op":"diff","path":"a.ts","beforeLen":N,"afterLen":M}\n + <before 原文 N 字节> + <after 原文 M 字节>
//     {"id":2,"op":"rebuild","beforeNewline":true,"afterNewline":true,"reject":"0,3","opsLen":L}\n + <ops 负载 L 字节>
//     {"id":3,"op":"read","path":"<绝对路径>","offset":1,"limit":200}\n
//   响应 = 一行 JSON
//     {"id":1,"ok":true,"result":{...}}
//     {"id":1,"ok":false,"error":"..."}
//   ops 负载每行一条：`<k|d|i>\t<hunk>\t<行文本>\n`（行文本由换行切分而来，内部不会含 `\n`）。
//   rebuild 的 reject 是被拒绝的 hunk 下标（逗号分隔）。
//   read 的 result：{status:"ok",total,start,end,output} | {status:"binary"} | {status:"too-large",size}
//                   | {status:"not-file"} | {status:"missing"}
//   diff 的 result 与 electron/agent/diff.mjs 的 computeChange 返回对象逐字段一致。
//   语义细节全部在 diff.rs，与 JS 逐条对齐（见 data/native-core-check.mjs 的逐条比对回归）。
//   出错只影响当次请求（回 ok:false），进程继续服务；不可用时 JS 侧自动回落到纯 JS 实现。
//   调试：AGENTCORE_DEBUG=1 时把每个请求的耗时打到 stderr（stdout 永远只有协议行）。
//!
//! 一次性用法（调试 / 基准）：
//!   agentcore diff --before-file <a> --after-file <b> [--path <rel>]
//!   agentcore read --path <abs> [--offset N] [--limit N]
//!   agentcore --serve
//!   agentcore --version

mod diff;

use std::collections::HashMap;
use std::env;
use std::fs;
use std::io::{self, BufRead, BufReader, BufWriter, Write};
use std::process;
use std::time::Instant;

use diff::{compute_change, Change};

const VERSION: &str = "0.1.0";
const READ_LIMIT: u64 = 2 * 1024 * 1024;

// ── JSON 工具 ───────────────────────────────────────────────────────────────

fn json_escape_into(out: &mut String, input: &str) {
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
}

fn json_str(input: &str) -> String {
    let mut out = String::with_capacity(input.len() + 2);
    out.push('"');
    json_escape_into(&mut out, input);
    out.push('"');
    out
}

/// 直接把带引号的 JSON 字符串追加到输出缓冲（大响应里省掉每字段一次临时分配）。
fn push_json_str(out: &mut String, input: &str) {
    out.push('"');
    json_escape_into(out, input);
    out.push('"');
}

fn change_to_json(change: &Change) -> String {
    let mut out = String::with_capacity(change.diff.len() + change.ops.len() * 96 + 512);
    // 字段顺序与 JS computeChange 返回对象保持一致（便于直接 JSON.stringify 比对）
    out.push_str("{\"diff\":");
    push_json_str(&mut out, &change.diff);
    out.push_str(",\"additions\":");
    out.push_str(&change.additions.to_string());
    out.push_str(",\"deletions\":");
    out.push_str(&change.deletions.to_string());
    out.push_str(",\"truncated\":");
    out.push_str(if change.truncated { "true" } else { "false" });
    out.push_str(",\"hunks\":[");
    for (index, hunk) in change.hunks.iter().enumerate() {
        if index > 0 {
            out.push(',');
        }
        out.push_str("{\"id\":");
        push_json_str(&mut out, &hunk.id);
        out.push_str(",\"header\":");
        push_json_str(&mut out, &hunk.header);
        out.push_str(",\"lines\":[");
        for (line_index, line) in hunk.lines.iter().enumerate() {
            if line_index > 0 {
                out.push(',');
            }
            out.push_str("{\"type\":");
            push_json_str(&mut out, line.kind);
            out.push_str(",\"text\":");
            push_json_str(&mut out, &line.text);
            out.push('}');
        }
        out.push_str("]}");
    }
    out.push_str("],\"ops\":[");
    for (index, op) in change.ops.iter().enumerate() {
        if index > 0 {
            out.push(',');
        }
        out.push_str("{\"type\":");
        push_json_str(&mut out, op.kind.as_str());
        out.push_str(",\"line\":");
        push_json_str(&mut out, &op.line);
        out.push_str(",\"beforeLine\":");
        out.push_str(&op.before_line.to_string());
        out.push_str(",\"afterLine\":");
        out.push_str(&op.after_line.to_string());
        out.push_str(",\"hunk\":");
        out.push_str(&op.hunk.to_string());
        out.push('}');
    }
    out.push_str("],\"beforeNewline\":");
    out.push_str(if change.before_newline { "true" } else { "false" });
    out.push_str(",\"afterNewline\":");
    out.push_str(if change.after_newline { "true" } else { "false" });
    out.push('}');
    out
}

/// 请求头是扁平 JSON 对象（键值都是标量），只需要一个小解析器；不引入 serde 保持零依赖离线可构建。
#[derive(Debug, Clone, PartialEq)]
enum JVal {
    Str(String),
    Num(f64),
    Bool(bool),
    Null,
}

impl JVal {
    fn as_i64(&self) -> Option<i64> {
        match self {
            JVal::Num(value) => Some(*value as i64),
            _ => None,
        }
    }

    fn as_str(&self) -> Option<&str> {
        match self {
            JVal::Str(value) => Some(value),
            _ => None,
        }
    }
}

struct HeaderParser<'a> {
    src: &'a str,
    pos: usize,
}

impl<'a> HeaderParser<'a> {
    fn new(src: &'a str) -> Self {
        Self { src, pos: 0 }
    }

    fn rest(&self) -> &'a str {
        &self.src[self.pos..]
    }

    fn skip_ws(&mut self) {
        while let Some(ch) = self.rest().chars().next() {
            if ch.is_whitespace() {
                self.pos += ch.len_utf8();
            } else {
                break;
            }
        }
    }

    fn peek(&self) -> Option<char> {
        self.rest().chars().next()
    }

    fn next(&mut self) -> Option<char> {
        let ch = self.peek()?;
        self.pos += ch.len_utf8();
        Some(ch)
    }

    fn expect(&mut self, want: char) -> Result<(), String> {
        match self.next() {
            Some(ch) if ch == want => Ok(()),
            Some(ch) => Err(format!("期望 {want:?}，实际 {ch:?}")),
            None => Err(format!("期望 {want:?}，输入提前结束")),
        }
    }

    fn parse_hex4(&mut self) -> Result<u32, String> {
        let mut value = 0u32;
        for _ in 0..4 {
            let ch = self.next().ok_or_else(|| "\\u 转义不完整".to_string())?;
            let digit = ch
                .to_digit(16)
                .ok_or_else(|| format!("\\u 转义含非法字符 {ch:?}"))?;
            value = value * 16 + digit;
        }
        Ok(value)
    }

    fn parse_string(&mut self) -> Result<String, String> {
        self.expect('"')?;
        let mut out = String::new();
        loop {
            let ch = self.next().ok_or_else(|| "字符串未闭合".to_string())?;
            if ch == '"' {
                break;
            }
            if ch == '\\' {
                let esc = self.next().ok_or_else(|| "转义不完整".to_string())?;
                match esc {
                    '"' => out.push('"'),
                    '\\' => out.push('\\'),
                    '/' => out.push('/'),
                    'b' => out.push('\u{0008}'),
                    'f' => out.push('\u{000C}'),
                    'n' => out.push('\n'),
                    'r' => out.push('\r'),
                    't' => out.push('\t'),
                    'u' => {
                        let code = self.parse_hex4()?;
                        if (0xD800..=0xDBFF).contains(&code) {
                            if self.peek() != Some('\\') {
                                return Err("孤立的代理对".to_string());
                            }
                            self.pos += 1;
                            if self.next() != Some('u') {
                                return Err("孤立的代理对".to_string());
                            }
                            let low = self.parse_hex4()?;
                            if !(0xDC00..=0xDFFF).contains(&low) {
                                return Err("非法代理对".to_string());
                            }
                            let combined = 0x10000 + ((code - 0xD800) << 10) + (low - 0xDC00);
                            let ch = char::from_u32(combined).ok_or_else(|| "非法码点".to_string())?;
                            out.push(ch);
                        } else {
                            let ch = char::from_u32(code).ok_or_else(|| "非法码点".to_string())?;
                            out.push(ch);
                        }
                    }
                    other => return Err(format!("未知转义 \\{other}")),
                }
            } else {
                out.push(ch);
            }
        }
        Ok(out)
    }

    fn parse_number(&mut self) -> Result<f64, String> {
        let start = self.pos;
        while let Some(ch) = self.peek() {
            if ch.is_ascii_digit() || matches!(ch, '-' | '+' | '.' | 'e' | 'E') {
                self.pos += 1;
            } else {
                break;
            }
        }
        self.src[start..self.pos]
            .parse::<f64>()
            .map_err(|_| format!("非法数字：{}", &self.src[start..self.pos]))
    }

    fn parse_literal(&mut self, word: &str) -> Result<(), String> {
        if self.rest().starts_with(word) {
            self.pos += word.len();
            Ok(())
        } else {
            Err(format!("非法字面量（期望 {word}）"))
        }
    }

    fn parse_value(&mut self) -> Result<JVal, String> {
        self.skip_ws();
        match self.peek() {
            Some('"') => Ok(JVal::Str(self.parse_string()?)),
            Some('t') => {
                self.parse_literal("true")?;
                Ok(JVal::Bool(true))
            }
            Some('f') => {
                self.parse_literal("false")?;
                Ok(JVal::Bool(false))
            }
            Some('n') => {
                self.parse_literal("null")?;
                Ok(JVal::Null)
            }
            Some(ch) if ch == '-' || ch.is_ascii_digit() => Ok(JVal::Num(self.parse_number()?)),
            Some(ch) => Err(format!("不支持的取值起始字符 {ch:?}")),
            None => Err("缺少取值".to_string()),
        }
    }

    fn parse_object(&mut self) -> Result<HashMap<String, JVal>, String> {
        let mut map = HashMap::new();
        self.skip_ws();
        self.expect('{')?;
        loop {
            self.skip_ws();
            match self.peek() {
                Some('}') => {
                    self.pos += 1;
                    break;
                }
                None => return Err("对象未闭合".to_string()),
                _ => {}
            }
            let key = self.parse_string()?;
            self.skip_ws();
            self.expect(':')?;
            let value = self.parse_value()?;
            map.insert(key, value);
            self.skip_ws();
            match self.peek() {
                Some(',') => {
                    self.pos += 1;
                }
                Some('}') => {
                    self.pos += 1;
                    break;
                }
                Some(ch) => return Err(format!("对象里出现意外字符 {ch:?}")),
                None => return Err("对象未闭合".to_string()),
            }
        }
        self.skip_ws();
        if self.pos != self.src.len() {
            return Err("请求头末尾有多余内容".to_string());
        }
        Ok(map)
    }
}

fn parse_header(line: &str) -> Result<HashMap<String, JVal>, String> {
    HeaderParser::new(line).parse_object()
}

// ── read 操作 ───────────────────────────────────────────────────────────────

/// 读文件 + 二进制探测 + 行裁剪 + 行号格式化（与 tools.mjs 的 read_file 输出一致）。
fn read_op(path: &str, offset: i64, limit: i64) -> String {
    let meta = match fs::metadata(path) {
        Ok(value) => value,
        Err(_) => return "{\"status\":\"missing\"}".to_string(),
    };
    if !meta.is_file() {
        return "{\"status\":\"not-file\"}".to_string();
    }
    let size = meta.len();
    if size > READ_LIMIT {
        return format!("{{\"status\":\"too-large\",\"size\":{size}}}");
    }
    let buffer = match fs::read(path) {
        Ok(value) => value,
        Err(_) => return "{\"status\":\"missing\"}".to_string(),
    };
    let probe_len = buffer.len().min(4096);
    if buffer[..probe_len].contains(&0u8) {
        return "{\"status\":\"binary\"}".to_string();
    }
    let text = String::from_utf8_lossy(&buffer);
    let lines: Vec<&str> = text.split('\n').collect();
    let total = lines.len();
    // JS：start0 = Math.max(0, (offset ?? 1) - 1)；end = Math.min(total, start0 + (limit ?? 200))
    let start0 = if offset <= 1 { 0usize } else { (offset - 1) as usize };
    let limit = if limit < 0 { 0usize } else { limit as usize };
    let end = start0.saturating_add(limit).min(total);

    let mut numbered = String::new();
    if start0 < end {
        for (index, line) in lines[start0..end].iter().enumerate() {
            if index > 0 {
                numbered.push('\n');
            }
            let number = (start0 + index + 1).to_string();
            for _ in number.len()..4 {
                numbered.push(' ');
            }
            numbered.push_str(&number);
            numbered.push_str("  ");
            numbered.push_str(line);
        }
    }
    format!(
        "{{\"status\":\"ok\",\"total\":{},\"start\":{},\"end\":{},\"output\":{}}}",
        total,
        start0 + 1,
        end,
        json_str(&numbered)
    )
}

// ── 常驻服务 ────────────────────────────────────────────────────────────────

fn read_payload<R: BufRead>(reader: &mut R, len: usize) -> Result<Vec<u8>, String> {
    let mut buffer = vec![0u8; len];
    reader
        .read_exact(&mut buffer)
        .map_err(|_| "读取请求负载失败".to_string())?;
    Ok(buffer)
}

fn handle_request<R: BufRead>(line: &str, reader: &mut R, started: Instant) -> String {
    let fields = match parse_header(line) {
        Ok(value) => value,
        Err(error) => {
            return format!(
                "{{\"id\":0,\"ok\":false,\"error\":{}}}",
                json_str(&format!("请求头解析失败：{error}"))
            );
        }
    };
    let id = fields.get("id").and_then(JVal::as_i64).unwrap_or(0);
    let op = fields.get("op").and_then(JVal::as_str).unwrap_or("");
    let response = match op {
        "diff" => {
            let before_len = fields.get("beforeLen").and_then(JVal::as_i64).unwrap_or(0).max(0) as usize;
            let after_len = fields.get("afterLen").and_then(JVal::as_i64).unwrap_or(0).max(0) as usize;
            let path = fields.get("path").and_then(JVal::as_str).unwrap_or("").to_string();
            let mut buffer = match read_payload(reader, before_len.saturating_add(after_len)) {
                Ok(value) => value,
                Err(error) => {
                    return format!("{{\"id\":{id},\"ok\":false,\"error\":{}}}", json_str(&error));
                }
            };
            let after_bytes = buffer.split_off(before_len);
            let before = String::from_utf8_lossy(&buffer);
            let after = String::from_utf8_lossy(&after_bytes);
            let change = compute_change(&before, &after, &path);
            format!("{{\"id\":{id},\"ok\":true,\"result\":{}}}", change_to_json(&change))
        }
        "read" => {
            let path = fields.get("path").and_then(JVal::as_str).unwrap_or("").to_string();
            let offset = fields.get("offset").and_then(JVal::as_i64).unwrap_or(1);
            let limit = fields.get("limit").and_then(JVal::as_i64).unwrap_or(200);
            let result = read_op(&path, offset, limit);
            format!("{{\"id\":{id},\"ok\":true,\"result\":{result}}}")
        }
        other => format!(
            "{{\"id\":{id},\"ok\":false,\"error\":{}}}",
            json_str(&format!("未知操作：{other}"))
        ),
    };
    if env::var_os("AGENTCORE_DEBUG").is_some() {
        eprintln!("[agentcore] op={op} elapsed={}ms", started.elapsed().as_millis());
    }
    response
}

fn serve() -> i32 {
    let stdin = io::stdin();
    let mut reader = BufReader::new(stdin.lock());
    let stdout = io::stdout();
    let mut writer = BufWriter::new(stdout.lock());
    loop {
        let mut header = String::new();
        match reader.read_line(&mut header) {
            Ok(0) => break,
            Ok(_) => {}
            Err(_) => break,
        }
        let line = header.trim();
        if line.is_empty() {
            continue;
        }
        let started = Instant::now();
        let response = handle_request(line, &mut reader, started);
        if writeln!(writer, "{response}").is_err() {
            break;
        }
        if writer.flush().is_err() {
            break;
        }
    }
    0
}

// ── 一次性 CLI ──────────────────────────────────────────────────────────────

fn usage() -> String {
    [
        "用法：",
        "  agentcore --serve                                 常驻服务（stdin 帧请求，stdout 行 JSON）",
        "  agentcore diff --before-file <a> --after-file <b> [--path <rel>]",
        "  agentcore read --path <abs> [--offset N] [--limit N]",
        "  agentcore --version",
    ]
    .join("\n")
}

fn read_file_lossy(path: &str) -> Result<String, String> {
    let bytes = fs::read(path).map_err(|error| format!("读取失败 {path}：{error}"))?;
    Ok(String::from_utf8_lossy(&bytes).into_owned())
}

fn take_flag(args: &[String], name: &str) -> Option<String> {
    let mut index = 0usize;
    while index < args.len() {
        if args[index] == name {
            return args.get(index + 1).cloned();
        }
        index += 1;
    }
    None
}

fn run_once(args: &[String]) -> i32 {
    let cmd = args.first().map(String::as_str).unwrap_or("");
    let rest = &args[1..];
    match cmd {
        "diff" => {
            let before_file = match take_flag(rest, "--before-file") {
                Some(value) => value,
                None => {
                    eprintln!("diff 缺少 --before-file\n{}", usage());
                    return 2;
                }
            };
            let after_file = match take_flag(rest, "--after-file") {
                Some(value) => value,
                None => {
                    eprintln!("diff 缺少 --after-file\n{}", usage());
                    return 2;
                }
            };
            let path = take_flag(rest, "--path").unwrap_or_default();
            let before = match read_file_lossy(&before_file) {
                Ok(value) => value,
                Err(error) => {
                    eprintln!("{error}");
                    return 2;
                }
            };
            let after = match read_file_lossy(&after_file) {
                Ok(value) => value,
                Err(error) => {
                    eprintln!("{error}");
                    return 2;
                }
            };
            let change = compute_change(&before, &after, &path);
            println!("{}", change_to_json(&change));
            0
        }
        "read" => {
            let path = match take_flag(rest, "--path") {
                Some(value) => value,
                None => {
                    eprintln!("read 缺少 --path\n{}", usage());
                    return 2;
                }
            };
            let offset = take_flag(rest, "--offset")
                .and_then(|value| value.parse::<i64>().ok())
                .unwrap_or(1);
            let limit = take_flag(rest, "--limit")
                .and_then(|value| value.parse::<i64>().ok())
                .unwrap_or(200);
            println!("{}", read_op(&path, offset, limit));
            0
        }
        other => {
            eprintln!("未知子命令：{other}\n{}", usage());
            2
        }
    }
}

fn main() {
    let args: Vec<String> = env::args().skip(1).collect();
    let code = match args.first().map(String::as_str) {
        Some("--serve") => serve(),
        Some("--version") => {
            println!("agentcore {VERSION}");
            0
        }
        Some("-h") | Some("--help") => {
            println!("{}", usage());
            0
        }
        Some(_) => run_once(&args),
        None => {
            eprintln!("{}", usage());
            2
        }
    };
    process::exit(code);
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    #[test]
    fn header_parser_reads_scalars() {
        let parsed = parse_header(
            r#"{"id":7,"op":"diff","path":"src/中文.ts","beforeLen":12,"afterLen":0,"flag":true,"x":null}"#,
        )
        .unwrap();
        assert_eq!(parsed.get("id").and_then(JVal::as_i64), Some(7));
        assert_eq!(parsed.get("op").and_then(JVal::as_str), Some("diff"));
        assert_eq!(parsed.get("path").and_then(JVal::as_str), Some("src/中文.ts"));
        assert_eq!(parsed.get("beforeLen").and_then(JVal::as_i64), Some(12));
        assert_eq!(parsed.get("flag"), Some(&JVal::Bool(true)));
        assert_eq!(parsed.get("x"), Some(&JVal::Null));
    }

    #[test]
    fn header_parser_handles_escapes_and_rejects_garbage() {
        let parsed = parse_header(r#"{"path":"a\"b\\c\nd\u4e2d\ud83d\ude00"}"#).unwrap();
        assert_eq!(parsed.get("path").and_then(JVal::as_str), Some("a\"b\\c\nd中😀"));
        assert!(parse_header("not json").is_err());
        assert!(parse_header(r#"{"id":1"#).is_err());
        assert!(parse_header(r#"{"id":1} extra"#).is_err());
    }

    #[test]
    fn json_escape_matches_js() {
        assert_eq!(json_str("a\"b\\c\nd\te"), "\"a\\\"b\\\\c\\nd\\te\"");
        assert_eq!(json_str("\u{0001}"), "\"\\u0001\"");
        assert_eq!(json_str("中文"), "\"中文\"");
    }

    #[test]
    fn serve_handles_diff_rebuild_read_in_sequence() {
        let before = "a\nb\nc\n";
        let after = "a\nB\nc\nd\n";
        let mut input: Vec<u8> = Vec::new();
        let header = format!(
            "{{\"id\":1,\"op\":\"diff\",\"path\":\"x.txt\",\"beforeLen\":{},\"afterLen\":{}}}\n",
            before.len(),
            after.len()
        );
        input.extend_from_slice(header.as_bytes());
        input.extend_from_slice(before.as_bytes());
        input.extend_from_slice(after.as_bytes());
        let mut reader = BufReader::new(Cursor::new(input));
        let mut line = String::new();
        reader.read_line(&mut line).unwrap();
        let response = handle_request(line.trim(), &mut reader, Instant::now());
        assert!(response.contains("\"ok\":true"));
        assert!(response.contains("\"additions\":2"));
        assert!(response.contains("\"deletions\":1"));
        // 读到的请求头被消耗完，后续读应到达 EOF
        let mut rest = String::new();
        assert_eq!(reader.read_line(&mut rest).unwrap(), 0);
    }

    #[test]
    fn read_op_clamps_and_numbers() {
        let dir = env::temp_dir().join(format!("agentcore-test-{}", process::id()));
        fs::create_dir_all(&dir).unwrap();
        let file = dir.join("sample.txt");
        fs::write(&file, "one\ntwo\nthree\nfour\n").unwrap();
        let path = file.to_string_lossy().to_string();

        let all = read_op(&path, 1, 200);
        assert!(all.contains("\"status\":\"ok\""));
        assert!(all.contains("\"total\":5"), "{all}");
        assert!(all.contains("   1  one\\n   2  two"), "{all}");

        let slice = read_op(&path, 2, 2);
        assert!(slice.contains("\"start\":2"), "{slice}");
        assert!(slice.contains("\"end\":3"), "{slice}");
        assert!(slice.contains("   2  two\\n   3  three"), "{slice}");
        assert!(!slice.contains("four"));

        let beyond = read_op(&path, 99, 10);
        assert!(beyond.contains("\"start\":99"), "{beyond}");
        assert!(beyond.contains("\"end\":5"), "{beyond}");

        let binary = dir.join("bin.dat");
        fs::write(&binary, [0u8, 1, 2, 3]).unwrap();
        assert!(read_op(&binary.to_string_lossy(), 1, 10).contains("\"status\":\"binary\""));

        assert!(read_op(&dir.to_string_lossy(), 1, 10).contains("\"status\":\"not-file\""));
        assert!(read_op(&dir.join("missing").to_string_lossy(), 1, 10).contains("\"status\":\"missing\""));

        let _ = fs::remove_dir_all(&dir);
    }
}
