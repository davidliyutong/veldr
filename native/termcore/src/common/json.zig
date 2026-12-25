//! Lightweight JSON builder and `std.json.Value` helpers shared by
//! `pty-holder` and `termcore`.
const std = @import("std");

pub const Writer = struct {
    alloc: std.mem.Allocator,
    buf: std.ArrayList(u8) = .empty,
    need_comma: std.ArrayList(bool) = .empty,

    pub fn init(alloc: std.mem.Allocator) Writer {
        return .{ .alloc = alloc };
    }

    pub fn deinit(self: *Writer) void {
        self.buf.deinit(self.alloc);
        self.need_comma.deinit(self.alloc);
    }

    pub fn items(self: *const Writer) []const u8 {
        return self.buf.items;
    }

    pub fn toOwnedSlice(self: *Writer) ![]u8 {
        return self.buf.toOwnedSlice(self.alloc);
    }

    fn maybeComma(self: *Writer) !void {
        const d = self.need_comma.items.len;
        if (d > 0 and self.need_comma.items[d - 1]) {
            try self.buf.append(self.alloc, ',');
        }
        if (d > 0) self.need_comma.items[d - 1] = true;
    }

    pub fn beginObject(self: *Writer) !void {
        try self.maybeComma();
        try self.need_comma.append(self.alloc, false);
        try self.buf.append(self.alloc, '{');
    }

    pub fn endObject(self: *Writer) !void {
        if (self.need_comma.items.len > 0) _ = self.need_comma.pop();
        try self.buf.append(self.alloc, '}');
    }

    pub fn beginArray(self: *Writer) !void {
        try self.maybeComma();
        try self.need_comma.append(self.alloc, false);
        try self.buf.append(self.alloc, '[');
    }

    pub fn endArray(self: *Writer) !void {
        if (self.need_comma.items.len > 0) _ = self.need_comma.pop();
        try self.buf.append(self.alloc, ']');
    }

    /// Emits `"key":` inside the current object. The next value call emits the value
    /// without a leading comma.
    pub fn field(self: *Writer, key: []const u8) !void {
        try self.maybeComma();
        try writeQuoted(self.alloc, &self.buf, key);
        try self.buf.append(self.alloc, ':');
        // Clear comma flag so the immediately following value does not insert one.
        const d = self.need_comma.items.len;
        if (d > 0) self.need_comma.items[d - 1] = false;
    }

    pub fn string(self: *Writer, s: []const u8) !void {
        try self.maybeComma();
        try writeQuoted(self.alloc, &self.buf, s);
    }

    pub fn optString(self: *Writer, s: ?[]const u8) !void {
        if (s) |v| try self.string(v) else try self.nullVal();
    }

    pub fn raw(self: *Writer, json_fragment: []const u8) !void {
        try self.maybeComma();
        try self.buf.appendSlice(self.alloc, json_fragment);
    }

    pub fn int(self: *Writer, v: i64) !void {
        try self.maybeComma();
        try self.buf.print(self.alloc, "{d}", .{v});
    }

    pub fn optInt(self: *Writer, v: ?i64) !void {
        if (v) |n| try self.int(n) else try self.nullVal();
    }

    pub fn uint(self: *Writer, v: u64) !void {
        try self.maybeComma();
        try self.buf.print(self.alloc, "{d}", .{v});
    }

    pub fn boolean(self: *Writer, v: bool) !void {
        try self.maybeComma();
        try self.buf.appendSlice(self.alloc, if (v) "true" else "false");
    }

    pub fn nullVal(self: *Writer) !void {
        try self.maybeComma();
        try self.buf.appendSlice(self.alloc, "null");
    }

    pub fn newline(self: *Writer) !void {
        try self.buf.append(self.alloc, '\n');
    }
};

pub fn writeQuoted(alloc: std.mem.Allocator, buf: *std.ArrayList(u8), s: []const u8) !void {
    try buf.append(alloc, '"');
    try appendEscaped(alloc, buf, s);
    try buf.append(alloc, '"');
}

pub fn appendEscaped(alloc: std.mem.Allocator, buf: *std.ArrayList(u8), s: []const u8) !void {
    for (s) |c| {
        switch (c) {
            '"' => try buf.appendSlice(alloc, "\\\""),
            '\\' => try buf.appendSlice(alloc, "\\\\"),
            '\x08' => try buf.appendSlice(alloc, "\\b"),
            '\x0c' => try buf.appendSlice(alloc, "\\f"),
            '\n' => try buf.appendSlice(alloc, "\\n"),
            '\r' => try buf.appendSlice(alloc, "\\r"),
            '\t' => try buf.appendSlice(alloc, "\\t"),
            0x00...0x07, 0x0b, 0x0e...0x1f => try buf.print(alloc, "\\u{x:0>4}", .{c}),
            else => try buf.append(alloc, c),
        }
    }
}

/// Fixed-buffer JSON string escaping (without surrounding quotes) for startup error reporting.
pub fn escapeIntoBuf(dst: []u8, src: []const u8) []const u8 {
    var out: usize = 0;
    for (src) |c| {
        if (c == '"' or c == '\\') {
            if (out + 2 > dst.len) break;
            dst[out] = '\\';
            dst[out + 1] = c;
            out += 2;
        } else if (c < 0x20) {
            if (out + 6 > dst.len) break;
            const hex = "0123456789abcdef";
            dst[out] = '\\';
            dst[out + 1] = 'u';
            dst[out + 2] = '0';
            dst[out + 3] = '0';
            dst[out + 4] = hex[c >> 4];
            dst[out + 5] = hex[c & 0x0f];
            out += 6;
        } else {
            if (out + 1 > dst.len) break;
            dst[out] = c;
            out += 1;
        }
    }
    return dst[0..out];
}

/// Parses JSON as leniently as the JavaScript clients that wrote it do: a
/// string cut inside a surrogate pair stringifies to a lone `\\udXXX`, which
/// std.json refuses (as it does invalid UTF-8) but `JSON.parse` takes. Those
/// become U+FFFD here; of a duplicate key the last value counts. Nesting past
/// `MAX_DEPTH` is refused, as what walks the values uses the thread's stack.
pub fn parse(alloc: std.mem.Allocator, raw: []const u8) !std.json.Parsed(std.json.Value) {
    if (tooDeep(raw)) return error.TooDeep;
    const opts: std.json.ParseOptions = .{ .duplicate_field_behavior = .use_last };
    return std.json.parseFromSlice(std.json.Value, alloc, raw, opts) catch |err| {
        if (err == error.OutOfMemory) return err;
        const text = (try replaceIllFormed(alloc, raw)) orelse return err;
        defer alloc.free(text);
        return std.json.parseFromSlice(std.json.Value, alloc, text, opts);
    };
}

pub const MAX_DEPTH = 512;

fn tooDeep(raw: []const u8) bool {
    var depth: usize = 0;
    var in_string = false;
    var i: usize = 0;
    while (i < raw.len) : (i += 1) {
        switch (raw[i]) {
            '"' => in_string = !in_string,
            '\\' => if (in_string) {
                i += 1;
            },
            '[', '{' => if (!in_string) {
                depth += 1;
                if (depth > MAX_DEPTH) return true;
            },
            ']', '}' => if (!in_string) {
                depth -|= 1;
            },
            else => {},
        }
    }
    return false;
}

/// The text of `key`'s value in the object `raw`, whatever its other values
/// hold: how a request that `parse` refuses is still answered.
pub fn rawMember(alloc: std.mem.Allocator, raw: []const u8, key: []const u8) ?[]const u8 {
    var scanner = std.json.Scanner.initCompleteInput(alloc, raw);
    defer scanner.deinit();
    if ((scanner.next() catch return null) != .object_begin) return null;
    while (true) {
        const found = switch (scanner.next() catch return null) {
            .string => |s| std.mem.eql(u8, s, key),
            // A key with escapes comes in parts; none asked for has any.
            .partial_string, .partial_string_escaped_1, .partial_string_escaped_2, .partial_string_escaped_3, .partial_string_escaped_4 => blk: {
                while ((scanner.next() catch return null) != .string) {}
                break :blk false;
            },
            else => return null,
        };
        // Consumes the colon and the space before the value.
        _ = scanner.peekNextTokenType() catch return null;
        const from = scanner.cursor;
        scanner.skipValue() catch return null;
        if (found) return raw[from..scanner.cursor];
    }
}

fn escapedUnit(raw: []const u8, at: usize) ?u16 {
    if (at + 6 > raw.len or raw[at] != '\\' or raw[at + 1] != 'u') return null;
    return std.fmt.parseInt(u16, raw[at + 2 .. at + 6], 16) catch null;
}

/// `raw` with lone surrogate escapes and invalid UTF-8 replaced; null when it has none.
fn replaceIllFormed(alloc: std.mem.Allocator, raw: []const u8) !?[]u8 {
    var out: std.ArrayList(u8) = .empty;
    errdefer out.deinit(alloc);
    var replaced = false;
    var i: usize = 0;
    while (i < raw.len) {
        var take: usize = 1;
        var ok = true;
        if (raw[i] == '\\') {
            if (escapedUnit(raw, i)) |unit| {
                take = 6;
                if (std.unicode.utf16IsHighSurrogate(unit)) {
                    const low = escapedUnit(raw, i + 6);
                    ok = low != null and std.unicode.utf16IsLowSurrogate(low.?);
                    if (ok) take = 12;
                } else ok = !std.unicode.utf16IsLowSurrogate(unit);
            } else if (i + 1 < raw.len and raw[i + 1] < 0x80) take = 2;
        } else if (raw[i] >= 0x80) {
            const len = std.unicode.utf8ByteSequenceLength(raw[i]) catch 0;
            ok = len > 0 and i + len <= raw.len and std.unicode.utf8ValidateSlice(raw[i .. i + len]);
            if (ok) take = len;
        }
        if (ok) {
            try out.appendSlice(alloc, raw[i .. i + take]);
        } else {
            replaced = true;
            try out.appendSlice(alloc, "\u{fffd}");
        }
        i += take;
    }
    if (!replaced) {
        out.deinit(alloc);
        return null;
    }
    return try out.toOwnedSlice(alloc);
}

pub fn getString(obj: std.json.ObjectMap, key: []const u8) ?[]const u8 {
    const v = obj.get(key) orelse return null;
    return switch (v) {
        .string => |s| s,
        else => null,
    };
}

pub fn getBool(obj: std.json.ObjectMap, key: []const u8) ?bool {
    const v = obj.get(key) orelse return null;
    return switch (v) {
        .bool => |b| b,
        else => null,
    };
}

pub fn floatToI64(f: f64) ?i64 {
    if (!std.math.isFinite(f)) return null;
    const t = @trunc(f);
    // -2^63 is exact in f64; +2^63 is exact in f64 and strictly greater than maxInt(i64).
    if (t < -9223372036854775808.0 or t >= 9223372036854775808.0) return null;
    return @intFromFloat(t);
}

pub fn getInt(obj: std.json.ObjectMap, key: []const u8) ?i64 {
    const v = obj.get(key) orelse return null;
    return switch (v) {
        .integer => |n| n,
        .float => |f| floatToI64(f),
        else => null,
    };
}

pub fn getU64(obj: std.json.ObjectMap, key: []const u8) ?u64 {
    const v = obj.get(key) orelse return null;
    return switch (v) {
        .integer => |n| if (n >= 0) @intCast(n) else null,
        .number_string => |s| std.fmt.parseInt(u64, s, 10) catch null,
        else => null,
    };
}

pub fn getObject(obj: std.json.ObjectMap, key: []const u8) ?std.json.ObjectMap {
    const v = obj.get(key) orelse return null;
    return switch (v) {
        .object => |o| o,
        else => null,
    };
}

pub fn getArray(obj: std.json.ObjectMap, key: []const u8) ?std.json.Array {
    const v = obj.get(key) orelse return null;
    return switch (v) {
        .array => |a| a,
        else => null,
    };
}

/// Scans a raw JSON object text for `"<field>": <digits>` to recover full 64-bit unsigned precision.
pub fn extractU64Field(raw_json: []const u8, field_name: []const u8) ?u64 {
    var i: usize = 0;
    while (i < raw_json.len) {
        const q = std.mem.indexOfScalarPos(u8, raw_json, i, '"') orelse return null;
        const after_q = q + 1;
        if (after_q + field_name.len < raw_json.len and
            std.mem.eql(u8, raw_json[after_q .. after_q + field_name.len], field_name) and
            raw_json[after_q + field_name.len] == '"')
        {
            var p = after_q + field_name.len + 1;
            while (p < raw_json.len and (raw_json[p] == ' ' or raw_json[p] == '\t' or raw_json[p] == '\r' or raw_json[p] == '\n')) : (p += 1) {}
            if (p < raw_json.len and raw_json[p] == ':') {
                p += 1;
                while (p < raw_json.len and (raw_json[p] == ' ' or raw_json[p] == '\t' or raw_json[p] == '\r' or raw_json[p] == '\n')) : (p += 1) {}
                const start = p;
                while (p < raw_json.len and raw_json[p] >= '0' and raw_json[p] <= '9') : (p += 1) {}
                if (p > start) return std.fmt.parseInt(u64, raw_json[start..p], 10) catch null;
            }
        }
        i = after_q;
    }
    return null;
}

/// Serializes any `std.json.Value` cleanly back into JSON text.
pub fn writeValue(w: *Writer, v: std.json.Value) !void {
    switch (v) {
        .null => try w.nullVal(),
        .bool => |b| try w.boolean(b),
        .integer => |n| try w.int(n),
        .float => |f| {
            if (!std.math.isFinite(f)) {
                try w.nullVal();
            } else {
                var tmp: [64]u8 = undefined;
                const s = std.fmt.bufPrint(&tmp, "{e}", .{f}) catch return error.OutOfMemory;
                try w.raw(s);
            }
        },
        .number_string => |s| try w.raw(s),
        .string => |s| try w.string(s),
        .array => |arr| {
            try w.beginArray();
            for (arr.items) |elem| try writeValue(w, elem);
            try w.endArray();
        },
        .object => |obj| {
            try w.beginObject();
            var it = obj.iterator();
            while (it.next()) |entry| {
                try w.field(entry.key_ptr.*);
                try writeValue(w, entry.value_ptr.*);
            }
            try w.endObject();
        },
    }
}

test "Writer produces valid JSON with escaping" {
    var w = Writer.init(std.testing.allocator);
    defer w.deinit();

    try w.beginObject();
    try w.field("msg");
    try w.string("hi \"there\"\n\x01\\");
    try w.field("nums");
    try w.beginArray();
    try w.int(-5);
    try w.uint(18446744073709551615);
    try w.boolean(true);
    try w.nullVal();
    try w.endArray();
    try w.endObject();

    try std.testing.expectEqualStrings(
        "{\"msg\":\"hi \\\"there\\\"\\n\\u0001\\\\\",\"nums\":[-5,18446744073709551615,true,null]}",
        w.items(),
    );
}

test "parse takes what JSON.parse takes: lone surrogates, invalid UTF-8, duplicate keys" {
    const a = std.testing.allocator;
    const cases = [_]struct { raw: []const u8, want: []const u8 }{
        .{ .raw = "{\"v\":\"a\\ud83d\"}", .want = "a\u{fffd}" },
        .{ .raw = "{\"v\":\"\\ude00\\ud83d\\n\"}", .want = "\u{fffd}\u{fffd}\n" },
        .{ .raw = "{\"v\":\"\\ud83d\\ud83d\\ude00\"}", .want = "\u{fffd}\u{1f600}" },
        .{ .raw = "{\"v\":\"\\\\ud83d \\ud83d\"}", .want = "\\ud83d \u{fffd}" },
        .{ .raw = "{\"v\":\"\xff\u{e9}\xf0\x9f\"}", .want = "\u{fffd}\u{e9}\u{fffd}\u{fffd}" },
        .{ .raw = "{\"v\":\"first\",\"v\":\"last\"}", .want = "last" },
    };
    for (cases) |tc| {
        var p = try parse(a, tc.raw);
        defer p.deinit();
        try std.testing.expectEqualStrings(tc.want, getString(p.value.object, "v").?);
    }
    for ([_][]const u8{ "{\"v\":\"\\ud83d\"", "{\"v\":\"\\u12\"}", "\\", "" }) |bad| {
        if (parse(a, bad)) |p| {
            p.deinit();
            return error.TestUnexpectedResult;
        } else |_| {}
    }
}

test "parse refuses deep nesting before anything recurses, and the request's id is still found" {
    const a = std.testing.allocator;
    const open: [MAX_DEPTH]u8 = comptime @splat('[');
    const close: [MAX_DEPTH]u8 = comptime @splat(']');
    var p = try parse(a, &(open ++ close));
    p.deinit();
    var q = try parse(a, "\"\\\"" ++ open ++ open ++ "\"");
    q.deinit();
    const huge = try a.alloc(u8, 4 << 20);
    defer a.free(huge);
    @memset(huge, '[');
    try std.testing.expectError(error.TooDeep, parse(a, huge));

    const deep = "{\"jsonrpc\":\"2.0\",\"p\\u0061rams\":[" ++ open ++ close ++ "], \"id\" : 7 }";
    try std.testing.expectError(error.TooDeep, parse(a, deep));
    try std.testing.expectEqualStrings("7", rawMember(a, deep, "id").?);
    try std.testing.expect(rawMember(a, deep, "none") == null);
    try std.testing.expect(rawMember(a, huge, "id") == null);
}

test "extractU64Field recovers full u64" {
    const s = "{\"v\":1,\"ring_start_seq\":0,\"ring_end_seq\":18446744073709551615}";
    try std.testing.expectEqual(@as(?u64, 0), extractU64Field(s, "ring_start_seq"));
    try std.testing.expectEqual(@as(?u64, 18446744073709551615), extractU64Field(s, "ring_end_seq"));
    try std.testing.expectEqual(@as(?u64, null), extractU64Field(s, "missing"));
}

test "Writer supports >32 deep nesting and extreme floats; floatToI64 bounds overflow" {
    const a = std.testing.allocator;
    var w = Writer.init(a);
    defer w.deinit();

    // 40 levels of nested arrays + siblings after unwinding.
    try w.beginObject();
    try w.field("deep");
    for (0..40) |_| try w.beginArray();
    try w.int(1);
    try w.int(2);
    for (0..40) |_| try w.endArray();
    try w.field("huge");
    try writeValue(&w, .{ .float = 1e300 });
    try w.field("tiny");
    try writeValue(&w, .{ .float = 1e-100 });
    try w.field("nan");
    try writeValue(&w, .{ .float = std.math.nan(f64) });
    try w.endObject();

    // Roundtrip parse verifies valid JSON and intact sibling commas.
    var parsed = try std.json.parseFromSlice(std.json.Value, a, w.items(), .{});
    defer parsed.deinit();
    try std.testing.expect(parsed.value.object.get("deep") != null);
    try std.testing.expectEqual(std.json.Value.null, parsed.value.object.get("nan").?);

    try std.testing.expectEqual(@as(?i64, null), floatToI64(1e30));
    try std.testing.expectEqual(@as(?i64, null), floatToI64(9223372036854775808.0));
    try std.testing.expectEqual(@as(?i64, null), floatToI64(-1e30));
    try std.testing.expectEqual(@as(?i64, -9223372036854775808), floatToI64(-9223372036854775808.0));
    try std.testing.expectEqual(@as(?i64, 42), floatToI64(42.9));
}
