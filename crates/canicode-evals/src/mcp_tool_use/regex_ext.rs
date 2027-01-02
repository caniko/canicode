#![forbid(unsafe_code)]

//! Lightweight PCRE-compatible regex wrapper built on `regex::Regex` that adds support for
//! lookahead `(?=...)`/`(?!...)`, lookbehind `(?<=...)`/`(?<!...)`, lazy negative-lookahead
//! scans `(?:(?!...)[\s\S])*?`, and `\1` backreferences used across the 325 `mcp-tool-use` cases.
//!
//! Fails loudly at compile time if a pattern uses unsupported syntax rather than silently
//! returning `false`.

use anyhow::{Result, bail};
use regex::{Regex, RegexBuilder};

#[derive(Clone, Debug)]
pub enum ExtendedRegex {
    Native(Regex),
    Ast {
        case_insensitive: bool,
        multi_line: bool,
        dot_all: bool,
        root: Node,
    },
}

#[derive(Clone, Debug)]
pub enum Node {
    Alt(Vec<Node>),
    Seq(Vec<Node>),
    Atom {
        regex: Regex,
    },
    Lookahead {
        negated: bool,
        inner: Box<Node>,
    },
    Lookbehind {
        negated: bool,
        end_regex: Regex,
    },
    Capture {
        slot: usize,
        regex: Regex,
    },
    Backref(usize),
    LazyScanNot {
        forbidden: Box<Node>,
    },
}

#[derive(Clone, Copy)]
struct Flags {
    case_insensitive: bool,
    multi_line: bool,
    dot_all: bool,
}

fn build_regex(pattern: &str, flags: Flags) -> Result<Regex> {
    RegexBuilder::new(pattern)
        .case_insensitive(flags.case_insensitive)
        .multi_line(flags.multi_line)
        .dot_matches_new_line(flags.dot_all)
        .build()
        .map_err(|e| anyhow::anyhow!("regex compile error for /{pattern}/: {e}"))
}

fn unwrap_js_literal(raw: &str) -> (&str, Flags) {
    if let Some(stripped) = raw.strip_prefix('/')
        && let Some(last_slash) = stripped.rfind('/')
    {
        let body = &stripped[..last_slash];
        let flag_str = &stripped[last_slash + 1..];
        if flag_str
            .chars()
            .all(|c| matches!(c, 'i' | 'm' | 's' | 'u'))
        {
            return (
                body,
                Flags {
                    case_insensitive: flag_str.contains('i'),
                    multi_line: flag_str.contains('m'),
                    dot_all: flag_str.contains('s'),
                },
            );
        }
    }
    (
        raw,
        Flags {
            case_insensitive: false,
            multi_line: false,
            dot_all: false,
        },
    )
}

impl ExtendedRegex {
    pub fn compile(raw: &str) -> Result<Self> {
        let (pattern, flags) = unwrap_js_literal(raw);
        if let Ok(native) = build_regex(pattern, flags) {
            return Ok(Self::Native(native));
        }
        let mut next_cap = 1usize;
        let root = parse_alt(pattern, flags, &mut next_cap)?;
        Ok(Self::Ast {
            case_insensitive: flags.case_insensitive,
            multi_line: flags.multi_line,
            dot_all: flags.dot_all,
            root,
        })
    }

    pub fn is_match(&self, text: &str) -> bool {
        match self {
            Self::Native(re) => re.is_match(text),
            Self::Ast { root, .. } => {
                // Try matching starting at every UTF-8 char boundary in `text`.
                for (idx, _) in text.char_indices() {
                    let mut caps: Vec<Option<String>> = vec![None; 4];
                    if !match_node(root, text, idx, &mut caps).is_empty() {
                        return true;
                    }
                }
                let mut caps: Vec<Option<String>> = vec![None; 4];
                !match_node(root, text, text.len(), &mut caps).is_empty()
            }
        }
    }
}

/// Finds the matching `)` for an opening `(` at byte offset `open_idx`, respecting escapes and `[...]`.
fn find_matching_paren(s: &str, open_idx: usize) -> Option<usize> {
    let bytes = s.as_bytes();
    let mut i = open_idx + 1;
    let mut depth = 1usize;
    let mut in_class = false;
    while i < bytes.len() {
        let b = bytes[i];
        if b == b'\\' {
            i += 2;
            continue;
        }
        if in_class {
            if b == b']' {
                in_class = false;
            }
            i += 1;
            continue;
        }
        match b {
            b'[' => in_class = true,
            b'(' => depth += 1,
            b')' => {
                depth -= 1;
                if depth == 0 {
                    return Some(i);
                }
            }
            _ => {}
        }
        i += 1;
    }
    None
}

fn contains_extended_feature(s: &str) -> bool {
    let bytes = s.as_bytes();
    let mut i = 0;
    let mut in_class = false;
    while i < bytes.len() {
        if bytes[i] == b'\\' {
            if !in_class && i + 1 < bytes.len() && (b'1'..=b'9').contains(&bytes[i + 1]) {
                return true;
            }
            i += 2;
            continue;
        }
        if in_class {
            if bytes[i] == b']' {
                in_class = false;
            }
            i += 1;
            continue;
        }
        if bytes[i] == b'[' {
            in_class = true;
            i += 1;
            continue;
        }
        if bytes[i] == b'('
            && i + 2 < bytes.len()
            && bytes[i + 1] == b'?'
            && (bytes[i + 2] == b'='
                || bytes[i + 2] == b'!'
                || (bytes[i + 2] == b'<'
                    && i + 3 < bytes.len()
                    && (bytes[i + 3] == b'=' || bytes[i + 3] == b'!')))
        {
            return true;
        }
        i += 1;
    }
    false
}

fn split_top_level_alt(s: &str) -> Vec<&str> {
    let bytes = s.as_bytes();
    let mut parts = Vec::new();
    let mut start = 0;
    let mut depth = 0usize;
    let mut in_class = false;
    let mut i = 0;
    while i < bytes.len() {
        let b = bytes[i];
        if b == b'\\' {
            i += 2;
            continue;
        }
        if in_class {
            if b == b']' {
                in_class = false;
            }
            i += 1;
            continue;
        }
        match b {
            b'[' => in_class = true,
            b'(' => depth += 1,
            b')' => depth = depth.saturating_sub(1),
            b'|' if depth == 0 => {
                parts.push(&s[start..i]);
                start = i + 1;
            }
            _ => {}
        }
        i += 1;
    }
    parts.push(&s[start..]);
    parts
}

fn make_atom(raw: &str, flags: Flags) -> Result<Node> {
    let regex = build_regex(raw, flags)?;
    Ok(Node::Atom { regex })
}

fn parse_alt(s: &str, flags: Flags, next_cap: &mut usize) -> Result<Node> {
    if !contains_extended_feature(s) {
        return make_atom(s, flags);
    }
    let branches = split_top_level_alt(s);
    if branches.len() > 1 {
        let mut nodes = Vec::with_capacity(branches.len());
        for b in branches {
            let mut branch_cap = *next_cap;
            nodes.push(parse_seq(b, flags, &mut branch_cap)?);
        }
        return Ok(Node::Alt(nodes));
    }
    parse_seq(s, flags, next_cap)
}

fn has_backref_ahead(s: &str) -> bool {
    let bytes = s.as_bytes();
    let mut i = 0;
    let mut in_class = false;
    while i < bytes.len() {
        if bytes[i] == b'\\' {
            if !in_class && i + 1 < bytes.len() && (b'1'..=b'9').contains(&bytes[i + 1]) {
                return true;
            }
            i += 2;
            continue;
        }
        if in_class {
            if bytes[i] == b']' {
                in_class = false;
            }
        } else if bytes[i] == b'[' {
            in_class = true;
        }
        i += 1;
    }
    false
}

fn parse_seq(s: &str, flags: Flags, next_cap: &mut usize) -> Result<Node> {
    if !contains_extended_feature(s) {
        return make_atom(s, flags);
    }
    let bytes = s.as_bytes();
    let mut nodes: Vec<Node> = Vec::new();
    let mut buf = String::new();
    let mut i = 0;

    let flush_buf = |buf: &mut String, nodes: &mut Vec<Node>| -> Result<()> {
        if !buf.is_empty() {
            nodes.push(make_atom(buf, flags)?);
            buf.clear();
        }
        Ok(())
    };

    while i < bytes.len() {
        let b = bytes[i];
        if b == b'\\' {
            if i + 1 < bytes.len() && (b'1'..=b'9').contains(&bytes[i + 1]) {
                flush_buf(&mut buf, &mut nodes)?;
                let slot = (bytes[i + 1] - b'0') as usize;
                nodes.push(Node::Backref(slot));
                i += 2;
                continue;
            }
            let end = (i + 2).min(bytes.len());
            buf.push_str(&s[i..end]);
            i = end;
            continue;
        }
        if b == b'[' {
            let start = i;
            i += 1;
            while i < bytes.len() {
                if bytes[i] == b'\\' {
                    i += 2;
                    continue;
                }
                if bytes[i] == b']' {
                    i += 1;
                    break;
                }
                i += 1;
            }
            buf.push_str(&s[start..i]);
            continue;
        }
        if b == b'(' {
            let Some(close) = find_matching_paren(s, i) else {
                bail!("unmatched '(' in regex: {s}");
            };
            let rest = &s[i..=close];
            let after_close = &s[close + 1..];

            // Lookahead / Lookbehind
            if rest.starts_with("(?=") || rest.starts_with("(?!") {
                flush_buf(&mut buf, &mut nodes)?;
                let negated = rest.starts_with("(?!");
                let inner_str = &rest[3..rest.len() - 1];
                let inner = parse_alt(inner_str, flags, next_cap)?;
                nodes.push(Node::Lookahead {
                    negated,
                    inner: Box::new(inner),
                });
                i = close + 1;
                continue;
            }
            if rest.starts_with("(?<=") || rest.starts_with("(?<!") {
                flush_buf(&mut buf, &mut nodes)?;
                let negated = rest.starts_with("(?<!");
                let inner_str = &rest[4..rest.len() - 1];
                let end_regex = build_regex(&format!("(?:{inner_str})\\z"), flags)?;
                nodes.push(Node::Lookbehind { negated, end_regex });
                i = close + 1;
                continue;
            }

            // Quantified negative-lookahead scan: `(?:(?!BAD)[\s\S])*?` or `(?:(?!BAD).)*?`
            if rest.starts_with("(?:(?!")
                && (after_close.starts_with("*?") || after_close.starts_with('*'))
            {
                let inner_open = i + 3;
                if let Some(inner_close) = find_matching_paren(s, inner_open) {
                    let tail_in_group = &s[inner_close + 1..close];
                    if tail_in_group == r"[\s\S]" || tail_in_group == "." {
                        flush_buf(&mut buf, &mut nodes)?;
                        let bad_str = &s[inner_open + 3..inner_close];
                        let forbidden = parse_alt(bad_str, flags, next_cap)?;
                        nodes.push(Node::LazyScanNot {
                            forbidden: Box::new(forbidden),
                        });
                        i = close + 1 + if after_close.starts_with("*?") { 2 } else { 1 };
                        continue;
                    }
                }
            }

            // Capturing group needed by a later `\1` backref
            if !rest.starts_with("(?") && has_backref_ahead(after_close) {
                flush_buf(&mut buf, &mut nodes)?;
                let slot = *next_cap;
                *next_cap += 1;
                let inner_str = &rest[1..rest.len() - 1];
                let regex = build_regex(inner_str, flags)?;
                nodes.push(Node::Capture { slot, regex });
                i = close + 1;
                continue;
            }

            // Plain group that contains an extended feature inside
            if contains_extended_feature(&rest[1..rest.len() - 1]) {
                flush_buf(&mut buf, &mut nodes)?;
                let inner_str = if rest.starts_with("(?:") {
                    &rest[3..rest.len() - 1]
                } else {
                    *next_cap += 1;
                    &rest[1..rest.len() - 1]
                };
                nodes.push(parse_alt(inner_str, flags, next_cap)?);
                i = close + 1;
                continue;
            }

            // Ordinary group: keep in plain regex buffer (along with any following quantifier)
            buf.push_str(rest);
            i = close + 1;
            continue;
        }
        let ch = s[i..].chars().next().unwrap();
        buf.push(ch);
        i += ch.len_utf8();
    }

    flush_buf(&mut buf, &mut nodes)?;
    if nodes.len() == 1 {
        Ok(nodes.pop().unwrap())
    } else {
        Ok(Node::Seq(nodes))
    }
}

/// Evaluates `node` anchored at byte offset `pos` in `text`, returning candidate end positions.
fn match_node(node: &Node, text: &str, pos: usize, caps: &mut [Option<String>]) -> Vec<usize> {
    match node {
        Node::Alt(branches) => {
            for b in branches {
                let mut saved = caps.to_vec();
                let res = match_node(b, text, pos, &mut saved);
                if !res.is_empty() {
                    caps.clone_from_slice(&saved);
                    return res;
                }
            }
            Vec::new()
        }
        Node::Seq(items) => match_seq(items, text, pos, caps),
        Node::Atom { regex } => regex
            .find_at(text, pos)
            .filter(|m| m.start() == pos)
            .map(|m| vec![m.end()])
            .unwrap_or_default(),
        Node::Lookahead { negated, inner } => {
            let mut probe_caps = caps.to_vec();
            let matched = !match_node(inner, text, pos, &mut probe_caps).is_empty();
            if matched != *negated {
                vec![pos]
            } else {
                Vec::new()
            }
        }
        Node::Lookbehind { negated, end_regex } => {
            let matched = end_regex.is_match(&text[..pos]);
            if matched != *negated {
                vec![pos]
            } else {
                Vec::new()
            }
        }
        Node::Capture { slot, regex } => {
            if let Some(m) = regex.find_at(text, pos).filter(|m| m.start() == pos) {
                if *slot < caps.len() {
                    caps[*slot] = Some(m.as_str().to_owned());
                }
                vec![m.end()]
            } else {
                Vec::new()
            }
        }
        Node::Backref(slot) => {
            let Some(Some(val)) = caps.get(*slot) else {
                return Vec::new();
            };
            if text[pos..].starts_with(val.as_str()) {
                vec![pos + val.len()]
            } else {
                Vec::new()
            }
        }
        Node::LazyScanNot { forbidden } => {
            let mut positions = Vec::new();
            let mut cur = pos;
            loop {
                positions.push(cur);
                let mut probe_caps = caps.to_vec();
                if !match_node(forbidden, text, cur, &mut probe_caps).is_empty() {
                    break;
                }
                let Some(ch) = text[cur..].chars().next() else {
                    break;
                };
                cur += ch.len_utf8();
            }
            positions
        }
    }
}

fn match_seq(items: &[Node], text: &str, pos: usize, caps: &mut [Option<String>]) -> Vec<usize> {
    let Some((first, rest)) = items.split_first() else {
        return vec![pos];
    };
    let nexts = match_node(first, text, pos, caps);
    if rest.is_empty() {
        return nexts;
    }
    let mut out = Vec::new();
    for next_pos in nexts {
        let mut branch_caps = caps.to_vec();
        let tail = match_seq(rest, text, next_pos, &mut branch_caps);
        if !tail.is_empty() {
            caps.clone_from_slice(&branch_caps);
            out.extend(tail);
            break;
        }
    }
    out
}
