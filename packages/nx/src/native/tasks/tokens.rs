//! Nx tokens as `tasks-runner/tokens.ts` parses and renders them: `{name}` or
//! `{name.path}`, with `??` fallbacks such as `{options.port ?? env.PORT ?? 4200}`.
//! A [`Scope`] says which names are tokens and what they read.

use nx_js_value::is_js_whitespace;

pub(in crate::native::tasks) enum Node {
    Text(String),
    Token(Token),
}

pub(in crate::native::tasks) struct Token {
    pub raw: String,
    pub parts: Vec<Part>,
}

pub(in crate::native::tasks) enum Part {
    Reference { name: String, path: Option<String> },
    Literal(Vec<Node>),
}

pub(in crate::native::tasks) trait Scope {
    type Error;

    /// Whether `{name}` or `{name.path}` is a token. A fallback `env.` skips this check
    fn is_token(&self, name: &str, path: Option<&str>) -> bool;
    /// The text a reference renders as; `None` when it is unset
    fn text(
        &self,
        name: &str,
        path: Option<&str>,
        token: &str,
    ) -> Result<Option<String>, Self::Error>;
    /// What a token renders as when none of its references is set
    fn no_value(&self, token: &str) -> Result<String, Self::Error>;
    /// Whether `env.` can be a reference, as a JS scope with an `env` allows
    fn reads_env(&self) -> bool {
        true
    }
}

/// Deeper fallbacks would overflow this thread's stack, where JS throws a
/// `RangeError` past about 1,300
const MAX_TOKEN_DEPTH: usize = 64;

#[derive(Debug)]
pub(in crate::native::tasks) enum TokenError {
    /// Fallbacks nested deeper than Rust follows
    TooDeep,
    /// A fallback after a literal, which JS throws on
    UnusedFallback(String),
}

impl std::fmt::Display for TokenError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            TokenError::TooDeep => f.write_str("Fallbacks nest too deep"),
            TokenError::UnusedFallback(message) => f.write_str(message),
        }
    }
}

pub(in crate::native::tasks) fn parse_tokens(
    template: &str,
    scope: &impl Scope,
) -> Result<Vec<Node>, TokenError> {
    parse_tokens_at(template, scope, 0)
}

fn parse_tokens_at(
    template: &str,
    scope: &impl Scope,
    depth: usize,
) -> Result<Vec<Node>, TokenError> {
    if depth > MAX_TOKEN_DEPTH {
        return Err(TokenError::TooDeep);
    }
    let mut nodes = Vec::new();
    let mut text = String::new();
    let mut index = 0;
    while let Some(offset) = template[index..].find('{') {
        let open = index + offset;
        let token = match find_closing_brace(template, open) {
            Some(close) => parse_token(&template[open..=close], scope, depth)?.map(|t| (t, close)),
            None => None,
        };
        let Some((token, close)) = token else {
            // Not a token, but a token can still sit inside it: `{a,{projectRoot}}`
            text.push_str(&template[index..=open]);
            index = open + 1;
            continue;
        };
        text.push_str(&template[index..open]);
        if !text.is_empty() {
            nodes.push(Node::Text(std::mem::take(&mut text)));
        }
        nodes.push(Node::Token(token));
        index = close + 1;
    }
    text.push_str(&template[index..]);
    if !text.is_empty() {
        nodes.push(Node::Text(text));
    }
    Ok(nodes)
}

pub(in crate::native::tasks) fn render_tokens<S: Scope>(
    nodes: &[Node],
    scope: &S,
) -> Result<String, S::Error> {
    let mut rendered = String::new();
    for node in nodes {
        match node {
            Node::Text(text) => rendered.push_str(text),
            Node::Token(token) => rendered.push_str(&resolve_token(token, scope)?),
        }
    }
    Ok(rendered)
}

fn resolve_token<S: Scope>(token: &Token, scope: &S) -> Result<String, S::Error> {
    for part in &token.parts {
        match part {
            Part::Literal(nodes) => return render_tokens(nodes, scope),
            Part::Reference { name, path } => {
                if let Some(text) = scope.text(name, path.as_deref(), &token.raw)? {
                    return Ok(text);
                }
            }
        }
    }
    scope.no_value(&token.raw)
}

fn parse_token(raw: &str, scope: &impl Scope, depth: usize) -> Result<Option<Token>, TokenError> {
    let sources = split_fallbacks(&raw[1..raw.len() - 1]);
    if parse_reference(sources[0], scope, true).is_none() {
        return Ok(None);
    }
    let last = sources.len() - 1;
    let parts = sources
        .iter()
        .enumerate()
        .map(|(i, source)| {
            if let Some(reference) = parse_reference(source, scope, i == 0) {
                return Ok(reference);
            }
            if i < last {
                return Err(TokenError::UnusedFallback(format!(
                    "\"{raw}\" has a fallback after the literal \"{source}\" that can never be used"
                )));
            }
            Ok(Part::Literal(parse_tokens_at(source, scope, depth + 1)?))
        })
        .collect::<Result<_, _>>()?;
    Ok(Some(Token {
        raw: raw.to_string(),
        parts,
    }))
}

fn parse_reference(source: &str, scope: &impl Scope, first: bool) -> Option<Part> {
    let (name, path) = match source.split_once('.') {
        Some((name, path)) => (name, Some(path)),
        None => (source, None),
    };
    let is_reference = if name == "env" {
        scope.reads_env() && path.is_some_and(is_env_name) && (!first || scope.is_token(name, path))
    } else {
        scope.is_token(name, path)
    };
    is_reference.then(|| Part::Reference {
        name: name.to_string(),
        path: path.map(str::to_string),
    })
}

// The names an env file can define, plus parentheses for Windows names such as
// `ProgramFiles(x86)`. A glob such as `{env.ts,env.d.ts}` stays text
fn is_env_name(path: &str) -> bool {
    !path.is_empty()
        && path
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'(' | b')' | b'-'))
}

fn find_closing_brace(template: &str, open: usize) -> Option<usize> {
    let mut depth = 0usize;
    for (i, byte) in template.bytes().enumerate().skip(open) {
        match byte {
            b'{' => depth += 1,
            b'}' => {
                depth -= 1;
                if depth == 0 {
                    return Some(i);
                }
            }
            _ => {}
        }
    }
    None
}

fn split_fallbacks(expression: &str) -> Vec<&str> {
    let bytes = expression.as_bytes();
    let mut parts = Vec::new();
    let mut depth = 0i32;
    let mut start = 0;
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'{' => depth += 1,
            b'}' => depth -= 1,
            b'?' if depth == 0 && bytes.get(i + 1) == Some(&b'?') => {
                parts.push(&expression[start..i]);
                start = i + 2;
                i += 1;
            }
            _ => {}
        }
        i += 1;
    }
    parts.push(&expression[start..]);
    parts
        .into_iter()
        .map(|part| part.trim_matches(is_js_whitespace))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn trims_fallbacks_as_js_does() {
        assert_eq!(
            split_fallbacks(" a ?? {b ?? c} ??\u{feff}d\u{a0}"),
            ["a", "{b ?? c}", "d"]
        );
        assert_eq!(split_fallbacks("\u{85}x"), ["\u{85}x"]);
    }
}
