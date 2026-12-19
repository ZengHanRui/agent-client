//! 词法分析：把一行命令切成 Word / 操作符 Token。
//!
//! 规则：
//! - 空白分词；
//! - 单引号内全字面量（不展开、不转义）；
//! - 双引号内支持 `$VAR` / `${VAR}` / `$?` 展开，以及 `\"` `\\` `\$` `\n` `\t` 转义；
//! - 引号外反斜杠转义下一字符（反斜杠+换行视为续行）；
//! - 词首的 `#` 到行尾是注释；
//! - 空引号 `""` / `''` 产生空字符串参数；
//! - 操作符：`|` `&&` `||` `;` `>` `>>` `<` `2>` `2>>` `2>&1` `&>` `&>>`。

#[derive(Debug, Clone, PartialEq)]
pub enum Piece {
    /// 字面量片段；quoted 表示该片段是否来自引号/转义（影响通配符是否生效）。
    Lit { text: String, quoted: bool },
    /// 变量引用：`$VAR` / `${VAR}` / `$?`；第二个字段表示是否处于双引号内。
    Var(String, bool),
}

#[derive(Debug, Clone, PartialEq)]
pub struct Word {
    pub pieces: Vec<Piece>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RedirOp {
    Out,
    Append,
    In,
    ErrOut,
    ErrAppend,
    ErrToOut,
    BothOut,
    BothAppend,
}

#[derive(Debug, Clone, PartialEq)]
pub enum Token {
    Word(Word),
    Pipe,
    And,
    Or,
    Semi,
    Redir(RedirOp),
}

fn push_lit(pieces: &mut Vec<Piece>, text: &str, quoted: bool) {
    if text.is_empty() {
        return;
    }
    if let Some(Piece::Lit { text: t, quoted: q }) = pieces.last_mut() {
        if *q == quoted {
            t.push_str(text);
            return;
        }
    }
    pieces.push(Piece::Lit {
        text: text.to_string(),
        quoted,
    });
}

fn is_name_start(c: char) -> bool {
    c.is_ascii_alphabetic() || c == '_'
}

fn is_name_char(c: char) -> bool {
    c.is_ascii_alphanumeric() || c == '_'
}

/// 解析 `$` 开头的变量引用。返回 (Piece, 新下标)；不是变量引用时 Piece 为 None（`$` 作为字面量）。
fn lex_dollar(chars: &[char], i: usize, in_dquote: bool) -> Result<(Option<Piece>, usize), String> {
    let n = chars.len();
    if i + 1 >= n {
        return Ok((None, i));
    }
    let next = chars[i + 1];
    if next == '?' {
        return Ok((Some(Piece::Var("?".to_string(), in_dquote)), i + 2));
    }
    if next == '{' {
        let mut j = i + 2;
        let mut name = String::new();
        let mut closed = false;
        while j < n {
            if chars[j] == '}' {
                closed = true;
                j += 1;
                break;
            }
            name.push(chars[j]);
            j += 1;
        }
        if !closed {
            return Err("unterminated ${...} in command".to_string());
        }
        return Ok((Some(Piece::Var(name, in_dquote)), j));
    }
    if is_name_start(next) {
        let mut j = i + 1;
        let mut name = String::new();
        while j < n && is_name_char(chars[j]) {
            name.push(chars[j]);
            j += 1;
        }
        return Ok((Some(Piece::Var(name, in_dquote)), j));
    }
    Ok((None, i))
}

fn is_word_delim(c: char) -> bool {
    matches!(c, ' ' | '\t' | '\r' | '\n' | '|' | '&' | ';' | '<' | '>')
}

fn lex_word(chars: &[char], mut i: usize) -> Result<(Word, usize), String> {
    let n = chars.len();
    let mut pieces: Vec<Piece> = Vec::new();
    while i < n {
        let c = chars[i];
        if is_word_delim(c) {
            break;
        }
        match c {
            '\'' => {
                i += 1;
                let mut s = String::new();
                let mut closed = false;
                while i < n {
                    if chars[i] == '\'' {
                        closed = true;
                        i += 1;
                        break;
                    }
                    s.push(chars[i]);
                    i += 1;
                }
                if !closed {
                    return Err("unterminated single quote".to_string());
                }
                push_lit(&mut pieces, &s, true);
            }
            '"' => {
                i += 1;
                let mut closed = false;
                while i < n {
                    let ch = chars[i];
                    if ch == '"' {
                        closed = true;
                        i += 1;
                        break;
                    }
                    if ch == '\\' {
                        if i + 1 >= n {
                            return Err("unterminated double quote".to_string());
                        }
                        let nx = chars[i + 1];
                        match nx {
                            '"' => {
                                push_lit(&mut pieces, "\"", true);
                                i += 2;
                            }
                            '\\' => {
                                push_lit(&mut pieces, "\\", true);
                                i += 2;
                            }
                            '$' => {
                                push_lit(&mut pieces, "$", true);
                                i += 2;
                            }
                            'n' => {
                                push_lit(&mut pieces, "\n", true);
                                i += 2;
                            }
                            't' => {
                                push_lit(&mut pieces, "\t", true);
                                i += 2;
                            }
                            _ => {
                                push_lit(&mut pieces, "\\", true);
                                push_lit(&mut pieces, &nx.to_string(), true);
                                i += 2;
                            }
                        }
                    } else if ch == '$' {
                        let (piece, ni) = lex_dollar(chars, i, true)?;
                        match piece {
                            Some(p) => {
                                pieces.push(p);
                                i = ni;
                            }
                            None => {
                                push_lit(&mut pieces, "$", true);
                                i += 1;
                            }
                        }
                    } else {
                        push_lit(&mut pieces, &ch.to_string(), true);
                        i += 1;
                    }
                }
                if !closed {
                    return Err("unterminated double quote".to_string());
                }
            }
            '\\' => {
                if i + 1 < n {
                    let nx = chars[i + 1];
                    if nx == '\n' {
                        // 反斜杠+换行：续行，丢弃两个字符
                        i += 2;
                    } else if nx == '\r' && i + 2 < n && chars[i + 2] == '\n' {
                        i += 3;
                    } else {
                        push_lit(&mut pieces, &nx.to_string(), true);
                        i += 2;
                    }
                } else {
                    push_lit(&mut pieces, "\\", true);
                    i += 1;
                }
            }
            '$' => {
                let (piece, ni) = lex_dollar(chars, i, false)?;
                match piece {
                    Some(p) => {
                        pieces.push(p);
                        i = ni;
                    }
                    None => {
                        push_lit(&mut pieces, "$", false);
                        i += 1;
                    }
                }
            }
            _ => {
                push_lit(&mut pieces, &c.to_string(), false);
                i += 1;
            }
        }
    }
    Ok((Word { pieces }, i))
}

pub fn lex(input: &str) -> Result<Vec<Token>, String> {
    let chars: Vec<char> = input.chars().collect();
    let n = chars.len();
    let mut i = 0;
    let mut tokens: Vec<Token> = Vec::new();
    while i < n {
        let c = chars[i];
        if c == ' ' || c == '\t' || c == '\r' {
            i += 1;
            continue;
        }
        if c == '\n' {
            tokens.push(Token::Semi);
            i += 1;
            continue;
        }
        if c == '#' {
            // 词首 # 到行尾是注释
            while i < n && chars[i] != '\n' {
                i += 1;
            }
            continue;
        }
        if c == '|' {
            if i + 1 < n && chars[i + 1] == '|' {
                tokens.push(Token::Or);
                i += 2;
            } else {
                tokens.push(Token::Pipe);
                i += 1;
            }
            continue;
        }
        if c == '&' {
            if i + 1 < n && chars[i + 1] == '&' {
                tokens.push(Token::And);
                i += 2;
            } else if i + 1 < n && chars[i + 1] == '>' {
                if i + 2 < n && chars[i + 2] == '>' {
                    tokens.push(Token::Redir(RedirOp::BothAppend));
                    i += 3;
                } else {
                    tokens.push(Token::Redir(RedirOp::BothOut));
                    i += 2;
                }
            } else {
                return Err("syntax error near unexpected token `&' (background jobs are not supported)".to_string());
            }
            continue;
        }
        if c == ';' {
            tokens.push(Token::Semi);
            i += 1;
            continue;
        }
        if c == '>' {
            if i + 1 < n && chars[i + 1] == '>' {
                tokens.push(Token::Redir(RedirOp::Append));
                i += 2;
            } else {
                tokens.push(Token::Redir(RedirOp::Out));
                i += 1;
            }
            continue;
        }
        if c == '<' {
            tokens.push(Token::Redir(RedirOp::In));
            i += 1;
            continue;
        }
        if c == '2' && i + 1 < n && chars[i + 1] == '>' {
            if i + 2 < n && chars[i + 2] == '>' {
                tokens.push(Token::Redir(RedirOp::ErrAppend));
                i += 3;
            } else if i + 2 < n && chars[i + 2] == '&' {
                if i + 3 < n && chars[i + 3] == '1' {
                    tokens.push(Token::Redir(RedirOp::ErrToOut));
                    i += 4;
                } else {
                    return Err("syntax error: only `2>&1` is supported for fd duplication".to_string());
                }
            } else {
                tokens.push(Token::Redir(RedirOp::ErrOut));
                i += 2;
            }
            continue;
        }
        let (word, ni) = lex_word(&chars, i)?;
        tokens.push(Token::Word(word));
        i = ni;
    }
    Ok(tokens)
}
