//! 执行引擎：Shell 状态、内建命令、外部命令、管道、重定向、超时、输出捕获。

use std::collections::BTreeMap;
use std::fs::{File, OpenOptions};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{sync_channel, Receiver, SyncSender};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use crate::expand::{expand_glob, expand_word, is_valid_name, split_assignment};
use crate::lexer::lex;
use crate::parser::{AndOr, AndOrOp, List, Pipeline, Segment};

pub const OUTPUT_LIMIT: usize = 1024 * 1024;
pub const TRUNCATION_MARKER: &str = "\n…[输出已截断]";

const BUILTINS: &[&str] = &[
    "cd", "pwd", "echo", "export", "unset", "set", "env", "exit", "true", "false", "type", "mkdir",
];

pub fn is_builtin(name: &str) -> bool {
    if cfg!(windows) {
        let lower = name.to_ascii_lowercase();
        BUILTINS.iter().any(|b| *b == lower)
    } else {
        BUILTINS.iter().any(|b| *b == name)
    }
}

fn builtin_key(name: &str) -> String {
    if cfg!(windows) {
        name.to_ascii_lowercase()
    } else {
        name.to_string()
    }
}

pub fn clean_path(p: &Path) -> PathBuf {
    let s = p.to_string_lossy();
    if let Some(rest) = s.strip_prefix(r"\\?\UNC\") {
        return PathBuf::from(format!(r"\\{}", rest));
    }
    if let Some(rest) = s.strip_prefix(r"\\?\") {
        return PathBuf::from(rest);
    }
    p.to_path_buf()
}

pub fn clean_path_str(p: &Path) -> String {
    clean_path(p).to_string_lossy().into_owned()
}

// ---------------------------------------------------------------------------
// 输出捕获
// ---------------------------------------------------------------------------

pub struct CapBuf {
    data: Vec<u8>,
    truncated: bool,
}

impl CapBuf {
    pub fn new() -> Self {
        CapBuf {
            data: Vec::new(),
            truncated: false,
        }
    }

    pub fn append(&mut self, bytes: &[u8]) {
        if self.truncated {
            return;
        }
        let remaining = OUTPUT_LIMIT.saturating_sub(self.data.len());
        if bytes.len() > remaining {
            self.data.extend_from_slice(&bytes[..remaining]);
            self.truncated = true;
        } else {
            self.data.extend_from_slice(bytes);
        }
    }

    pub fn finish(&mut self) -> String {
        if self.truncated {
            self.data.extend_from_slice(TRUNCATION_MARKER.as_bytes());
        }
        String::from_utf8_lossy(&self.data).into_owned()
    }
}

// ---------------------------------------------------------------------------
// 进程内管道：有界字节通道
// ---------------------------------------------------------------------------

pub struct ChanWriter {
    tx: SyncSender<Vec<u8>>,
}

impl Write for ChanWriter {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        if buf.is_empty() {
            return Ok(0);
        }
        self.tx
            .send(buf.to_vec())
            .map_err(|_| io::Error::new(io::ErrorKind::BrokenPipe, "pipe closed"))?;
        Ok(buf.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

pub struct ChanReader {
    rx: Receiver<Vec<u8>>,
    buf: Vec<u8>,
    pos: usize,
}

impl ChanReader {
    fn new(rx: Receiver<Vec<u8>>) -> Self {
        ChanReader {
            rx,
            buf: Vec::new(),
            pos: 0,
        }
    }
}

impl Read for ChanReader {
    fn read(&mut self, out: &mut [u8]) -> io::Result<usize> {
        if out.is_empty() {
            return Ok(0);
        }
        loop {
            if self.pos < self.buf.len() {
                let n = (self.buf.len() - self.pos).min(out.len());
                out[..n].copy_from_slice(&self.buf[self.pos..self.pos + n]);
                self.pos += n;
                if self.pos == self.buf.len() {
                    self.buf.clear();
                    self.pos = 0;
                }
                return Ok(n);
            }
            match self.rx.recv() {
                Ok(v) => {
                    self.buf = v;
                    self.pos = 0;
                    if self.buf.is_empty() {
                        continue;
                    }
                }
                Err(_) => return Ok(0),
            }
        }
    }
}

// ---------------------------------------------------------------------------
// 目标 / 来源
// ---------------------------------------------------------------------------

#[derive(Clone)]
pub enum OutTarget {
    Cap(Arc<Mutex<CapBuf>>),
    File(Arc<File>),
    Chan(Arc<Mutex<ChanWriter>>),
}

impl OutTarget {
    pub fn write_all(&self, data: &[u8]) -> io::Result<()> {
        if data.is_empty() {
            return Ok(());
        }
        match self {
            OutTarget::Cap(c) => {
                c.lock().unwrap().append(data);
                Ok(())
            }
            OutTarget::File(f) => {
                let mut f: &File = &**f;
                f.write_all(data)
            }
            OutTarget::Chan(ch) => {
                let mut w = ch.lock().unwrap();
                w.write_all(data)
            }
        }
    }
}

fn write_to(target: &OutTarget, s: &str) {
    let _ = target.write_all(s.as_bytes());
}

pub enum InSource {
    Null,
    File(File),
    Chan(ChanReader),
}

// ---------------------------------------------------------------------------
// 执行上下文
// ---------------------------------------------------------------------------

pub struct ExecIo {
    pub stdout: Arc<Mutex<CapBuf>>,
    pub stderr: Arc<Mutex<CapBuf>>,
    pub deadline: Option<Instant>,
    pub timed_out: AtomicBool,
}

impl ExecIo {
    pub fn new(deadline: Option<Instant>) -> Self {
        ExecIo {
            stdout: Arc::new(Mutex::new(CapBuf::new())),
            stderr: Arc::new(Mutex::new(CapBuf::new())),
            deadline,
            timed_out: AtomicBool::new(false),
        }
    }

    fn expired(&self) -> bool {
        match self.deadline {
            Some(d) => Instant::now() >= d,
            None => false,
        }
    }

    fn mark_timeout(&self) {
        self.timed_out.store(true, Ordering::SeqCst);
    }

    fn is_timed_out(&self) -> bool {
        self.timed_out.load(Ordering::SeqCst)
    }

    fn stdout_target(&self) -> OutTarget {
        OutTarget::Cap(self.stdout.clone())
    }

    fn stderr_target(&self) -> OutTarget {
        OutTarget::Cap(self.stderr.clone())
    }
}

// ---------------------------------------------------------------------------
// Shell 状态
// ---------------------------------------------------------------------------

#[derive(Clone)]
pub struct Shell {
    pub vars: BTreeMap<String, String>,
    pub cwd: PathBuf,
    pub last_exit: i32,
    pub should_exit: Option<i32>,
}

impl Shell {
    pub fn new(cwd: PathBuf) -> Self {
        let mut vars: BTreeMap<String, String> = BTreeMap::new();
        for (k, v) in std::env::vars() {
            vars.insert(k, v);
        }
        let cwd_s = clean_path_str(&cwd);
        Self::map_set(&mut vars, "PWD", &cwd_s);
        let home = Self::map_get(&vars, "HOME")
            .filter(|h| !h.is_empty())
            .or_else(|| Self::map_get(&vars, "USERPROFILE").filter(|h| !h.is_empty()))
            .or_else(|| {
                let d = Self::map_get(&vars, "HOMEDRIVE");
                let p = Self::map_get(&vars, "HOMEPATH");
                match (d, p) {
                    (Some(a), Some(b)) => Some(format!("{}{}", a, b)),
                    _ => None,
                }
            });
        if let Some(h) = home {
            Self::map_set(&mut vars, "HOME", &h);
        } else if !cfg!(windows) {
            Self::map_set(&mut vars, "HOME", "/");
        }
        Shell {
            vars,
            cwd,
            last_exit: 0,
            should_exit: None,
        }
    }

    pub fn get_var(&self, key: &str) -> Option<String> {
        Self::map_get(&self.vars, key)
    }

    pub fn set_var(&mut self, key: &str, val: &str) {
        Self::map_set(&mut self.vars, key, val);
    }

    pub fn unset_var(&mut self, key: &str) {
        Self::map_remove(&mut self.vars, key);
    }

    fn map_get(map: &BTreeMap<String, String>, key: &str) -> Option<String> {
        if let Some(v) = map.get(key) {
            return Some(v.clone());
        }
        if cfg!(windows) {
            for (k, v) in map.iter() {
                if k.eq_ignore_ascii_case(key) {
                    return Some(v.clone());
                }
            }
        }
        None
    }

    fn map_set(map: &mut BTreeMap<String, String>, key: &str, val: &str) {
        if cfg!(windows) {
            let existing: Option<String> = map
                .keys()
                .find(|k| k.eq_ignore_ascii_case(key))
                .cloned();
            if let Some(k) = existing {
                if k != key {
                    map.remove(&k);
                }
            }
        }
        map.insert(key.to_string(), val.to_string());
    }

    fn map_remove(map: &mut BTreeMap<String, String>, key: &str) {
        if map.remove(key).is_some() {
            return;
        }
        if cfg!(windows) {
            let existing: Option<String> = map
                .keys()
                .find(|k| k.eq_ignore_ascii_case(key))
                .cloned();
            if let Some(k) = existing {
                map.remove(&k);
            }
        }
    }
}

// ---------------------------------------------------------------------------
// 程序解析
// ---------------------------------------------------------------------------

enum Resolved {
    Exe(PathBuf),
    CmdScript { path: PathBuf, cmdline: String },
    CmdFallback { cmdline: String },
    NotFound(String),
}

fn cmd_exe(shell: &Shell) -> String {
    shell
        .get_var("COMSPEC")
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "cmd.exe".to_string())
}

#[cfg(windows)]
fn classify_windows(path: &Path, cmdline: &str) -> Resolved {
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();
    if ext == "bat" || ext == "cmd" {
        Resolved::CmdScript {
            path: path.to_path_buf(),
            cmdline: cmdline.to_string(),
        }
    } else {
        Resolved::Exe(path.to_path_buf())
    }
}

#[cfg(unix)]
fn is_exec_file(p: &Path) -> bool {
    use std::os::unix::fs::PermissionsExt;
    match std::fs::metadata(p) {
        Ok(m) => m.is_file() && (m.permissions().mode() & 0o111 != 0),
        Err(_) => false,
    }
}

fn resolve_program(name: &str, cmdline: &str, shell: &Shell) -> Resolved {
    #[cfg(windows)]
    {
        let pathext = shell
            .get_var("PATHEXT")
            .unwrap_or_else(|| ".COM;.EXE;.BAT;.CMD".to_string());
        let exts: Vec<String> = pathext
            .split(';')
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .collect();
        let has_sep = name.contains('/') || name.contains('\\') || name.contains(':');
        if has_sep {
            let p = Path::new(name);
            let cand = if p.is_absolute() {
                p.to_path_buf()
            } else {
                shell.cwd.join(p)
            };
            if cand.is_file() {
                return classify_windows(&cand, cmdline);
            }
            let lower = name.to_ascii_lowercase();
            if !exts
                .iter()
                .any(|e| lower.ends_with(&e.to_ascii_lowercase()))
            {
                for e in &exts {
                    let mut s = cand.clone().into_os_string();
                    s.push(e);
                    let c2 = PathBuf::from(s);
                    if c2.is_file() {
                        return classify_windows(&c2, cmdline);
                    }
                }
            }
            return Resolved::NotFound(name.to_string());
        }
        let mut dirs: Vec<PathBuf> = Vec::new();
        if let Some(pathv) = shell.get_var("PATH") {
            for d in pathv.split(';') {
                let d = d.trim().trim_matches('"');
                if !d.is_empty() {
                    dirs.push(PathBuf::from(d));
                }
            }
        }
        dirs.push(shell.cwd.clone());
        let lower = name.to_ascii_lowercase();
        let already_ext = exts
            .iter()
            .any(|e| lower.ends_with(&e.to_ascii_lowercase()));
        for d in &dirs {
            if already_ext {
                let c = d.join(name);
                if c.is_file() {
                    return classify_windows(&c, cmdline);
                }
            }
            for e in &exts {
                let c = d.join(format!("{}{}", name, e));
                if c.is_file() {
                    return classify_windows(&c, cmdline);
                }
            }
        }
        // PATH 里没有：交给 cmd.exe 处理内建命令（type / dir 等）
        Resolved::CmdFallback {
            cmdline: cmdline.to_string(),
        }
    }
    #[cfg(not(windows))]
    {
        let _ = cmdline;
        if name.contains('/') {
            let p = Path::new(name);
            let cand = if p.is_absolute() {
                p.to_path_buf()
            } else {
                shell.cwd.join(p)
            };
            if is_exec_file(&cand) {
                return Resolved::Exe(cand);
            }
            return Resolved::NotFound(name.to_string());
        }
        if let Some(pathv) = shell.get_var("PATH") {
            for d in pathv.split(':') {
                if d.is_empty() {
                    continue;
                }
                let c = Path::new(d).join(name);
                if is_exec_file(&c) {
                    return Resolved::Exe(c);
                }
            }
        }
        Resolved::NotFound(name.to_string())
    }
}

/// 把已展开的参数重新拼成一条 cmd.exe 命令行（用于 .bat/.cmd 与 cmd 内建回退）。
fn build_cmdline(words: &[String]) -> String {
    let mut out = String::new();
    for (i, w) in words.iter().enumerate() {
        if i > 0 {
            out.push(' ');
        }
        let needs_quote = w.is_empty()
            || w.chars().any(|c| {
                matches!(
                    c,
                    ' ' | '\t' | '&' | '|' | '<' | '>' | '^' | '(' | ')' | '"' | ','
                )
            });
        if needs_quote {
            out.push('"');
            for c in w.chars() {
                if c == '"' {
                    out.push_str("\\\"");
                } else {
                    out.push(c);
                }
            }
            out.push('"');
        } else {
            out.push_str(w);
        }
    }
    out
}

// ---------------------------------------------------------------------------
// 外部进程
// ---------------------------------------------------------------------------

fn spawn_child(
    shell: &Shell,
    prog: &Resolved,
    args: &[String],
    env_map: &BTreeMap<String, String>,
    stdin: Stdio,
    stdout: Stdio,
    stderr: Stdio,
) -> io::Result<Child> {
    let mut cmd = match prog {
        Resolved::Exe(p) => {
            let mut c = Command::new(p);
            c.args(args);
            c
        }
        Resolved::CmdScript { cmdline, .. } => {
            let mut c = Command::new(cmd_exe(shell));
            c.arg("/d").arg("/s").arg("/c");
            #[cfg(windows)]
            {
                use std::os::windows::process::CommandExt;
                c.raw_arg(format!("\"{}\"", cmdline));
            }
            #[cfg(not(windows))]
            {
                c.arg(cmdline);
            }
            c
        }
        Resolved::CmdFallback { cmdline } => {
            let mut c = Command::new(cmd_exe(shell));
            c.arg("/d").arg("/s").arg("/c");
            #[cfg(windows)]
            {
                use std::os::windows::process::CommandExt;
                c.raw_arg(format!("\"{}\"", cmdline));
            }
            #[cfg(not(windows))]
            {
                c.arg(cmdline);
            }
            c
        }
        Resolved::NotFound(n) => {
            return Err(io::Error::new(
                io::ErrorKind::NotFound,
                format!("{}: command not found", n),
            ));
        }
    };
    cmd.current_dir(&shell.cwd);
    cmd.env_clear();
    for (k, v) in env_map {
        cmd.env(k, v);
    }
    cmd.stdin(stdin).stdout(stdout).stderr(stderr);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000);
    }
    cmd.spawn()
}

fn exit_code_of(status: std::process::ExitStatus) -> i32 {
    #[cfg(unix)]
    {
        use std::os::unix::process::ExitStatusExt;
        if let Some(c) = status.code() {
            c
        } else if let Some(s) = status.signal() {
            128 + s
        } else {
            1
        }
    }
    #[cfg(not(unix))]
    {
        status.code().unwrap_or(1)
    }
}

fn kill_tree(child: &mut Child) {
    #[cfg(windows)]
    {
        let pid = child.id();
        let mut c = Command::new("taskkill");
        c.args(["/T", "/F", "/PID", &pid.to_string()]);
        c.stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        use std::os::windows::process::CommandExt;
        c.creation_flags(0x0800_0000);
        let _ = c.status();
        let _ = child.kill();
        let _ = child.wait();
    }
    #[cfg(not(windows))]
    {
        let _ = child.kill();
        let _ = child.wait();
    }
}

fn wait_child(child: &mut Child, io: &ExecIo) -> i32 {
    loop {
        match child.try_wait() {
            Ok(Some(status)) => return exit_code_of(status),
            Ok(None) => {}
            Err(_) => {
                let _ = child.kill();
                let _ = child.wait();
                return 1;
            }
        }
        if io.expired() {
            kill_tree(child);
            io.mark_timeout();
            return 124;
        }
        thread::sleep(Duration::from_millis(2));
    }
}

fn pump_to_target<R: Read>(r: &mut R, target: &OutTarget) {
    let mut buf = [0u8; 16384];
    loop {
        match r.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => {
                if target.write_all(&buf[..n]).is_err() {
                    break;
                }
            }
            Err(_) => break,
        }
    }
}

fn pump_stdin(mut reader: ChanReader, mut cin: std::process::ChildStdin) {
    let mut buf = [0u8; 8192];
    loop {
        match reader.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => {
                if cin.write_all(&buf[..n]).is_err() {
                    break;
                }
            }
            Err(_) => break,
        }
    }
    let _ = cin.flush();
}

// ---------------------------------------------------------------------------
// 重定向目标解析
// ---------------------------------------------------------------------------

fn resolve_path(target: &str, cwd: &Path) -> PathBuf {
    let p = Path::new(target);
    if p.is_absolute() {
        p.to_path_buf()
    } else {
        cwd.join(p)
    }
}

fn open_out(path: &Path, append: bool) -> io::Result<File> {
    let mut o = OpenOptions::new();
    o.write(true).create(true);
    if append {
        o.append(true);
    } else {
        o.truncate(true);
    }
    o.open(path)
}

// ---------------------------------------------------------------------------
// 段执行
// ---------------------------------------------------------------------------

#[allow(clippy::too_many_arguments)]
fn exec_segment(
    shell: &mut Shell,
    seg: &Segment,
    io: &ExecIo,
    default_out: OutTarget,
    default_err: OutTarget,
    default_in: InSource,
    _is_pipeline: bool,
) -> i32 {
    let mut out = default_out;
    let mut err = default_err;
    let mut input = default_in;

    for r in &seg.redirs {
        match r.kind {
            crate::lexer::RedirOp::ErrToOut => {
                err = out.clone();
            }
            kind => {
                let target_word = match &r.target {
                    Some(w) => w,
                    None => {
                        write_to(&io.stderr_target(), "agentshell: missing redirection target\n");
                        return 1;
                    }
                };
                let target_str = expand_word(target_word, shell);
                let path = resolve_path(&target_str, &shell.cwd);
                match kind {
                    crate::lexer::RedirOp::In => match File::open(&path) {
                        Ok(f) => input = InSource::File(f),
                        Err(e) => {
                            write_to(
                                &io.stderr_target(),
                                &format!("agentshell: {}: {}\n", target_str, e),
                            );
                            return 1;
                        }
                    },
                    crate::lexer::RedirOp::Out => match open_out(&path, false) {
                        Ok(f) => out = OutTarget::File(Arc::new(f)),
                        Err(e) => {
                            write_to(
                                &io.stderr_target(),
                                &format!("agentshell: {}: {}\n", target_str, e),
                            );
                            return 1;
                        }
                    },
                    crate::lexer::RedirOp::Append => match open_out(&path, true) {
                        Ok(f) => out = OutTarget::File(Arc::new(f)),
                        Err(e) => {
                            write_to(
                                &io.stderr_target(),
                                &format!("agentshell: {}: {}\n", target_str, e),
                            );
                            return 1;
                        }
                    },
                    crate::lexer::RedirOp::ErrOut => match open_out(&path, false) {
                        Ok(f) => err = OutTarget::File(Arc::new(f)),
                        Err(e) => {
                            write_to(
                                &io.stderr_target(),
                                &format!("agentshell: {}: {}\n", target_str, e),
                            );
                            return 1;
                        }
                    },
                    crate::lexer::RedirOp::ErrAppend => match open_out(&path, true) {
                        Ok(f) => err = OutTarget::File(Arc::new(f)),
                        Err(e) => {
                            write_to(
                                &io.stderr_target(),
                                &format!("agentshell: {}: {}\n", target_str, e),
                            );
                            return 1;
                        }
                    },
                    crate::lexer::RedirOp::BothOut => match open_out(&path, false) {
                        Ok(f) => {
                            let a = Arc::new(f);
                            out = OutTarget::File(a.clone());
                            err = OutTarget::File(a);
                        }
                        Err(e) => {
                            write_to(
                                &io.stderr_target(),
                                &format!("agentshell: {}: {}\n", target_str, e),
                            );
                            return 1;
                        }
                    },
                    crate::lexer::RedirOp::BothAppend => match open_out(&path, true) {
                        Ok(f) => {
                            let a = Arc::new(f);
                            out = OutTarget::File(a.clone());
                            err = OutTarget::File(a);
                        }
                        Err(e) => {
                            write_to(
                                &io.stderr_target(),
                                &format!("agentshell: {}: {}\n", target_str, e),
                            );
                            return 1;
                        }
                    },
                    crate::lexer::RedirOp::ErrToOut => unreachable!(),
                }
            }
        }
    }

    // 前缀环境变量赋值
    let mut idx = 0usize;
    let mut assigns: Vec<(String, String)> = Vec::new();
    while idx < seg.words.len() {
        if let Some((name, valword)) = split_assignment(&seg.words[idx]) {
            let val = expand_word(&valword, shell);
            assigns.push((name, val));
            idx += 1;
        } else {
            break;
        }
    }
    if idx >= seg.words.len() {
        // 纯赋值：写入 shell 变量表（管道子壳里只影响副本）
        for (k, v) in &assigns {
            shell.set_var(k, v);
        }
        return 0;
    }

    // 展开命令与参数
    let mut words: Vec<String> = Vec::new();
    for w in &seg.words[idx..] {
        words.extend(expand_glob(w, shell));
    }
    if words.is_empty() {
        return 0;
    }
    let cmd_name = words[0].clone();
    let args: Vec<String> = words[1..].to_vec();

    // 内建命令
    if !cmd_name.contains('/') && !cmd_name.contains('\\') && is_builtin(&cmd_name) {
        let saved: Vec<(String, Option<String>)> = assigns
            .iter()
            .map(|(k, _)| (k.clone(), shell.get_var(k)))
            .collect();
        for (k, v) in &assigns {
            shell.set_var(k, v);
        }
        let code = run_builtin(shell, &builtin_key(&cmd_name), &args, &out, &err, io);
        for (k, old) in saved {
            match old {
                Some(v) => shell.set_var(&k, &v),
                None => shell.unset_var(&k),
            }
        }
        return code;
    }

    // 外部命令
    let mut cmdline = build_cmdline(&words);
    let mut prog = resolve_program(&cmd_name, &cmdline, shell);
    if let Resolved::NotFound(n) = &prog {
        write_to(&err, &format!("agentshell: {}: command not found\n", n));
        return 127;
    }
    // .bat/.cmd 交给 cmd.exe 时使用解析后的绝对路径（`./x.bat` 这类写法 cmd 不认）
    if let Resolved::CmdScript { path, .. } = &prog {
        let mut w: Vec<String> = vec![clean_path_str(path)];
        w.extend(args.iter().cloned());
        cmdline = build_cmdline(&w);
        prog = Resolved::CmdScript {
            path: path.clone(),
            cmdline: cmdline.clone(),
        };
    }
    if io.expired() {
        io.mark_timeout();
        return 124;
    }

    // 子进程环境 = shell 变量表 + 前缀赋值
    let mut env_map = shell.vars.clone();
    for (k, v) in &assigns {
        Shell::map_set(&mut env_map, k, v);
    }

    // stdin
    let (child_stdin, stdin_src): (Stdio, Option<ChanReader>) = match input {
        InSource::Null => (Stdio::null(), None),
        InSource::File(f) => (Stdio::from(f), None),
        InSource::Chan(r) => (Stdio::piped(), Some(r)),
    };

    // stdout / stderr
    let out_piped = !matches!(out, OutTarget::File(_));
    let err_piped = !matches!(err, OutTarget::File(_));
    let child_stdout = match &out {
        OutTarget::File(f) => match f.try_clone() {
            Ok(c) => Stdio::from(c),
            Err(e) => {
                write_to(&err, &format!("agentshell: {}: {}\n", cmd_name, e));
                return 1;
            }
        },
        _ => Stdio::piped(),
    };
    let child_stderr = match &err {
        OutTarget::File(f) => match f.try_clone() {
            Ok(c) => Stdio::from(c),
            Err(e) => {
                write_to(&err, &format!("agentshell: {}: {}\n", cmd_name, e));
                return 1;
            }
        },
        _ => Stdio::piped(),
    };

    let mut child = match spawn_child(
        shell,
        &prog,
        &args,
        &env_map,
        child_stdin,
        child_stdout,
        child_stderr,
    ) {
        Ok(c) => c,
        Err(e) => {
            write_to(&err, &format!("agentshell: {}: {}\n", cmd_name, e));
            return if e.kind() == io::ErrorKind::NotFound {
                127
            } else {
                126
            };
        }
    };

    let mut pumps: Vec<thread::JoinHandle<()>> = Vec::new();
    if let Some(reader) = stdin_src {
        if let Some(cin) = child.stdin.take() {
            pumps.push(thread::spawn(move || pump_stdin(reader, cin)));
        }
    }
    if out_piped {
        if let Some(mut cout) = child.stdout.take() {
            let target = out.clone();
            pumps.push(thread::spawn(move || pump_to_target(&mut cout, &target)));
        }
    }
    if err_piped {
        if let Some(mut cerr) = child.stderr.take() {
            let target = err.clone();
            pumps.push(thread::spawn(move || pump_to_target(&mut cerr, &target)));
        }
    }

    let code = wait_child(&mut child, io);
    for p in pumps {
        let _ = p.join();
    }
    code
}

// ---------------------------------------------------------------------------
// 管道 / 与或链 / 列表
// ---------------------------------------------------------------------------

fn exec_pipeline(shell: &mut Shell, pipeline: &Pipeline, io: &ExecIo) -> i32 {
    let n = pipeline.segments.len();
    if n == 0 {
        return 0;
    }
    if n == 1 {
        return exec_segment(
            shell,
            &pipeline.segments[0],
            io,
            io.stdout_target(),
            io.stderr_target(),
            InSource::Null,
            false,
        );
    }

    // 进程内管道：每对相邻段之间一个通道
    let mut senders: Vec<Option<Arc<Mutex<ChanWriter>>>> = Vec::with_capacity(n - 1);
    let mut receivers: Vec<Option<ChanReader>> = Vec::with_capacity(n - 1);
    for _ in 0..n - 1 {
        let (tx, rx) = sync_channel::<Vec<u8>>(32);
        senders.push(Some(Arc::new(Mutex::new(ChanWriter { tx }))));
        receivers.push(Some(ChanReader::new(rx)));
    }

    let mut codes: Vec<i32> = vec![0; n];
    thread::scope(|scope| {
        let mut handles = Vec::new();
        for (i, seg) in pipeline.segments.iter().enumerate() {
            let mut sh = shell.clone();
            let default_in = if i > 0 {
                match receivers[i - 1].take() {
                    Some(r) => InSource::Chan(r),
                    None => InSource::Null,
                }
            } else {
                InSource::Null
            };
            let default_out = if i < n - 1 {
                match senders[i].take() {
                    Some(ch) => OutTarget::Chan(ch),
                    None => io.stdout_target(),
                }
            } else {
                io.stdout_target()
            };
            let default_err = io.stderr_target();
            handles.push(scope.spawn(move || {
                exec_segment(&mut sh, seg, io, default_out, default_err, default_in, true)
            }));
        }
        for (h, slot) in handles.into_iter().zip(codes.iter_mut()) {
            *slot = match h.join() {
                Ok(c) => c,
                Err(_) => 1,
            };
        }
    });

    if io.is_timed_out() {
        return 124;
    }
    codes.last().copied().unwrap_or(0)
}

fn exec_andor(shell: &mut Shell, ao: &AndOr, io: &ExecIo) -> i32 {
    let mut code = exec_pipeline(shell, &ao.first, io);
    if io.is_timed_out() || shell.should_exit.is_some() {
        return code;
    }
    for (op, pl) in &ao.rest {
        let run = match op {
            AndOrOp::And => code == 0,
            AndOrOp::Or => code != 0,
        };
        if run {
            code = exec_pipeline(shell, pl, io);
            if io.is_timed_out() || shell.should_exit.is_some() {
                break;
            }
        }
    }
    code
}

pub fn exec_list(shell: &mut Shell, list: &List, io: &ExecIo) -> i32 {
    let mut last = 0i32;
    for ao in &list.items {
        if io.is_timed_out() {
            last = 124;
            break;
        }
        let code = exec_andor(shell, ao, io);
        last = code;
        shell.last_exit = code;
        if io.is_timed_out() {
            last = 124;
            break;
        }
        if shell.should_exit.is_some() {
            break;
        }
    }
    last
}

// ---------------------------------------------------------------------------
// 内建命令
// ---------------------------------------------------------------------------

fn print_vars(shell: &Shell, out: &OutTarget) {
    let mut s = String::new();
    for (k, v) in &shell.vars {
        s.push_str(k);
        s.push('=');
        s.push_str(v);
        s.push('\n');
    }
    write_to(out, &s);
}

/// 把参数解析为 cwd 下/绝对路径的已存在文件（仅 Windows 的 `type` 文件模式用）。
fn resolve_existing_file(arg: &str, cwd: &Path) -> Option<PathBuf> {
    if arg.is_empty() {
        return None;
    }
    let p = Path::new(arg);
    let cand = if p.is_absolute() {
        p.to_path_buf()
    } else {
        cwd.join(p)
    };
    if cand.is_file() {
        Some(cand)
    } else {
        None
    }
}

fn builtin_cd(shell: &mut Shell, args: &[String], out: &OutTarget, err: &OutTarget) -> i32 {
    let mut print_dir = false;
    let target: String = if args.is_empty() || args[0] == "~" {
        match shell.get_var("HOME") {
            Some(h) if !h.is_empty() => h,
            _ => {
                write_to(err, "cd: HOME not set\n");
                return 1;
            }
        }
    } else if args[0] == "-" {
        print_dir = true;
        match shell.get_var("OLDPWD") {
            Some(h) if !h.is_empty() => h,
            _ => {
                write_to(err, "cd: OLDPWD not set\n");
                return 1;
            }
        }
    } else {
        args[0].clone()
    };

    let raw = PathBuf::from(&target);
    let joined = if raw.is_absolute() {
        raw
    } else {
        shell.cwd.join(&raw)
    };
    let canon = match std::fs::canonicalize(&joined) {
        Ok(p) => clean_path(&p),
        Err(_) => {
            write_to(err, &format!("cd: {}: no such file or directory\n", target));
            return 1;
        }
    };
    match std::fs::metadata(&canon) {
        Ok(m) if m.is_dir() => {}
        _ => {
            write_to(err, &format!("cd: {}: not a directory\n", target));
            return 1;
        }
    }
    let old_s = clean_path_str(&shell.cwd);
    shell.cwd = canon;
    let new_s = clean_path_str(&shell.cwd);
    shell.set_var("OLDPWD", &old_s);
    shell.set_var("PWD", &new_s);
    if print_dir {
        write_to(out, &format!("{}\n", new_s));
    }
    0
}

/// `mkdir` 内建：为什么必须有 —— 桌面端从资源管理器启动时 PATH 里通常没有 Git 的
/// `usr/bin/mkdir.exe`，`mkdir` 会回落系统命令解释器，而它的 mkdir 不认 `-p`：
/// `mkdir -p hostboost` 会把 `-p` 和 `hostboost` 各建一个目录。这里按 POSIX 语义支持
/// `-p`（递归创建、已存在不报错）、多个路径、`-v`（打印创建的目录）。
fn builtin_mkdir(shell: &mut Shell, args: &[String], out: &OutTarget, err: &OutTarget) -> i32 {
    let mut parents = false;
    let mut verbose = false;
    let mut paths: Vec<&String> = Vec::new();
    let mut end_of_flags = false;
    for arg in args {
        if !end_of_flags && arg == "--" {
            end_of_flags = true;
            continue;
        }
        if !end_of_flags && arg.starts_with('-') && arg.len() > 1 {
            for ch in arg[1..].chars() {
                match ch {
                    'p' => parents = true,
                    'v' => verbose = true,
                    other => {
                        write_to(err, &format!("mkdir: invalid option -- '{}'\n", other));
                        return 1;
                    }
                }
            }
            continue;
        }
        paths.push(arg);
    }
    if paths.is_empty() {
        write_to(err, "mkdir: missing operand\n");
        return 1;
    }
    let mut code = 0;
    for raw in paths {
        let candidate = PathBuf::from(raw);
        let target = if candidate.is_absolute() {
            candidate
        } else {
            shell.cwd.join(&candidate)
        };
        let result = if parents {
            std::fs::create_dir_all(&target)
        } else {
            std::fs::create_dir(&target)
        };
        match result {
            Ok(()) => {
                if verbose {
                    write_to(out, &format!("mkdir: created directory '{}'\n", raw));
                }
            }
            Err(error) => {
                let reason = match error.kind() {
                    io::ErrorKind::AlreadyExists => "File exists".to_string(),
                    io::ErrorKind::NotFound => "No such file or directory".to_string(),
                    _ => error.to_string(),
                };
                write_to(err, &format!("mkdir: {}: {}\n", raw, reason));
                code = 1;
            }
        }
    }
    code
}

fn run_builtin(
    shell: &mut Shell,
    key: &str,
    args: &[String],
    out: &OutTarget,
    err: &OutTarget,
    io: &ExecIo,
) -> i32 {
    match key {
        "cd" => builtin_cd(shell, args, out, err),
        "mkdir" => builtin_mkdir(shell, args, out, err),
        "pwd" => {
            write_to(out, &format!("{}\n", clean_path_str(&shell.cwd)));
            0
        }
        "echo" => {
            let mut start = 0usize;
            let mut newline = true;
            if args.first().map(|s| s.as_str()) == Some("-n") {
                newline = false;
                start = 1;
            }
            let mut s = args[start..].join(" ");
            if newline {
                s.push('\n');
            }
            write_to(out, &s);
            0
        }
        "export" => {
            if args.is_empty() {
                print_vars(shell, out);
                return 0;
            }
            let mut code = 0;
            for a in args {
                if let Some(eq) = a.find('=') {
                    let name = &a[..eq];
                    let val = &a[eq + 1..];
                    if is_valid_name(name) {
                        shell.set_var(name, val);
                    } else {
                        write_to(err, &format!("export: `{}': not a valid identifier\n", a));
                        code = 1;
                    }
                } else if !is_valid_name(a) {
                    write_to(err, &format!("export: `{}': not a valid identifier\n", a));
                    code = 1;
                }
            }
            code
        }
        "unset" => {
            for a in args {
                if is_valid_name(a) {
                    shell.unset_var(a);
                }
            }
            0
        }
        "set" | "env" => {
            print_vars(shell, out);
            0
        }
        "exit" => {
            let code = if let Some(a) = args.first() {
                match a.parse::<i32>() {
                    Ok(v) => v,
                    Err(_) => {
                        write_to(err, &format!("exit: {}: numeric argument required\n", a));
                        2
                    }
                }
            } else {
                shell.last_exit
            };
            shell.should_exit = Some(code);
            code
        }
        "true" => 0,
        "false" => 1,
        "type" => {
            // Windows 下 cmd 的 `type <file>` 语义优先：若第一个参数是已存在的文件
            // （相对 cwd 或绝对路径），按文件内容原样输出（支持多文件拼接、走内建输出流）。
            if cfg!(windows) {
                if let Some(first) = args.first() {
                    if resolve_existing_file(first, &shell.cwd).is_some() {
                        let mut code = 0;
                        for a in args {
                            match resolve_existing_file(a, &shell.cwd) {
                                Some(path) => match std::fs::read(&path) {
                                    Ok(bytes) => {
                                        if out.write_all(&bytes).is_err() {
                                            return 0;
                                        }
                                    }
                                    Err(e) => {
                                        write_to(err, &format!("type: {}: {}\n", a, e));
                                        code = 1;
                                    }
                                },
                                None => {
                                    write_to(err, &format!("type: {}: not found\n", a));
                                    code = 1;
                                }
                            }
                        }
                        return code;
                    }
                }
            }
            // 否则描述命令类型：内建 / 外部路径 / 未找到
            let mut code = 0;
            for a in args {
                if !a.contains('/') && !a.contains('\\') && is_builtin(a) {
                    write_to(out, &format!("{} is a shell builtin\n", a));
                    continue;
                }
                let cmdline = build_cmdline(std::slice::from_ref(a));
                match resolve_program(a, &cmdline, shell) {
                    Resolved::Exe(p) => {
                        write_to(out, &format!("{} is {}\n", a, clean_path_str(&p)))
                    }
                    Resolved::CmdScript { path, .. } => {
                        write_to(out, &format!("{} is {}\n", a, clean_path_str(&path)))
                    }
                    Resolved::CmdFallback { .. } | Resolved::NotFound(_) => {
                        write_to(err, &format!("type: {}: not found\n", a));
                        code = 1;
                    }
                }
            }
            code
        }
        _ => {
            let _ = io;
            write_to(err, &format!("agentshell: {}: unknown builtin\n", key));
            1
        }
    }
}

// ---------------------------------------------------------------------------
// 行执行
// ---------------------------------------------------------------------------

pub struct LineResult {
    pub exit_code: i32,
    pub stdout: String,
    pub stderr: String,
    pub timed_out: bool,
    pub elapsed_ms: u128,
}

fn syntax_error(shell: &mut Shell, msg: &str, start: Instant) -> LineResult {
    shell.last_exit = 2;
    LineResult {
        exit_code: 2,
        stdout: String::new(),
        stderr: format!("{}\n", msg),
        timed_out: false,
        elapsed_ms: start.elapsed().as_millis(),
    }
}

pub fn run_line(shell: &mut Shell, line: &str, timeout_ms: u64) -> LineResult {
    let start = Instant::now();
    let tokens = match lex(line) {
        Ok(t) => t,
        Err(e) => return syntax_error(shell, &format!("agentshell: syntax error: {}", e), start),
    };
    let list = match crate::parser::parse(&tokens) {
        Ok(l) => l,
        Err(e) => return syntax_error(shell, &format!("agentshell: {}", e), start),
    };
    let deadline = if timeout_ms == 0 {
        None
    } else {
        Some(start + Duration::from_millis(timeout_ms))
    };
    let io = ExecIo::new(deadline);
    let mut code = exec_list(shell, &list, &io);
    let timed_out = io.is_timed_out();
    if timed_out {
        code = 124;
    }
    shell.last_exit = code;
    let stdout = io.stdout.lock().unwrap().finish();
    let stderr = io.stderr.lock().unwrap().finish();
    LineResult {
        exit_code: code,
        stdout,
        stderr,
        timed_out,
        elapsed_ms: start.elapsed().as_millis(),
    }
}
