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
pub const RESYNC_MIN_CREDIT: usize = 64 * 1024;
pub const STREAM_EXIT_DRAIN_MS: i64 = 5000;
pub const SNAP_CACHE_SLOTS: usize = 4;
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

/// Single-threaded reference-counted viewer snapshot shared across concurrent
/// `CreditStream`s attaching/resyncing at the same `(seq, history_cap)`.
pub const SharedSnapshot = struct {
    alloc: std.mem.Allocator,
    seq: u64,
    history_cap: ?usize,
    bytes: []u8,
    ready: usize,
    refcount: u32 = 1,

    pub fn retain(self: *SharedSnapshot) *SharedSnapshot {
        self.refcount += 1;
        return self;
    }

    pub fn release(self: *SharedSnapshot) void {
        std.debug.assert(self.refcount > 0);
        self.refcount -= 1;
        if (self.refcount == 0) {
            const alloc = self.alloc;
            alloc.free(self.bytes);
            alloc.destroy(self);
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
    snap_cache: [SNAP_CACHE_SLOTS]?*SharedSnapshot = @splat(null),
    snap_cache_next: usize = 0,

    pub fn init(alloc: std.mem.Allocator) OutputWindow {
        return .{
            .alloc = alloc,
            .epoch = generateUuidV4(),
        };
    }

    pub fn deinit(self: *OutputWindow) void {
        self.clearSnapCache();
        self.clearItems();
        self.items.deinit(self.alloc);
        self.* = undefined;
    }

    pub fn clearSnapCache(self: *OutputWindow) void {
        for (&self.snap_cache) |*slot| {
            if (slot.*) |s| {
                s.release();
                slot.* = null;
            }
        }
        self.snap_cache_next = 0;
    }

    pub fn getOrCreateSnapshot(
        self: *OutputWindow,
        alloc: std.mem.Allocator,
        tracker: *vt.VtTracker,
        history_cap: ?usize,
    ) !*SharedSnapshot {
        const norm_cap: ?usize = if (history_cap) |h| (if (h >= vt.MAX_LINES) null else h) else null;
        const seq = self.end();
        for (self.snap_cache) |slot| {
            if (slot) |s| {
                if (s.seq == seq and s.history_cap == norm_cap) {
                    return s.retain();
                }
            }
        }

        var snap = try tracker.snapshot(alloc, norm_cap);
        errdefer snap.deinit(alloc);
        const shared = try alloc.create(SharedSnapshot);
        shared.* = .{
            .alloc = alloc,
            .seq = seq,
            .history_cap = norm_cap,
            .bytes = snap.bytes,
            .ready = snap.ready,
            .refcount = 1,
        };

        var target_idx: usize = self.snap_cache_next;
        var found_empty = false;
        for (self.snap_cache, 0..) |slot, idx| {
            if (slot == null) {
                target_idx = idx;
                found_empty = true;
                break;
            }
        }
        if (!found_empty) {
            if (self.snap_cache[target_idx]) |old| old.release();
            self.snap_cache_next = (target_idx + 1) % SNAP_CACHE_SLOTS;
        }
        self.snap_cache[target_idx] = shared.retain();
        return shared;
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
        self.clearSnapCache();
        self.clearItems();
        self.tail += 1;
        self.base = self.tail;
    }

    pub fn resize(self: *OutputWindow, tracker: *vt.VtTracker, cols: u16, rows: u16) !void {
        if (try tracker.resize(cols, rows)) {
            self.invalidate();
            return;
        }
        self.clearSnapCache();
        const next_tail = self.tail + 1;
        try self.push(.{ .seq = next_tail, .payload = .{ .grid = .{ .cols = cols, .rows = rows } } }, next_tail);
    }

    pub fn append(self: *OutputWindow, data: []const u8) !void {
        if (data.len == 0) return;
        self.clearSnapCache();
        const copy = try self.alloc.dupe(u8, data);
        errdefer self.alloc.free(copy);
        const next_tail = self.tail + @as(u64, data.len);
        try self.push(.{ .seq = next_tail, .payload = .{ .data = copy } }, next_tail);
    }

    fn push(self: *OutputWindow, change: Change, next_tail: u64) !void {
        try self.items.append(self.alloc, change);
        self.tail = next_tail;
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
    sending_snap: struct { offset: usize, snap: *SharedSnapshot },
    sending_paint: struct { seq: u64, offset: usize, bytes: []u8 },
    replaying: struct { seq: u64, until: u64 },
    live: struct { seq: u64 },

    fn deinit(self: *Delivery, alloc: std.mem.Allocator) void {
        switch (self.*) {
            .sending_snap => |s| s.snap.release(),
            .sending_paint => |s| alloc.free(s.bytes),
            else => {},
        }
        self.* = .refresh;
    }
};

fn defaultCanWrite(_: *anyopaque) bool {
    return true;
}

pub const FrameSink = struct {
    ctx: *anyopaque,
    writeFn: *const fn (ctx: *anyopaque, channel: u32, kind: u8, payload: []const u8) void,
    canWrite: *const fn (ctx: *anyopaque) bool = &defaultCanWrite,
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
    has_synced_once: bool = false,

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
            .has_synced_once = (init_state == .live),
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

    pub fn addCredit(self: *CreditStream, n: u32, output: *OutputWindow, tracker: *vt.VtTracker) bool {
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
    pub fn finishWithExit(self: *CreditStream, exit: ExitInfo, output: *OutputWindow, tracker: *vt.VtTracker) bool {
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
    pub fn flush(self: *CreditStream, output: *OutputWindow, tracker: *vt.VtTracker) bool {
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

            // Slow-client isolation: pause data/snapshot production before allocating
            // snapshots or emitting frames (`HcKind.close` above bypasses this).
            if (!self.sink.canWrite(self.sink.ctx)) return false;

            // Parked-viewer zero-alloc guard: never serialize checkpoints when credit is exhausted.
            const room_isize = @min(self.credit, @as(isize, MAX_DATA_CHUNK));
            const min_room: isize = if (self.sync) proto.SNAPSHOT_HEADER else 0;
            if (room_isize <= min_room) return false;
            const room: usize = @intCast(room_isize);

            switch (self.state) {
                .refresh => {
                    // Trickle-credit resync guard: once a viewer has completed its initial
                    // sync, require at least RESYNC_MIN_CREDIT before minting a replacement
                    // snapshot/paint (bypassed on final exit so shutdown never stalls).
                    if (self.has_synced_once and self.pending_exit == null and self.credit < @as(isize, RESYNC_MIN_CREDIT)) {
                        return false;
                    }
                    if (!self.sync) self.sendResize(tracker.cols, tracker.rows);
                    if (self.sync) {
                        const hist_opt: ?usize = if (self.history >= vt.MAX_LINES) null else self.history;
                        const snap = output.getOrCreateSnapshot(self.alloc, tracker, hist_opt) catch {
                            self.disconnect(.{ .reason = "resync", .exit_code = null, .signal = null });
                            return true;
                        };
                        self.state = .{ .sending_snap = .{
                            .offset = 0,
                            .snap = snap,
                        } };
                    } else {
                        const bytes = tracker.paint(self.alloc, self.history) catch {
                            self.disconnect(.{ .reason = "resync", .exit_code = null, .signal = null });
                            return true;
                        };
                        self.state = .{ .sending_paint = .{
                            .seq = output.end(),
                            .offset = 0,
                            .bytes = bytes,
                        } };
                    }
                    continue;
                },
                .sending_snap => |*s| {
                    const snap = s.snap;
                    const n = @min(room - proto.SNAPSHOT_HEADER, snap.bytes.len - s.offset);
                    proto.putU64Be(tmp_buf[0..8], snap.seq);
                    proto.putU32Be(tmp_buf[8..12], @intCast(snap.bytes.len));
                    proto.putU32Be(tmp_buf[12..16], @intCast(s.offset));
                    proto.putU32Be(tmp_buf[16..20], @intCast(snap.ready));
                    @memcpy(tmp_buf[20 .. 20 + n], snap.bytes[s.offset .. s.offset + n]);
                    self.send(HcKind.snapshot, tmp_buf[0 .. 20 + n]);
                    s.offset += n;
                    if (s.offset == snap.bytes.len) {
                        const seq = snap.seq;
                        snap.release();
                        self.has_synced_once = true;
                        self.state = .{ .live = .{ .seq = seq } };
                    }
                    continue;
                },
                .sending_paint => |*s| {
                    const n = @min(room, s.bytes.len - s.offset);
                    self.send(HcKind.data, s.bytes[s.offset .. s.offset + n]);
                    s.offset += n;
                    if (s.offset == s.bytes.len) {
                        const seq = s.seq;
                        self.alloc.free(s.bytes);
                        self.has_synced_once = true;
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
                        self.has_synced_once = true;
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

const TestFrame = struct {
    kind: u8,
    bytes: []u8,
};

const TestViewer = struct {
    alloc: std.mem.Allocator,
    stream: *CreditStream,
    frames: std.ArrayList(TestFrame) = .empty,

    fn create(
        alloc: std.mem.Allocator,
        out: *OutputWindow,
        tr: *vt.VtTracker,
        sync_mode_in: SyncMode,
    ) !*TestViewer {
        var sync_mode = sync_mode_in;
        defer sync_mode.deinit(alloc);
        const self = try alloc.create(TestViewer);
        errdefer alloc.destroy(self);
        self.* = .{
            .alloc = alloc,
            .stream = undefined,
        };
        self.stream = try CreditStream.create(
            alloc,
            1,
            "t1",
            false,
            true,
            40,
            sync_mode,
            false,
            out,
            .{ .ctx = self, .writeFn = &onWrite },
        );
        _ = self.stream.flush(out, tr);
        return self;
    }

    fn onWrite(ctx: *anyopaque, _: u32, kind: u8, payload: []const u8) void {
        const self: *@This() = @ptrCast(@alignCast(ctx));
        const copy = self.alloc.dupe(u8, payload) catch return;
        self.frames.append(self.alloc, .{ .kind = kind, .bytes = copy }) catch {
            self.alloc.free(copy);
        };
    }

    fn drain(self: *TestViewer, out: *OutputWindow, tr: *vt.VtTracker) ![]TestFrame {
        const received = try self.frames.toOwnedSlice(self.alloc);
        var credit: usize = 0;
        for (received) |f| credit += f.bytes.len;
        if (credit > 0) _ = self.stream.addCredit(@intCast(credit), out, tr);
        return received;
    }

    fn freeFrames(alloc: std.mem.Allocator, frames: []TestFrame) void {
        for (frames) |f| alloc.free(f.bytes);
        alloc.free(frames);
    }

    fn destroy(self: *TestViewer) void {
        const alloc = self.alloc;
        for (self.frames.items) |f| alloc.free(f.bytes);
        self.frames.deinit(alloc);
        self.stream.destroy();
        alloc.destroy(self);
    }
};

fn reassembleSnapshot(alloc: std.mem.Allocator, frames: []const TestFrame) !struct { seq: u64, bytes: []u8 } {
    try std.testing.expect(frames.len > 0);
    const first = frames[0].bytes;
    try std.testing.expect(first.len >= proto.SNAPSHOT_HEADER);
    const seq = proto.getU64Be(first[0..8]);
    const total: usize = proto.getU32Be(first[8..12]);
    const out = try alloc.alloc(u8, total);
    errdefer alloc.free(out);
    var received: usize = 0;
    for (frames) |f| {
        try std.testing.expectEqual(HcKind.snapshot, f.kind);
        try std.testing.expectEqual(seq, proto.getU64Be(f.bytes[0..8]));
        try std.testing.expectEqual(@as(u32, @intCast(total)), proto.getU32Be(f.bytes[8..12]));
        const off: usize = proto.getU32Be(f.bytes[12..16]);
        try std.testing.expectEqual(received, off);
        const body = f.bytes[proto.SNAPSHOT_HEADER..];
        @memcpy(out[off .. off + body.len], body);
        received += body.len;
    }
    try std.testing.expectEqual(total, received);
    return .{ .seq = seq, .bytes = out };
}

test "stalled viewer gets exact multi-chunk Snapshot after >4MiB eviction while fast viewer stays incremental" {
    const a = std.testing.allocator;
    var tr = try vt.VtTracker.init(a, 80, 20, "", "/tmp");
    defer tr.deinit();
    var out = OutputWindow.init(a);
    defer out.deinit();

    const init_bytes = "shell\x1b[?1049h\x1b[Hbefore";
    _ = try tr.feed(init_bytes);
    try out.append(init_bytes);

    const slow = try TestViewer.create(a, &out, &tr, .fresh);
    defer slow.destroy();
    const fast = try TestViewer.create(a, &out, &tr, .{ .cursor = .{ .epoch = try a.dupe(u8, out.epochSlice()), .seq = out.end() } });
    defer fast.destroy();

    {
        const f0 = try fast.drain(&out, &tr);
        defer TestViewer.freeFrames(a, f0);
        try std.testing.expectEqual(@as(usize, 1), f0.len);
        try std.testing.expectEqual(HcKind.synced, f0[0].kind);
    }

    // 68 * 64 KiB (> 4 MiB OutputWindow cap) of NULs evicts slow's cursor while fast tracks exact BE seq.
    const block = try a.alloc(u8, 64 << 10);
    defer a.free(block);
    @memset(block, 0);
    var seq = out.end();
    for (0..68) |_| {
        _ = try tr.feed(block);
        try out.append(block);
        _ = slow.stream.flush(&out, &tr);
        _ = fast.stream.flush(&out, &tr);
        const frames = try fast.drain(&out, &tr);
        defer TestViewer.freeFrames(a, frames);
        for (frames) |f| {
            try std.testing.expectEqual(HcKind.output, f.kind);
            seq += @as(u64, f.bytes.len - 8);
            try std.testing.expectEqual(seq, proto.getU64Be(f.bytes[0..8]));
        }
    }

    const tail = "\x1b[2;2Hafter\x1b[3;";
    _ = try tr.feed(tail);
    try out.append(tail);
    _ = slow.stream.flush(&out, &tr);
    _ = fast.stream.flush(&out, &tr);

    {
        const f_stale = try slow.drain(&out, &tr);
        defer TestViewer.freeFrames(a, f_stale);
        var sum: usize = 0;
        for (f_stale) |f| sum += f.bytes.len;
        try std.testing.expectEqual(WINDOW, sum);
    }

    const replacement = try slow.drain(&out, &tr);
    defer TestViewer.freeFrames(a, replacement);
    const snap = try reassembleSnapshot(a, replacement);
    defer a.free(snap.bytes);
    try std.testing.expectEqual(out.end(), snap.seq);

    var restored = try vt.VtTracker.init(a, 80, 20, "", "/tmp");
    defer restored.deinit();
    _ = try restored.restore(snap.bytes);

    _ = try tr.feed("3Hcontinued");
    try out.append("3Hcontinued");
    _ = slow.stream.flush(&out, &tr);
    const suffix = try slow.drain(&out, &tr);
    defer TestViewer.freeFrames(a, suffix);
    try std.testing.expectEqual(@as(usize, 1), suffix.len);
    try std.testing.expectEqual(HcKind.output, suffix[0].kind);
    _ = try restored.feed(suffix[0].bytes[8..]);

    const rtxt = try restored.readText(a, 0);
    defer a.free(rtxt);
    const otxt = try tr.readText(a, 0);
    defer a.free(otxt);
    try std.testing.expectEqualStrings("before\n after\n  continued", rtxt);
    try std.testing.expectEqualStrings(otxt, rtxt);
}

test "mid-UTF-8 cursor resumes at exact byte, traverses Grid + Synced, and invalidate forces Snapshot" {
    const a = std.testing.allocator;
    var tr = try vt.VtTracker.init(a, 80, 20, "", "/tmp");
    defer tr.deinit();
    var out = OutputWindow.init(a);
    defer out.deinit();

    _ = try tr.feed("x好");
    try out.append("x好");
    try out.resize(&tr, 72, 12);
    _ = try tr.feed("y");
    try out.append("y");

    const v = try TestViewer.create(a, &out, &tr, .{ .cursor = .{ .epoch = try a.dupe(u8, out.epochSlice()), .seq = 2 } });
    defer v.destroy();
    const frames = try v.drain(&out, &tr);
    defer TestViewer.freeFrames(a, frames);

    try std.testing.expectEqual(@as(usize, 4), frames.len);
    try std.testing.expectEqual(HcKind.output, frames[0].kind);
    try std.testing.expectEqual(@as(u64, 4), proto.getU64Be(frames[0].bytes[0..8]));
    try std.testing.expectEqualSlices(u8, "好"[1..], frames[0].bytes[8..]);

    try std.testing.expectEqual(HcKind.grid, frames[1].kind);
    try std.testing.expectEqual(@as(u64, 5), proto.getU64Be(frames[1].bytes[0..8]));
    try std.testing.expectEqual(@as(u16, 72), proto.getU16Be(frames[1].bytes[8..10]));
    try std.testing.expectEqual(@as(u16, 12), proto.getU16Be(frames[1].bytes[10..12]));

    try std.testing.expectEqual(HcKind.output, frames[2].kind);
    try std.testing.expectEqual(@as(u64, 6), proto.getU64Be(frames[2].bytes[0..8]));

    try std.testing.expectEqual(HcKind.synced, frames[3].kind);
    try std.testing.expectEqual(@as(u64, 6), proto.getU64Be(frames[3].bytes[0..8]));

    out.invalidate();
    const v2 = try TestViewer.create(a, &out, &tr, .{ .cursor = .{ .epoch = try a.dupe(u8, out.epochSlice()), .seq = 6 } });
    defer v2.destroy();
    try std.testing.expect(v2.frames.items.len > 0);
    try std.testing.expectEqual(HcKind.snapshot, v2.frames.items[0].kind);
}

test "growing full 20->22 row screen invalidates to Snapshot without pulling prelude into live rows" {
    const a = std.testing.allocator;
    var tr = try vt.VtTracker.init(a, 80, 20, "", "/tmp");
    defer tr.deinit();
    var out = OutputWindow.init(a);
    defer out.deinit();

    var sb: std.ArrayList(u8) = .empty;
    defer sb.deinit(a);
    for (0..20) |i| {
        if (i > 0) try sb.appendSlice(a, "\r\n");
        try sb.print(a, "{d}", .{i});
    }
    _ = try tr.feed(sb.items);
    try out.append(sb.items);

    const viewer = try TestViewer.create(a, &out, &tr, .fresh);
    defer viewer.destroy();
    const init_frames = try viewer.drain(&out, &tr);
    TestViewer.freeFrames(a, init_frames);

    try out.resize(&tr, 80, 22);
    _ = viewer.stream.flush(&out, &tr);
    const frames = try viewer.drain(&out, &tr);
    defer TestViewer.freeFrames(a, frames);
    const snap = try reassembleSnapshot(a, frames);
    defer a.free(snap.bytes);

    var restored = try vt.VtTracker.init(a, 80, 20, "", "/tmp");
    defer restored.deinit();
    _ = try restored.restore(snap.bytes);
    try std.testing.expectEqual(@as(u16, 22), restored.rows);
    const rtxt = try restored.readText(a, 0);
    defer a.free(rtxt);
    const otxt = try tr.readText(a, 0);
    defer a.free(otxt);
    try std.testing.expectEqualStrings(otxt, rtxt);
}

test "small history=40 snapshot trims scrollback, retains split CSI, and leaves full history intact" {
    const a = std.testing.allocator;
    var tr = try vt.VtTracker.init(a, 80, 20, "", "/tmp");
    defer tr.deinit();
    var out = OutputWindow.init(a);
    defer out.deinit();

    var big: std.ArrayList(u8) = .empty;
    defer big.deinit(a);
    try big.appendSlice(a, "oldest\r\n");
    for (0..900) |_| {
        try big.appendSlice(a, "long line long line long line long line long line long line long line \r\n");
    }
    try big.appendSlice(a, "last\x1b[2;");
    _ = try tr.feed(big.items);
    try out.append(big.items);

    var mobile = try tr.snapshot(a, 40);
    defer mobile.deinit(a);
    var desktop = try tr.snapshot(a, 2000);
    defer desktop.deinit(a);
    try std.testing.expect(mobile.bytes.len < desktop.bytes.len / 2);

    var va = try vt.VtTracker.init(a, 80, 20, "", "/tmp");
    defer va.deinit();
    var vb = try vt.VtTracker.init(a, 80, 20, "", "/tmp");
    defer vb.deinit();
    _ = try va.restore(mobile.bytes);
    _ = try vb.restore(desktop.bytes);

    const a_hist = try va.readText(a, 2000);
    defer a.free(a_hist);
    const b_hist = try vb.readText(a, 2000);
    defer a.free(b_hist);
    try std.testing.expect(std.mem.indexOf(u8, a_hist, "oldest") == null);
    try std.testing.expect(std.mem.indexOf(u8, b_hist, "oldest") != null);

    _ = try va.feed("3H!");
    _ = try vb.feed("3H!");
    _ = try tr.feed("3H!");
    try out.append("3H!");

    const atxt = try va.readText(a, 0);
    defer a.free(atxt);
    const btxt = try vb.readText(a, 0);
    defer a.free(btxt);
    const otxt = try tr.readText(a, 0);
    defer a.free(otxt);
    try std.testing.expectEqualStrings(btxt, atxt);
    try std.testing.expectEqualStrings(otxt, atxt);

    _ = try tr.feed("\x1b[20;1H");
    try out.append("\x1b[20;1H");
    const phone = try TestViewer.create(a, &out, &tr, .fresh);
    defer phone.destroy();
    const f0 = try phone.drain(&out, &tr);
    TestViewer.freeFrames(a, f0);

    try out.resize(&tr, 80, 90);
    _ = phone.stream.flush(&out, &tr);
    const frames = try phone.drain(&out, &tr);
    defer TestViewer.freeFrames(a, frames);
    const snap = try reassembleSnapshot(a, frames);
    defer a.free(snap.bytes);
    _ = try va.restore(snap.bytes);

    const atxt2 = try va.readText(a, 0);
    defer a.free(atxt2);
    const otxt2 = try tr.readText(a, 0);
    defer a.free(otxt2);
    try std.testing.expectEqualStrings(otxt2, atxt2);
}

test "SharedSnapshot reuses across concurrent viewers, evicts 4 slots, and invalidates on append/resize/invalidate" {
    const a = std.testing.allocator;
    var tr = try vt.VtTracker.init(a, 80, 20, "", "/tmp");
    defer tr.deinit();
    var out = OutputWindow.init(a);
    defer out.deinit();

    var lines: std.ArrayList(u8) = .empty;
    defer lines.deinit(a);
    for (0..80) |i| try lines.print(a, "row-{d}\r\n", .{i});
    _ = try tr.feed(lines.items);
    try out.append(lines.items);

    // Same (seq, normalized history_cap) returns the exact same pointer with incremented refcount.
    const s1 = try out.getOrCreateSnapshot(a, &tr, null);
    defer s1.release();
    try std.testing.expectEqual(@as(u32, 2), s1.refcount);

    const s2 = try out.getOrCreateSnapshot(a, &tr, vt.MAX_LINES);
    defer s2.release();
    try std.testing.expectEqual(s1, s2);
    try std.testing.expectEqual(@as(u32, 3), s1.refcount);

    const s40 = try out.getOrCreateSnapshot(a, &tr, 40);
    defer s40.release();
    try std.testing.expect(s40 != s1);
    try std.testing.expectEqual(@as(?usize, 40), s40.history_cap);

    // Two concurrent CreditStreams mid-send retain the exact same SharedSnapshot pointer.
    const Sink = struct {
        count: usize = 0,
        fn write(ctx: *anyopaque, _: u32, _: u8, _: []const u8) void {
            const self: *@This() = @ptrCast(@alignCast(ctx));
            self.count += 1;
        }
    };
    var sink1: Sink = .{};
    var sink2: Sink = .{};
    const v1 = try CreditStream.create(a, 1, "t1", false, false, vt.MAX_LINES, .fresh, false, &out, .{ .ctx = &sink1, .writeFn = &Sink.write });
    defer v1.destroy();
    const v2 = try CreditStream.create(a, 2, "t1", false, false, vt.MAX_LINES, .fresh, false, &out, .{ .ctx = &sink2, .writeFn = &Sink.write });
    defer v2.destroy();
    v1.credit = 128;
    v2.credit = 128;
    _ = v1.flush(&out, &tr);
    _ = v2.flush(&out, &tr);
    try std.testing.expect(v1.state == .sending_snap and v2.state == .sending_snap);
    try std.testing.expectEqual(v1.state.sending_snap.snap, v2.state.sending_snap.snap);
    try std.testing.expectEqual(s1, v1.state.sending_snap.snap);

    // append() clears snap_cache while active sending streams retain their SharedSnapshot safely.
    _ = try tr.feed("next\r\n");
    try out.append("next\r\n");
    for (out.snap_cache) |slot| try std.testing.expect(slot == null);
    try std.testing.expectEqual(@as(u32, 4), s1.refcount); // s1 + s2 + v1 + v2

    // Finishing both streams releases their references cleanly.
    _ = v1.addCredit(WINDOW, &out, &tr);
    _ = v2.addCredit(WINDOW, &out, &tr);
    try std.testing.expect(v1.state == .live and v2.state == .live);
    try std.testing.expectEqual(@as(u32, 2), s1.refcount); // only s1 + s2

    // Fill all 4 cache slots + overflow to a 5th distinct history_cap -> evicts slot 0 cleanly.
    const caps = [_]usize{ 0, 5, 10, 15, 20 };
    var snaps: [caps.len]*SharedSnapshot = undefined;
    for (caps, 0..) |cap, idx| snaps[idx] = try out.getOrCreateSnapshot(a, &tr, cap);
    defer for (snaps) |sp| sp.release();
    try std.testing.expectEqual(snaps[4], out.snap_cache[0].?);
    try std.testing.expectEqual(@as(u32, 1), snaps[0].refcount); // evicted from cache, still held by local var

    // resize() and invalidate() both clear snap_cache.
    try out.resize(&tr, 72, 18);
    for (out.snap_cache) |slot| try std.testing.expect(slot == null);

    const s_after = try out.getOrCreateSnapshot(a, &tr, 0);
    defer s_after.release();
    try std.testing.expect(out.snap_cache[0] != null);
    out.invalidate();
    for (out.snap_cache) |slot| try std.testing.expect(slot == null);
}

test "RESYNC_MIN_CREDIT blocks trickle resync churn while preserving small initial attach and exit bypass" {
    const a = std.testing.allocator;
    var tr = try vt.VtTracker.init(a, 80, 20, "", "/tmp");
    defer tr.deinit();
    var out = OutputWindow.init(a);
    defer out.deinit();

    _ = try tr.feed("hello world\r\n");
    try out.append("hello world\r\n");

    const Sink = struct {
        frames: usize = 0,
        last_kind: u8 = 255,
        bytes: usize = 0,
        fn write(ctx: *anyopaque, _: u32, kind: u8, payload: []const u8) void {
            const self: *@This() = @ptrCast(@alignCast(ctx));
            self.frames += 1;
            self.last_kind = kind;
            self.bytes += payload.len;
        }
    };
    var sink: Sink = .{};

    // 1. Initial attach with small credit (< RESYNC_MIN_CREDIT) MUST succeed.
    const st = try CreditStream.create(a, 1, "t1", false, false, 40, .fresh, false, &out, .{ .ctx = &sink, .writeFn = &Sink.write });
    defer st.destroy();
    try std.testing.expect(!st.has_synced_once);
    st.credit = 200;
    _ = st.flush(&out, &tr);
    try std.testing.expect(sink.frames > 0);
    try std.testing.expectEqual(HcKind.snapshot, sink.last_kind);

    // Finish initial snapshot -> has_synced_once becomes true.
    _ = st.addCredit(WINDOW, &out, &tr);
    try std.testing.expect(st.has_synced_once);
    try std.testing.expect(st.state == .live);

    // 2. Evict cursor -> enters .refresh; trickle credits < RESYNC_MIN_CREDIT allocate NO snapshot.
    out.invalidate();
    st.credit = 0;
    _ = st.flush(&out, &tr);
    // Transition happens once credit > min_room, so grant 16 KiB (< 64 KiB).
    const frames_before = sink.frames;
    _ = st.addCredit(16 * 1024, &out, &tr);
    try std.testing.expect(st.state == .refresh);
    try std.testing.expectEqual(frames_before, sink.frames);
    for (out.snap_cache) |slot| try std.testing.expect(slot == null);

    // Another 32 KiB (total 48 KiB < 64 KiB) -> still parked, 0 snapshots allocated.
    _ = st.addCredit(32 * 1024, &out, &tr);
    try std.testing.expect(st.state == .refresh);
    try std.testing.expectEqual(frames_before, sink.frames);
    for (out.snap_cache) |slot| try std.testing.expect(slot == null);

    // Reaching 64 KiB (RESYNC_MIN_CREDIT) triggers resync snapshot!
    _ = st.addCredit(16 * 1024, &out, &tr);
    try std.testing.expect(sink.frames > frames_before);
    try std.testing.expectEqual(HcKind.snapshot, sink.last_kind);
    _ = st.addCredit(WINDOW, &out, &tr);
    try std.testing.expect(st.state == .live);

    // 3. Final exit bypasses RESYNC_MIN_CREDIT so small-credit viewers still receive exit cleanly.
    out.invalidate();
    st.credit = 200;
    const before_exit = sink.frames;
    _ = st.flush(&out, &tr);
    try std.testing.expect(st.state == .refresh);
    try std.testing.expectEqual(before_exit, sink.frames);

    _ = st.finishWithExit(.{ .reason = "exited", .exit_code = 0, .signal = null }, &out, &tr);
    try std.testing.expect(sink.frames > before_exit);
    try std.testing.expectEqual(HcKind.snapshot, sink.last_kind);
    const closed = st.addCredit(WINDOW, &out, &tr);
    try std.testing.expect(closed);
    try std.testing.expectEqual(HcKind.close, sink.last_kind);
}

test "FrameSink.canWrite gates snapshot and output emission while HcKind.close bypasses" {
    const a = std.testing.allocator;
    var tr = try vt.VtTracker.init(a, 80, 20, "", "/tmp");
    defer tr.deinit();
    var out = OutputWindow.init(a);
    defer out.deinit();

    _ = try tr.feed("data\r\n");
    try out.append("data\r\n");

    const GatedSink = struct {
        allow: bool = false,
        frames: usize = 0,
        last_kind: u8 = 255,
        fn write(ctx: *anyopaque, _: u32, kind: u8, _: []const u8) void {
            const self: *@This() = @ptrCast(@alignCast(ctx));
            self.frames += 1;
            self.last_kind = kind;
        }
        fn canWrite(ctx: *anyopaque) bool {
            const self: *@This() = @ptrCast(@alignCast(ctx));
            return self.allow;
        }
    };
    var sink: GatedSink = .{};
    const st = try CreditStream.create(
        a,
        1,
        "t1",
        false,
        false,
        40,
        .fresh,
        false,
        &out,
        .{ .ctx = &sink, .writeFn = &GatedSink.write, .canWrite = &GatedSink.canWrite },
    );
    defer st.destroy();

    // Blocked by canWrite: no snapshot allocated or sent even with full WINDOW credit.
    _ = st.flush(&out, &tr);
    try std.testing.expectEqual(@as(usize, 0), sink.frames);
    try std.testing.expect(st.state == .refresh);
    for (out.snap_cache) |slot| try std.testing.expect(slot == null);

    // Unblock -> snapshot streams to completion.
    sink.allow = true;
    _ = st.flush(&out, &tr);
    try std.testing.expect(sink.frames > 0);
    try std.testing.expect(st.state == .live);

    // Block again -> new output is deferred, not emitted.
    sink.allow = false;
    const before_out = sink.frames;
    _ = try tr.feed("more");
    try out.append("more");
    _ = st.flush(&out, &tr);
    try std.testing.expectEqual(before_out, sink.frames);

    // Drain output, then block again and verify HcKind.close bypasses canWrite.
    sink.allow = true;
    _ = st.flush(&out, &tr);
    try std.testing.expectEqual(HcKind.output, sink.last_kind);

    sink.allow = false;
    const closed = st.finishWithExit(.{ .reason = "exited", .exit_code = 5, .signal = null }, &out, &tr);
    try std.testing.expect(closed);
    try std.testing.expectEqual(HcKind.close, sink.last_kind);
}
