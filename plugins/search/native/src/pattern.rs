// Query regex compilation (linear-time RE2/Rust regex semantics with Unicode
// UAX #18 whole-word boundaries) and VS Code-style include/exclude glob
// compilation.
use grep_matcher::{LineTerminator, Match, Matcher as GrepMatcher, NoCaptures, NoError};
use regex::bytes::{Regex as BytesRegex, RegexBuilder as BytesRegexBuilder};
use regex::Regex;

use crate::excerpt::decode_rune;

/// Version-control metadata folders: always skipped even when `noIgnore` is set.
pub const VCS_DIRS: &[&str] = &[".git", ".hg", ".svn", ".bzr", ".jj", "CVS"];

/// Non-VCS folders skipped by default unless `noIgnore` is true.
pub const DEFAULT_IGNORED_DIRS: &[&str] = &["node_modules"];

/// Compiled query matcher implementing `grep_matcher::Matcher` so `grep-searcher`
/// runs directly against our linear-time regex while skipping zero-length matches.
#[derive(Clone)]
pub struct QueryMatcher {
    re: BytesRegex,
}

impl QueryMatcher {
    pub fn compile(
        query: &str,
        is_regex: bool,
        case_sensitive: bool,
        whole_word: bool,
    ) -> Result<Self, String> {
        let expr = if is_regex {
            query.to_string()
        } else {
            regex::escape(query)
        };
        // Validate the standalone expression first so unbalanced syntax such as
        // `a)(b` cannot be masked by the whole-word boundary wrapper.
        let standalone = BytesRegexBuilder::new(&expr)
            .case_insensitive(!case_sensitive)
            .unicode(true)
            .multi_line(true)
            .crlf(true)
            .build()
            .map_err(|e| e.to_string())?;

        if !whole_word {
            return Ok(Self { re: standalone });
        }

        // Ripgrep 14+ zero-width half-word assertions in Unicode UAX #18 mode
        // (`\b{start-half}` / `\b{end-half}`): a match stands as a whole word
        // iff neither the preceding nor following code point is a Unicode `\w`
        // character. Handles symbol-only queries (`++` in `a+++`), adjacent
        // separator-delimited words (`a,a,a`), combining marks (`cafe\u0301`),
        // CJK punctuation, emoji, and regex alternations (`foo|foobar`).
        let wrapped = format!(r"(?u:\b{{start-half}})(?:{expr})(?u:\b{{end-half}})");
        let re = BytesRegexBuilder::new(&wrapped)
            .case_insensitive(!case_sensitive)
            .unicode(true)
            .multi_line(true)
            .crlf(true)
            .build()
            .map_err(|e| e.to_string())?;
        Ok(Self { re })
    }

    /// Finds the next non-empty match within a single stripped line starting at
    /// or after `at`, preserving full lookbehind context before `at`.
    fn find_non_empty_in_line(&self, line: &[u8], at: usize) -> Option<(usize, usize)> {
        let mut pos = at;
        while pos <= line.len() {
            let m = self.re.find_at(line, pos)?;
            if m.end() > m.start() {
                return Some((m.start(), m.end()));
            }
            if m.start() >= line.len() {
                break;
            }
            let (_, w) = decode_rune(line, m.start());
            pos = m.start() + w.max(1);
        }
        None
    }

    /// Finds the next non-empty single-line match starting at or after `at` in
    /// `haystack`, strictly guaranteeing the returned span never contains or
    /// crosses `\n` (satisfying `grep_matcher::Matcher::line_terminator`).
    fn find_non_empty_single_line(&self, haystack: &[u8], at: usize) -> Option<(usize, usize)> {
        let mut pos = at;
        while pos <= haystack.len() {
            let m = self.re.find_at(haystack, pos)?;
            let slice = &haystack[m.start()..m.end()];
            if !slice.contains(&b'\n') {
                if m.end() > m.start() {
                    return Some((m.start(), m.end()));
                }
                if m.start() >= haystack.len() {
                    break;
                }
                let (_, w) = decode_rune(haystack, m.start());
                pos = m.start() + w.max(1);
                continue;
            }

            // Match touched or crossed `\n` (e.g. `foo\s*`, `[^x]+`, `\s+foo`, `(?s)foo.bar`).
            // Restrict to the single line containing `m.start()` (stripping trailing `\r`).
            let line_start = haystack[..m.start()]
                .iter()
                .rposition(|&b| b == b'\n')
                .map_or(0, |i| i + 1);
            let line_end = haystack[m.start()..]
                .iter()
                .position(|&b| b == b'\n')
                .map_or(haystack.len(), |i| m.start() + i);
            let eff_end = if line_end > line_start && haystack[line_end - 1] == b'\r' {
                line_end - 1
            } else {
                line_end
            };

            let rel_at = pos.max(line_start).saturating_sub(line_start);
            if rel_at <= eff_end - line_start {
                if let Some((s, e)) =
                    self.find_non_empty_in_line(&haystack[line_start..eff_end], rel_at)
                {
                    return Some((line_start + s, line_start + e));
                }
            }

            if line_end >= haystack.len() {
                break;
            }
            pos = line_end + 1;
        }
        None
    }

    /// Collects up to `max` non-empty match spans on a single stripped line
    /// (without trailing `\r` or `\n`).
    pub fn line_matches(&self, line: &[u8], max: usize) -> Vec<(usize, usize)> {
        let mut out = Vec::new();
        let mut pos = 0;
        while out.len() < max && pos <= line.len() {
            let Some((s, e)) = self.find_non_empty_in_line(line, pos) else {
                break;
            };
            out.push((s, e));
            pos = e;
        }
        out
    }
}

impl GrepMatcher for QueryMatcher {
    type Captures = NoCaptures;
    type Error = NoError;

    fn find_at(&self, haystack: &[u8], at: usize) -> Result<Option<Match>, Self::Error> {
        Ok(self
            .find_non_empty_single_line(haystack, at)
            .map(|(s, e)| Match::new(s, e)))
    }

    fn new_captures(&self) -> Result<Self::Captures, Self::Error> {
        Ok(NoCaptures::new())
    }

    fn line_terminator(&self) -> Option<LineTerminator> {
        Some(LineTerminator::byte(b'\n'))
    }
}

/// Converts a VS Code-style glob pattern to an anchored linear-time regular
/// expression source string (`^...$`).
pub fn glob_to_regex(g: &str) -> String {
    let chars: Vec<char> = g.chars().collect();
    let mut out = String::with_capacity(g.len() * 2 + 2);
    out.push('^');
    let mut depth: usize = 0;
    let mut i = 0;
    while i < chars.len() {
        let c = chars[i];
        if c == '*' && i + 1 < chars.len() && chars[i + 1] == '*' {
            if i + 2 < chars.len() && chars[i + 2] == '/' {
                out.push_str("(?:.*/)?");
                i += 3;
            } else {
                out.push_str(".*");
                i += 2;
            }
            continue;
        }
        match c {
            '*' => out.push_str("[^/]*"),
            '?' => out.push_str("[^/]"),
            '[' => {
                if let Some(rel_end) = chars[i + 1..].iter().position(|&ch| ch == ']') {
                    let end = i + 1 + rel_end;
                    let mut cls: String = chars[i + 1..end].iter().collect();
                    if let Some(rest) = cls.strip_prefix('!') {
                        cls = format!("^{rest}");
                    }
                    out.push('[');
                    out.push_str(&cls.replace('\\', "\\\\"));
                    out.push(']');
                    i = end + 1;
                    continue;
                }
                out.push_str("\\[");
            }
            '{' => {
                depth += 1;
                out.push_str("(?:");
            }
            '}' if depth > 0 => {
                depth -= 1;
                out.push(')');
            }
            ',' if depth > 0 => out.push('|'),
            '\\' | '^' | '$' | '.' | '+' | '(' | ')' | ']' | '}' | '|' | '/' => {
                out.push('\\');
                out.push(c);
            }
            _ => out.push(c),
        }
        i += 1;
    }
    for _ in 0..depth {
        out.push(')');
    }
    out.push('$');
    out
}

/// Linear-time glob matcher supporting unanchored name patterns (no `/`) and
/// anchored relative path patterns (containing `/`, leading `/` stripped).
#[derive(Clone, Default)]
pub struct GlobMatcher {
    names: Vec<Regex>,
    paths: Vec<Regex>,
}

impl GlobMatcher {
    pub fn new(patterns: &[String]) -> Self {
        let mut names = Vec::new();
        let mut paths = Vec::new();
        for raw in patterns {
            let anchored = raw.contains('/');
            let trimmed = raw.strip_prefix('/').unwrap_or(raw);
            let expr = glob_to_regex(trimmed);
            let Ok(re) = Regex::new(&expr) else {
                continue;
            };
            if anchored {
                paths.push(re);
            } else {
                names.push(re);
            }
        }
        Self { names, paths }
    }

    pub fn is_empty(&self) -> bool {
        self.names.is_empty() && self.paths.is_empty()
    }

    /// Whether `rel` itself (its basename or full relative path) matches.
    pub fn self_matches(&self, rel: &str) -> bool {
        let name = rel.rsplit('/').next().unwrap_or(rel);
        self.names.iter().any(|re| re.is_match(name))
            || self.paths.iter().any(|re| re.is_match(rel))
    }

    /// Whether `rel` or any ancestor directory on `rel` matches.
    pub fn any_matches(&self, rel: &str) -> bool {
        for (idx, b) in rel.bytes().enumerate() {
            if b == b'/' && self.self_matches(&rel[..idx]) {
                return true;
            }
        }
        self.self_matches(rel)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn match_texts(
        query: &str,
        regex: bool,
        case_sensitive: bool,
        whole_word: bool,
        line: &str,
    ) -> Vec<String> {
        let q = QueryMatcher::compile(query, regex, case_sensitive, whole_word).unwrap();
        q.line_matches(line.as_bytes(), usize::MAX)
            .into_iter()
            .map(|(s, e)| String::from_utf8(line.as_bytes()[s..e].to_vec()).unwrap())
            .collect()
    }

    #[test]
    fn unicode_whole_word_and_regex_parity() {
        assert_eq!(
            match_texts(
                "foo",
                false,
                false,
                true,
                "foo bar foobar _foo foo_ foo1 1foo"
            ),
            vec!["foo"]
        );
        assert_eq!(
            match_texts(
                "cafe",
                false,
                false,
                true,
                "cafe\u{0301} cafe cafe\u{0301}x"
            ),
            vec!["cafe"]
        );
        assert_eq!(
            match_texts(
                "cafe\u{0301}",
                false,
                false,
                true,
                "cafe\u{0301} cafe cafe\u{0301}x"
            ),
            vec!["cafe\u{0301}"]
        );
        assert_eq!(
            match_texts(
                "文件",
                false,
                false,
                true,
                "文件 其他文件 文件。「文件」、文件！"
            ),
            vec!["文件", "文件", "文件", "文件"]
        );
        assert_eq!(
            match_texts(
                "foo",
                false,
                false,
                true,
                "foo\u{203f}bar foo² fooⅢ foo\u{200d}bar foo"
            ),
            vec!["foo", "foo"]
        );
        assert_eq!(
            match_texts(
                "foo",
                false,
                false,
                true,
                "foo—bar foo\u{00a0}bar foo😀 😀foo 𐐀foo 𐐀"
            ),
            vec!["foo", "foo", "foo", "foo"]
        );
        assert_eq!(
            match_texts(
                "++",
                false,
                false,
                true,
                "a++ b++c ++ a+++ a,a,a $foo a$foo ($foo)"
            ),
            vec!["++", "++"]
        );
        assert_eq!(
            match_texts(
                "a",
                false,
                false,
                true,
                "a++ b++c ++ a+++ a,a,a $foo a$foo ($foo)"
            ),
            vec!["a", "a", "a", "a", "a", "a"]
        );
        assert_eq!(
            match_texts(
                "$foo",
                false,
                false,
                true,
                "a++ b++c ++ a+++ a,a,a $foo a$foo ($foo)"
            ),
            vec!["$foo", "$foo"]
        );
        assert_eq!(
            match_texts(
                "foo|foobar",
                true,
                false,
                true,
                "foobar foo xfoo foo bar aa b a"
            ),
            vec!["foobar", "foo", "foo"]
        );
        assert_eq!(
            match_texts("a*", true, false, true, "foobar foo xfoo foo bar aa b a"),
            vec!["aa", "a"]
        );
        assert_eq!(
            match_texts("k", false, false, true, "K k \u{212A} 𐐀 𐐨"),
            vec!["K", "k", "\u{212A}"]
        );
        assert_eq!(
            match_texts("𐐀", false, false, true, "K k \u{212A} 𐐀 𐐨"),
            vec!["𐐀", "𐐨"]
        );
    }

    #[test]
    fn rejects_invalid_regex_lookaround_and_backreferences() {
        for bad in ["(", "a)(b", "(?=a)", "(?<=a)b", r"(a)\1"] {
            assert!(QueryMatcher::compile(bad, true, false, false).is_err());
            assert!(QueryMatcher::compile(bad, true, false, true).is_err());
        }
    }

    #[test]
    fn glob_matching_is_linear_and_matches_vscode_semantics() {
        let m = GlobMatcher::new(&[
            "*.go".to_string(),
            "docs/**/*.md".to_string(),
            "/build".to_string(),
        ]);
        assert!(m.any_matches("a.go"));
        assert!(m.any_matches("x/y/a.go"));
        assert!(!m.any_matches("a.gox"));
        assert!(m.any_matches("docs/a.md"));
        assert!(m.any_matches("docs/x/y/a.md"));
        assert!(!m.any_matches("x/docs/a.md"));
        assert!(m.any_matches("build/out.txt"));
        assert!(!m.any_matches("src/build/out.txt"));

        let cls = GlobMatcher::new(&["[!a]?.txt".to_string(), "ü*.md".to_string()]);
        assert!(cls.self_matches("ü1.md"));
        assert!(cls.self_matches("b1.txt"));
        assert!(!cls.self_matches("a1.txt"));

        let evil = GlobMatcher::new(&[
            "*a*a*a*a*a*a*a*a*a*a*a*a*b".to_string(),
            "x/*a*a*a*a*a*a*a*a*a*a*a*a*b".to_string(),
        ]);
        let path = format!("x/{}", "a".repeat(250));
        assert!(!evil.any_matches(&path));
    }
}
