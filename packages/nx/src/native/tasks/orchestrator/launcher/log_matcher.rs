use vte::{Parser, Perform};

/// Done once every pattern has appeared in the fed output, in any order, even
/// split across chunks or interleaved with terminal control sequences.
#[napi]
pub struct LogMatcher {
    pending: Vec<String>,
    parser: Parser,
    visible: Visible,
}

// What a terminal would show: printable characters and C0 controls. Escape
// sequences of every family reach the other callbacks and are dropped.
#[derive(Default)]
struct Visible(String);

impl Perform for Visible {
    fn print(&mut self, c: char) {
        self.0.push(c);
    }

    fn execute(&mut self, byte: u8) {
        self.0.push(byte as char);
    }
}

#[napi]
impl LogMatcher {
    #[napi(constructor)]
    pub fn new(patterns: Vec<String>) -> Self {
        Self {
            pending: patterns,
            parser: Parser::new(),
            visible: Visible::default(),
        }
    }

    #[napi]
    pub fn feed(&mut self, chunk: String) -> bool {
        self.parser.advance(&mut self.visible, chunk.as_bytes());
        let tail = &mut self.visible.0;
        self.pending
            .retain(|pattern| !tail.contains(pattern.as_str()));
        let keep = self
            .pending
            .iter()
            .map(|pattern| pattern.len().saturating_sub(1))
            .max()
            .unwrap_or(0);
        let start = tail.ceil_char_boundary(tail.len().saturating_sub(keep));
        tail.drain(..start);
        self.pending.is_empty()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn log_matcher_needs_every_pattern_in_any_order() {
        let mut matcher = LogMatcher::new(vec!["ready".into(), "listening".into()]);
        assert!(!matcher.feed("starting...".into()));
        assert!(!matcher.feed("server listening on 3000".into()));
        assert!(matcher.feed("ready".into()));
    }

    #[test]
    fn log_matcher_ignores_control_sequences_and_keeps_char_boundaries() {
        let mut matcher = LogMatcher::new(vec!["ready".into()]);
        assert!(matcher.feed("\x1b[32mrea\x1b[0mdy".into()));
        let mut matcher = LogMatcher::new(vec!["ready".into()]);
        assert!(!matcher.feed("rea\x1b[".into()));
        assert!(matcher.feed("32mdy".into()));
        let mut matcher = LogMatcher::new(vec!["ready".into()]);
        assert!(!matcher.feed("rea\x1b".into()));
        assert!(matcher.feed("[0mdy".into()));
        let mut matcher = LogMatcher::new(vec!["éready".into()]);
        assert!(!matcher.feed("éééa".into()));
        assert!(matcher.feed("éready".into()));
    }

    #[test]
    fn log_matcher_ignores_control_strings() {
        // A title or hyperlink payload is not visible text
        let mut matcher = LogMatcher::new(vec!["ready".into()]);
        assert!(!matcher.feed("\x1b]0;ready\x07".into()));
        assert!(!matcher.feed("\x1b]8;;http://ready\x1b\\".into()));
        assert!(!matcher.feed("\x1bPready\x1b\\\x1b_ready\x1b\\".into()));
        assert!(matcher.feed("ready".into()));
        // A marker split by a control string is still one word
        let mut matcher = LogMatcher::new(vec!["ready".into()]);
        assert!(matcher.feed("rea\x1b]0;title\x07dy".into()));
        let mut matcher = LogMatcher::new(vec!["ready".into()]);
        assert!(matcher.feed("rea\x1b]8;;http://x\x1b\\dy".into()));
        // Split opener, split payload and a split ST terminator
        let mut matcher = LogMatcher::new(vec!["ready".into()]);
        assert!(!matcher.feed("rea\x1b".into()));
        assert!(!matcher.feed("]0;ti".into()));
        assert!(!matcher.feed("tle\x1b".into()));
        assert!(matcher.feed("\\dy".into()));
    }

    #[test]
    fn log_matcher_keeps_only_what_a_split_pattern_needs() {
        let mut matcher = LogMatcher::new(vec!["ready".into(), "listening".into()]);
        assert!(!matcher.feed("x".repeat(10_000)));
        assert!(matcher.visible.0.len() < "listening".len());
    }
}
