// UTF-8 decoding with 1:1 U+FFFD replacement per invalid byte and line preview
// excerpting with UTF-16 code unit columns and match ranges.

/// Maximum length of a line preview in Unicode code points.
pub const MAX_PREVIEW: usize = 250;
/// Maximum byte offset before the first match before the preview is left-trimmed.
const LEAD: usize = 120;
/// Number of bytes kept before the first match when left-trimming with an ellipsis.
const LEAD_KEPT: usize = 40;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Excerpt {
    pub preview: String,
    pub col: u32,
    pub ranges: Vec<Vec<u32>>,
}

/// Decodes one UTF-8 scalar value at `i` in `b`, returning `(char, byte_width)`.
/// Any byte that does not start a valid UTF-8 sequence maps 1:1 to `('\u{FFFD}', 1)`.
pub fn decode_rune(b: &[u8], i: usize) -> (char, usize) {
    let end = b.len();
    if i >= end {
        return ('\u{FFFD}', 0);
    }
    let c0 = b[i];
    if c0 < 0x80 {
        return (c0 as char, 1);
    }
    let cont =
        |j: usize, lo: u8, hi: u8| -> bool { i + j < end && b[i + j] >= lo && b[i + j] <= hi };
    if (0xc2..=0xdf).contains(&c0) {
        if cont(1, 0x80, 0xbf) {
            let cp = ((u32::from(c0) & 0x1f) << 6) | (u32::from(b[i + 1]) & 0x3f);
            if let Some(ch) = char::from_u32(cp) {
                return (ch, 2);
            }
        }
        return ('\u{FFFD}', 1);
    }
    if (0xe0..=0xef).contains(&c0) {
        let lo = if c0 == 0xe0 { 0xa0 } else { 0x80 };
        let hi = if c0 == 0xed { 0x9f } else { 0xbf };
        if cont(1, lo, hi) && cont(2, 0x80, 0xbf) {
            let cp = ((u32::from(c0) & 0x0f) << 12)
                | ((u32::from(b[i + 1]) & 0x3f) << 6)
                | (u32::from(b[i + 2]) & 0x3f);
            if let Some(ch) = char::from_u32(cp) {
                return (ch, 3);
            }
        }
        return ('\u{FFFD}', 1);
    }
    if (0xf0..=0xf4).contains(&c0) {
        let lo = if c0 == 0xf0 { 0x90 } else { 0x80 };
        let hi = if c0 == 0xf4 { 0x8f } else { 0xbf };
        if cont(1, lo, hi) && cont(2, 0x80, 0xbf) && cont(3, 0x80, 0xbf) {
            let cp = ((u32::from(c0) & 0x07) << 18)
                | ((u32::from(b[i + 1]) & 0x3f) << 12)
                | ((u32::from(b[i + 2]) & 0x3f) << 6)
                | (u32::from(b[i + 3]) & 0x3f);
            if let Some(ch) = char::from_u32(cp) {
                return (ch, 4);
            }
        }
        return ('\u{FFFD}', 1);
    }
    ('\u{FFFD}', 1)
}

/// Moves byte offset `i` back to the start of its valid multi-byte UTF-8
/// sequence; standalone invalid continuation bytes (`0x80..=0xbf`) are their
/// own 1-byte `U+FFFD` rune starts and stay at `i`.
pub fn rune_start(b: &[u8], i: usize) -> usize {
    if i == 0 || i >= b.len() || (b[i] & 0xc0) != 0x80 {
        return i;
    }
    for back in 1..=3usize {
        if i < back {
            break;
        }
        let start = i - back;
        if (b[start] & 0xc0) == 0x80 {
            continue;
        }
        let (_, w) = decode_rune(b, start);
        if start + w > i {
            return start;
        }
        break;
    }
    i
}

/// Counts UTF-16 code units in `b[lo..hi]` with 1:1 `U+FFFD` replacement for
/// invalid UTF-8 bytes.
pub fn utf16_len(b: &[u8], lo: usize, hi: usize) -> u32 {
    let slice = &b[lo..hi];
    let mut n: u32 = 0;
    let mut i = 0;
    while i < slice.len() {
        if slice[i] < 0x80 {
            n += 1;
            i += 1;
            continue;
        }
        let (ch, w) = decode_rune(slice, i);
        n += ch.len_utf16() as u32;
        i += w;
    }
    n
}

/// Decodes `b` as UTF-8, replacing every invalid byte 1:1 with `U+FFFD`.
pub fn decode_lossy_1to1(b: &[u8]) -> String {
    if let Ok(s) = std::str::from_utf8(b) {
        return s.to_string();
    }
    let mut out = String::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        let (ch, w) = decode_rune(b, i);
        out.push(ch);
        i += w;
    }
    out
}

/// Builds a bounded line preview around `spans` (ascending byte offsets in
/// `line`), returning the 1-based UTF-16 column of the first match and the
/// `[start, end)` UTF-16 ranges inside `preview`.
pub fn excerpt(line: &[u8], spans: &[(usize, usize)]) -> Excerpt {
    let len = line.len();
    let first = spans.first().map(|s| s.0.min(len)).unwrap_or(0);
    let col = utf16_len(line, 0, first) + 1;

    let mut lo = 0;
    while lo < len && (line[lo] == b' ' || line[lo] == b'\t') {
        lo += 1;
    }
    if lo > first {
        lo = 0;
    }

    let mut prefix = false;
    if first.saturating_sub(lo) > LEAD {
        lo = rune_start(line, first.saturating_sub(LEAD_KEPT));
        prefix = true;
    }

    let mut hi = lo;
    let mut count = 0;
    while hi < len && count < MAX_PREVIEW {
        let (_, w) = decode_rune(line, hi);
        if w == 0 {
            break;
        }
        hi += w;
        count += 1;
    }

    let mut preview = String::with_capacity((hi - lo) + 6);
    if prefix {
        preview.push('…');
    }
    preview.push_str(&decode_lossy_1to1(&line[lo..hi]));
    if hi < len {
        preview.push('…');
    }

    let off: u32 = if prefix { 1 } else { 0 };
    let mut ranges = Vec::with_capacity(spans.len());
    for &(sp_s, sp_e) in spans {
        if sp_s >= hi {
            continue;
        }
        let s = sp_s.max(lo);
        let e = sp_e.min(hi);
        if e < s {
            continue;
        }
        let s = rune_start(line, s);
        let e = rune_start(line, e);
        ranges.push(vec![
            off + utf16_len(line, lo, s),
            off + utf16_len(line, lo, e),
        ]);
    }

    Excerpt {
        preview,
        col,
        ranges,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn handles_invalid_utf8_and_surrogate_pairs() {
        let mut line = vec![0x61, 0xff];
        line.extend_from_slice("needle 😀needle".as_bytes());
        // 'a' (1) + 0xff (1) = 2; "needle" = 2..8; " " (1) + "😀" (4) = 13; "needle" = 13..19
        let ex = excerpt(&line, &[(2, 8), (13, 19)]);
        assert_eq!(ex.col, 3);
        assert_eq!(ex.preview, "a\u{FFFD}needle 😀needle");
        assert_eq!(ex.ranges, vec![vec![2, 8], vec![11, 17]]);
    }

    #[test]
    fn replaces_invalid_bytes_one_to_one() {
        assert_eq!(
            decode_lossy_1to1(&[0x61, 0xff, 0xfe, 0x80, 0x62]),
            "a\u{FFFD}\u{FFFD}\u{FFFD}b"
        );
        assert_eq!(decode_lossy_1to1(&[0xc3, 0x28]), "\u{FFFD}(");
        assert_eq!(decode_lossy_1to1(&[0xe2, 0x82, 0x61]), "\u{FFFD}\u{FFFD}a");
    }

    #[test]
    fn truncates_long_line_with_ellipses_and_drops_out_of_preview_spans() {
        let mut line = vec![b'a'; 500];
        line.extend_from_slice(b"needle");
        line.extend(std::iter::repeat_n(b'b', 500));
        let ex = excerpt(&line, &[(500, 506), (990, 995)]);
        assert_eq!(ex.col, 501);
        assert!(ex.preview.starts_with('…'));
        assert!(ex.preview.ends_with('…'));
        assert_eq!(ex.preview.chars().count(), MAX_PREVIEW + 2);
        assert_eq!(ex.ranges.len(), 1);
        let s = ex.ranges[0][0] as usize;
        let e = ex.ranges[0][1] as usize;
        let u16s: Vec<u16> = ex.preview.encode_utf16().collect();
        assert_eq!(String::from_utf16(&u16s[s..e]).unwrap(), "needle");
    }

    #[test]
    fn trims_leading_whitespace_unless_match_is_inside_it() {
        let ex = excerpt(b"\t  func Needle() {}", &[(8, 14)]);
        assert_eq!(ex.col, 9);
        assert_eq!(ex.preview, "func Needle() {}");
        assert_eq!(ex.ranges, vec![vec![5, 11]]);

        let ws = excerpt(b"   foo", &[(0, 2)]);
        assert_eq!(ws.col, 1);
        assert_eq!(ws.preview, "   foo");
        assert_eq!(ws.ranges, vec![vec![0, 2]]);
    }

    #[test]
    fn cjk_and_emoji_utf16_offsets() {
        let line = "文件 😀目标".as_bytes();
        // '文' (3B, 1 u16), '件' (3B, 1 u16), ' ' (1B, 1 u16), '😀' (4B, 2 u16), '目' (3B, 1 u16), '标' (3B, 1 u16)
        let start = "文件 😀".len();
        let end = line.len();
        let ex = excerpt(line, &[(start, end)]);
        assert_eq!(ex.col, 6); // 1 + 1 + 1 + 2 + 1 = 6
        assert_eq!(ex.ranges, vec![vec![5, 7]]);
    }

    #[test]
    fn standalone_invalid_continuation_byte_after_match_does_not_truncate_highlight() {
        let ex1 = excerpt(b"abc\x80d", &[(0, 3)]);
        assert_eq!(ex1.col, 1);
        assert_eq!(ex1.preview, "abc\u{FFFD}d");
        assert_eq!(ex1.ranges, vec![vec![0, 3]]);

        let ex2 = excerpt(b"a\x80b", &[(0, 1), (2, 3)]);
        assert_eq!(ex2.preview, "a\u{FFFD}b");
        assert_eq!(ex2.ranges, vec![vec![0, 1], vec![2, 3]]);

        // Valid multi-byte sequence still backs up to lead byte when sliced mid-sequence.
        let emoji = "😀".as_bytes();
        assert_eq!(rune_start(emoji, 0), 0);
        assert_eq!(rune_start(emoji, 1), 0);
        assert_eq!(rune_start(emoji, 2), 0);
        assert_eq!(rune_start(emoji, 3), 0);
    }
}
