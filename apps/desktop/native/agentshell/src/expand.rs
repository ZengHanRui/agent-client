//! 展开：变量、波浪号、通配符（glob）、前缀赋值识别。

use std::path::{Path, PathBuf};

use crate::exec::Shell;
use crate::lexer::{Piece, Word};

pub fn is_valid_name(s: &str) -> bool {
    let mut chars = s.chars();
    match chars.next() {
        Some(c) if c.is_ascii_alphabetic() || c == '_' => {}
        _ => return false,
    }
    chars.all(|c| c.is_ascii_alphanumeric() || c == '_')
}

fn var_value(name: &str, shell: &Shell) -> String {
    if name == "?" {
        shell.last_exit.to_string()
    } else {
        shell.get_var(name).unwrap_or_default()
    }
}

/// 波浪号展开：仅当词首第一个片段是非引用的 `~` 或 `~/...` / `~\...`。
fn tilde_home<'a>(text: &'a str, quoted: bool, shell: &Shell) -> Option<(String, &'a str)> {
    if quoted || !text.starts_with('~') {
        return None;
    }
    let rest = &text[1..];
    if rest.is_empty() || rest.starts_with('/') || rest.starts_with('\\') {
        shell.get_var("HOME").map(|h| (h, rest))
    } else {
        None
    }
}

/// 变量 + 波浪号展开（不 glob）。
pub fn expand_word(word: &Word, shell: &Shell) -> String {
    let mut s = String::new();
    for (idx, p) in word.pieces.iter().enumerate() {
        match p {
            Piece::Lit { text, quoted } => {
                if idx == 0 {
                    if let Some((home, rest)) = tilde_home(text, *quoted, shell) {
                        s.push_str(&home);
                        s.push_str(rest);
                        continue;
                    }
                }
                s.push_str(text);
            }
            Piece::Var(name, _) => s.push_str(&var_value(name, shell)),
        }
    }
    s
}

/// 把词展开成带“是否可作为通配符”标记的字符序列。
fn glob_pattern(word: &Word, shell: &Shell) -> Vec<(char, bool)> {
    let mut out: Vec<(char, bool)> = Vec::new();
    for (idx, p) in word.pieces.iter().enumerate() {
        match p {
            Piece::Lit { text, quoted } => {
                let active = !*quoted;
                if idx == 0 {
                    if let Some((home, rest)) = tilde_home(text, *quoted, shell) {
                        for c in home.chars() {
                            out.push((c, false));
                        }
                        for c in rest.chars() {
                            out.push((c, active));
                        }
                        continue;
                    }
                }
                for c in text.chars() {
                    out.push((c, active));
                }
            }
            Piece::Var(name, quoted) => {
                let active = !*quoted;
                for c in var_value(name, shell).chars() {
                    out.push((c, active));
                }
            }
        }
    }
    out
}

fn chars_to_string(chars: &[(char, bool)]) -> String {
    chars.iter().map(|(c, _)| *c).collect()
}

/// 展开 + 通配符匹配；无通配符或无匹配时保持字面量（与 bash 一致）。
pub fn expand_glob(word: &Word, shell: &Shell) -> Vec<String> {
    let pat = glob_pattern(word, shell);
    let has_wild = pat
        .iter()
        .any(|(c, active)| *active && (*c == '*' || *c == '?' || *c == '['));
    let literal = chars_to_string(&pat);
    if !has_wild {
        return vec![literal];
    }
    match glob_paths(&pat, &shell.cwd) {
        Some(v) if !v.is_empty() => v,
        _ => vec![literal],
    }
}

/// 前缀环境变量赋值识别：`NAME=value...`（NAME 未加引号、合法标识符）。
pub fn split_assignment(word: &Word) -> Option<(String, Word)> {
    let first = word.pieces.first()?;
    let (text, quoted) = match first {
        Piece::Lit { text, quoted } => (text, *quoted),
        Piece::Var(_, _) => return None,
    };
    if quoted {
        return None;
    }
    let eq = text.find('=')?;
    let name = &text[..eq];
    if !is_valid_name(name) {
        return None;
    }
    let rest_text = &text[eq + 1..];
    let mut pieces: Vec<Piece> = Vec::new();
    if !rest_text.is_empty() {
        pieces.push(Piece::Lit {
            text: rest_text.to_string(),
            quoted: false,
        });
    }
    pieces.extend(word.pieces[1..].iter().cloned());
    Some((name.to_string(), Word { pieces }))
}

fn is_sep(c: char) -> bool {
    c == '/' || c == '\\'
}

fn root_of(cwd: &Path) -> PathBuf {
    cwd.ancestors()
        .last()
        .map(|p| p.to_path_buf())
        .unwrap_or_else(|| PathBuf::from("/"))
}

/// 在 cwd 下按路径段做 glob。返回 None 表示没有任何匹配。
fn glob_paths(pat: &[(char, bool)], cwd: &Path) -> Option<Vec<String>> {
    let mut segs: Vec<Vec<(char, bool)>> = Vec::new();
    let mut cur: Vec<(char, bool)> = Vec::new();
    let mut leading_sep = false;
    let mut trailing_sep = false;
    for &(c, a) in pat {
        if is_sep(c) {
            if cur.is_empty() {
                if segs.is_empty() {
                    leading_sep = true;
                }
            } else {
                segs.push(std::mem::take(&mut cur));
            }
        } else {
            cur.push((c, a));
        }
    }
    if cur.is_empty() {
        if !segs.is_empty() {
            trailing_sep = true;
        }
    } else {
        segs.push(cur);
    }
    if segs.is_empty() {
        return None;
    }

    // 前缀 "./" 保留在输出里（bash 的 `echo ./*.txt` 输出 ./a.txt）
    let dot_prefix = !leading_sep
        && pat.len() >= 2
        && pat[0].0 == '.'
        && is_sep(pat[1].0);

    let mut relative = true;
    let mut seg_start = 0usize;
    let base: PathBuf;

    #[cfg(windows)]
    {
        // Windows 盘符前缀（如 C:\ 或 C:/）
        let drive_base = if !leading_sep
            && !segs.is_empty()
            && segs[0].len() == 2
            && segs[0][0].0.is_ascii_alphabetic()
            && segs[0][1].0 == ':'
            && !segs[0].iter().any(|(_, a)| *a)
        {
            let drive = segs[0][0].0.to_ascii_uppercase();
            Some(PathBuf::from(format!("{}:\\", drive)))
        } else {
            None
        };
        if let Some(b) = drive_base {
            base = b;
            seg_start = 1;
            relative = false;
        } else if leading_sep {
            base = root_of(cwd);
            relative = false;
        } else {
            base = cwd.to_path_buf();
        }
    }
    #[cfg(not(windows))]
    {
        if leading_sep {
            base = root_of(cwd);
            relative = false;
        } else {
            base = cwd.to_path_buf();
        }
    }

    let mut candidates: Vec<PathBuf> = vec![base.clone()];
    for seg in &segs[seg_start..] {
        candidates = expand_segment(&candidates, seg);
        if candidates.is_empty() {
            return None;
        }
    }

    let mut results: Vec<String> = Vec::new();
    for c in candidates {
        let meta = match std::fs::symlink_metadata(&c) {
            Ok(m) => m,
            Err(_) => continue,
        };
        if trailing_sep && !meta.is_dir() {
            continue;
        }
        let display_path = if relative {
            match c.strip_prefix(cwd) {
                Ok(r) => r.to_path_buf(),
                Err(_) => c.clone(),
            }
        } else {
            c.clone()
        };
        let mut s = display_path.to_string_lossy().into_owned();
        if trailing_sep && !s.ends_with(std::path::MAIN_SEPARATOR) && !s.ends_with('/') {
            s.push(std::path::MAIN_SEPARATOR);
        }
        if relative && dot_prefix && !s.starts_with("./") && !s.starts_with(".\\") {
            s = format!("./{}", s);
        }
        results.push(s);
    }
    results.sort();
    results.dedup();
    if results.is_empty() {
        None
    } else {
        Some(results)
    }
}

fn expand_segment(cands: &[PathBuf], seg: &[(char, bool)]) -> Vec<PathBuf> {
    let has_wild = seg
        .iter()
        .any(|(c, active)| *active && (*c == '*' || *c == '?' || *c == '['));
    let lit = chars_to_string(seg);
    if !has_wild {
        return cands.iter().map(|c| c.join(&lit)).collect();
    }
    let pat_dot = seg.first().map(|(c, _)| *c == '.').unwrap_or(false);
    let mut out: Vec<PathBuf> = Vec::new();
    for c in cands {
        let rd = match std::fs::read_dir(c) {
            Ok(r) => r,
            Err(_) => continue,
        };
        let mut names: Vec<String> = Vec::new();
        for e in rd.flatten() {
            names.push(e.file_name().to_string_lossy().into_owned());
        }
        names.sort();
        for name in names {
            if name.starts_with('.') && !pat_dot {
                continue;
            }
            let nc: Vec<char> = name.chars().collect();
            if match_segment(seg, &nc) {
                out.push(c.join(&name));
            }
        }
    }
    out
}

/// 解析 `[...]` 字符类。返回 Some((是否匹配, 类之后的下标))；没有闭合 `]` 时返回 None。
fn match_class(p: &[(char, bool)], start: usize, ch: Option<char>) -> Option<(bool, usize)> {
    let mut i = start + 1;
    let mut negate = false;
    if i < p.len() && (p[i].0 == '!' || p[i].0 == '^') {
        negate = true;
        i += 1;
    }
    let mut matched = false;
    let mut first = true;
    let mut closed = false;
    while i < p.len() {
        let c = p[i].0;
        if c == ']' && !first {
            closed = true;
            i += 1;
            break;
        }
        first = false;
        if i + 2 < p.len() && p[i + 1].0 == '-' && p[i + 2].0 != ']' {
            let lo = c;
            let hi = p[i + 2].0;
            if let Some(ch) = ch {
                if ch >= lo && ch <= hi {
                    matched = true;
                }
            }
            i += 3;
        } else {
            if let Some(ch) = ch {
                if ch == c {
                    matched = true;
                }
            }
            i += 1;
        }
    }
    if !closed {
        return None;
    }
    Some((if negate { !matched } else { matched }, i))
}

pub fn match_segment(pat: &[(char, bool)], name: &[char]) -> bool {
    fn rec(p: &[(char, bool)], pi: usize, n: &[char], ni: usize) -> bool {
        if pi == p.len() {
            return ni == n.len();
        }
        let (c, active) = p[pi];
        if active && c == '*' {
            let mut k = ni;
            loop {
                if rec(p, pi + 1, n, k) {
                    return true;
                }
                if k >= n.len() {
                    return false;
                }
                k += 1;
            }
        } else if active && c == '?' {
            if ni < n.len() {
                rec(p, pi + 1, n, ni + 1)
            } else {
                false
            }
        } else if active && c == '[' {
            match match_class(p, pi, n.get(ni).copied()) {
                Some((ok, next_pi)) => {
                    if ni < n.len() && ok {
                        rec(p, next_pi, n, ni + 1)
                    } else {
                        false
                    }
                }
                None => {
                    if ni < n.len() && n[ni] == '[' {
                        rec(p, pi + 1, n, ni + 1)
                    } else {
                        false
                    }
                }
            }
        } else if ni < n.len() && n[ni] == c {
            rec(p, pi + 1, n, ni + 1)
        } else {
            false
        }
    }
    rec(pat, 0, name, 0)
}
