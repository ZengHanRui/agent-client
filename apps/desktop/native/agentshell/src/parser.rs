//! 语法分析：Token 流 -> List(AndOr(Pipeline(Segment)))。

use crate::lexer::{RedirOp, Token, Word};

#[derive(Debug, Clone, PartialEq)]
pub struct Redir {
    pub kind: RedirOp,
    pub target: Option<Word>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Segment {
    pub words: Vec<Word>,
    pub redirs: Vec<Redir>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Pipeline {
    pub segments: Vec<Segment>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AndOrOp {
    And,
    Or,
}

#[derive(Debug, Clone, PartialEq)]
pub struct AndOr {
    pub first: Pipeline,
    pub rest: Vec<(AndOrOp, Pipeline)>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct List {
    pub items: Vec<AndOr>,
}

fn tok_desc(tok: &Token) -> String {
    match tok {
        Token::Word(w) => {
            let mut s = String::new();
            for p in &w.pieces {
                match p {
                    crate::lexer::Piece::Lit { text, .. } => s.push_str(text),
                    crate::lexer::Piece::Var(n, _) => {
                        s.push('$');
                        s.push_str(n);
                    }
                }
            }
            format!("`{}'", s)
        }
        Token::Pipe => "`|'".to_string(),
        Token::And => "`&&'".to_string(),
        Token::Or => "`||'".to_string(),
        Token::Semi => "`;'".to_string(),
        Token::Redir(op) => match op {
            RedirOp::Out => "`>'".to_string(),
            RedirOp::Append => "`>>'".to_string(),
            RedirOp::In => "`<'".to_string(),
            RedirOp::ErrOut => "`2>'".to_string(),
            RedirOp::ErrAppend => "`2>>'".to_string(),
            RedirOp::ErrToOut => "`2>&1'".to_string(),
            RedirOp::BothOut => "`&>'".to_string(),
            RedirOp::BothAppend => "`&>>'".to_string(),
        },
    }
}

struct Parser<'a> {
    toks: &'a [Token],
    pos: usize,
}

impl<'a> Parser<'a> {
    fn parse_segment(&mut self) -> Result<Segment, String> {
        let mut words: Vec<Word> = Vec::new();
        let mut redirs: Vec<Redir> = Vec::new();
        loop {
            if self.pos >= self.toks.len() {
                break;
            }
            match &self.toks[self.pos] {
                Token::Word(w) => {
                    words.push(w.clone());
                    self.pos += 1;
                }
                Token::Redir(op) => {
                    let kind = *op;
                    self.pos += 1;
                    if kind == RedirOp::ErrToOut {
                        redirs.push(Redir { kind, target: None });
                    } else {
                        match self.toks.get(self.pos) {
                            Some(Token::Word(w)) => {
                                redirs.push(Redir {
                                    kind,
                                    target: Some(w.clone()),
                                });
                                self.pos += 1;
                            }
                            Some(other) => {
                                return Err(format!(
                                    "syntax error: expected file name after redirection, got {}",
                                    tok_desc(other)
                                ));
                            }
                            None => {
                                return Err(
                                    "syntax error: expected file name after redirection".to_string()
                                );
                            }
                        }
                    }
                }
                _ => break,
            }
        }
        if words.is_empty() && redirs.is_empty() {
            if self.pos < self.toks.len() {
                return Err(format!(
                    "syntax error near unexpected token {}",
                    tok_desc(&self.toks[self.pos])
                ));
            }
            return Err("syntax error: empty command".to_string());
        }
        Ok(Segment { words, redirs })
    }

    fn parse_pipeline(&mut self) -> Result<Pipeline, String> {
        let first = self.parse_segment()?;
        let mut segments = vec![first];
        while self.pos < self.toks.len() && matches!(self.toks[self.pos], Token::Pipe) {
            self.pos += 1;
            if self.pos >= self.toks.len() {
                return Err("syntax error: unexpected end of command after `|'".to_string());
            }
            segments.push(self.parse_segment()?);
        }
        Ok(Pipeline { segments })
    }

    fn parse_andor(&mut self) -> Result<AndOr, String> {
        let first = self.parse_pipeline()?;
        let mut rest = Vec::new();
        while self.pos < self.toks.len() {
            let op = match self.toks[self.pos] {
                Token::And => AndOrOp::And,
                Token::Or => AndOrOp::Or,
                _ => break,
            };
            self.pos += 1;
            if self.pos >= self.toks.len() {
                return Err(format!(
                    "syntax error: unexpected end of command after {}",
                    tok_desc(&self.toks[self.pos - 1])
                ));
            }
            let pl = self.parse_pipeline()?;
            rest.push((op, pl));
        }
        Ok(AndOr { first, rest })
    }
}

pub fn parse(tokens: &[Token]) -> Result<List, String> {
    let mut p = Parser { toks: tokens, pos: 0 };
    let mut items: Vec<AndOr> = Vec::new();
    loop {
        while p.pos < p.toks.len() && matches!(p.toks[p.pos], Token::Semi) {
            p.pos += 1;
        }
        if p.pos >= p.toks.len() {
            break;
        }
        let ao = p.parse_andor()?;
        items.push(ao);
        if p.pos < p.toks.len() {
            if matches!(p.toks[p.pos], Token::Semi) {
                p.pos += 1;
            } else {
                return Err(format!(
                    "syntax error near unexpected token {}",
                    tok_desc(&p.toks[p.pos])
                ));
            }
        }
    }
    Ok(List { items })
}
