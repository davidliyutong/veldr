//! Wire protocol constants and framing matching `native/pty-holder/protocol.h` v1.
const std = @import("std");

pub const PROTO_VERSION: u32 = 1;
pub const HEADER_SIZE: usize = 5;
pub const MAX_PAYLOAD: usize = 1024 * 1024;

pub const DEFAULT_RING_BYTES: usize = 2 * 1024 * 1024;
pub const MIN_RING_BYTES: usize = 64 * 1024;
pub const MAX_RING_BYTES: usize = 4 * 1024 * 1024;

pub const DEFAULT_COLS: u16 = 80;
pub const DEFAULT_ROWS: u16 = 24;
pub const DEFAULT_EXIT_GRACE: u32 = 5000;
pub const MAX_EXIT_GRACE: u32 = 300_000;

pub const EXIT_SUFFIX = ".exit";
pub const EXIT_RES_SUFFIX = ".exitres";
pub const EXIT_RES_BYTES: usize = 64;

pub const SNAPSHOT_LIMIT: usize = 16 << 20;
pub const SNAPSHOT_HEADER: usize = 20;
pub const HOLDER_CHECKPOINT_HEADER: usize = 16;
pub const CURSOR_BYTES: usize = 8;
pub const GRID_BYTES: usize = 12;

/// Client -> Holder message kinds.
pub const MSG_INPUT: u8 = 0x01;
pub const MSG_RESIZE: u8 = 0x02;
pub const MSG_SIGNAL: u8 = 0x03;
pub const MSG_REPLAY: u8 = 0x04;
pub const MSG_STATUS: u8 = 0x05;
pub const MSG_STOP: u8 = 0x06;
pub const MSG_DISPLAY: u8 = 0x07;

/// Holder -> Client message kinds.
pub const MSG_HELLO: u8 = 0x81;
pub const MSG_DATA: u8 = 0x82;
pub const MSG_EXITED: u8 = 0x83;
pub const MSG_REPLAY_END: u8 = 0x84;
pub const MSG_CHECKPOINT: u8 = 0x85;
pub const MSG_GRID: u8 = 0x86;

pub fn putU16Be(dst: *[2]u8, v: u16) void {
    std.mem.writeInt(u16, dst, v, .big);
}

pub fn putU32Be(dst: *[4]u8, v: u32) void {
    std.mem.writeInt(u32, dst, v, .big);
}

pub fn putU64Be(dst: *[8]u8, v: u64) void {
    std.mem.writeInt(u64, dst, v, .big);
}

pub fn getU16Be(src: *const [2]u8) u16 {
    return std.mem.readInt(u16, src, .big);
}

pub fn getU32Be(src: *const [4]u8) u32 {
    return std.mem.readInt(u32, src, .big);
}

pub fn getU64Be(src: *const [8]u8) u64 {
    return std.mem.readInt(u64, src, .big);
}

pub fn encodeHeader(kind: u8, length: u32) [HEADER_SIZE]u8 {
    var out: [HEADER_SIZE]u8 = undefined;
    out[0] = kind;
    putU32Be(out[1..5], length);
    return out;
}

pub const DecodedHeader = struct {
    kind: u8,
    length: u32,
};

pub fn decodeHeader(in: *const [HEADER_SIZE]u8) DecodedHeader {
    return .{
        .kind = in[0],
        .length = getU32Be(in[1..5]),
    };
}

/// Bound allocations before creating a PTY or resizing either screen.
pub fn validGrid(cols: u16, rows: u16) bool {
    return cols > 0 and rows > 0 and cols <= 4096 and rows <= 4096 and (@as(u32, cols) * @as(u32, rows)) <= 1_000_000;
}

/// Replaces trailing `.sock` (if present) with `suffix` into `buf` (NUL-terminated).
pub fn formatSiblingPath(sock_path: []const u8, suffix: []const u8, buf: []u8) ?[:0]const u8 {
    const base = if (std.mem.endsWith(u8, sock_path, ".sock") and sock_path.len > ".sock".len)
        sock_path[0 .. sock_path.len - ".sock".len]
    else
        sock_path;
    const total = base.len + suffix.len;
    if (total + 1 > buf.len) return null;
    @memcpy(buf[0..base.len], base);
    @memcpy(buf[base.len..total], suffix);
    buf[total] = 0;
    return buf[0..total :0];
}

test "header encode decode roundtrip" {
    const hdr = encodeHeader(MSG_CHECKPOINT, 0x01020304);
    try std.testing.expectEqualSlices(u8, &.{ 0x85, 0x01, 0x02, 0x03, 0x04 }, &hdr);
    const dec = decodeHeader(&hdr);
    try std.testing.expectEqual(MSG_CHECKPOINT, dec.kind);
    try std.testing.expectEqual(@as(u32, 0x01020304), dec.length);
}

test "u64 big endian roundtrip" {
    var b: [8]u8 = undefined;
    putU64Be(&b, 0x0123456789abcdef);
    try std.testing.expectEqual(@as(u64, 0x0123456789abcdef), getU64Be(&b));
}

test "validGrid bounds" {
    try std.testing.expect(validGrid(80, 24));
    try std.testing.expect(validGrid(1000, 1000));
    try std.testing.expect(!validGrid(0, 24));
    try std.testing.expect(!validGrid(80, 0));
    try std.testing.expect(!validGrid(4097, 1));
    try std.testing.expect(!validGrid(2000, 600));
}

test "formatSiblingPath" {
    var buf: [64]u8 = undefined;
    try std.testing.expectEqualStrings("/run/pty/t1.exit", formatSiblingPath("/run/pty/t1.sock", EXIT_SUFFIX, &buf).?);
    try std.testing.expectEqualStrings("/run/pty/t1.exitres", formatSiblingPath("/run/pty/t1.sock", EXIT_RES_SUFFIX, &buf).?);
    try std.testing.expectEqualStrings("/run/pty/raw.exit", formatSiblingPath("/run/pty/raw", EXIT_SUFFIX, &buf).?);
}
