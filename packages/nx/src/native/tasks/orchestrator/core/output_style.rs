//! What `output-prefix.ts` and run-commands' `addColorAndPrefix` do to output.

use std::cell::Cell;

use serde::Deserialize;

use super::super::output::paint;

/// run-commands' `prefix`, `prefixColor`, `color` and `bgColor` for one command
#[derive(Deserialize, Debug, Default, Clone)]
#[serde(rename_all = "camelCase")]
pub struct CommandStyle {
    pub prefix: Option<String>,
    pub prefix_color: Option<String>,
    pub color: Option<String>,
    pub bg_color: Option<String>,
}

/// The byte offset of a UTF-16 offset, as JS string offsets count
pub fn byte_offset(text: &str, utf16: usize) -> usize {
    let mut units = 0;
    for (i, c) in text.char_indices() {
        if units >= utf16 {
            return i;
        }
        units += c.len_utf16();
    }
    text.len()
}

/// `getColor`: the project's color, by the sum of its UTF-16 code units
pub fn project_color(project: &str) -> &'static str {
    const COLORS: [&str; 10] = [
        "green",
        "greenBright",
        "blue",
        "blueBright",
        "cyan",
        "cyanBright",
        "yellow",
        "yellowBright",
        "magenta",
        "magentaBright",
    ];
    let code: usize = project.encode_utf16().map(usize::from).sum();
    COLORS[code % COLORS.len()]
}

#[cfg(windows)]
const EOL: &str = "\r\n";
#[cfg(not(windows))]
const EOL: &str = "\n";

/// `formatPrefixedLines`: each non-empty line, after the prefix if there is
/// one, ended by EOL
pub fn format_lines(text: &str, prefix: Option<&str>) -> String {
    let mut out = String::with_capacity(text.len() + 1);
    let mut push = |line: &str| {
        if !line.is_empty() {
            if let Some(prefix) = prefix {
                out.push_str(prefix);
                out.push(' ');
            }
            out.push_str(line);
            out.push_str(EOL);
        }
    };
    let mut start = 0;
    let mut chars = text.char_indices().peekable();
    while let Some((i, c)) = chars.next() {
        let end = match c {
            '\r' if matches!(chars.peek(), Some((_, '\n'))) => {
                chars.next();
                i + 2
            }
            '\n' | '\r' | '\u{0B}' | '\u{0C}' | '\u{85}' | '\u{2028}' | '\u{2029}' => {
                i + c.len_utf8()
            }
            _ => continue,
        };
        push(&text[start..i]);
        start = end;
    }
    push(&text[start..]);
    out
}

/// `addColorAndPrefix`: the command's prefix on each line that is not blank,
/// then its color and background over the whole chunk
pub fn add_color_and_prefix(out: &str, style: &CommandStyle, colors: bool) -> String {
    let mut out = match &style.prefix {
        Some(prefix) => {
            let mut prefix_text = prefix.clone();
            if let Some(color) = &style.prefix_color {
                prefix_text = paint(color, &prefix_text, colors);
            }
            let prefix_text = paint("bold", &prefix_text, colors);
            out.split('\n')
                .map(|line| {
                    if line.trim().is_empty() {
                        line.to_string()
                    } else {
                        format!("{prefix_text} {line}")
                    }
                })
                .collect::<Vec<_>>()
                .join("\n")
        }
        None => out.to_string(),
    };
    if let Some(color) = &style.color {
        out = paint(color, &out, colors);
    }
    if let Some(bg_color) = &style.bg_color {
        out = paint(bg_color, &out, colors);
    }
    out
}

/// Prefixes streamed lines with the project's name, as `NX_PREFIX_OUTPUT`
/// asks: `writePrefixedLines` for run-commands, which sends all of it to
/// stdout, and `NodeChildProcessWithNonDirectOutput`'s transforms for a fork
pub struct Prefixer {
    stdout: String,
    stderr: String,
    stderr_to_stdout: bool,
    /// `logClearLineToPrefixTransformer`, per stream: the last chunk was a
    /// clear-line, so cursor moves to column 1 get the prefix
    clear_line: Option<[Cell<bool>; 2]>,
}

impl Prefixer {
    pub fn for_run_commands(project: &str, colors: bool) -> Self {
        let prefix = bold_project(project, colors);
        Self {
            stdout: prefix.clone(),
            stderr: prefix,
            stderr_to_stdout: true,
            clear_line: None,
        }
    }

    pub fn for_fork(project: &str, colors: bool) -> Self {
        let text = format!("{project}:");
        Self {
            stdout: bold_project(project, colors),
            stderr: paint(project_color(project), &text, colors),
            stderr_to_stdout: false,
            clear_line: Some([Cell::new(false), Cell::new(false)]),
        }
    }

    /// The lines to write, and whether they go to stderr
    pub fn format(&self, text: &str, stderr: bool) -> (String, bool) {
        let prefix = if stderr { &self.stderr } else { &self.stdout };
        let lines = match &self.clear_line {
            Some(after_clear) => {
                let after_clear = &after_clear[usize::from(stderr)];
                let text = if after_clear.get() {
                    text.replace("\x1b[1G", &format!("\x1b[1G{prefix} "))
                } else {
                    text.to_string()
                };
                after_clear.set(text == "\x1b[2K");
                format_lines(&text, Some(prefix))
            }
            None => format_lines(text, Some(prefix)),
        };
        (lines, stderr && !self.stderr_to_stdout)
    }
}

fn bold_project(project: &str, colors: bool) -> String {
    let text = format!("{project}:");
    paint(
        "bold",
        &paint(project_color(project), &text, colors),
        colors,
    )
}

#[cfg(test)]
mod tests {
    use super::super::super::output::test_colors;
    use super::*;

    #[test]
    fn project_color_sums_utf16_code_units() {
        // 'a' + 'b' = 195, and 195 % 10 = 5
        assert_eq!(project_color("ab"), "cyanBright");
        assert_eq!(project_color(""), "green");
    }

    #[test]
    fn lines_split_as_format_prefixed_lines_splits_them() {
        assert_eq!(
            format_lines(
                "a\r\nb\n\nc\rd\u{0B}e\u{0C}f\u{85}g\u{2028}h\u{2029}i",
                None
            ),
            ["a", "b", "c", "d", "e", "f", "g", "h", "i", ""].join(EOL)
        );
        assert_eq!(
            format_lines("a\n\nb", Some("p:")),
            ["p: a", "p: b", ""].join(EOL)
        );
    }

    #[test]
    fn color_and_prefix_skip_blank_lines() {
        let style = CommandStyle {
            prefix: Some("api".into()),
            prefix_color: Some("red".into()),
            color: Some("green".into()),
            bg_color: None,
        };
        test_colors::on();
        let colored = add_color_and_prefix("one\n  \ntwo", &style, true);
        assert_eq!(test_colors::strip(&colored), "api one\n  \napi two");
        // The command's color comes back after each prefix
        assert!(colored.starts_with("\x1b[32m"), "{colored:?}");
        assert_eq!(
            colored.matches("api\x1b[0m\x1b[32m").count(),
            2,
            "{colored:?}"
        );
        assert_eq!(
            add_color_and_prefix("one\n\ntwo", &style, false),
            "api one\n\napi two"
        );
    }

    #[test]
    fn a_fork_prefixes_cursor_moves_after_a_clear_line() {
        let prefixer = Prefixer::for_fork("ab", false);
        assert_eq!(prefixer.format("x\n", false), ("ab: x\n".into(), false));
        prefixer.format("\x1b[2K", true);
        assert_eq!(
            prefixer.format("\x1b[1Gy", true),
            ("ab: \x1b[1Gab: y\n".into(), true)
        );
        // Run-commands writes stderr to stdout, with the bold prefix
        let prefixer = Prefixer::for_run_commands("ab", false);
        assert_eq!(prefixer.format("z", true), ("ab: z\n".into(), false));
    }
}
