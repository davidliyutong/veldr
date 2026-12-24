//! Terminal output mutation window (`OutputWindow`) and credit-windowed stream
//! delivery (`CreditStream`), matching `backend/machine/termcore/output.ts` and
//! `packages/hub-contract/src/terminal.ts`.
const std = @import("std");
const proto = @import("../common/proto.zig");
const json = @import("../common/json.zig");
const sys = @import("../common/sys.zig");
const store = @import("store.zig");
const vt = @import("vt.zig");

pub const WINDOW: usize = 256 << 10;
pub const MAX_DATA_CHUNK: usize = 64 << 10;
pub const STREAM_EXIT_DRAIN_MS: i64 = 5000;
const MAX_ITEMS: usize = 4096;
const MAX_BYTES: u64 = 4 << 20;

/// hc frame kinds (outer LE framing, inner sync payloads BE).
pub const HcKind = struct {
    pub const data: u8 = 0;
    pub const credit: u8 = 1;
    pub const close: u8 = 2;
    pub const resize: u8 = 3;
    pub const focus: u8 = 4;
    pub const facts: u8 = 5;
    pub const automatic_input: u8 = 6;
    pub const snapshot: u8 = 7;
    pub const output: u8 = 8;
    pub const grid: u8 = 9;
    pub const synced: u8 = 10;
};

pub const ExitInfo = struct {
    reason: []const u8,
    exit_code: ?i32 = null,
    signal: ?i32 = null,

    pub fn writeJson(self: *const ExitInfo, w: *json.Writer) !void {
        try w.beginObject();
        try w.field("reason");
        try w.string(self.reason);
        try w.field("exit_code");
        try w.optInt(if (self.exit_code) |v| @as(i64, v) else null);
        try w.field("signal");
        try w.optInt(if (self.signal) |v| @as(i64, v) else null);
        try w.endObject();
    }
};

pub const SyncMode = union(enum) {
    none,
    fresh,
    cursor: struct { epoch: []u8, seq: u64 },

    pub fn deinit(self: *SyncMode, alloc: std.mem.Allocator) void {
        switch (self.*) {
            .cursor => |c| alloc.free(c.epoch),
            else => {},
        }
        self.* = .none;
    }

    pub fn isSync(self: SyncMode) bool {
        return self != .none;
    }
};

const ChangePayload = union(enum) {
    data: []u8,
    grid: struct { cols: u16, rows: u16 },
};

const Change = struct {
    seq: u64,
    payload: ChangePayload,

    fn deinit(self: *Change, alloc: std.mem.Allocator) void {
        switch (self.payload) {
            .data => |d| alloc.free(d),
            .grid => {},
        }
    }
};

pub const OutputWindow = struct {
    alloc: std.mem.Allocator,
    epoch: [36]u8,
    items: std.ArrayList(Change) = .empty,
    head: usize = 0,
    base: u64 = 0,
    tail: u64 = 0,

    pub fn init(alloc: std.mem.Allocator) OutputWindow {
        return .{
            .alloc = alloc,
            .epoch = generateUuidV4(),
        };
    }

    pub fn deinit(self: *OutputWindow) void {
        self.clearItems();
        self.items.deinit(self.alloc);
        self.* = undefined;
    }

    fn clearItems(self: *OutputWindow) void {
        for (self.items.items[self.head..]) |*ch| ch.deinit(self.alloc);
        self.items.clearRetainingCapacity();
        self.head = 0;
    }

    pub fn epochSlice(self: *const OutputWindow) []const u8 {
        return &self.epoch;
    }

    pub fn end(self: *const OutputWindow) u64 {
        return self.tail;
    }

    pub fn invalidate(self: *OutputWindow) void {
        self.clearItems();
        self.tail += 1;
        self.base = self.tail;
    }

    pub fn resize(self: *OutputWindow, tracker: *vt.VtTracker, cols: u16, rows: u16) !void {
        if (try tracker.resize(cols, rows)) {
            self.invalidate();
            return;
        }
        self.tail += 1;
        try self.push(.{ .seq = self.tail, .payload = .{ .grid = .{ .cols = cols, .rows = rows } } });
    }

    pub fn append(self: *OutputWindow, data: []const u8) !void {
        if (data.len == 0) return;
        const copy = try self.alloc.dupe(u8, data);
        errdefer self.alloc.free(copy);
        self.tail += @as(u64, data.len);
        try self.push(.{ .seq = self.tail, .payload = .{ .data = copy } });
    }

    fn push(self: *OutputWindow, change: Change) !void {
        try self.items.append(self.alloc, change);
        while (self.count() > MAX_ITEMS or (self.tail - self.base) > MAX_BYTES) {
            var oldest = self.items.items[self.head];
            self.base = oldest.seq;
            oldest.deinit(self.alloc);
            self.head += 1;
        }
        if (self.head > 0 and self.head >= self.items.items.len / 2 and self.head >= 64) {
            const rem = self.items.items.len - self.head;
            std.mem.copyForwards(Change, self.items.items[0..rem], self.items.items[self.head..]);
            self.items.items.len = rem;
            self.head = 0;
        }
    }

    fn count(self: *const OutputWindow) usize {
        return self.items.items.len - self.head;
    }

    pub fn contains(self: *const OutputWindow, seq: u64) bool {
        return seq >= self.base and seq <= self.tail;
    }

    pub fn after(self: *const OutputWindow, seq: u64) *const Change {
        const slice = self.items.items[self.head..];
        var lo: usize = 0;
        var hi: usize = slice.len;
        while (lo < hi) {
            const mid = (lo + hi) >> 1;
            if (slice[mid].seq <= seq) lo = mid + 1 else hi = mid;
        }
        return &slice[lo];
    }
};

fn generateUuidV4() [36]u8 {
    var b: [16]u8 = undefined;
    store.fillRandomBytes(&b);
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    var out: [36]u8 = undefined;
    _ = std.fmt.bufPrint(
        &out,
        "{x:0>2}{x:0>2}{x:0>2}{x:0>2}-{x:0>2}{x:0>2}-{x:0>2}{x:0>2}-{x:0>2}{x:0>2}-{x:0>2}{x:0>2}{x:0>2}{x:0>2}{x:0>2}{x:0>2}",
        .{ b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7], b[8], b[9], b[10], b[11], b[12], b[13], b[14], b[15] },
    ) catch unreachable;
    return out;
}

const Delivery = union(enum) {
    refresh,
    sending: struct { seq: u64, offset: usize, bytes: []u8, ready: usize },
    replaying: struct { seq: u64, until: u64 },
    live: struct { seq: u64 },

    fn deinit(self: *Delivery, alloc: std.mem.Allocator) void {
        switch (self.*) {
            .sending => |s| alloc.free(s.bytes),
            else => {},
        }
        self.* = .refresh;
    }
};

pub const FrameSink = struct {
    ctx: *anyopaque,
    writeFn: *const fn (ctx: *anyopaque, channel: u32, kind: u8, payload: []const u8) void,
};

pub const CreditStream = struct {
    alloc: std.mem.Allocator,
    channel: u32,
    terminal_addr: []u8,
    observe: bool,
    resize_notifications: bool,
    history: usize,
    sync: bool,
    focused: bool = false,

    state: Delivery = .refresh,
    credit: isize = WINDOW,
    pending_exit: ?ExitInfo = null,
    exit_deadline_ms: ?i64 = null,
    closed: bool = false,
    sink: FrameSink,

    pub fn create(
        alloc: std.mem.Allocator,
        channel: u32,
        terminal_addr: []const u8,
        observe: bool,
        resize_notifications: bool,
        history: usize,
        sync_mode: SyncMode,
        resumed: bool,
        output: *const OutputWindow,
        sink: FrameSink,
    ) !*CreditStream {
        const self = try alloc.create(CreditStream);
        errdefer alloc.destroy(self);
        const addr_dup = try alloc.dupe(u8, terminal_addr);
        errdefer alloc.free(addr_dup);

        const init_state: Delivery = switch (sync_mode) {
            .cursor => |cur| if (std.mem.eql(u8, cur.epoch, output.epochSlice()) and output.contains(cur.seq))
                .{ .replaying = .{ .seq = cur.seq, .until = output.end() } }
            else
                .refresh,
            .fresh => .refresh,
            .none => if (resumed) .{ .live = .{ .seq = output.end() } } else .refresh,
        };

        self.* = .{
            .alloc = alloc,
            .channel = channel,
            .terminal_addr = addr_dup,
            .observe = observe,
            .resize_notifications = resize_notifications,
            .history = history,
            .sync = sync_mode.isSync(),
            .state = init_state,
            .sink = sink,
        };
        return self;
    }

    pub fn destroy(self: *CreditStream) void {
        const alloc = self.alloc;
        self.state.deinit(alloc);
        alloc.free(self.terminal_addr);
        alloc.destroy(self);
    }

    pub fn addCredit(self: *CreditStream, n: u32, output: *const OutputWindow, tracker: *vt.VtTracker) bool {
        if (self.closed or n == 0) return false;
        self.credit = @min(self.credit + @as(isize, @intCast(n)), @as(isize, WINDOW));
        return self.flush(output, tracker);
    }

    fn send(self: *CreditStream, kind: u8, payload: []const u8) void {
        if (kind != HcKind.resize) self.credit -= @intCast(payload.len);
        self.sink.writeFn(self.sink.ctx, self.channel, kind, payload);
    }

    fn sendResize(self: *CreditStream, cols: u16, rows: u16) void {
        if (!self.resize_notifications) return;
        var payload: [4]u8 = undefined;
        std.mem.writeInt(u16, payload[0..2], cols, .little);
        std.mem.writeInt(u16, payload[2..4], rows, .little);
        self.send(HcKind.resize, &payload);
    }

    /// Schedules graceful drain with `exit`. Returns true if stream closed immediately.
    pub fn finishWithExit(self: *CreditStream, exit: ExitInfo, output: *const OutputWindow, tracker: *vt.VtTracker) bool {
        if (self.closed) return true;
        self.pending_exit = exit;
        if (self.flush(output, tracker)) return true;
        if (self.exit_deadline_ms == null) {
            self.exit_deadline_ms = sys.nowMs() + STREAM_EXIT_DRAIN_MS;
        }
        return false;
    }

    /// Checks exit drain deadline; returns true if stream closed.
    pub fn checkTimer(self: *CreditStream, now: i64) bool {
        if (self.closed) return true;
        if (self.exit_deadline_ms) |dl| {
            if (now >= dl) {
                self.disconnect(self.pending_exit);
                return true;
            }
        }
        return false;
    }

    /// Flushes frames up to available credit. Returns true if stream became closed.
    pub fn flush(self: *CreditStream, output: *const OutputWindow, tracker: *vt.VtTracker) bool {
        var tmp_buf: [MAX_DATA_CHUNK]u8 = undefined;
        while (!self.closed) {
            switch (self.state) {
                .live => |st| {
                    if (st.seq == output.end()) {
                        if (self.pending_exit) |ex| {
                            self.disconnect(ex);
                            return true;
                        }
                        return false;
                    }
                },
                else => {},
            }

            // Parked-viewer zero-alloc guard: never serialize checkpoints when credit is exhausted.
            const room_isize = @min(self.credit, @as(isize, MAX_DATA_CHUNK));
            const min_room: isize = if (self.sync) proto.SNAPSHOT_HEADER else 0;
            if (room_isize <= min_room) return false;
            const room: usize = @intCast(room_isize);

            switch (self.state) {
                .refresh => {
                    if (!self.sync) self.sendResize(tracker.cols, tracker.rows);
                    if (self.sync) {
                        const hist_opt: ?usize = if (self.history >= vt.MAX_LINES) null else self.history;
                        const snap = tracker.snapshot(self.alloc, hist_opt) catch {
                            self.disconnect(.{ .reason = "resync", .exit_code = null, .signal = null });
                            return true;
                        };
                        self.state = .{ .sending = .{
                            .seq = output.end(),
                            .offset = 0,
                            .bytes = snap.bytes,
                            .ready = snap.ready,
                        } };
                    } else {
                        const bytes = tracker.paint(self.alloc, self.history) catch {
                            self.disconnect(.{ .reason = "resync", .exit_code = null, .signal = null });
                            return true;
                        };
                        self.state = .{ .sending = .{
                            .seq = output.end(),
                            .offset = 0,
                            .bytes = bytes,
                            .ready = 0,
                        } };
                    }
                    continue;
                },
                .sending => |*s| {
                    const hdr_len: usize = if (self.sync) proto.SNAPSHOT_HEADER else 0;
                    const n = @min(room - hdr_len, s.bytes.len - s.offset);
                    if (self.sync) {
                        proto.putU64Be(tmp_buf[0..8], s.seq);
                        proto.putU32Be(tmp_buf[8..12], @intCast(s.bytes.len));
                        proto.putU32Be(tmp_buf[12..16], @intCast(s.offset));
                        proto.putU32Be(tmp_buf[16..20], @intCast(s.ready));
                        @memcpy(tmp_buf[20 .. 20 + n], s.bytes[s.offset .. s.offset + n]);
                        self.send(HcKind.snapshot, tmp_buf[0 .. 20 + n]);
                    } else {
                        self.send(HcKind.data, s.bytes[s.offset .. s.offset + n]);
                    }
                    s.offset += n;
                    if (s.offset == s.bytes.len) {
                        const seq = s.seq;
                        self.alloc.free(s.bytes);
                        self.state = .{ .live = .{ .seq = seq } };
                    }
                    continue;
                },
                .replaying => |*r| {
                    if (!output.contains(r.seq)) {
                        self.state = .refresh;
                        continue;
                    }
                    if (r.seq == r.until) {
                        proto.putU64Be(tmp_buf[0..8], r.seq);
                        self.send(HcKind.synced, tmp_buf[0..8]);
                        self.state = .{ .live = .{ .seq = r.seq } };
                        continue;
                    }
                    self.emitNextChange(&r.seq, room, output, &tmp_buf);
                },
                .live => |*l| {
                    if (!output.contains(l.seq)) {
                        self.state = .refresh;
                        continue;
                    }
                    self.emitNextChange(&l.seq, room, output, &tmp_buf);
                },
            }
        }
        return self.closed;
    }

    fn emitNextChange(self: *CreditStream, seq: *u64, room: usize, output: *const OutputWindow, tmp_buf: *[MAX_DATA_CHUNK]u8) void {
        const ch = output.after(seq.*);
        switch (ch.payload) {
            .data => |data| {
                const start = data.len - @as(usize, @intCast(ch.seq - seq.*));
                const avail = room - (if (self.sync) proto.CURSOR_BYTES else 0);
                const take = @min(data.len - start, avail);
                const slice = data[start .. start + take];
                seq.* += @as(u64, take);
                if (self.sync) {
                    proto.putU64Be(tmp_buf[0..8], seq.*);
                    @memcpy(tmp_buf[8 .. 8 + take], slice);
                    self.send(HcKind.output, tmp_buf[0 .. 8 + take]);
                } else {
                    self.send(HcKind.data, slice);
                }
            },
            .grid => |g| {
                seq.* = ch.seq;
                if (self.sync) {
                    proto.putU64Be(tmp_buf[0..8], ch.seq);
                    proto.putU16Be(tmp_buf[8..10], g.cols);
                    proto.putU16Be(tmp_buf[10..12], g.rows);
                    self.send(HcKind.grid, tmp_buf[0..12]);
                } else {
                    self.sendResize(g.cols, g.rows);
                }
            },
        }
    }

    pub fn disconnect(self: *CreditStream, exit: ?ExitInfo) void {
        if (self.closed) return;
        if (exit) |ex| {
            var w = json.Writer.init(self.alloc);
            defer w.deinit();
            ex.writeJson(&w) catch {};
            self.sink.writeFn(self.sink.ctx, self.channel, HcKind.close, w.items());
        } else {
            self.sink.writeFn(self.sink.ctx, self.channel, HcKind.close, &.{});
        }
        self.markClosed();
    }

    pub fn markClosed(self: *CreditStream) void {
        if (self.closed) return;
        self.closed = true;
        self.state.deinit(self.alloc);
        self.exit_deadline_ms = null;
    }
};

test "OutputWindow epoch, append, resize, and parked-viewer CreditStream zero-alloc guard" {
    const a = std.testing.allocator;
    var out = OutputWindow.init(a);
    defer out.deinit();
    try std.testing.expectEqual(@as(usize, 36), out.epochSlice().len);
    try std.testing.expectEqual(@as(u8, '-'), out.epochSlice()[8]);

    var tr = try vt.VtTracker.init(a, 80, 24, "", "/tmp");
    defer tr.deinit();
    _ = try tr.feed("hello\r\n");
    try out.append("hello\r\n");

    const Sink = struct {
        count: usize = 0,
        last_kind: u8 = 255,
        fn write(ctx: *anyopaque, _: u32, kind: u8, _: []const u8) void {
            const self: *@This() = @ptrCast(@alignCast(ctx));
            self.count += 1;
            self.last_kind = kind;
        }
    };
    var sink: Sink = .{};
    const st = try CreditStream.create(
        a,
        1,
        "t1",
        false,
        false,
        0,
        .fresh,
        false,
        &out,
        .{ .ctx = &sink, .writeFn = &Sink.write },
    );
    defer st.destroy();

    // Parked viewer (credit = 0) MUST NOT allocate/send a checkpoint
    st.credit = 0;
    _ = st.flush(&out, &tr);
    try std.testing.expectEqual(@as(usize, 0), sink.count);
    try std.testing.expect(st.state == .refresh);

    // Granting credit delivers Snapshot frame(s)
    _ = st.addCredit(WINDOW, &out, &tr);
    try std.testing.expect(sink.count > 0);
    try std.testing.expectEqual(HcKind.snapshot, sink.last_kind);
}
