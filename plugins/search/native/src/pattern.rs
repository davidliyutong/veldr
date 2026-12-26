// Query regex compilation (linear-time ripgrep/Rust regex semantics with
// native single-line `\n` exclusion, nullable-regex non-empty HIR rewrite,
// and Unicode UAX #18 whole-word boundaries) and VS Code-style include/exclude
// glob compilation.
use std::cell::Cell;
use std::fmt;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Instant;

use grep_matcher::{
    ByteSet, LineMatchKind, LineTerminator, Match, Matcher as GrepMatcher, NoCaptures,
};
use grep_regex::{RegexMatcher, RegexMatcherBuilder};
use regex::bytes::RegexBuilder as BytesRegexBuilder;
use regex::Regex;
use regex_syntax::hir::{Capture, Hir, HirKind, Repetition};
use regex_syntax::ParserBuilder as HirParserBuilder;

use crate::excerpt::decode_rune;

/// Version-control metadata folders: always skipped even when `noIgnore` is set.
pub const VCS_DIRS: &[&str] = &[".git", ".hg", ".svn", ".bzr", ".jj", "CVS"];

/// Non-VCS folders skipped by default unless `noIgnore` is true.
pub const DEFAULT_IGNORED_DIRS: &[&str] = &["node_modules"];

/// Maximum HIR nodes synthesized when rewriting a nullable regex to its exact
/// non-empty language `L(R) \ {ε}` (prevents compile-time blowup on nested
/// pathological patterns; fallback remains bounded by `MatchAbort`).
const NON_EMPTY_HIR_BUDGET: usize = 256;

/// Abort reason propagated synchronously out of `grep_matcher::Matcher::find_at`
/// and `QueryMatcher::line_matches_bounded`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MatchAbort {
    Cancelled,
    TimedOut,
}

impl fmt::Display for MatchAbort {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Cancelled => f.write_str("search cancelled"),
            Self::TimedOut => f.write_str("search timed out"),
        }
    }
}

fn spend_budget(budget: &mut usize) -> Result<(), ()> {
    if *budget == 0 {
        return Err(());
    }
    *budget -= 1;
    Ok(())
}

/// Extracts the zero-width language `L(H) ∩ {ε}` (preserving lookaround
/// assertions such as `\b{start-half}` while dropping byte-consuming subtrees).
fn empty_only_hir(hir: &Hir, budget: &mut usize) -> Result<Option<Hir>, ()> {
    spend_budget(budget)?;
    if hir.properties().minimum_len() != Some(0) {
        return Ok(None);
    }
    match hir.kind() {
        HirKind::Empty | HirKind::Look(_) => Ok(Some(hir.clone())),
        HirKind::Literal(lit) => Ok(if lit.0.is_empty() {
            Some(Hir::empty())
        } else {
            None
        }),
        HirKind::Class(_) => Ok(None),
        HirKind::Capture(cap) => Ok(empty_only_hir(&cap.sub, budget)?),
        HirKind::Repetition(rep) => {
            if rep.min == 0 {
                Ok(Some(Hir::empty()))
            } else {
                empty_only_hir(&rep.sub, budget)
            }
        }
        HirKind::Concat(subs) => {
            let mut parts = Vec::new();
            for sub in subs {
                let Some(e) = empty_only_hir(sub, budget)? else {
                    return Ok(None);
                };
                if !matches!(e.kind(), HirKind::Empty) {
                    parts.push(e);
                }
            }
            Ok(Some(if parts.is_empty() {
                Hir::empty()
            } else {
                Hir::concat(parts)
            }))
        }
        HirKind::Alternation(subs) => {
            let mut branches = Vec::new();
            for sub in subs {
                if let Some(e) = empty_only_hir(sub, budget)? {
                    let is_unconditional_empty = matches!(e.kind(), HirKind::Empty);
                    branches.push(e);
                    if is_unconditional_empty {
                        break;
                    }
                }
            }
            Ok(if branches.is_empty() {
                None
            } else {
                Some(Hir::alternation(branches))
            })
        }
    }
}

/// Whether the expression matches the empty string at any position.
fn always_accepts_empty(hir: &Hir) -> bool {
    hir.properties().minimum_len() == Some(0) && hir.properties().look_set().is_empty()
}

/// Rewrites a nullable regex HIR into its exact non-empty language `L(H) \ {ε}`
/// with `minimum_len() >= 1`, eliminating quadratic zero-length rescanning on
/// patterns like `a+c|`, `a+c|\B`, `a+c|a{0}`, `(?:a+c)?b?`, and `a*`.
///
/// A branch that can always match empty makes the later ones unreachable only
/// if what follows the alternation can always match empty too
/// (`rest_accepts_empty`): in `^(|foo)$` the assertion fails after the empty
/// branch, and the engine goes on to `foo`.
fn non_empty_hir(
    hir: &Hir,
    rest_accepts_empty: bool,
    budget: &mut usize,
) -> Result<Option<Hir>, ()> {
    spend_budget(budget)?;
    match hir.properties().minimum_len() {
        None => return Ok(None),
        Some(min) if min >= 1 => return Ok(Some(hir.clone())),
        Some(_) => {}
    }

    match hir.kind() {
        HirKind::Empty | HirKind::Look(_) => Ok(None),
        HirKind::Literal(lit) => Ok(if lit.0.is_empty() {
            None
        } else {
            Some(hir.clone())
        }),
        HirKind::Class(_) => Ok(Some(hir.clone())),
        HirKind::Capture(cap) => Ok(non_empty_hir(&cap.sub, rest_accepts_empty, budget)?.map(
            |sub| {
                Hir::capture(Capture {
                    index: cap.index,
                    name: cap.name.clone(),
                    sub: Box::new(sub),
                })
            },
        )),
        HirKind::Repetition(rep) => {
            if rep.max == Some(0) {
                return Ok(None);
            }
            // Lazy `min == 0` repetitions (e.g. `a*?`, `a??`) prefer 0 reps in
            // leftmost-first semantics; fall back cleanly to `BoundedMatcher`.
            if !rep.greedy && rep.min == 0 {
                return Err(());
            }
            // When `min >= 2` and the body contains lookaround assertions (e.g.
            // `(?:^|a){2}` on `"a"`), a zero-width assertion may match before a
            // non-empty iteration. Unroll `min` copies into `Concat` (within
            // small bound) so the exact `Concat` rule preserves both orderings.
            if rep.min >= 2 && !rep.sub.properties().look_set().is_empty() {
                if rep.min > 8 {
                    return Err(());
                }
                let mut parts: Vec<Hir> = (0..rep.min).map(|_| (*rep.sub).clone()).collect();
                let tail_max = rep.max.map(|m| m.saturating_sub(rep.min));
                if tail_max != Some(0) {
                    parts.push(Hir::repetition(Repetition {
                        min: 0,
                        max: tail_max,
                        greedy: rep.greedy,
                        sub: rep.sub.clone(),
                    }));
                }
                return non_empty_hir(&Hir::concat(parts), rest_accepts_empty, budget);
            }
            let Some(ne_sub) = non_empty_hir(&rep.sub, rest_accepts_empty, budget)? else {
                return Ok(None);
            };
            if rep.min == 0 && rep.max == Some(1) {
                return Ok(Some(ne_sub));
            }
            let rest = Hir::repetition(Repetition {
                min: rep.min.saturating_sub(1),
                max: rep.max.map(|m| m.saturating_sub(1)),
                greedy: rep.greedy,
                sub: rep.sub.clone(),
            });
            Ok(Some(Hir::concat(vec![ne_sub, rest])))
        }
        HirKind::Alternation(subs) => {
            let mut branches = Vec::new();
            for sub in subs {
                if let Some(ne) = non_empty_hir(sub, rest_accepts_empty, budget)? {
                    branches.push(ne);
                }
                if rest_accepts_empty && always_accepts_empty(sub) {
                    break;
                }
            }
            Ok(if branches.is_empty() {
                None
            } else {
                Some(Hir::alternation(branches))
            })
        }
        HirKind::Concat(subs) => {
            let mut branches = Vec::new();
            let mut prefix_empty: Vec<Hir> = Vec::new();
            for (i, sub) in subs.iter().enumerate() {
                let rest = rest_accepts_empty && subs[i + 1..].iter().all(always_accepts_empty);
                if let Some(ne) = non_empty_hir(sub, rest, budget)? {
                    let mut parts =
                        Vec::with_capacity(prefix_empty.len() + 1 + (subs.len() - i - 1));
                    parts.extend(prefix_empty.iter().cloned());
                    parts.push(ne);
                    parts.extend(subs[i + 1..].iter().cloned());
                    branches.push(Hir::concat(parts));
                }
                let Some(e) = empty_only_hir(sub, budget)? else {
                    break;
                };
                if !matches!(e.kind(), HirKind::Empty) {
                    prefix_empty.push(e);
                }
            }
            Ok(if branches.is_empty() {
                None
            } else {
                Some(Hir::alternation(branches))
            })
        }
    }
}

/// Compiled query matcher on top of `grep-regex` (`line_terminator(Some(b'\n'))`),
/// guaranteeing strictly linear SIMD-prefiltered matching that never crosses `\n`
/// and skips zero-length matches.
#[derive(Clone)]
pub struct QueryMatcher {
    inner: Option<RegexMatcher>,
    guaranteed_non_empty: bool,
}

impl QueryMatcher {
    fn build_matcher(expr: &str, case_sensitive: bool) -> Result<RegexMatcher, String> {
        RegexMatcherBuilder::new()
            .case_insensitive(!case_sensitive)
            .unicode(true)
            .multi_line(true)
            .crlf(true)
            .line_terminator(Some(b'\n'))
            .build(expr)
            .map_err(|e| e.to_string())
    }

    pub fn compile(
        query: &str,
        is_regex: bool,
        case_sensitive: bool,
        whole_word: bool,
    ) -> Result<Self, String> {
        let expr = if is_regex {
            // Validate the standalone expression first because both `grep-regex`
            // (which wraps patterns in `(?:...)`) and our whole-word wrapper would
            // otherwise mask unbalanced syntax such as `a)(b`.
            BytesRegexBuilder::new(query)
                .case_insensitive(!case_sensitive)
                .unicode(true)
                .multi_line(true)
                .crlf(true)
                .build()
                .map_err(|e| e.to_string())?;
            query.to_string()
        } else {
            regex::escape(query)
        };
        // Validate standalone pattern against grep-regex (including line terminator).
        let standalone = Self::build_matcher(&expr, case_sensitive)?;

        let final_expr = if !whole_word {
            expr
        } else {
            // Ripgrep 14+ zero-width half-word assertions in Unicode UAX #18 mode
            // (`\b{start-half}` / `\b{end-half}`): a match stands as a whole word
            // iff neither the preceding nor following code point is a Unicode `\w`
            // character. Handles symbol-only queries (`++` in `a+++`), adjacent
            // separator-delimited words (`a,a,a`), combining marks (`cafe\u0301`),
            // CJK punctuation, emoji, and regex alternations (`foo|foobar`).
            format!(r"(?u:\b{{start-half}})(?:{expr})(?u:\b{{end-half}})")
        };

        // Inspect HIR to check whether the regex can match the empty string.
        // Non-nullable regexes need zero retry loop; nullable regexes are
        // rewritten to their exact non-empty language `L(R) \ {ε}` when within
        // budget so zero-length alternatives cannot trigger O(N²) rescanning.
        if let Ok(hir) = HirParserBuilder::new()
            .case_insensitive(!case_sensitive)
            .unicode(true)
            .multi_line(true)
            .crlf(true)
            .utf8(false)
            .build()
            .parse(&final_expr)
        {
            match hir.properties().minimum_len() {
                None => {
                    return Ok(Self {
                        inner: None,
                        guaranteed_non_empty: true,
                    });
                }
                Some(min) if min >= 1 => {
                    let inner = if whole_word {
                        Self::build_matcher(&final_expr, case_sensitive)?
                    } else {
                        standalone
                    };
                    return Ok(Self {
                        inner: Some(inner),
                        guaranteed_non_empty: true,
                    });
                }
                Some(_) => {
                    let mut budget = NON_EMPTY_HIR_BUDGET;
                    match non_empty_hir(&hir, true, &mut budget) {
                        Ok(None) => {
                            return Ok(Self {
                                inner: None,
                                guaranteed_non_empty: true,
                            });
                        }
                        Ok(Some(rewritten))
                            if rewritten.properties().minimum_len().is_some_and(|m| m >= 1) =>
                        {
                            let rewritten_src = rewritten.to_string();
                            // HIR translation already folded case-insensitivity into
                            // classes; compile with `case_sensitive = true`.
                            if let Ok(inner) = Self::build_matcher(&rewritten_src, true) {
                                return Ok(Self {
                                    inner: Some(inner),
                                    guaranteed_non_empty: true,
                                });
                            }
                        }
                        _ => {}
                    }
                }
            }
        }

        let inner = if whole_word {
            Self::build_matcher(&final_expr, case_sensitive)?
        } else {
            standalone
        };
        Ok(Self {
            inner: Some(inner),
            guaranteed_non_empty: false,
        })
    }

    #[inline]
    fn check_bounds(cancelled: &AtomicBool, deadline: Instant) -> Result<(), MatchAbort> {
        if cancelled.load(Ordering::Relaxed) {
            return Err(MatchAbort::Cancelled);
        }
        if Instant::now() >= deadline {
            return Err(MatchAbort::TimedOut);
        }
        Ok(())
    }

    /// Finds the next non-empty match starting at or after `at`, checking
    /// cancellation and deadline inside any zero-length skip loop.
    fn find_non_empty_bounded(
        &self,
        haystack: &[u8],
        at: usize,
        cancelled: Option<&AtomicBool>,
        deadline: Option<Instant>,
    ) -> Result<Option<(usize, usize)>, MatchAbort> {
        let Some(ref inner) = self.inner else {
            return Ok(None);
        };
        if let (Some(c), Some(d)) = (cancelled, deadline) {
            Self::check_bounds(c, d)?;
        }
        if self.guaranteed_non_empty {
            return Ok(inner
                .find_at(haystack, at)
                .ok()
                .flatten()
                .filter(|m| m.end() > m.start())
                .map(|m| (m.start(), m.end())));
        }
        let mut pos = at;
        let mut iters: u32 = 0;
        while pos <= haystack.len() {
            if iters & 31 == 0 {
                if let (Some(c), Some(d)) = (cancelled, deadline) {
                    Self::check_bounds(c, d)?;
                }
            }
            iters = iters.wrapping_add(1);
            let Some(m) = inner.find_at(haystack, pos).ok().flatten() else {
                return Ok(None);
            };
            if m.end() > m.start() {
                return Ok(Some((m.start(), m.end())));
            }
            if m.start() >= haystack.len() {
                break;
            }
            let (_, w) = decode_rune(haystack, m.start());
            pos = m.start() + w.max(1);
        }
        Ok(None)
    }

    /// Returns whether `line` contains at least one non-empty match within the
    /// cancellation and deadline bounds.
    pub fn has_match_bounded(
        &self,
        line: &[u8],
        cancelled: &AtomicBool,
        deadline: Instant,
    ) -> Result<bool, MatchAbort> {
        Ok(self
            .find_non_empty_bounded(line, 0, Some(cancelled), Some(deadline))?
            .is_some())
    }

    /// Collects up to `max` non-empty match spans on a single stripped line
    /// (without trailing `\r` or `\n`), honoring cancellation and deadline.
    pub fn line_matches_bounded(
        &self,
        line: &[u8],
        max: usize,
        cancelled: &AtomicBool,
        deadline: Instant,
    ) -> Result<Vec<(usize, usize)>, MatchAbort> {
        let Some(ref inner) = self.inner else {
            return Ok(Vec::new());
        };
        let mut out = Vec::new();
        let mut pos = 0;
        if self.guaranteed_non_empty {
            while out.len() < max && pos <= line.len() {
                Self::check_bounds(cancelled, deadline)?;
                let Some(m) = inner
                    .find_at(line, pos)
                    .ok()
                    .flatten()
                    .filter(|m| m.end() > m.start())
                else {
                    break;
                };
                out.push((m.start(), m.end()));
                pos = m.end();
            }
        } else {
            while out.len() < max && pos <= line.len() {
                Self::check_bounds(cancelled, deadline)?;
                let Some((s, e)) =
                    self.find_non_empty_bounded(line, pos, Some(cancelled), Some(deadline))?
                else {
                    break;
                };
                out.push((s, e));
                pos = e;
            }
        }
        Ok(out)
    }

    #[cfg(test)]
    pub(crate) fn is_guaranteed_non_empty(&self) -> bool {
        self.guaranteed_non_empty
    }

    /// Test helper: collects up to `max` non-empty match spans on a single line.
    #[cfg(test)]
    pub fn line_matches(&self, line: &[u8], max: usize) -> Vec<(usize, usize)> {
        let mut out = Vec::new();
        let mut pos = 0;
        while out.len() < max && pos <= line.len() {
            let Ok(Some((s, e))) = self.find_non_empty_bounded(line, pos, None, None) else {
                break;
            };
            out.push((s, e));
            pos = e;
        }
        out
    }

    /// Wraps this matcher with per-search cancellation and deadline checks for
    /// `grep_searcher::Searcher`.
    pub fn bounded<'a>(
        &'a self,
        cancelled: &'a AtomicBool,
        deadline: Instant,
    ) -> BoundedMatcher<'a> {
        BoundedMatcher {
            inner: self,
            cancelled,
            deadline,
            checks: Cell::new(0),
            aborted: Cell::new(None),
        }
    }
}

/// Per-search `grep_matcher::Matcher` adapter that enforces `cancelled` and
/// `deadline` while delegating non-nullable matchers directly to `RegexMatcher`
/// so `grep-searcher` retains SIMD literal prefiltering.
pub struct BoundedMatcher<'a> {
    inner: &'a QueryMatcher,
    cancelled: &'a AtomicBool,
    deadline: Instant,
    checks: Cell<u32>,
    aborted: Cell<Option<MatchAbort>>,
}

impl BoundedMatcher<'_> {
    pub fn abort_reason(&self) -> Option<MatchAbort> {
        self.aborted.get()
    }

    #[inline]
    fn check_abort(&self) -> Result<(), MatchAbort> {
        if self.cancelled.load(Ordering::Relaxed) {
            self.aborted.set(Some(MatchAbort::Cancelled));
            return Err(MatchAbort::Cancelled);
        }
        let n = self.checks.get();
        self.checks.set(n.wrapping_add(1));
        if (n & 63) == 0 && Instant::now() >= self.deadline {
            self.aborted.set(Some(MatchAbort::TimedOut));
            return Err(MatchAbort::TimedOut);
        }
        Ok(())
    }
}

impl GrepMatcher for BoundedMatcher<'_> {
    type Captures = NoCaptures;
    type Error = MatchAbort;

    #[inline]
    fn find_at(&self, haystack: &[u8], at: usize) -> Result<Option<Match>, Self::Error> {
        if self.inner.guaranteed_non_empty {
            self.check_abort()?;
            let Some(ref re) = self.inner.inner else {
                return Ok(None);
            };
            return Ok(re
                .find_at(haystack, at)
                .ok()
                .flatten()
                .filter(|m| m.end() > m.start()));
        }
        match self.inner.find_non_empty_bounded(
            haystack,
            at,
            Some(self.cancelled),
            Some(self.deadline),
        ) {
            Ok(opt) => Ok(opt.map(|(s, e)| Match::new(s, e))),
            Err(why) => {
                self.aborted.set(Some(why));
                Err(why)
            }
        }
    }

    #[inline]
    fn new_captures(&self) -> Result<Self::Captures, Self::Error> {
        Ok(NoCaptures::new())
    }

    #[inline]
    fn is_match_at(&self, haystack: &[u8], at: usize) -> Result<bool, Self::Error> {
        if self.inner.guaranteed_non_empty {
            self.check_abort()?;
            let Some(ref re) = self.inner.inner else {
                return Ok(false);
            };
            return Ok(re.is_match_at(haystack, at).unwrap_or(false));
        }
        Ok(self.shortest_match_at(haystack, at)?.is_some())
    }

    #[inline]
    fn shortest_match_at(&self, haystack: &[u8], at: usize) -> Result<Option<usize>, Self::Error> {
        if self.inner.guaranteed_non_empty {
            self.check_abort()?;
            let Some(ref re) = self.inner.inner else {
                return Ok(None);
            };
            return Ok(re.shortest_match_at(haystack, at).ok().flatten());
        }
        Ok(self.find_at(haystack, at)?.map(|m| m.end()))
    }

    #[inline]
    fn non_matching_bytes(&self) -> Option<&ByteSet> {
        if self.inner.guaranteed_non_empty {
            self.inner
                .inner
                .as_ref()
                .and_then(|re| re.non_matching_bytes())
        } else {
            None
        }
    }

    #[inline]
    fn line_terminator(&self) -> Option<LineTerminator> {
        match &self.inner.inner {
            Some(re) => re.line_terminator(),
            None => Some(LineTerminator::byte(b'\n')),
        }
    }

    #[inline]
    fn find_candidate_line(&self, haystack: &[u8]) -> Result<Option<LineMatchKind>, Self::Error> {
        if self.inner.guaranteed_non_empty {
            self.check_abort()?;
            let Some(ref re) = self.inner.inner else {
                return Ok(None);
            };
            return Ok(re.find_candidate_line(haystack).ok().flatten());
        }
        Ok(self.shortest_match(haystack)?.map(LineMatchKind::Confirmed))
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
    fn an_empty_branch_hides_later_ones_only_when_the_rest_can_be_empty() {
        for (query, whole_word, line, want) in [
            ("^(|foo)$", false, "foo", vec!["foo"]),
            ("^(?:#.*|)(|bar)$", false, "bar", vec!["bar"]),
            ("(?:|a)+$", false, "baa", vec!["aa"]),
            (r"(|foo)\b", false, "foo", vec!["foo"]),
            (r"|\w+", true, "foo bar", vec!["foo", "bar"]),
            ("|foo", false, "foo", vec![]),
            ("(|a)b*", false, "ab", vec!["b"]),
        ] {
            assert_eq!(
                match_texts(query, true, false, whole_word, line),
                want,
                "{query}"
            );
        }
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

    #[test]
    fn bounded_matcher_fast_path_delegation_and_nullable_fallback() {
        use std::time::Duration;

        let cancel = AtomicBool::new(false);
        let far = Instant::now() + Duration::from_secs(10);

        // Literal and HIR-rewritten regexes use the non-empty fast path with
        // delegated `non_matching_bytes`, `find_candidate_line`,
        // `shortest_match_at`, and `is_match_at`.
        let lit = QueryMatcher::compile("needle", false, true, false).unwrap();
        assert!(lit.is_guaranteed_non_empty());
        let b_lit = lit.bounded(&cancel, far);
        assert!(b_lit.non_matching_bytes().is_some());
        assert!(b_lit.is_match_at(b"xx needle yy", 0).unwrap());
        assert!(!b_lit.is_match_at(b"xx needle yy", 4).unwrap());
        assert_eq!(
            b_lit.shortest_match_at(b"xx needle yy", 0).unwrap(),
            Some(9)
        );
        assert!(b_lit
            .find_candidate_line(b"line1\nxx needle yy\n")
            .unwrap()
            .is_some());
        assert!(b_lit
            .find_candidate_line(b"no hit here\n")
            .unwrap()
            .is_none());

        // Inner-literal regex also takes the fast path.
        let inner_lit = QueryMatcher::compile(r"\w+needle\w*", true, true, false).unwrap();
        assert!(inner_lit.is_guaranteed_non_empty());
        let b_inner = inner_lit.bounded(&cancel, far);
        assert!(b_inner.non_matching_bytes().is_some());
        assert!(b_inner
            .find_candidate_line(b"alpha\nmy_needle_1\n")
            .unwrap()
            .is_some());
        assert!(b_inner.is_match_at(b"my_needle_1", 0).unwrap());
        assert!(!b_inner.is_match_at(b"needle", 0).unwrap());

        // Lazy nullable regex (`a*?`) falls back to bounded retry loop, skipping
        // zero-length matches without false positives.
        let lazy = QueryMatcher::compile(r"a*?", true, false, false).unwrap();
        assert!(!lazy.is_guaranteed_non_empty());
        let b_lazy = lazy.bounded(&cancel, far);
        assert!(b_lazy.non_matching_bytes().is_none());
        assert_eq!(b_lazy.find_at(b"aaa", 0).unwrap(), None);
        assert_eq!(b_lazy.shortest_match_at(b"aaa", 0).unwrap(), None);
        assert!(!b_lazy.is_match_at(b"aaa", 0).unwrap());
        assert!(b_lazy.find_candidate_line(b"aaa\n").unwrap().is_none());

        // Cancellation is noticed immediately on every call (never amortized).
        let live_cancel = AtomicBool::new(false);
        let b_cancel = lit.bounded(&live_cancel, far);
        assert!(b_cancel.is_match_at(b"needle", 0).unwrap());
        live_cancel.store(true, Ordering::Relaxed);
        assert_eq!(
            b_cancel.is_match_at(b"needle", 0),
            Err(MatchAbort::Cancelled)
        );
        assert_eq!(b_cancel.abort_reason(), Some(MatchAbort::Cancelled));

        // Expired deadline fires immediately on first check (n == 0) and after
        // 64 calls (amortized clock read).
        let past = Instant::now() - Duration::from_millis(1);
        let b_to = lit.bounded(&cancel, past);
        assert!(matches!(
            b_to.find_candidate_line(b"needle"),
            Err(MatchAbort::TimedOut)
        ));
        assert_eq!(b_to.abort_reason(), Some(MatchAbort::TimedOut));

        let soon = Instant::now() + Duration::from_millis(5);
        let b_amort = lit.bounded(&cancel, soon);
        assert!(b_amort.is_match_at(b"needle", 0).unwrap());
        std::thread::sleep(Duration::from_millis(10));
        let mut timed_out_within_64 = false;
        for _ in 0..64 {
            if matches!(b_amort.is_match_at(b"needle", 0), Err(MatchAbort::TimedOut)) {
                timed_out_within_64 = true;
                break;
            }
        }
        assert!(timed_out_within_64);
        assert_eq!(b_amort.abort_reason(), Some(MatchAbort::TimedOut));
    }
}
