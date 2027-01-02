//! `hc` Generation 1 wire framing, NDJSON hello handshake, JSON-RPC parsing,
//! and parameter validation for `termcore`.
const std = @import("std");
const c = std.c;
const proto = @import("../common/proto.zig");
const queue = @import("../common/queue.zig");
const json = @import("../common/json.zig");
const sys = @import("../common/sys.zig");
const output = @import("output.zig");
const events = @import("events.zig");

pub const GENERATION: u32 = 1;
pub const HEADER_LEN: usize = 9;
pub const MAX_PAYLOAD: usize = 16 << 20;
pub const MAX_HELLO: usize = 1 << 20;
pub const HANDSHAKE_TIMEOUT_MS: i64 = 10_000;
pub const CLIENT_OUT_MAX: usize = 20 << 20;
pub const CLIENT_OUT_HIGH_WATER: usize = 2 * 1024 * 1024;
pub const CLIENT_OUT_LOW_WATER: usize = 512 * 1024;

pub const SUPPORTED_METHODS = [_][]const u8{
    "hello",
    "terminal.run",
    "terminal.list",
    "terminal.get",
    "terminal.read",
    "terminal.kill",
    "terminal.rm",
    "terminal.keep",
    "terminal.label",
    "terminal.interrupt",
    "terminal.attach",
    "events.subscribe",
    "doc.get",
    "doc.set",
    "templates.list",
    "machine.exec",
};

pub const SUPPORTED_FEATURES = [_][]const u8{
    "paint_end",
    "internal",
    "vt_snapshot",
};

pub const ClientPhase = enum { handshake, framed, closing };

pub const HcClient = struct {
    alloc: std.mem.Allocator,
    id: u64,
    fd: c_int,
    phase: ClientPhase = .handshake,
    handshake_deadline_ms: i64,
    in: queue.ByteQueue = .{},
    out: queue.ByteQueue = .{},
    next_channel: u32 = 1,
    streams: std.AutoArrayHashMapUnmanaged(u32, *output.CreditStream) = .empty,
    subs: std.AutoArrayHashMapUnmanaged(u32, *events.EventSubscription) = .empty,
    closed: bool = false,
    write_dirty: bool = false,
    stream_throttled: bool = false,
    streams_resume_pending: bool = false,
    stream_rr_idx: usize = 0,
    /// A node keeps the daemon alive with this connection (`core.own`).
    owner: bool = false,

    pub fn create(alloc: std.mem.Allocator, id: u64, fd: c_int) !*HcClient {
        const self = try alloc.create(HcClient);
        self.* = .{
            .alloc = alloc,
            .id = id,
            .fd = fd,
            .handshake_deadline_ms = sys.nowMs() + HANDSHAKE_TIMEOUT_MS,
        };
        return self;
    }

    pub fn destroy(self: *HcClient) void {
        const alloc = self.alloc;
        if (self.fd >= 0) {
            _ = c.close(self.fd);
            self.fd = -1;
        }
        self.in.deinit(alloc);
        self.out.deinit(alloc);
        self.streams.deinit(alloc);
        self.subs.deinit(alloc);
        alloc.destroy(self);
    }

    pub fn frameSink(self: *HcClient) output.FrameSink {
        return .{ .ctx = self, .writeFn = &sinkWriteFrame, .canWrite = &sinkCanWrite };
    }

    fn sinkWriteFrame(ctx: *anyopaque, channel: u32, kind: u8, payload: []const u8) void {
        const self: *HcClient = @ptrCast(@alignCast(ctx));
        self.queueFrame(channel, kind, payload);
    }

    fn sinkCanWrite(ctx: *anyopaque) bool {
        const self: *HcClient = @ptrCast(@alignCast(ctx));
        return self.canWriteStream();
    }

    /// Slow-client isolation gate for terminal stream data/snapshots.
    /// Leaves 18 MiB headroom below CLIENT_OUT_MAX for channel-0 RPCs, Close, and EventBus.
    pub fn canWriteStream(self: *HcClient) bool {
        if (self.closed or self.fd < 0) return false;
        if (self.stream_throttled) return false;
        if (self.out.pending() >= CLIENT_OUT_HIGH_WATER) {
            self.flushWrite();
            if (self.closed or self.fd < 0) return false;
            if (self.out.pending() >= CLIENT_OUT_HIGH_WATER) {
                self.stream_throttled = true;
                return false;
            }
        }
        return true;
    }

    pub fn queueRaw(self: *HcClient, data: []const u8) void {
        if (self.closed or self.fd < 0 or data.len == 0) return;
        if (!self.out.append(self.alloc, data, CLIENT_OUT_MAX)) {
            self.flushWrite();
            if (!self.closed and !self.out.append(self.alloc, data, CLIENT_OUT_MAX)) {
                self.closed = true;
            }
            return;
        }
        self.flushWrite();
    }

    pub fn queueFrame(self: *HcClient, channel: u32, kind: u8, payload: []const u8) void {
        if (self.closed or self.fd < 0) return;
        if (payload.len > MAX_PAYLOAD) {
            self.closed = true;
            return;
        }
        var hdr: [HEADER_LEN]u8 = undefined;
        std.mem.writeInt(u32, hdr[0..4], channel, .little);
        hdr[4] = kind;
        std.mem.writeInt(u32, hdr[5..9], @intCast(payload.len), .little);
        const total = HEADER_LEN + payload.len;
        if (self.out.pending() + total > CLIENT_OUT_MAX) {
            self.flushWrite();
            if (self.closed) return;
        }
        if (!self.out.reserve(self.alloc, total, CLIENT_OUT_MAX)) {
            self.closed = true;
            return;
        }
        self.out.appendReserved(&hdr);
        self.out.appendReserved(payload);
        self.write_dirty = true;
    }

    pub fn replyRaw(self: *HcClient, id_json: []const u8, result_json: []const u8) void {
        var w = json.Writer.init(self.alloc);
        defer w.deinit();
        w.beginObject() catch return;
        w.field("jsonrpc") catch return;
        w.string("2.0") catch return;
        w.field("id") catch return;
        w.raw(id_json) catch return;
        w.field("result") catch return;
        w.raw(result_json) catch return;
        w.endObject() catch return;
        self.queueFrame(0, output.HcKind.data, w.items());
        self.flushWrite();
    }

    pub fn fail(self: *HcClient, id_json: []const u8, kind: []const u8, message: []const u8, code: i64) void {
        var w = json.Writer.init(self.alloc);
        defer w.deinit();
        w.beginObject() catch return;
        w.field("jsonrpc") catch return;
        w.string("2.0") catch return;
        w.field("id") catch return;
        w.raw(id_json) catch return;
        w.field("error") catch return;
        w.beginObject() catch return;
        w.field("code") catch return;
        w.int(code) catch return;
        w.field("message") catch return;
        w.string(message) catch return;
        w.field("data") catch return;
        w.beginObject() catch return;
        w.field("kind") catch return;
        w.string(kind) catch return;
        w.endObject() catch return;
        w.endObject() catch return;
        w.endObject() catch return;
        self.queueFrame(0, output.HcKind.data, w.items());
        self.flushWrite();
    }

    pub fn flushWrite(self: *HcClient) void {
        self.write_dirty = false;
        while (!self.closed and self.fd >= 0 and self.out.pending() > 0) {
            const slice = self.out.readable();
            const n = c.write(self.fd, slice.ptr, slice.len);
            if (n > 0) {
                self.out.consume(self.alloc, @intCast(n));
                continue;
            }
            if (n < 0) {
                const e = sys.getErrno();
                if (e == sys.errInt(.INTR)) continue;
                if (e == sys.errInt(.AGAIN)) break;
            }
            self.closed = true;
            return;
        }
        if (self.stream_throttled and !self.closed and self.out.pending() <= CLIENT_OUT_LOW_WATER) {
            self.stream_throttled = false;
            self.streams_resume_pending = true;
        }
        if (self.phase == .closing and self.out.pending() == 0) {
            self.closed = true;
        }
    }
};

pub fn writeHelloResult(w: *json.Writer, version: []const u8, framed: bool, core_id: []const u8, session: []const u8) !void {
    try w.beginObject();
    try w.field("generation");
    try w.uint(GENERATION);
    try w.field("version");
    try w.string(version);
    try w.field("framed");
    try w.boolean(framed);
    try w.field("core");
    try w.beginObject();
    try w.field("id");
    try w.string(core_id);
    try w.field("name");
    try w.string(session);
    try w.endObject();
    try w.field("methods");
    try w.beginArray();
    for (SUPPORTED_METHODS) |m| try w.string(m);
    try w.endArray();
    try w.field("features");
    try w.beginArray();
    for (SUPPORTED_FEATURES) |f| try w.string(f);
    try w.endArray();
    // Tells a standalone daemon from a core served inside a node when the
    // daemon's metadata file is gone.
    try w.field("termcore");
    try w.beginObject();
    try w.field("pid");
    try w.int(c.getpid());
    try w.endObject();
    try w.endObject();
}

pub fn formatJsonId(alloc: std.mem.Allocator, val: std.json.Value) !?[]u8 {
    return switch (val) {
        .integer => |n| try std.fmt.allocPrint(alloc, "{d}", .{n}),
        .float => |f| if (json.floatToI64(f)) |n| try std.fmt.allocPrint(alloc, "{d}", .{n}) else null,
        .number_string => |s| try alloc.dupe(u8, s),
        .string => |s| blk: {
            var w = json.Writer.init(alloc);
            defer w.deinit();
            try w.string(s);
            break :blk try w.toOwnedSlice();
        },
        else => null,
    };
}

/// Parses a `Display` facts object (`{ fg, bg, cursor, cell }`) into the 14-byte `PTY_MSG_DISPLAY` payload.
pub fn encodeDisplayFacts(obj: std.json.ObjectMap) ?[14]u8 {
    var bytes: [14]u8 = @splat(0);
    var flags: u8 = 0;

    if (obj.get("cell")) |cell_v| {
        if (cell_v == .array and cell_v.array.items.len == 2) {
            const c0 = jsonValToU16Pos(cell_v.array.items[0]);
            const c1 = jsonValToU16Pos(cell_v.array.items[1]);
            if (c0 != null and c1 != null) {
                proto.putU16Be(bytes[0..2], c0.?);
                proto.putU16Be(bytes[2..4], c1.?);
                flags |= 8;
            }
        }
    }
    const keys = [_][]const u8{ "fg", "bg", "cursor" };
    for (keys, 0..) |k, idx| {
        if (json.getString(obj, k)) |rgb| {
            if (parseHexRgb(rgb)) |vals| {
                const base = 4 + 3 * idx;
                bytes[base] = vals[0];
                bytes[base + 1] = vals[1];
                bytes[base + 2] = vals[2];
                flags |= @as(u8, 1) << @intCast(idx);
            }
        }
    }
    bytes[13] = flags;
    return bytes;
}

fn jsonValToU16Pos(v: std.json.Value) ?u16 {
    const n: i64 = switch (v) {
        .integer => |i| i,
        .float => |f| blk: {
            if (!std.math.isFinite(f) or @trunc(f) != f or f < 1.0 or f > 65535.0) return null;
            break :blk @intFromFloat(f);
        },
        else => return null,
    };
    if (n <= 0 or n > 65535) return null;
    return @intCast(n);
}

fn parseHexRgb(s: []const u8) ?[3]u8 {
    if (s.len != 7 or s[0] != '#') return null;
    const r = std.fmt.parseInt(u8, s[1..3], 16) catch return null;
    const g = std.fmt.parseInt(u8, s[3..5], 16) catch return null;
    const b = std.fmt.parseInt(u8, s[5..7], 16) catch return null;
    return .{ r, g, b };
}

/// Validates and parses `attach.sync` (`true` or `{ epoch: string, seq: decimal-u64 }`).
pub fn parseSyncParam(alloc: std.mem.Allocator, val: std.json.Value) !?output.SyncMode {
    switch (val) {
        .bool => |b| return if (b) .fresh else null,
        .object => |obj| {
            const epoch = json.getString(obj, "epoch") orelse return null;
            if (epoch.len == 0 or epoch.len > 64) return null;
            const seq_str = json.getString(obj, "seq") orelse return null;
            if (!isCanonicalUintStr(seq_str)) return null;
            const seq = std.fmt.parseInt(u64, seq_str, 10) catch return null;
            return .{ .cursor = .{ .epoch = try alloc.dupe(u8, epoch), .seq = seq } };
        },
        else => return null,
    }
}

fn isCanonicalUintStr(s: []const u8) bool {
    if (s.len == 0 or s.len > 20) return false;
    if (s.len == 1) return s[0] >= '0' and s[0] <= '9';
    if (s[0] < '1' or s[0] > '9') return false;
    for (s[1..]) |ch| {
        if (ch < '0' or ch > '9') return false;
    }
    return true;
}

pub fn isStringMap(v: std.json.Value) bool {
    const obj = switch (v) {
        .object => |o| o,
        else => return false,
    };
    var it = obj.iterator();
    while (it.next()) |e| {
        if (e.value_ptr.* != .string) return false;
    }
    return true;
}

test "encodeDisplayFacts and parseSyncParam" {
    const a = std.testing.allocator;
    var p = try std.json.parseFromSlice(std.json.Value, a, "{\"fg\":\"#112233\",\"bg\":\"#ffffff\",\"cell\":[9,18]}", .{});
    defer p.deinit();
    const b = encodeDisplayFacts(p.value.object).?;
    try std.testing.expectEqual(@as(u16, 9), proto.getU16Be(b[0..2]));
    try std.testing.expectEqual(@as(u16, 18), proto.getU16Be(b[2..4]));
    try std.testing.expectEqual(@as(u8, 0x11), b[4]);
    try std.testing.expectEqual(@as(u8, 0xff), b[7]);
    try std.testing.expectEqual(@as(u8, 1 | 2 | 8), b[13]);

    var p2 = try std.json.parseFromSlice(std.json.Value, a, "{\"epoch\":\"abc\",\"seq\":\"42\"}", .{});
    defer p2.deinit();
    var sm = (try parseSyncParam(a, p2.value)).?;
    defer sm.deinit(a);
    try std.testing.expectEqual(@as(u64, 42), sm.cursor.seq);
    try std.testing.expectEqualStrings("abc", sm.cursor.epoch);

    // Out-of-range floats never trap.
    try std.testing.expectEqual(@as(?[]u8, null), try formatJsonId(a, .{ .float = 1e30 }));
    try std.testing.expectEqual(@as(?u16, null), jsonValToU16Pos(.{ .float = 1e30 }));
    try std.testing.expectEqual(@as(?u16, 18), jsonValToU16Pos(.{ .float = 18.0 }));
}

test "HcClient defers flushWrite via write_dirty, enforces HIGH_WATER/LOW_WATER isolation, and preserves RPC headroom" {
    const a = std.testing.allocator;
    var fds: [2]c.fd_t = .{ -1, -1 };
    try std.testing.expectEqual(@as(c_int, 0), c.pipe(&fds));
    defer if (fds[0] >= 0) {
        _ = c.close(fds[0]);
    };
    try std.testing.expect(sys.setNonblock(fds[0]));
    try std.testing.expect(sys.setNonblock(fds[1]));

    const cli = try HcClient.create(a, 1, fds[1]);
    defer cli.destroy(); // closes fds[1]

    // 1. queueFrame defers flushWrite and sets write_dirty = true.
    cli.queueFrame(1, output.HcKind.output, "hello");
    try std.testing.expect(cli.write_dirty);
    try std.testing.expectEqual(HEADER_LEN + 5, cli.out.pending());
    cli.flushWrite();
    try std.testing.expect(!cli.write_dirty);
    try std.testing.expectEqual(@as(usize, 0), cli.out.pending());

    // Drain initial bytes from read end.
    var drain_buf: [65536]u8 = undefined;
    while (c.read(fds[0], &drain_buf, drain_buf.len) > 0) {}

    // 2. Backpressure: stop reading fds[0] and queue until >= CLIENT_OUT_HIGH_WATER.
    const chunk = try a.alloc(u8, 64 * 1024);
    defer a.free(chunk);
    @memset(chunk, 'A');
    while (cli.canWriteStream()) {
        cli.queueFrame(1, output.HcKind.output, chunk);
    }
    try std.testing.expect(!cli.closed);
    try std.testing.expect(cli.stream_throttled);
    try std.testing.expect(cli.out.pending() >= CLIENT_OUT_HIGH_WATER);

    // Channel-0 RPC and HcKind.close still succeed into the 18 MiB headroom!
    const before_rpc = cli.out.pending();
    cli.replyRaw("42", "{\"ok\":true}");
    cli.queueFrame(1, output.HcKind.close, "{}");
    try std.testing.expect(!cli.closed);
    try std.testing.expect(cli.out.pending() > before_rpc);

    // 3. Draining peer below CLIENT_OUT_LOW_WATER unthrottles and marks streams_resume_pending.
    while (cli.stream_throttled) {
        while (c.read(fds[0], &drain_buf, drain_buf.len) > 0) {}
        cli.flushWrite();
    }
    try std.testing.expect(!cli.closed);
    try std.testing.expect(!cli.stream_throttled);
    try std.testing.expect(cli.streams_resume_pending);
    try std.testing.expect(cli.out.pending() <= CLIENT_OUT_LOW_WATER);
}
