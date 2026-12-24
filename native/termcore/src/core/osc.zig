//! OSC 7 CWD parser and OSC 7501 Program Status Protocol parser + 32-record
//! `StatusTracker`, matching `backend/machine/termcore/vt.ts`.
const std = @import("std");
const json = @import("../common/json.zig");
const sys = @import("../common/sys.zig");

pub const MAX_STATUS_RECORDS: usize = 32;
pub const MAX_FIELD_LEN: usize = 512;
pub const MAX_APP_LEN: usize = 32;
pub const MAX_ID_LEN: usize = 256;

pub const Status = struct {
    state: []u8,
    kind: ?[]u8 = null,
    app: ?[]u8 = null,
    title: ?[]u8 = null,
    msg: ?[]u8 = null,
    progress: ?i64 = null,

    pub fn deinit(self: *Status, alloc: std.mem.Allocator) void {
        alloc.free(self.state);
        if (self.kind) |v| alloc.free(v);
        if (self.app) |v| alloc.free(v);
        if (self.title) |v| alloc.free(v);
        if (self.msg) |v| alloc.free(v);
        self.* = undefined;
    }

    pub fn clone(self: *const Status, alloc: std.mem.Allocator) !Status {
        const state = try alloc.dupe(u8, self.state);
        errdefer alloc.free(state);
        const kind = if (self.kind) |v| try alloc.dupe(u8, v) else null;
        errdefer if (kind) |v| alloc.free(v);
        const app = if (self.app) |v| try alloc.dupe(u8, v) else null;
        errdefer if (app) |v| alloc.free(v);
        const title = if (self.title) |v| try alloc.dupe(u8, v) else null;
        errdefer if (title) |v| alloc.free(v);
        const msg = if (self.msg) |v| try alloc.dupe(u8, v) else null;
        errdefer if (msg) |v| alloc.free(v);
        return .{
            .state = state,
            .kind = kind,
            .app = app,
            .title = title,
            .msg = msg,
            .progress = self.progress,
        };
    }

    pub fn writeJson(self: *const Status, w: *json.Writer) !void {
        try w.beginObject();
        try w.field("state");
        try w.string(self.state);
        if (self.app) |v| {
            try w.field("app");
            try w.string(v);
        }
        if (self.kind) |v| {
            try w.field("kind");
            try w.string(v);
        }
        if (self.progress) |v| {
            try w.field("progress");
            try w.int(v);
        }
        if (self.title) |v| {
            try w.field("title");
            try w.string(v);
        }
        if (self.msg) |v| {
            try w.field("msg");
            try w.string(v);
        }
        try w.endObject();
    }
};

pub const ParsedOsc7501 = struct {
    scope: ?[]u8 = null,
    clear: bool = false,
    status: ?Status = null,

    pub fn deinit(self: *ParsedOsc7501, alloc: std.mem.Allocator) void {
        if (self.scope) |s| alloc.free(s);
        if (self.status) |*st| st.deinit(alloc);
        self.* = .{};
    }
};

fn isPrintableNonSpace(s: []const u8) bool {
    if (s.len == 0) return false;
    for (s) |c| {
        if (c < 0x21 or c > 0x7e) return false;
    }
    return true;
}

fn isValidState(s: []const u8) bool {
    return std.mem.eql(u8, s, "idle") or
        std.mem.eql(u8, s, "working") or
        std.mem.eql(u8, s, "blocked") or
        std.mem.eql(u8, s, "done") or
        std.mem.eql(u8, s, "error") or
        std.mem.eql(u8, s, "clear");
}

fn isValidKind(s: []const u8) bool {
    return std.mem.eql(u8, s, "permission") or
        std.mem.eql(u8, s, "question") or
        std.mem.eql(u8, s, "auth");
}

fn validOsc7501Id(raw: []const u8) bool {
    if (raw.len == 0 or raw.len > MAX_ID_LEN or !isPrintableNonSpace(raw)) return false;
    if (raw[0] == '/' or raw[raw.len - 1] == '/' or std.mem.indexOf(u8, raw, "//") != null) return false;
    return true;
}

fn isStrictUint(s: []const u8) bool {
    if (s.len == 0) return false;
    for (s) |c| {
        if (c < '0' or c > '9') return false;
    }
    return true;
}

/// Checks for C0 (0x00..0x1f), DEL (0x7f), and C1 (U+0080..U+009F) control chars.
fn hasControlCharsUtf8(text: []const u8) bool {
    var view = std.unicode.Utf8View.init(text) catch return true;
    var it = view.iterator();
    while (it.nextCodepoint()) |cp| {
        if (cp <= 0x1f or (cp >= 0x7f and cp <= 0x9f)) return true;
    }
    return false;
}

/// Clamps UTF-8 text to at most `MAX_FIELD_LEN` UTF-16 code units (matching JS `String.prototype.slice(0, 512)`).
pub fn clampField(alloc: std.mem.Allocator, s: []const u8) ![]u8 {
    if (s.len <= MAX_FIELD_LEN) return alloc.dupe(u8, s);
    var units: usize = 0;
    var byte_end: usize = 0;
    var i: usize = 0;
    while (i < s.len) {
        const cp_len = std.unicode.utf8ByteSequenceLength(s[i]) catch 1;
        if (i + cp_len > s.len) break;
        const cp = std.unicode.utf8Decode(s[i .. i + cp_len]) catch {
            if (units + 1 > MAX_FIELD_LEN) break;
            units += 1;
            i += 1;
            byte_end = i;
            continue;
        };
        const u16_len: usize = if (cp > 0xffff) 2 else 1;
        if (units + u16_len > MAX_FIELD_LEN) break;
        units += u16_len;
        i += cp_len;
        byte_end = i;
    }
    return alloc.dupe(u8, s[0..byte_end]);
}

/// Decodes standard base64 UTF-8 (padding optional), returning null on malformed
/// base64, invalid UTF-8, or control characters.
fn decodeBase64Text(alloc: std.mem.Allocator, raw: []const u8) !?[]u8 {
    if (raw.len == 0) return null;
    var seen_eq = false;
    var eq_count: usize = 0;
    for (raw) |c| {
        if (c == '=') {
            seen_eq = true;
            eq_count += 1;
            if (eq_count > 2) return null;
        } else {
            if (seen_eq) return null;
            const ok = (c >= 'A' and c <= 'Z') or (c >= 'a' and c <= 'z') or (c >= '0' and c <= '9') or c == '+' or c == '/';
            if (!ok) return null;
        }
    }
    if (eq_count > 0 and (raw.len % 4) != 0) return null;
    const rem = raw.len % 4;
    if (rem == 1) return null;

    var padded_buf: std.ArrayList(u8) = .empty;
    defer padded_buf.deinit(alloc);
    const input = if (rem == 0) raw else blk: {
        try padded_buf.appendSlice(alloc, raw);
        try padded_buf.appendNTimes(alloc, '=', 4 - rem);
        break :blk padded_buf.items;
    };

    const decoder = std.base64.standard.Decoder;
    const out_len = decoder.calcSizeForSlice(input) catch return null;
    const decoded = try alloc.alloc(u8, out_len);
    defer alloc.free(decoded);
    decoder.decode(decoded, input) catch return null;

    if (!std.unicode.utf8ValidateSlice(decoded)) return null;
    if (hasControlCharsUtf8(decoded)) return null;
    return try clampField(alloc, decoded);
}

fn hexVal(c: u8) ?u8 {
    if (c >= '0' and c <= '9') return c - '0';
    if (c >= 'a' and c <= 'f') return c - 'a' + 10;
    if (c >= 'A' and c <= 'F') return c - 'A' + 10;
    return null;
}

/// Parses OSC 7 `file://<host><path>` into a percent-decoded absolute path, or null.
pub fn parseOsc7Cwd(alloc: std.mem.Allocator, payload: []const u8) !?[]u8 {
    const prefix = "file://";
    if (!std.mem.startsWith(u8, payload, prefix)) return null;
    const slash = std.mem.indexOfScalarPos(u8, payload, prefix.len, '/') orelse return null;
    const raw_path = payload[slash..];

    // Percent-decode; fall back to raw_path on invalid escape or invalid UTF-8 (matching JS decodeURIComponent).
    var decoded: std.ArrayList(u8) = .empty;
    defer decoded.deinit(alloc);
    var decode_ok = true;
    var i: usize = 0;
    while (i < raw_path.len) {
        if (raw_path[i] == '%') {
            if (i + 2 >= raw_path.len) {
                decode_ok = false;
                break;
            }
            const hi = hexVal(raw_path[i + 1]) orelse {
                decode_ok = false;
                break;
            };
            const lo = hexVal(raw_path[i + 2]) orelse {
                decode_ok = false;
                break;
            };
            try decoded.append(alloc, (hi << 4) | lo);
            i += 3;
        } else {
            try decoded.append(alloc, raw_path[i]);
            i += 1;
        }
    }
    if (decode_ok and !std.unicode.utf8ValidateSlice(decoded.items)) decode_ok = false;

    const chosen = if (decode_ok) decoded.items else raw_path;
    if (chosen.len == 0 or chosen[0] != '/' or chosen.len > 4096) return null;
    if (std.mem.indexOfScalar(u8, chosen, 0) != null) return null;
    return try alloc.dupe(u8, chosen);
}

/// Parses an OSC 7501 Program Status Protocol payload.
pub fn parseOsc7501(alloc: std.mem.Allocator, raw: []const u8) !?ParsedOsc7501 {
    if (raw.len == 0) return null;

    var state_v: ?[]const u8 = null;
    var has_id = false;
    var id_v: []const u8 = "";
    var app_v: ?[]const u8 = null;
    var kind_v: ?[]const u8 = null;
    var progress_v: ?[]const u8 = null;
    var title_v: ?[]const u8 = null;
    var msg_v: ?[]const u8 = null;

    var it = std.mem.splitScalar(u8, raw, ':');
    while (it.next()) |part| {
        if (part.len == 0) continue;
        const eq = std.mem.indexOfScalar(u8, part, '=') orelse continue;
        if (eq == 0) continue;
        const k = part[0..eq];
        const v = part[eq + 1 ..];
        if (std.mem.eql(u8, k, "state")) {
            state_v = v;
        } else if (std.mem.eql(u8, k, "id")) {
            has_id = true;
            id_v = v;
        } else if (std.mem.eql(u8, k, "app")) {
            app_v = v;
        } else if (std.mem.eql(u8, k, "kind")) {
            kind_v = v;
        } else if (std.mem.eql(u8, k, "progress")) {
            progress_v = v;
        } else if (std.mem.eql(u8, k, "title")) {
            title_v = v;
        } else if (std.mem.eql(u8, k, "msg")) {
            msg_v = v;
        }
    }

    const state = state_v orelse return null;
    if (!isValidState(state)) return null;

    var scope: ?[]u8 = null;
    errdefer if (scope) |s| alloc.free(s);
    if (has_id) {
        if (!validOsc7501Id(id_v)) return null;
        scope = try alloc.dupe(u8, id_v);
    }

    if (std.mem.eql(u8, state, "clear")) {
        return .{ .scope = scope, .clear = true, .status = null };
    }

    var status: Status = .{ .state = try alloc.dupe(u8, state) };
    errdefer status.deinit(alloc);

    if (app_v) |app| {
        if (app.len > 0 and app.len <= MAX_APP_LEN and isPrintableNonSpace(app)) {
            status.app = try alloc.dupe(u8, app);
        }
    }
    if (std.mem.eql(u8, state, "blocked")) {
        if (kind_v) |kind| {
            if (isValidKind(kind)) status.kind = try alloc.dupe(u8, kind);
        }
    }
    if (std.mem.eql(u8, state, "working") or std.mem.eql(u8, state, "blocked")) {
        if (progress_v) |rp| {
            if (isStrictUint(rp)) {
                if (std.fmt.parseInt(i64, rp, 10)) |n| {
                    if (n >= 0 and n <= 100) status.progress = n;
                } else |_| {}
            }
        }
    }
    if (title_v) |tv| {
        if (try decodeBase64Text(alloc, tv)) |decoded| status.title = decoded;
    }
    if (msg_v) |mv| {
        if (try decodeBase64Text(alloc, mv)) |decoded| status.msg = decoded;
    }

    return .{ .scope = scope, .clear = false, .status = status };
}

pub const StatusTracker = struct {
    alloc: std.mem.Allocator,
    status: ?Status = null,
    status_ms: ?i64 = null,
    records: std.StringArrayHashMapUnmanaged(Status) = .empty,
    reported: bool = false,
    turn: u64 = 0,

    pub fn init(alloc: std.mem.Allocator) StatusTracker {
        return .{ .alloc = alloc };
    }

    pub fn deinit(self: *StatusTracker) void {
        if (self.status) |*st| st.deinit(self.alloc);
        self.clearRecords();
        self.records.deinit(self.alloc);
        self.* = undefined;
    }

    fn clearRecords(self: *StatusTracker) void {
        for (self.records.keys(), self.records.values()) |k, *v| {
            self.alloc.free(k);
            v.deinit(self.alloc);
        }
        self.records.clearRetainingCapacity();
    }

    pub fn hasStatus(self: *const StatusTracker) bool {
        return self.status != null or self.records.count() > 0;
    }

    /// Clears root status and all sub-records; returns true if anything was active.
    pub fn clear(self: *StatusTracker) bool {
        if (!self.hasStatus()) return false;
        if (self.status) |*st| {
            if (std.mem.eql(u8, st.state, "working")) self.turn += 1;
            st.deinit(self.alloc);
            self.status = null;
        }
        self.clearRecords();
        self.status_ms = sys.wallMs();
        return true;
    }

    /// Applies a parsed OSC 7501 update, taking ownership of `parsed`.
    pub fn apply(self: *StatusTracker, parsed_in: ParsedOsc7501) !void {
        var parsed = parsed_in;
        defer parsed.deinit(self.alloc);

        const prev_working = if (self.status) |*st| std.mem.eql(u8, st.state, "working") else false;
        self.reported = true;
        self.status_ms = sys.wallMs();

        if (parsed.scope) |scope| {
            if (parsed.clear or parsed.status == null) {
                var i: usize = 0;
                while (i < self.records.count()) {
                    const k = self.records.keys()[i];
                    const match = std.mem.eql(u8, k, scope) or
                        (k.len > scope.len and std.mem.startsWith(u8, k, scope) and k[scope.len] == '/');
                    if (match) {
                        var val = self.records.values()[i];
                        self.records.orderedRemoveAt(i);
                        self.alloc.free(k);
                        val.deinit(self.alloc);
                    } else {
                        i += 1;
                    }
                }
            } else {
                var new_status = parsed.status.?;
                parsed.status = null;
                errdefer new_status.deinit(self.alloc);
                if (self.records.getPtr(scope)) |existing| {
                    existing.deinit(self.alloc);
                    existing.* = new_status;
                } else {
                    if (self.records.count() >= MAX_STATUS_RECORDS) {
                        const old_k = self.records.keys()[0];
                        var old_v = self.records.values()[0];
                        self.records.orderedRemoveAt(0);
                        self.alloc.free(old_k);
                        old_v.deinit(self.alloc);
                    }
                    const owned_key = try self.alloc.dupe(u8, scope);
                    errdefer self.alloc.free(owned_key);
                    try self.records.put(self.alloc, owned_key, new_status);
                }
            }
        } else if (parsed.clear or parsed.status == null) {
            if (self.status) |*st| {
                st.deinit(self.alloc);
                self.status = null;
            }
            self.clearRecords();
            if (prev_working) self.turn += 1;
        } else {
            const new_status = parsed.status.?;
            parsed.status = null;
            if (self.status) |*st| st.deinit(self.alloc);
            self.status = new_status;
            if (prev_working and !std.mem.eql(u8, new_status.state, "working")) {
                self.turn += 1;
            }
        }
    }

    /// Writes the 5 status fields (`status`, `status_ms`, `records`, `reported`, `turn`) into an open JSON object.
    pub fn writeSnapshotFields(self: *const StatusTracker, w: *json.Writer) !void {
        try w.field("status");
        if (self.status) |*st| try st.writeJson(w) else try w.nullVal();
        try w.field("status_ms");
        try w.optInt(self.status_ms);
        try w.field("records");
        try w.beginObject();
        for (self.records.keys(), self.records.values()) |k, *v| {
            try w.field(k);
            try v.writeJson(w);
        }
        try w.endObject();
        try w.field("reported");
        try w.boolean(self.reported);
        try w.field("turn");
        try w.uint(self.turn);
    }

    pub fn writeSnapshotObject(self: *const StatusTracker, w: *json.Writer) !void {
        try w.beginObject();
        try self.writeSnapshotFields(w);
        try w.endObject();
    }
};

test "parseOsc7Cwd decodes valid paths and rejects malformed" {
    const a = std.testing.allocator;
    const p1 = (try parseOsc7Cwd(a, "file://host/Users/me/my%20dir")).?;
    defer a.free(p1);
    try std.testing.expectEqualStrings("/Users/me/my dir", p1);

    // Invalid escape falls back to raw path
    const p2 = (try parseOsc7Cwd(a, "file://host/tmp/100%")).?;
    defer a.free(p2);
    try std.testing.expectEqualStrings("/tmp/100%", p2);

    try std.testing.expect((try parseOsc7Cwd(a, "http://host/tmp")) == null);
    try std.testing.expect((try parseOsc7Cwd(a, "file://host/a%00b")) == null);
}

test "OSC 7501 parser and StatusTracker turn & 32-record eviction" {
    const a = std.testing.allocator;
    var tr = StatusTracker.init(a);
    defer tr.deinit();

    // Base64 "hello" = "aGVsbG8" (unpadded)
    const p1 = (try parseOsc7501(a, "state=working:app=codex:progress=42:title=aGVsbG8")).?;
    try tr.apply(p1);
    try std.testing.expectEqualStrings("working", tr.status.?.state);
    try std.testing.expectEqualStrings("codex", tr.status.?.app.?);
    try std.testing.expectEqual(@as(?i64, 42), tr.status.?.progress);
    try std.testing.expectEqualStrings("hello", tr.status.?.title.?);
    try std.testing.expectEqual(@as(u64, 0), tr.turn);

    // Leaving working increments turn
    const p2 = (try parseOsc7501(a, "state=done")).?;
    try tr.apply(p2);
    try std.testing.expectEqual(@as(u64, 1), tr.turn);

    // Scoped records + prefix clear + eviction above 32
    var i: usize = 0;
    while (i < 35) : (i += 1) {
        var buf: [64]u8 = undefined;
        const s = try std.fmt.bufPrint(&buf, "state=blocked:kind=permission:id=sub/{d}", .{i});
        try tr.apply((try parseOsc7501(a, s)).?);
    }
    try std.testing.expectEqual(@as(usize, 32), tr.records.count());
    try std.testing.expect(tr.records.get("sub/0") == null);
    try std.testing.expect(tr.records.get("sub/34") != null);

    try tr.apply((try parseOsc7501(a, "state=clear:id=sub")).?);
    try std.testing.expectEqual(@as(usize, 0), tr.records.count());

    // Reject control chars in base64 ("a\nb" = "YQpi")
    const p3 = (try parseOsc7501(a, "state=working:msg=YQpi")).?;
    var p3_mut = p3;
    defer p3_mut.deinit(a);
    try std.testing.expect(p3_mut.status.?.msg == null);
}

test "OSC 7501 startup sub-record, all 5 turn transitions, and 12 malformed negative cases" {
    const a = std.testing.allocator;
    var tr = StatusTracker.init(a);
    defer tr.deinit();

    // All 12 malformed / negative inputs must return null and leave reported == false.
    const bad_inputs = [_][]const u8{
        "",
        "?",
        "clear",
        "state=bogus:app=codex",
        "state=working;app=codex",
        "STATE=working",
        "state=WORKING",
        "state=working:id=/leading",
        "state=working:id=trailing/",
        "state=working:id=a//b",
        "state=working:id=",
        "{\"state\":\"working\"}",
    };
    for (bad_inputs) |bad| {
        try std.testing.expect((try parseOsc7501(a, bad)) == null);
    }
    try std.testing.expect(!tr.reported);
    try std.testing.expect(tr.status == null);
    try std.testing.expectEqual(@as(u64, 0), tr.turn);

    // Startup dialog sub-record leaves root status == null, sets reported = true, turn = 0.
    try tr.apply((try parseOsc7501(a, "state=blocked:app=codex:kind=permission:id=startup/trust")).?);
    try std.testing.expect(tr.status == null);
    try std.testing.expect(tr.reported);
    try std.testing.expectEqual(@as(u64, 0), tr.turn);
    try std.testing.expect(tr.records.get("startup/trust") != null);

    try tr.apply((try parseOsc7501(a, "state=clear:id=startup/trust")).?);
    try std.testing.expect(tr.status == null);
    try std.testing.expectEqual(@as(usize, 0), tr.records.count());

    // All 5 turn-increment transitions: working -> blocked | done | idle | error | clear.
    const leaves = [_][]const u8{
        "state=blocked:app=codex:kind=question",
        "state=done:app=codex",
        "state=idle:app=codex",
        "state=error:app=codex",
        "state=clear",
    };
    for (leaves, 1..) |leave_payload, expected_turn| {
        try tr.apply((try parseOsc7501(a, "state=working:app=codex")).?);
        try tr.apply((try parseOsc7501(a, leave_payload)).?);
        try std.testing.expectEqual(@as(u64, expected_turn), tr.turn);
    }
    try std.testing.expect(tr.status == null);
}
