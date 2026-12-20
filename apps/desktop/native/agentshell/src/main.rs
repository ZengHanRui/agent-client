//! agentshell —— AGENT 桌面端内置的完整 shell（仅用 std）。
//!
//! 三种运行模式：
//!   1. 一次性执行：`agentshell -c "<command>" --cwd "<dir>" [--timeout-ms <N>]`
//!      stdout 只输出一行 JSON：{"ok":true,"exitCode":..,"stdout":..,"stderr":..,"timedOut":..,"elapsedMs":..,"cwd":..}
//!   2. 服务模式：`agentshell --serve --cwd "<dir>" [--timeout-ms <N>]`
//!      stdin 逐行读命令，每条输出一行 JSON 并 flush；`exit` 或 EOF 退出。
//!   3. 交互 REPL：`agentshell`（无参数），提示符 `agentshell <cwd>> `。

mod exec;
mod expand;
mod lexer;
mod parser;

use std::io::{self, BufRead, BufReader, Write};
use std::path::PathBuf;
use std::process;

use exec::{clean_path, clean_path_str, run_line, LineResult, Shell};

fn json_escape(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    out.push('"');
    for c in s.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            '\u{08}' => out.push_str("\\b"),
            '\u{0c}' => out.push_str("\\f"),
            c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

fn result_json(res: &LineResult, cwd: &str) -> String {
    format!(
        "{{\"ok\":true,\"exitCode\":{},\"stdout\":{},\"stderr\":{},\"timedOut\":{},\"elapsedMs\":{},\"cwd\":{}}}",
        res.exit_code,
        json_escape(&res.stdout),
        json_escape(&res.stderr),
        if res.timed_out { "true" } else { "false" },
        res.elapsed_ms,
        json_escape(cwd)
    )
}

fn error_json(msg: &str) -> String {
    format!("{{\"ok\":false,\"error\":{}}}", json_escape(msg))
}

fn usage_error(msg: &str) -> ! {
    eprintln!("agentshell: {}", msg);
    eprintln!("usage:");
    eprintln!("  agentshell -c \"<command>\" [--cwd <dir>] [--timeout-ms <ms>]");
    eprintln!("  agentshell --serve [--cwd <dir>] [--timeout-ms <ms>]");
    eprintln!("  agentshell [--cwd <dir>] [--timeout-ms <ms>]");
    process::exit(2);
}

struct Options {
    command: Option<String>,
    serve: bool,
    cwd: Option<String>,
    timeout_ms: u64,
}

fn parse_args(args: &[String]) -> Options {
    let mut opts = Options {
        command: None,
        serve: false,
        cwd: None,
        timeout_ms: 30000,
    };
    let mut i = 0usize;
    while i < args.len() {
        let a = args[i].as_str();
        if a == "-c" {
            if i + 1 >= args.len() {
                usage_error("option -c requires a command argument");
            }
            if opts.command.is_some() {
                usage_error("option -c specified more than once");
            }
            opts.command = Some(args[i + 1].clone());
            i += 2;
        } else if let Some(v) = a.strip_prefix("--cwd=") {
            opts.cwd = Some(v.to_string());
            i += 1;
        } else if a == "--cwd" {
            if i + 1 >= args.len() {
                usage_error("option --cwd requires a directory argument");
            }
            opts.cwd = Some(args[i + 1].clone());
            i += 2;
        } else if let Some(v) = a.strip_prefix("--timeout-ms=") {
            opts.timeout_ms = parse_timeout(v);
            i += 1;
        } else if a == "--timeout-ms" {
            if i + 1 >= args.len() {
                usage_error("option --timeout-ms requires a number");
            }
            opts.timeout_ms = parse_timeout(&args[i + 1]);
            i += 2;
        } else if a == "--serve" {
            opts.serve = true;
            i += 1;
        } else if a == "-h" || a == "--help" {
            println!("agentshell - built-in shell for AGENT desktop");
            println!("usage:");
            println!("  agentshell -c \"<command>\" [--cwd <dir>] [--timeout-ms <ms>]");
            println!("  agentshell --serve [--cwd <dir>] [--timeout-ms <ms>]");
            println!("  agentshell [--cwd <dir>] [--timeout-ms <ms>]");
            process::exit(0);
        } else {
            usage_error(&format!("unknown argument: {}", a));
        }
    }
    if opts.command.is_some() && opts.serve {
        usage_error("options -c and --serve cannot be used together");
    }
    opts
}

fn parse_timeout(v: &str) -> u64 {
    match v.trim().parse::<u64>() {
        Ok(n) => n,
        Err(_) => usage_error(&format!("invalid --timeout-ms value: {}", v)),
    }
}

fn resolve_cwd(arg: Option<&str>) -> Result<PathBuf, String> {
    match arg {
        Some(dir) => {
            let p = PathBuf::from(dir);
            let abs = if p.is_absolute() {
                p
            } else {
                match std::env::current_dir() {
                    Ok(c) => c.join(p),
                    Err(e) => return Err(format!("cannot resolve current directory: {}", e)),
                }
            };
            match std::fs::canonicalize(&abs) {
                Ok(c) => {
                    let cleaned = clean_path(&c);
                    if !cleaned.is_dir() {
                        return Err(format!("cwd is not a directory: {}", dir));
                    }
                    Ok(cleaned)
                }
                Err(e) => Err(format!("cwd does not exist: {} ({})", dir, e)),
            }
        }
        None => match std::env::current_dir() {
            Ok(c) => Ok(clean_path(&c)),
            Err(e) => Err(format!("cannot determine current directory: {}", e)),
        },
    }
}

fn run_once(shell: &mut Shell, line: &str, timeout_ms: u64) -> String {
    let res = run_line(shell, line, timeout_ms);
    let cwd = clean_path_str(&shell.cwd);
    result_json(&res, &cwd)
}

fn mode_oneshot(shell: &mut Shell, command: &str, timeout_ms: u64) -> ! {
    let line = run_once(shell, command, timeout_ms);
    let mut stdout = io::stdout();
    let _ = writeln!(stdout, "{}", line);
    let _ = stdout.flush();
    process::exit(0);
}

fn mode_serve(shell: &mut Shell, timeout_ms: u64) -> ! {
    let stdin = io::stdin();
    let mut reader = BufReader::new(stdin.lock());
    let stdout_handle = io::stdout();
    loop {
        let mut buf = String::new();
        let n = match reader.read_line(&mut buf) {
            Ok(n) => n,
            Err(_) => break,
        };
        if n == 0 {
            break;
        }
        let line = buf.trim_end_matches(['\r', '\n']);
        if line.trim().is_empty() {
            continue;
        }
        let out = run_once(shell, line, timeout_ms);
        {
            let mut out_lock = stdout_handle.lock();
            if writeln!(out_lock, "{}", out).is_err() {
                break;
            }
            if out_lock.flush().is_err() {
                break;
            }
        }
        if shell.should_exit.is_some() {
            break;
        }
    }
    process::exit(0);
}

fn mode_repl(shell: &mut Shell, timeout_ms: u64) -> ! {
    let stdin = io::stdin();
    let mut reader = BufReader::new(stdin.lock());
    loop {
        print!("agentshell {}> ", clean_path_str(&shell.cwd));
        let _ = io::stdout().flush();
        let mut buf = String::new();
        let n = match reader.read_line(&mut buf) {
            Ok(n) => n,
            Err(_) => break,
        };
        if n == 0 {
            println!();
            break;
        }
        let line = buf.trim_end_matches(['\r', '\n']);
        if line.trim().is_empty() {
            continue;
        }
        let res = run_line(shell, line, timeout_ms);
        if !res.stdout.is_empty() {
            let mut o = io::stdout();
            let _ = o.write_all(res.stdout.as_bytes());
            let _ = o.flush();
        }
        if !res.stderr.is_empty() {
            let mut e = io::stderr();
            let _ = e.write_all(res.stderr.as_bytes());
            let _ = e.flush();
        }
        if shell.should_exit.is_some() {
            break;
        }
    }
    match shell.should_exit {
        Some(code) => process::exit(code),
        None => process::exit(0),
    }
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let opts = parse_args(&args);

    let cwd = match resolve_cwd(opts.cwd.as_deref()) {
        Ok(c) => c,
        Err(msg) => {
            if opts.command.is_some() || opts.serve {
                println!("{}", error_json(&msg));
                let _ = io::stdout().flush();
                process::exit(0);
            } else {
                eprintln!("agentshell: {}", msg);
                process::exit(2);
            }
        }
    };

    let mut shell = Shell::new(cwd);

    if let Some(cmd) = opts.command {
        mode_oneshot(&mut shell, &cmd, opts.timeout_ms);
    } else if opts.serve {
        mode_serve(&mut shell, opts.timeout_ms);
    } else {
        mode_repl(&mut shell, opts.timeout_ms);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::exec::{is_builtin, run_line, Shell};
    use crate::expand::{
        expand_glob, expand_word, is_valid_name, match_segment, split_assignment,
    };
    use crate::lexer::{lex, Piece, RedirOp, Token};
    use crate::parser::parse;

    fn word_text(w: &lexer::Word) -> String {
        let mut s = String::new();
        for p in &w.pieces {
            match p {
                Piece::Lit { text, .. } => s.push_str(text),
                Piece::Var(n, _) => {
                    s.push('$');
                    s.push_str(n);
                }
            }
        }
        s
    }

    fn w_at(line: &str, idx: usize) -> lexer::Word {
        let toks = lex(line).unwrap();
        match &toks[idx] {
            Token::Word(w) => w.clone(),
            other => panic!("expected word at {} in {:?}, got {:?}", idx, line, other),
        }
    }

    fn w0(line: &str) -> lexer::Word {
        w_at(line, 0)
    }

    fn w1(line: &str) -> lexer::Word {
        w_at(line, 1)
    }

    fn words_of(line: &str) -> Vec<String> {
        let toks = lex(line).unwrap();
        toks.into_iter()
            .filter_map(|t| match t {
                Token::Word(w) => Some(word_text(&w)),
                _ => None,
            })
            .collect()
    }

    fn test_shell() -> Shell {
        let mut sh = Shell::new(std::env::current_dir().unwrap());
        sh.set_var("AGENT_TEST_VAR", "hello");
        sh
    }

    #[test]
    fn lex_words_and_operators() {
        let toks = lex("echo a  b | tr x y && pwd || false ; ls").unwrap();
        assert_eq!(toks.len(), 13);
        assert!(matches!(toks[0], Token::Word(_)));
        assert_eq!(toks[3], Token::Pipe);
        assert_eq!(toks[7], Token::And);
        assert_eq!(toks[9], Token::Or);
        assert_eq!(toks[11], Token::Semi);
    }

    #[test]
    fn lex_quotes_and_escapes() {
        assert_eq!(
            words_of(r#"echo 'a b' "c d" e\ f"#),
            vec!["echo", "a b", "c d", "e f"]
        );
        // 单引号内全字面量
        assert_eq!(words_of(r#"echo 'a$VAR\n'"#), vec!["echo", "a$VAR\\n"]);
        // 双引号内转义
        assert_eq!(
            words_of(r#"echo "a\nb\tc\"d\\e\$f""#),
            vec!["echo", "a\nb\tc\"d\\e$f"]
        );
        // 空引号产生空参数
        let toks = lex(r#"echo "" ''"#).unwrap();
        assert_eq!(toks.len(), 3);
        if let Token::Word(w) = &toks[1] {
            assert!(w.pieces.is_empty());
        } else {
            panic!("expected empty word");
        }
    }

    #[test]
    fn lex_comment_only_at_word_start() {
        assert_eq!(words_of("echo hi # this is comment"), vec!["echo", "hi"]);
        assert_eq!(words_of("echo a#b"), vec!["echo", "a#b"]);
        let toks = lex("# whole line comment").unwrap();
        assert!(toks.is_empty());
    }

    #[test]
    fn lex_redirections() {
        let toks = lex("echo a > out.txt >> log.txt < in.txt 2> err.txt 2>> err2.txt 2>&1 &> all.txt").unwrap();
        let redirs: Vec<RedirOp> = toks
            .iter()
            .filter_map(|t| match t {
                Token::Redir(op) => Some(*op),
                _ => None,
            })
            .collect();
        assert_eq!(
            redirs,
            vec![
                RedirOp::Out,
                RedirOp::Append,
                RedirOp::In,
                RedirOp::ErrOut,
                RedirOp::ErrAppend,
                RedirOp::ErrToOut,
                RedirOp::BothOut,
            ]
        );
    }

    #[test]
    fn lex_unterminated_quotes_error() {
        assert!(lex("echo 'abc").is_err());
        assert!(lex("echo \"abc").is_err());
        assert!(lex("echo ${VAR").is_err());
        assert!(lex("echo a & b").is_err());
    }

    #[test]
    fn expand_variables() {
        let mut sh = test_shell();
        sh.last_exit = 7;
        assert_eq!(expand_word(&w1("echo $AGENT_TEST_VAR"), &sh), "hello");
        assert_eq!(expand_word(&w1("echo ${AGENT_TEST_VAR}!"), &sh), "hello!");
        assert_eq!(expand_word(&w1("echo $?"), &sh), "7");
        assert_eq!(expand_word(&w1("echo $UNDEFINED_XYZ"), &sh), "");
        assert_eq!(expand_word(&w1("echo $PWD"), &sh), clean_path_str(&sh.cwd));
        assert_eq!(expand_word(&w1(r#"echo "$AGENT_TEST_VAR-x""#), &sh), "hello-x");
        assert_eq!(expand_word(&w1(r#"echo '$AGENT_TEST_VAR'"#), &sh), "$AGENT_TEST_VAR");
    }

    #[test]
    fn expand_tilde() {
        let mut sh = test_shell();
        sh.set_var("HOME", "/home/tester");
        assert_eq!(expand_word(&w1("echo ~"), &sh), "/home/tester");
        assert_eq!(expand_word(&w1("echo ~/sub"), &sh), "/home/tester/sub");
        assert_eq!(expand_word(&w1("echo ~user"), &sh), "~user");
        assert_eq!(expand_word(&w1("echo '~'"), &sh), "~");
        assert_eq!(expand_word(&w1("echo a~b"), &sh), "a~b");
    }

    #[test]
    fn expand_double_quote_escape_and_vars() {
        let mut sh = test_shell();
        sh.set_var("X", "1");
        let w = lex(r#"echo "\$X=$X\n""#).unwrap();
        if let Token::Word(w) = &w[1] {
            assert_eq!(expand_word(w, &sh), "$X=1\n");
        } else {
            panic!();
        }
    }

    #[test]
    fn glob_basics() {
        let dir = std::env::temp_dir().join(format!("agentshell_test_glob_{}", process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("sub")).unwrap();
        std::fs::write(dir.join("a.txt"), "a").unwrap();
        std::fs::write(dir.join("b.txt"), "b").unwrap();
        std::fs::write(dir.join("c.log"), "c").unwrap();
        std::fs::write(dir.join("sub").join("d.txt"), "d").unwrap();

        let mut sh = Shell::new(dir.clone());
        assert_eq!(
            expand_glob(&w0("*.txt"), &sh),
            vec!["a.txt", "b.txt"]
        );
        assert_eq!(expand_glob(&w0("?.log"), &sh), vec!["c.log"]);
        assert_eq!(
            expand_glob(&w0("[ab].txt"), &sh),
            vec!["a.txt", "b.txt"]
        );
        assert_eq!(
            expand_glob(&w0("[!a].txt"), &sh),
            vec!["b.txt"]
        );
        assert_eq!(
            expand_glob(&w0("sub/*.txt"), &sh),
            vec!["sub\\d.txt".to_string().replace('\\', &std::path::MAIN_SEPARATOR.to_string())]
        );
        // 无匹配保持字面量
        assert_eq!(expand_glob(&w0("*.nope"), &sh), vec!["*.nope"]);
        // 引号内的 * 不展开
        assert_eq!(expand_glob(&w0("\"*.txt\""), &sh), vec!["*.txt"]);
        // 转义后的 * 不展开
        assert_eq!(expand_glob(&w0(r"\*.txt"), &sh), vec!["*.txt"]);
        let _ = std::fs::remove_dir_all(&dir);
        let _ = &mut sh;
    }

    #[test]
    fn glob_segment_match() {
        let pat = |s: &str| -> Vec<(char, bool)> { s.chars().map(|c| (c, true)).collect() };
        let chars = |s: &str| -> Vec<char> { s.chars().collect() };
        assert!(match_segment(&pat("*.txt"), &chars("abc.txt")));
        assert!(!match_segment(&pat("*.txt"), &chars("abc.log")));
        assert!(match_segment(&pat("a?c"), &chars("abc")));
        assert!(!match_segment(&pat("a?c"), &chars("ac")));
        assert!(match_segment(&pat("[a-c]x"), &chars("bx")));
        assert!(!match_segment(&pat("[a-c]x"), &chars("dx")));
        assert!(match_segment(&pat("a*b*c"), &chars("aXXbYYc")));
    }

    #[test]
    fn parse_pipeline_and_redirs() {
        let toks = lex("cat a.txt | grep x > out.txt 2>&1 | wc -l").unwrap();
        let list = parse(&toks).unwrap();
        assert_eq!(list.items.len(), 1);
        let pl = &list.items[0].first;
        assert_eq!(pl.segments.len(), 3);
        assert_eq!(pl.segments[1].redirs.len(), 2);
        assert_eq!(pl.segments[1].redirs[0].kind, RedirOp::Out);
        assert_eq!(pl.segments[1].redirs[1].kind, RedirOp::ErrToOut);
        assert!(pl.segments[1].redirs[1].target.is_none());
    }

    #[test]
    fn parse_andor_semi() {
        let toks = lex("a && b || c; d; e").unwrap();
        let list = parse(&toks).unwrap();
        assert_eq!(list.items.len(), 3);
        assert_eq!(list.items[0].rest.len(), 2);
        assert_eq!(list.items[0].rest[0].0, parser::AndOrOp::And);
        assert_eq!(list.items[0].rest[1].0, parser::AndOrOp::Or);
    }

    #[test]
    fn parse_errors() {
        assert!(parse(&lex("| echo").unwrap()).is_err());
        assert!(parse(&lex("echo a |").unwrap()).is_err());
        assert!(parse(&lex("echo a &&").unwrap()).is_err());
        assert!(parse(&lex("echo a >").unwrap()).is_err());
        assert!(parse(&lex("echo a ||").unwrap()).is_err());
    }

    #[test]
    fn assignment_detection() {
        let toks = lex("FOO=bar BAZ=\"x y\" echo hi").unwrap();
        let (n1, v1) = split_assignment(match &toks[0] {
            Token::Word(w) => w,
            _ => panic!(),
        })
        .unwrap();
        assert_eq!(n1, "FOO");
        assert_eq!(word_text(&v1), "bar");
        let sh = test_shell();
        assert_eq!(expand_word(&v1, &sh), "bar");
        assert!(split_assignment(match &toks[3] {
            Token::Word(w) => w,
            _ => panic!(),
        })
        .is_none());
        assert!(is_valid_name("FOO_1"));
        assert!(!is_valid_name("1FOO"));
        assert!(!is_valid_name("FO-O"));
        // 引号开头的等号不是赋值
        let t = lex("\"FOO=bar\"").unwrap();
        if let Token::Word(w) = &t[0] {
            assert!(split_assignment(w).is_none());
        }
    }

    #[test]
    fn run_line_pipeline_exit_code_and_and_or() {
        let mut sh = test_shell();
        // 管道退出码取最后一段
        let r = run_line(&mut sh, "false | true", 5000);
        assert_eq!(r.exit_code, 0);
        let r = run_line(&mut sh, "true | false", 5000);
        assert_eq!(r.exit_code, 1);
        // && / || 短路
        let r = run_line(&mut sh, "echo a && echo b", 5000);
        assert_eq!(r.stdout, "a\nb\n");
        let r = run_line(&mut sh, "false && echo no || echo yes", 5000);
        assert_eq!(r.stdout, "yes\n");
        assert_eq!(r.exit_code, 0);
        let r = run_line(&mut sh, "false; echo $?", 5000);
        assert_eq!(r.stdout, "1\n");
        // 内建在管道里写到管道
        let r = run_line(&mut sh, "echo hello | tr a-z A-Z", 5000);
        assert_eq!(r.stdout.trim(), "HELLO");
    }

    #[test]
    fn run_line_redirection_builtin() {
        let dir = std::env::temp_dir().join(format!("agentshell_test_redir_{}", process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let mut sh = Shell::new(dir.clone());
        let r = run_line(
            &mut sh,
            "echo a > out.txt && echo b >> out.txt && cat out.txt",
            5000,
        );
        assert_eq!(r.exit_code, 0, "stderr: {}", r.stderr);
        assert_eq!(r.stdout, "a\nb\n");
        // 2> 捕获 stderr
        let r = run_line(&mut sh, "cd /definitely/not/exist 2> err.txt; cat err.txt", 5000);
        assert!(!r.stdout.is_empty());
        assert!(r.stdout.contains("no such file"));
        // 2>&1 合并
        let r = run_line(&mut sh, "cd /definitely/not/exist 2>&1", 5000);
        assert!(r.stdout.contains("no such file"));
        assert_eq!(r.stderr, "");
        // 输入重定向
        let r = run_line(&mut sh, "echo hi > in.txt; cat < in.txt", 5000);
        assert_eq!(r.stdout, "hi\n");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn run_line_cd_and_env() {
        let dir = std::env::temp_dir().join(format!("agentshell_test_cd_{}", process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("sub")).unwrap();
        let dir = std::fs::canonicalize(&dir).unwrap();
        let mut sh = Shell::new(dir.clone());
        let r = run_line(&mut sh, "cd sub && pwd", 5000);
        assert_eq!(r.exit_code, 0);
        assert_eq!(r.stdout.trim(), clean_path_str(&dir.join("sub")));
        assert_eq!(clean_path_str(&sh.cwd), clean_path_str(&dir.join("sub")));
        let r = run_line(&mut sh, "cd -", 5000);
        assert_eq!(r.exit_code, 0);
        assert_eq!(clean_path_str(&sh.cwd), clean_path_str(&dir));
        // 前缀赋值只对该命令生效
        let r = run_line(&mut sh, "FOO_ONLY=1 env", 5000);
        assert!(r.stdout.contains("FOO_ONLY=1"));
        let r = run_line(&mut sh, "echo [$FOO_ONLY]", 5000);
        assert_eq!(r.stdout, "[]\n");
        // export / unset
        let r = run_line(&mut sh, "export K1=v1; echo $K1; unset K1; echo [$K1]", 5000);
        assert_eq!(r.stdout, "v1\n[]\n");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn run_line_mkdir_builtin() {
        let dir = std::env::temp_dir().join(format!("agentshell_test_mkdir_{}", process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let dir = std::fs::canonicalize(&dir).unwrap();
        let mut sh = Shell::new(dir.clone());

        // -p 递归创建（这是 AI 最常用的写法；以前回落系统命令解释器会把 -p 当成目录名）
        let r = run_line(&mut sh, "mkdir -p hostboost/src", 5000);
        assert_eq!(r.exit_code, 0, "stderr={}", r.stderr);
        assert!(dir.join("hostboost").join("src").is_dir());
        assert!(!dir.join("-p").exists(), "-p 不能被当成目录名");

        // -p 对已存在目录不报错
        let r = run_line(&mut sh, "mkdir -p hostboost/src", 5000);
        assert_eq!(r.exit_code, 0);
        assert_eq!(r.stderr, "");

        // 不带 -p 且已存在 → 报错退出 1
        let r = run_line(&mut sh, "mkdir hostboost", 5000);
        assert_eq!(r.exit_code, 1);
        assert!(r.stderr.contains("File exists"), "stderr={}", r.stderr);

        // 多个路径一次创建
        let r = run_line(&mut sh, "mkdir one two", 5000);
        assert_eq!(r.exit_code, 0);
        assert!(dir.join("one").is_dir() && dir.join("two").is_dir());

        // 缺父目录且无 -p → 报错
        let r = run_line(&mut sh, "mkdir missing/child", 5000);
        assert_eq!(r.exit_code, 1);
        assert!(r.stderr.contains("No such file"), "stderr={}", r.stderr);

        // 参数错误
        let r = run_line(&mut sh, "mkdir", 5000);
        assert_eq!(r.exit_code, 1);
        assert!(r.stderr.contains("missing operand"));
        let r = run_line(&mut sh, "mkdir -z foo", 5000);
        assert_eq!(r.exit_code, 1);
        assert!(r.stderr.contains("invalid option"));
        assert!(!dir.join("foo").exists());

        // 建完能 cd 进去
        let r = run_line(&mut sh, "cd hostboost/src && pwd", 5000);
        assert_eq!(r.exit_code, 0);
        assert_eq!(r.stdout.trim(), clean_path_str(&dir.join("hostboost").join("src")));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn run_line_exit_and_type() {
        let mut sh = test_shell();
        let r = run_line(&mut sh, "echo hi && exit 3", 5000);
        assert_eq!(r.exit_code, 3);
        assert_eq!(r.stdout, "hi\n");
        assert_eq!(sh.should_exit, Some(3));
        let r = run_line(&mut sh, "echo after", 5000);
        assert_eq!(r.exit_code, 0); // exit 标记由调用方处理

        let mut sh = test_shell();
        let r = run_line(&mut sh, "type echo", 5000);
        assert!(r.stdout.contains("is a shell builtin"));
        let r = run_line(&mut sh, "type definitely_not_a_cmd_xyz", 5000);
        assert_eq!(r.exit_code, 1);
        assert!(r.stderr.contains("not found"));
        assert!(is_builtin("echo") && is_builtin("cd") && !is_builtin("tr"));
    }

    #[test]
    fn run_line_type_file_mode_windows() {
        if !cfg!(windows) {
            return;
        }
        let dir = std::env::temp_dir().join(format!("agentshell_test_type_{}", process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("a.txt"), "line1\nline2\n").unwrap();
        std::fs::write(dir.join("b.txt"), "second\n").unwrap();
        let mut sh = Shell::new(std::fs::canonicalize(&dir).unwrap());
        // 文件存在 -> 打印内容（多文件拼接）
        let r = run_line(&mut sh, "type a.txt", 5000);
        assert_eq!(r.exit_code, 0, "stderr: {}", r.stderr);
        assert_eq!(r.stdout, "line1\nline2\n");
        let r = run_line(&mut sh, "type a.txt b.txt", 5000);
        assert_eq!(r.exit_code, 0);
        assert_eq!(r.stdout, "line1\nline2\nsecond\n");
        // 重定向 / 管道走内建输出流
        let r = run_line(&mut sh, "type a.txt > copy.txt; type copy.txt", 5000);
        assert_eq!(r.exit_code, 0, "stderr: {}", r.stderr);
        assert_eq!(r.stdout, "line1\nline2\n");
        // 文件不存在且不是命令 -> 描述命令行为（未找到）
        let r = run_line(&mut sh, "type missing.txt", 5000);
        assert_eq!(r.exit_code, 1);
        assert!(r.stderr.contains("not found"));
        // 命令名仍可描述
        let r = run_line(&mut sh, "type echo", 5000);
        assert_eq!(r.exit_code, 0);
        assert!(r.stdout.contains("is a shell builtin"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn run_line_syntax_error() {
        let mut sh = test_shell();
        let r = run_line(&mut sh, "echo 'unterminated", 5000);
        assert_eq!(r.exit_code, 2);
        assert!(r.stderr.contains("syntax error"));
        assert!(!r.timed_out);
    }

    #[test]
    fn json_escape_works() {
        assert_eq!(json_escape("a\"b\\c\nd\te"), "\"a\\\"b\\\\c\\nd\\te\"");
        assert_eq!(json_escape("\u{01}"), "\"\\u0001\"");
        assert_eq!(error_json("x"), "{\"ok\":false,\"error\":\"x\"}");
    }

    #[test]
    fn capbuf_truncates_at_limit() {
        use crate::exec::{CapBuf, OUTPUT_LIMIT, TRUNCATION_MARKER};
        let mut cap = CapBuf::new();
        let big = vec![b'a'; OUTPUT_LIMIT + 100];
        cap.append(&big);
        let s = cap.finish();
        assert!(s.starts_with(&"a".repeat(100)));
        assert!(s.ends_with(TRUNCATION_MARKER));
        assert_eq!(s.len(), OUTPUT_LIMIT + TRUNCATION_MARKER.len());
    }
}

