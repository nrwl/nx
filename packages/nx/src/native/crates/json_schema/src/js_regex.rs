//! `new RegExp(pattern).test(subject)`, through `regress`, an ECMAScript regex engine

use std::cell::RefCell;
use std::collections::HashMap;

/// None when JS throws on the pattern, or may read it otherwise
pub(super) fn test(pattern: &str, subject: &str) -> Option<bool> {
    thread_local! {
        // A merge tests each of a schema's patterns once per key
        static COMPILED: RefCell<HashMap<String, Option<regress::Regex>>> = RefCell::default();
    }
    COMPILED.with_borrow_mut(|compiled| {
        if !compiled.contains_key(pattern) {
            compiled.insert(pattern.to_string(), compile(pattern));
        }
        let regex = compiled[pattern].as_ref()?;
        let units: Vec<u16> = subject.encode_utf16().collect();
        Some(regex.find_from_ucs2(&units, 0).next().is_some())
    })
}

fn compile(pattern: &str) -> Option<regress::Regex> {
    if reads_escapes_as_u_does(pattern) {
        return None;
    }
    // Without the `u` flag JS reads an astral character as two UTF-16 units
    let units = pattern.encode_utf16().map(u32::from);
    regress::Regex::from_unicode(units, regress::Flags::default()).ok()
}

/// `regress` reads `\u{…}`, escaped surrogate pairs and `\u+041` unlike JS without the `u` flag
fn reads_escapes_as_u_does(pattern: &str) -> bool {
    let mut chars = pattern.chars();
    while let Some(c) = chars.next() {
        if c != '\\' || chars.next() != Some('u') {
            continue;
        }
        let rest = chars.as_str();
        let hex = rest.get(..4).unwrap_or_default();
        let read_as = match u16::from_str_radix(hex, 16) {
            Ok(_) if hex.starts_with('+') => true,
            Ok(unit) => (0xD800..=0xDFFF).contains(&unit),
            Err(_) => false,
        };
        if rest.starts_with('{') || read_as {
            return true;
        }
    }
    false
}

#[cfg(test)]
mod tests {
    use super::test;

    #[test]
    fn declines_escapes_regress_reads_as_the_u_flag_does() {
        assert_eq!(test("\\u{41}", "A"), None);
        assert_eq!(test("[\\u{1F600}-\\u{1F64F}]", "x"), None);
        assert_eq!(test("\\uD83D\\uDE00", "x"), None);
        assert_eq!(test("\\\\u{2}", "\\uu"), Some(true));
        assert_eq!(test("\\u0041", "A"), Some(true));
        assert_eq!(test("\\u+041", "A"), None);
    }

    #[test]
    fn answers_the_same_for_a_pattern_it_has_compiled() {
        for _ in 0..2 {
            assert_eq!(test("^a+$", "aa"), Some(true));
            assert_eq!(test("^a+$", "ab"), Some(false));
            assert_eq!(test("(", "a"), None);
        }
    }

    #[test]
    fn declines_deeply_nested_groups() {
        let nested = "(".repeat(20_000) + "a" + &")".repeat(20_000);
        assert_eq!(test(&nested, "a"), None);
        assert_eq!(test(&"(".repeat(20_000), "a"), None);
        let shallow = "(".repeat(10) + "a" + &")".repeat(10);
        assert_eq!(test(&shallow, "a"), Some(true));
    }

    #[test]
    fn tests_as_js_does() {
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
        // `new RegExp(pattern).test(subject)` for each subject, or None where JS rejects the pattern
        for (pattern, js) in [
            (
                "\\.[cm]?jsx?$",
                Some("00000011000000000000000000000000000000000000"),
            ),
            (
                "^[\\w\\-.]*$",
                Some("11111111111000111111100000000000000011111110"),
            ),
            (
                "\\.(?:css|scss|sass|less)$",
                Some("00000000100000000000000000000000000000000000"),
            ),
            (
                "^[a-zA-Z]{2,3}(-[a-zA-Z]{4})?(-([a-zA-Z]{2}|[0-9]{3}))?(-[a-zA-Z]{5,8})?(-x(-[a-zA-Z0-9]{1,8})+)?$",
                Some("00110100011000000000000000000000000000111000"),
            ),
            (
                "\\.(([cm]?[jt])sx?|json)$",
                Some("00000011000000001000000000000000000000000000"),
            ),
            (
                "^\\.\\S+$",
                Some("00000000000000000100000000000000000000000000"),
            ),
            (
                "^[-\\w\\.]*$",
                Some("11111111111000111111100000000000000011111110"),
            ),
            (
                "^[^:\\s]+:[^:\\s]+(:[^\\s]+)?$",
                Some("00000000000110000000000000000000000000000000"),
            ),
            (
                "^\\d+x\\d+$",
                Some("00000000000000100000000000000000000000000000"),
            ),
            (
                "^[-_A-Za-z0-9]+$",
                Some("01111100011000110001100000000000000011111110"),
            ),
            ("a{2}", Some("00110000000000000000000000000000000000001000")),
            (
                "a{2,}",
                Some("00110000000000000000000000000000000000001000"),
            ),
            (
                "a{1,2}b",
                Some("00010100000000000000000000000000000000000000"),
            ),
            ("a{", Some("00000000000000000000000000001100000000000000")),
            (
                "a{,2}",
                Some("00000000000000000000000000000100000000000000"),
            ),
            ("a{2,1}", None),
            ("{2}", None),
            ("x*?y", Some("00000000100000000000000000100000000001110000")),
            ("^.$", Some("01001000000000000011110000000011101011000011")),
            ("^.+$", Some("01111111111111111111111000111111111111111111")),
            ("a|", Some("11111111111111111111111111111111111111111111")),
            ("|", Some("11111111111111111111111111111111111111111111")),
            ("", Some("11111111111111111111111111111111111111111111")),
            ("()", Some("11111111111111111111111111111111111111111111")),
            (
                "(?:a|b)c",
                Some("00000100000000000000000000000000000000000000"),
            ),
            (
                "(?=a)",
                Some("01110110001111001000000010001100010100001100"),
            ),
            (
                "(?<n>a)",
                Some("01110110001111001000000010001100010100001100"),
            ),
            ("\\1", Some("00000000000000000000000000000000000000000000")),
            ("[]", Some("00000000000000000000000000000000000000000000")),
            ("[^]", Some("01111111111111111111111111111111111111111111")),
            ("[a-]", Some("01110110011111001000000010001100010110001100")),
            ("[-a]", Some("01110110011111001000000010001100010110001100")),
            (
                "[\\w-.]",
                Some("01111111111111111111100010111100010111111110"),
            ),
            ("[z-a]", None),
            (
                "[\\b]",
                Some("00000000000000000000000000000000100000000000"),
            ),
            (
                "\\bfoo",
                Some("00000000000000000100000000000000010000000000"),
            ),
            (
                "\\x41",
                Some("00000000000000000001000000000000000000000000"),
            ),
            ("\\x4", Some("00000000000000000000000000000000000000000000")),
            (
                "\\u0041",
                Some("00000000000000000001000000000000000000000000"),
            ),
            (
                "\\u004",
                Some("00000000000000000000000000000000000000000000"),
            ),
            ("\\0", Some("00000000000000000000000000000000000000000001")),
            ("\\00", Some("00000000000000000000000000000000000000000001")),
            ("\\cA", Some("00000000000000000000000000000000000000000000")),
            ("\\q", Some("00000000000000000000000000000000000000000000")),
            ("\\-", Some("00000000011000001000000000000000000010000100")),
            ("\\/", Some("00000000000000000000000000000000000000000000")),
            ("a)", None),
            ("(a", None),
            ("[", None),
            ("*a", None),
            ("a**", None),
            ("^*", None),
            ("$", Some("11111111111111111111111111111111111111111111")),
            ("a$", Some("01100000000000000000000000000000000000001000")),
            (
                "[\\d\\s]+",
                Some("00000000000001110000000111110100011000000010"),
            ),
            (
                "[^\\W_]",
                Some("01111111111111111101000010111100010101111110"),
            ),
            (
                "\\D\\W\\S",
                Some("00000011111111001000000010100100010000000000"),
            ),
            ("[.]", Some("00000011100000001110000000000000000000000000")),
            ("a.c", Some("00000100000000000000000000000000000000000000")),
            ("\\n", Some("00000000000000000000000110000000000000000000")),
            (
                "[\\s\\S]",
                Some("01111111111111111111111111111111111111111111"),
            ),
            ("}", Some("00000000000000000000000000010101000000000000")),
            ("]", Some("00000000000000000000000000000010000000000000")),
            ("a{1}{2}", None),
            ("\\", None),
            ("é+", Some("00000000000000000000011000000000000000000000")),
            (
                "[à-ÿ]",
                Some("00000000000000000000011000000000000000000000"),
            ),
            (
                "a{99999999999}",
                Some("00000000000000000000000000000000000000000000"),
            ),
        ] {
            let got: Option<String> = subjects
                .iter()
                .map(|s| test(pattern, s).map(|m| if m { '1' } else { '0' }))
                .collect();
            assert_eq!(got, js.map(String::from), "/{pattern}/");
        }
        assert_eq!(test("^.$", "😀"), Some(false));
        assert_eq!(test("^..$", "😀"), Some(true));
        // Node 26's answers: each astral character in a pattern is two units
        assert_eq!(test("😀", "a"), Some(false));
        assert_eq!(test("😀", "x😀"), Some(true));
        assert_eq!(test("^😀+$", "😀😀"), Some(false));
        assert_eq!(test("^[😀]{2}$", "😀"), Some(true));
        assert_eq!(test("[😀-😂]", "a"), None);
    }
}
