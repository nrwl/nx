//! `new RegExp(pattern).test(subject)`, for patterns in the syntax that JS
//! and the `regex` crate read alike

use regex::Regex;

const DIGIT: &str = r"0-9";
const WORD: &str = r"0-9A-Za-z_";
/// `\s`: WhiteSpace and LineTerminator
const SPACE: &str = r"\x{9}-\x{D}\x{20}\x{A0}\x{1680}\x{2000}-\x{200A}\x{2028}\x{2029}\x{202F}\x{205F}\x{3000}\x{FEFF}";

/// None when JS may read the pattern or match the subject otherwise
pub(super) fn test(pattern: &str, subject: &str) -> Option<bool> {
    // Without the `u` flag JS matches UTF-16 units, two to an astral character
    if pattern
        .chars()
        .chain(subject.chars())
        .any(|c| c > '\u{FFFF}')
    {
        return None;
    }
    let mut parser = Parser {
        chars: pattern.chars().collect(),
        at: 0,
        depth: 0,
    };
    let translated = parser.disjunction()?;
    if parser.at != parser.chars.len() {
        return None;
    }
    Some(Regex::new(&translated).ok()?.is_match(subject))
}

/// The regex crate's own nesting limit. Deeper groups would overflow this
/// thread's stack
const MAX_GROUP_DEPTH: usize = 250;

struct Parser {
    chars: Vec<char>,
    at: usize,
    depth: usize,
}

enum ClassAtom {
    Char(char),
    Set(&'static str, bool),
}

fn literal(c: char) -> String {
    format!(r"\x{{{:X}}}", c as u32)
}

fn set(chars: &str, negated: bool) -> String {
    format!("[{}{chars}]", if negated { "^" } else { "" })
}

impl Parser {
    fn peek(&self) -> Option<char> {
        self.chars.get(self.at).copied()
    }

    fn eat(&mut self, c: char) -> bool {
        let found = self.peek() == Some(c);
        self.at += found as usize;
        found
    }

    fn disjunction(&mut self) -> Option<String> {
        let mut out = self.alternative()?;
        while self.eat('|') {
            out.push('|');
            out.push_str(&self.alternative()?);
        }
        Some(out)
    }

    fn alternative(&mut self) -> Option<String> {
        let mut out = String::new();
        while let Some(c) = self.peek() {
            match c {
                '|' | ')' => break,
                '^' | '$' => {
                    self.at += 1;
                    out.push(c);
                    if self.quantifier()?.is_some() {
                        return None;
                    }
                }
                _ => {
                    out.push_str(&self.atom()?);
                    if let Some(quantifier) = self.quantifier()? {
                        out.push_str(&quantifier);
                    }
                }
            }
        }
        Some(out)
    }

    /// Some(None) when none follows; None for one JS would reject
    fn quantifier(&mut self) -> Option<Option<String>> {
        let mut out = match self.peek() {
            Some(c @ ('*' | '+' | '?')) => {
                self.at += 1;
                c.to_string()
            }
            Some('{') => match self.braces()? {
                Some(braces) => braces,
                None => return Some(None),
            },
            _ => return Some(None),
        };
        if self.eat('?') {
            out.push('?');
        }
        Some(Some(out))
    }

    /// `{n}`, `{n,}` or `{n,m}` at a `{`: Some(None) when JS reads the `{` as
    /// itself, None when it rejects the counts or they overflow
    fn braces(&mut self) -> Option<Option<String>> {
        let start = self.at;
        self.at += 1;
        let min = self.digits();
        let comma = min.is_some() && self.eat(',');
        let max = if comma { self.digits() } else { None };
        let Some(min) = min.filter(|_| self.eat('}')) else {
            self.at = start;
            return Some(None);
        };
        let min: u32 = min.parse().ok()?;
        let max: Option<u32> = match max {
            Some(max) => Some(max.parse().ok()?),
            None => None,
        };
        if max.is_some_and(|max| max < min) {
            return None;
        }
        Some(Some(match (comma, max) {
            (false, _) => format!("{{{min}}}"),
            (true, None) => format!("{{{min},}}"),
            (true, Some(max)) => format!("{{{min},{max}}}"),
        }))
    }

    fn digits(&mut self) -> Option<String> {
        let start = self.at;
        while self.peek().is_some_and(|c| c.is_ascii_digit()) {
            self.at += 1;
        }
        (self.at > start).then(|| self.chars[start..self.at].iter().collect())
    }

    fn atom(&mut self) -> Option<String> {
        let c = self.peek()?;
        self.at += 1;
        match c {
            '(' => {
                if self.eat('?') && !self.eat(':') || self.depth == MAX_GROUP_DEPTH {
                    return None;
                }
                self.depth += 1;
                let inner = self.disjunction()?;
                self.depth -= 1;
                self.eat(')').then(|| format!("(?:{inner})"))
            }
            '[' => self.class(),
            '.' => Some(set(r"\n\r\x{2028}\x{2029}", true)),
            '\\' => match self.class_escape(false)? {
                ClassAtom::Char(c) => Some(literal(c)),
                ClassAtom::Set(chars, negated) => Some(set(chars, negated)),
            },
            // Nothing to repeat
            '*' | '+' | '?' => None,
            '{' => {
                self.at -= 1;
                match self.braces()? {
                    Some(_) => None,
                    None => {
                        self.at += 1;
                        Some(literal('{'))
                    }
                }
            }
            c => Some(literal(c)),
        }
    }

    /// After a `\`, in a class or out of one
    fn class_escape(&mut self, in_class: bool) -> Option<ClassAtom> {
        let c = self.peek()?;
        self.at += 1;
        Some(match c {
            'd' => ClassAtom::Set(DIGIT, false),
            'D' => ClassAtom::Set(DIGIT, true),
            'w' => ClassAtom::Set(WORD, false),
            'W' => ClassAtom::Set(WORD, true),
            's' => ClassAtom::Set(SPACE, false),
            'S' => ClassAtom::Set(SPACE, true),
            't' => ClassAtom::Char('\t'),
            'n' => ClassAtom::Char('\n'),
            'r' => ClassAtom::Char('\r'),
            'v' => ClassAtom::Char('\u{B}'),
            'f' => ClassAtom::Char('\u{C}'),
            'b' if in_class => ClassAtom::Char('\u{8}'),
            '0' if !self.peek().is_some_and(|c| c.is_ascii_digit()) => ClassAtom::Char('\0'),
            'x' => ClassAtom::Char(self.hex(2)?),
            'u' => ClassAtom::Char(self.hex(4)?),
            c if c.is_ascii_punctuation() => ClassAtom::Char(c),
            _ => return None,
        })
    }

    fn hex(&mut self, digits: usize) -> Option<char> {
        let text: String = self.chars.get(self.at..self.at + digits)?.iter().collect();
        if !text.chars().all(|c| c.is_ascii_hexdigit()) {
            return None;
        }
        self.at += digits;
        char::from_u32(u32::from_str_radix(&text, 16).ok()?)
    }

    fn class_atom(&mut self) -> Option<ClassAtom> {
        match self.peek()? {
            '\\' => {
                self.at += 1;
                self.class_escape(true)
            }
            c => {
                self.at += 1;
                Some(ClassAtom::Char(c))
            }
        }
    }

    fn class(&mut self) -> Option<String> {
        let negated = self.eat('^');
        let mut items = String::new();
        let mut empty = true;
        while !self.eat(']') {
            let start = self.class_atom()?;
            empty = false;
            let range = self.peek() == Some('-') && self.chars.get(self.at + 1) != Some(&']');
            if !range {
                items.push_str(&class_item(start));
                continue;
            }
            self.at += 1;
            let end = self.class_atom()?;
            match (start, end) {
                (ClassAtom::Char(a), ClassAtom::Char(b)) if a <= b => {
                    items.push_str(&format!("{}-{}", literal(a), literal(b)));
                }
                (ClassAtom::Char(_), ClassAtom::Char(_)) => return None,
                // A range with a set at either end is the set, `-` and the other
                (start, end) => {
                    items.push_str(&class_item(start));
                    items.push_str(&literal('-'));
                    items.push_str(&class_item(end));
                }
            }
        }
        // `[]` matches nothing and `[^]` anything; the crate takes neither
        if empty {
            return None;
        }
        Some(format!("[{}{items}]", if negated { "^" } else { "" }))
    }
}

fn class_item(atom: ClassAtom) -> String {
    match atom {
        ClassAtom::Char(c) => literal(c),
        ClassAtom::Set(chars, negated) => set(chars, negated),
    }
}

#[cfg(test)]
mod tests {
    use super::test;

    #[test]
    fn declines_groups_nested_deeper_than_its_stack() {
        let nested = "(".repeat(20_000) + "a" + &")".repeat(20_000);
        assert_eq!(test(&nested, "a"), None);
        assert_eq!(test(&"(".repeat(20_000), "a"), None);
        let shallow = "(".repeat(10) + "a" + &")".repeat(10);
        assert_eq!(test(&shallow, "a"), Some(true));
    }

    #[test]
    fn tests_as_js_does_or_declines() {
        let subjects = [
            "",
            "a",
            "aa",
            "aab",
            "b",
            "abc",
            "a.js",
            "x.mjs",
            "style.scss",
            "en-US",
            "en-Latn-US",
            "a:b",
            "a:b:c",
            "a b:c",
            "100x200",
            "x200",
            "file-name.ts",
            ".foo",
            ".",
            "A",
            "_",
            "é",
            "àé",
            "\n",
            "a\nb",
            "\u{2028}",
            "x\ty",
            "{2}",
            "a{",
            "a{,2}",
            "]",
            "}",
            "\u{8}",
            "foo bar",
            "\u{a0}",
            "a)",
            "-",
            "y",
            "xy",
            "xxy",
            "aaa",
            "a-",
            "9",
            "\u{0}",
        ];
        // `new RegExp(pattern).test(subject)` for each subject, or None where JS rejects the
        // pattern; `declined` are those Rust leaves to JS
        for (pattern, js, declined) in [
            (
                "\\.[cm]?jsx?$",
                Some("00000011000000000000000000000000000000000000"),
                false,
            ),
            (
                "^[\\w\\-.]*$",
                Some("11111111111000111111100000000000000011111110"),
                false,
            ),
            (
                "\\.(?:css|scss|sass|less)$",
                Some("00000000100000000000000000000000000000000000"),
                false,
            ),
            (
                "^[a-zA-Z]{2,3}(-[a-zA-Z]{4})?(-([a-zA-Z]{2}|[0-9]{3}))?(-[a-zA-Z]{5,8})?(-x(-[a-zA-Z0-9]{1,8})+)?$",
                Some("00110100011000000000000000000000000000111000"),
                false,
            ),
            (
                "\\.(([cm]?[jt])sx?|json)$",
                Some("00000011000000001000000000000000000000000000"),
                false,
            ),
            (
                "^\\.\\S+$",
                Some("00000000000000000100000000000000000000000000"),
                false,
            ),
            (
                "^[-\\w\\.]*$",
                Some("11111111111000111111100000000000000011111110"),
                false,
            ),
            (
                "^[^:\\s]+:[^:\\s]+(:[^\\s]+)?$",
                Some("00000000000110000000000000000000000000000000"),
                false,
            ),
            (
                "^\\d+x\\d+$",
                Some("00000000000000100000000000000000000000000000"),
                false,
            ),
            (
                "^[-_A-Za-z0-9]+$",
                Some("01111100011000110001100000000000000011111110"),
                false,
            ),
            (
                "a{2}",
                Some("00110000000000000000000000000000000000001000"),
                false,
            ),
            (
                "a{2,}",
                Some("00110000000000000000000000000000000000001000"),
                false,
            ),
            (
                "a{1,2}b",
                Some("00010100000000000000000000000000000000000000"),
                false,
            ),
            (
                "a{",
                Some("00000000000000000000000000001100000000000000"),
                false,
            ),
            (
                "a{,2}",
                Some("00000000000000000000000000000100000000000000"),
                false,
            ),
            ("a{2,1}", None, true),
            ("{2}", None, true),
            (
                "x*?y",
                Some("00000000100000000000000000100000000001110000"),
                false,
            ),
            (
                "^.$",
                Some("01001000000000000011110000000011101011000011"),
                false,
            ),
            (
                "^.+$",
                Some("01111111111111111111111000111111111111111111"),
                false,
            ),
            (
                "a|",
                Some("11111111111111111111111111111111111111111111"),
                false,
            ),
            (
                "|",
                Some("11111111111111111111111111111111111111111111"),
                false,
            ),
            (
                "",
                Some("11111111111111111111111111111111111111111111"),
                false,
            ),
            (
                "()",
                Some("11111111111111111111111111111111111111111111"),
                false,
            ),
            (
                "(?:a|b)c",
                Some("00000100000000000000000000000000000000000000"),
                false,
            ),
            (
                "(?=a)",
                Some("01110110001111001000000010001100010100001100"),
                true,
            ),
            (
                "(?<n>a)",
                Some("01110110001111001000000010001100010100001100"),
                true,
            ),
            (
                "\\1",
                Some("00000000000000000000000000000000000000000000"),
                true,
            ),
            (
                "[]",
                Some("00000000000000000000000000000000000000000000"),
                true,
            ),
            (
                "[^]",
                Some("01111111111111111111111111111111111111111111"),
                true,
            ),
            (
                "[a-]",
                Some("01110110011111001000000010001100010110001100"),
                false,
            ),
            (
                "[-a]",
                Some("01110110011111001000000010001100010110001100"),
                false,
            ),
            (
                "[\\w-.]",
                Some("01111111111111111111100010111100010111111110"),
                false,
            ),
            ("[z-a]", None, true),
            (
                "[\\b]",
                Some("00000000000000000000000000000000100000000000"),
                false,
            ),
            (
                "\\bfoo",
                Some("00000000000000000100000000000000010000000000"),
                true,
            ),
            (
                "\\x41",
                Some("00000000000000000001000000000000000000000000"),
                false,
            ),
            (
                "\\x4",
                Some("00000000000000000000000000000000000000000000"),
                true,
            ),
            (
                "\\u0041",
                Some("00000000000000000001000000000000000000000000"),
                false,
            ),
            (
                "\\u004",
                Some("00000000000000000000000000000000000000000000"),
                true,
            ),
            (
                "\\0",
                Some("00000000000000000000000000000000000000000001"),
                false,
            ),
            (
                "\\00",
                Some("00000000000000000000000000000000000000000001"),
                true,
            ),
            (
                "\\cA",
                Some("00000000000000000000000000000000000000000000"),
                true,
            ),
            (
                "\\q",
                Some("00000000000000000000000000000000000000000000"),
                true,
            ),
            (
                "\\-",
                Some("00000000011000001000000000000000000010000100"),
                false,
            ),
            (
                "\\/",
                Some("00000000000000000000000000000000000000000000"),
                false,
            ),
            ("a)", None, true),
            ("(a", None, true),
            ("[", None, true),
            ("*a", None, true),
            ("a**", None, true),
            ("^*", None, true),
            (
                "$",
                Some("11111111111111111111111111111111111111111111"),
                false,
            ),
            (
                "a$",
                Some("01100000000000000000000000000000000000001000"),
                false,
            ),
            (
                "[\\d\\s]+",
                Some("00000000000001110000000111110100011000000010"),
                false,
            ),
            (
                "[^\\W_]",
                Some("01111111111111111101000010111100010101111110"),
                false,
            ),
            (
                "\\D\\W\\S",
                Some("00000011111111001000000010100100010000000000"),
                false,
            ),
            (
                "[.]",
                Some("00000011100000001110000000000000000000000000"),
                false,
            ),
            (
                "a.c",
                Some("00000100000000000000000000000000000000000000"),
                false,
            ),
            (
                "\\n",
                Some("00000000000000000000000110000000000000000000"),
                false,
            ),
            (
                "[\\s\\S]",
                Some("01111111111111111111111111111111111111111111"),
                false,
            ),
            (
                "}",
                Some("00000000000000000000000000010101000000000000"),
                false,
            ),
            (
                "]",
                Some("00000000000000000000000000000010000000000000"),
                false,
            ),
            ("a{1}{2}", None, true),
            ("\\", None, true),
            (
                "é+",
                Some("00000000000000000000011000000000000000000000"),
                false,
            ),
            (
                "[à-ÿ]",
                Some("00000000000000000000011000000000000000000000"),
                false,
            ),
            (
                "a{99999999999}",
                Some("00000000000000000000000000000000000000000000"),
                true,
            ),
        ] {
            let got: Option<String> = subjects
                .iter()
                .map(|s| test(pattern, s).map(|m| if m { '1' } else { '0' }))
                .collect();
            let want = if declined { None } else { js.map(String::from) };
            assert_eq!(got, want, "/{pattern}/");
        }
        assert_eq!(test("^.$", "😀"), None);
        assert_eq!(test("😀", "a"), None);
    }
}
