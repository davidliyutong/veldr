//! Monotonic `seq` event bus and credit-windowed `events.subscribe` channel,
//! matching `backend/machine/termcore/events.ts`.
const std = @import("std");
const json = @import("../common/json.zig");
const sys = @import("../common/sys.zig");
const output = @import("output.zig");

pub const DEFAULT_MAX_QUEUE_ITEMS: usize = 256;
pub const DEFAULT_MAX_QUEUE_BYTES: usize = 512 * 1024;
pub const DEFAULT_HEARTBEAT_MS: i64 = 15_000;
const MAX_SUB_CREDIT: usize = 16 << 20;

pub const SubscribeFilter = struct {
    terminal: ?[]u8 = null,
    children_of: ?[]u8 = null,
    labels: std.StringArrayHashMapUnmanaged([]u8) = .empty,
    /// `null` means unspecified; empty slice means explicitly `docs: []`.
    docs: ?[][]u8 = null,

    pub fn deinit(self: *SubscribeFilter, alloc: std.mem.Allocator) void {
        if (self.terminal) |v| alloc.free(v);
        if (self.children_of) |v| alloc.free(v);
        for (self.labels.keys(), self.labels.values()) |k, v| {
            alloc.free(k);
            alloc.free(v);
        }
        self.labels.deinit(alloc);
        if (self.docs) |arr| {
            for (arr) |s| alloc.free(s);
            alloc.free(arr);
        }
        self.* = .{};
    }

    pub fn hasTerminalPredicate(self: *const SubscribeFilter) bool {
        return self.terminal != null or self.children_of != null or self.labels.count() > 0;
    }
};

pub const TerminalMatchInfo = struct {
    address: []const u8,
    name: ?[]const u8,
    parent: ?[]const u8,
    labels: *const std.StringArrayHashMapUnmanaged([]u8),
};

pub fn terminalMatchesFilter(info: TerminalMatchInfo, filter: *const SubscribeFilter) bool {
    if (filter.terminal) |ft| {
        const name_match = if (info.name) |n| std.mem.eql(u8, n, ft) else false;
        if (!std.mem.eql(u8, info.address, ft) and !name_match) return false;
    }
    if (filter.children_of) |co| {
        const p = info.parent orelse return false;
        if (!std.mem.eql(u8, p, co)) return false;
    }
    if (filter.labels.count() > 0) {
        for (filter.labels.keys(), filter.labels.values()) |k, v| {
            const actual = info.labels.get(k) orelse return false;
            if (!std.mem.eql(u8, actual, v)) return false;
        }
    }
    return true;
}

pub const BusEvent = struct {
    type_name: []const u8,
    terminal: []const u8,
    data_json: []const u8,
    doc_name: ?[]const u8 = null,
    match_info: ?TerminalMatchInfo = null,
};

fn eventMatchesFilter(ev: BusEvent, filter: *const SubscribeFilter) bool {
    if (std.mem.eql(u8, ev.type_name, "doc")) {
        if (filter.docs) |docs| {
            const dn = ev.doc_name orelse return false;
            for (docs) |d| {
                if (std.mem.eql(u8, d, dn)) return true;
            }
            return false;
        }
        return !filter.hasTerminalPredicate();
    }
    if (ev.match_info) |mi| return terminalMatchesFilter(mi, filter);
    if (filter.terminal) |ft| return std.mem.eql(u8, ev.terminal, ft);
    return filter.children_of == null and filter.labels.count() == 0;
}

pub const SnapshotProvider = struct {
    ctx: *anyopaque,
    /// Writes a JSON array of terminals matching `filter` into `w`.
    writeFilteredTerminalsFn: *const fn (ctx: *anyopaque, filter: *const SubscribeFilter, w: *json.Writer) anyerror!void,
};

pub const EventSubscription = struct {
    alloc: std.mem.Allocator,
    channel: u32,
    filter: SubscribeFilter,
    sink: output.FrameSink,
    snapshot: SnapshotProvider,
    max_items: usize,
    max_bytes: usize,
    heartbeat_ms: i64,

    credit: usize = output.WINDOW,
    queue: std.ArrayList([]u8) = .empty,
    q_head: usize = 0,
    queued_bytes: usize = 0,
    inflight: ?[]u8 = null,
    inflight_off: usize = 0,
    missed_pending: bool = false,
    closed: bool = false,
    next_heartbeat_ms: i64 = 0,

    pub fn create(
        alloc: std.mem.Allocator,
        channel: u32,
        filter: SubscribeFilter,
        sink: output.FrameSink,
        snapshot: SnapshotProvider,
        max_items: usize,
        max_bytes: usize,
        heartbeat_ms: i64,
    ) !*EventSubscription {
        const self = try alloc.create(EventSubscription);
        self.* = .{
            .alloc = alloc,
            .channel = channel,
            .filter = filter,
            .sink = sink,
            .snapshot = snapshot,
            .max_items = max_items,
            .max_bytes = max_bytes,
            .heartbeat_ms = heartbeat_ms,
            .next_heartbeat_ms = if (heartbeat_ms > 0) sys.nowMs() + heartbeat_ms else 0,
        };
        return self;
    }

    pub fn destroy(self: *EventSubscription) void {
        const alloc = self.alloc;
        self.clearQueue();
        self.queue.deinit(alloc);
        if (self.inflight) |buf| alloc.free(buf);
        self.filter.deinit(alloc);
        alloc.destroy(self);
    }

    fn clearQueue(self: *EventSubscription) void {
        for (self.queue.items[self.q_head..]) |buf| self.alloc.free(buf);
        self.queue.clearRetainingCapacity();
        self.q_head = 0;
        self.queued_bytes = 0;
    }

    fn queueLen(self: *const EventSubscription) usize {
        return self.queue.items.len - self.q_head;
    }

    pub fn addCredit(self: *EventSubscription, n: u32, cur_seq: u64) void {
        if (self.closed or n == 0) return;
        self.credit = @min(self.credit + @as(usize, n), MAX_SUB_CREDIT);
        self.flush(cur_seq);
    }

    pub fn deliver(self: *EventSubscription, seq: u64, ev: BusEvent) void {
        if (self.closed) return;
        if (!eventMatchesFilter(ev, &self.filter) or self.missed_pending) return;

        var w = json.Writer.init(self.alloc);
        defer w.deinit();
        w.beginObject() catch return;
        w.field("jsonrpc") catch return;
        w.string("2.0") catch return;
        w.field("method") catch return;
        w.string("event") catch return;
        w.field("params") catch return;
        w.beginObject() catch return;
        w.field("seq") catch return;
        w.uint(seq) catch return;
        w.field("type") catch return;
        w.string(ev.type_name) catch return;
        w.field("terminal") catch return;
        w.string(ev.terminal) catch return;
        w.field("machine") catch return;
        w.string("") catch return;
        w.field("data") catch return;
        w.raw(ev.data_json) catch return;
        w.endObject() catch return;
        w.endObject() catch return;
        w.newline() catch return;

        const line = w.toOwnedSlice() catch return;
        self.enqueueLine(line, seq);
    }

    pub fn tick(self: *EventSubscription, now: i64, cur_seq: u64) void {
        if (self.closed or self.heartbeat_ms <= 0) return;
        if (now < self.next_heartbeat_ms) return;
        self.next_heartbeat_ms = now + self.heartbeat_ms;
        if (self.queueLen() == 0 and self.inflight == null and !self.missed_pending and self.credit > 0) {
            var w = json.Writer.init(self.alloc);
            defer w.deinit();
            w.beginObject() catch return;
            w.field("jsonrpc") catch return;
            w.string("2.0") catch return;
            w.field("method") catch return;
            w.string("heartbeat") catch return;
            w.field("params") catch return;
            w.beginObject() catch return;
            w.field("seq") catch return;
            w.uint(cur_seq) catch return;
            w.endObject() catch return;
            w.endObject() catch return;
            w.newline() catch return;
            const line = w.toOwnedSlice() catch return;
            self.enqueueLine(line, cur_seq);
        }
    }

    fn enqueueLine(self: *EventSubscription, line: []u8, cur_seq: u64) void {
        if (self.queueLen() >= self.max_items or self.queued_bytes + line.len > self.max_bytes) {
            self.alloc.free(line);
            self.clearQueue();
            self.missed_pending = true;
            self.flush(cur_seq);
            return;
        }
        self.queue.append(self.alloc, line) catch {
            self.alloc.free(line);
            self.clearQueue();
            self.missed_pending = true;
            self.flush(cur_seq);
            return;
        };
        self.queued_bytes += line.len;
        self.flush(cur_seq);
    }

    pub fn flush(self: *EventSubscription, cur_seq: u64) void {
        if (self.closed) return;
        while (self.credit > 0) {
            if (self.inflight == null) {
                if (self.queueLen() > 0) {
                    const next = self.queue.items[self.q_head];
                    self.q_head += 1;
                    self.queued_bytes -= next.len;
                    if (self.q_head == self.queue.items.len) {
                        self.queue.clearRetainingCapacity();
                        self.q_head = 0;
                    } else if (self.q_head >= 64 and self.q_head >= self.queue.items.len / 2) {
                        const rem = self.queue.items.len - self.q_head;
                        std.mem.copyForwards([]u8, self.queue.items[0..rem], self.queue.items[self.q_head..]);
                        self.queue.items.len = rem;
                        self.q_head = 0;
                    }
                    self.inflight = next;
                    self.inflight_off = 0;
                } else if (self.missed_pending) {
                    var w = json.Writer.init(self.alloc);
                    defer w.deinit();
                    w.beginObject() catch break;
                    w.field("jsonrpc") catch break;
                    w.string("2.0") catch break;
                    w.field("method") catch break;
                    w.string("missed") catch break;
                    w.field("params") catch break;
                    w.beginObject() catch break;
                    w.field("seq") catch break;
                    w.uint(cur_seq) catch break;
                    w.field("terminals") catch break;
                    self.snapshot.writeFilteredTerminalsFn(self.snapshot.ctx, &self.filter, &w) catch break;
                    w.endObject() catch break;
                    w.endObject() catch break;
                    w.newline() catch break;
                    self.inflight = w.toOwnedSlice() catch break;
                    self.inflight_off = 0;
                    self.missed_pending = false;
                } else {
                    break;
                }
            }
            const buf = self.inflight.?;
            const rem = buf.len - self.inflight_off;
            const send_len = @min(@min(rem, self.credit), output.MAX_DATA_CHUNK);
            if (send_len == 0) break;
            const chunk = buf[self.inflight_off .. self.inflight_off + send_len];
            self.inflight_off += send_len;
            self.credit -= send_len;
            self.sink.writeFn(self.sink.ctx, self.channel, output.HcKind.data, chunk);
            if (self.inflight_off == buf.len) {
                self.alloc.free(buf);
                self.inflight = null;
                self.inflight_off = 0;
            }
        }
    }

    pub fn close(self: *EventSubscription) void {
        if (self.closed) return;
        self.closed = true;
        self.clearQueue();
        if (self.inflight) |buf| {
            self.alloc.free(buf);
            self.inflight = null;
        }
        self.inflight_off = 0;
    }
};

pub const EventBus = struct {
    alloc: std.mem.Allocator,
    seq: u64 = 0,
    subs: std.ArrayList(*EventSubscription) = .empty,
    max_items: usize = DEFAULT_MAX_QUEUE_ITEMS,
    max_bytes: usize = DEFAULT_MAX_QUEUE_BYTES,
    heartbeat_ms: i64 = DEFAULT_HEARTBEAT_MS,
    snapshot: SnapshotProvider,

    pub fn init(alloc: std.mem.Allocator, snapshot: SnapshotProvider, heartbeat_ms: i64) EventBus {
        return .{
            .alloc = alloc,
            .snapshot = snapshot,
            .heartbeat_ms = heartbeat_ms,
        };
    }

    pub fn deinit(self: *EventBus) void {
        self.subs.deinit(self.alloc);
        self.* = undefined;
    }

    pub fn subscriberCount(self: *const EventBus) usize {
        return self.subs.items.len;
    }

    pub fn subscribe(self: *EventBus, channel: u32, filter: SubscribeFilter, sink: output.FrameSink) !*EventSubscription {
        const sub = try EventSubscription.create(
            self.alloc,
            channel,
            filter,
            sink,
            self.snapshot,
            self.max_items,
            self.max_bytes,
            self.heartbeat_ms,
        );
        errdefer {
            // Caller retains ownership of `filter` on error so no double-free or leak occurs.
            sub.filter = .{};
            sub.destroy();
        }
        try self.subs.append(self.alloc, sub);
        return sub;
    }

    pub fn remove(self: *EventBus, sub: *EventSubscription) void {
        for (self.subs.items, 0..) |item, idx| {
            if (item == sub) {
                _ = self.subs.swapRemove(idx);
                return;
            }
        }
    }

    pub fn emit(self: *EventBus, ev: BusEvent) u64 {
        self.seq += 1;
        const seq = self.seq;
        for (self.subs.items) |sub| {
            sub.deliver(seq, ev);
        }
        return seq;
    }

    pub fn tick(self: *EventBus, now: i64) void {
        for (self.subs.items) |sub| {
            sub.tick(now, self.seq);
        }
    }

    pub fn nextHeartbeatDeadline(self: *const EventBus) ?i64 {
        if (self.heartbeat_ms <= 0) return null;
        var soonest: ?i64 = null;
        for (self.subs.items) |sub| {
            if (sub.closed or sub.next_heartbeat_ms <= 0) continue;
            if (soonest == null or sub.next_heartbeat_ms < soonest.?) soonest = sub.next_heartbeat_ms;
        }
        return soonest;
    }
};

test "EventBus overflow collapses into missed snapshot" {
    const a = std.testing.allocator;
    const Snap = struct {
        fn write(_: *anyopaque, _: *const SubscribeFilter, w: *json.Writer) !void {
            try w.raw("[{\"address\":\"t1\"}]");
        }
    };
    const Out = struct {
        alloc: std.mem.Allocator,
        data: std.ArrayList(u8) = .empty,
        fn write(ctx: *anyopaque, _: u32, _: u8, payload: []const u8) void {
            const self: *@This() = @ptrCast(@alignCast(ctx));
            self.data.appendSlice(self.alloc, payload) catch {};
        }
    };
    var snap_ctx: u8 = 0;
    var bus = EventBus.init(a, .{ .ctx = &snap_ctx, .writeFilteredTerminalsFn = &Snap.write }, 0);
    bus.max_items = 2;
    defer bus.deinit();

    var out: Out = .{ .alloc = a };
    defer out.data.deinit(a);

    const sub = try bus.subscribe(1, .{}, .{ .ctx = &out, .writeFn = &Out.write });
    defer {
        bus.remove(sub);
        sub.destroy();
    }
    sub.credit = 0; // force queueing until overflow
    _ = bus.emit(.{ .type_name = "created", .terminal = "t1", .data_json = "{}" });
    _ = bus.emit(.{ .type_name = "title", .terminal = "t1", .data_json = "{}" });
    _ = bus.emit(.{ .type_name = "size", .terminal = "t1", .data_json = "{}" });
    try std.testing.expect(sub.missed_pending);

    sub.addCredit(output.WINDOW, bus.seq);
    try std.testing.expect(std.mem.indexOf(u8, out.data.items, "\"method\":\"missed\"") != null);
    try std.testing.expect(std.mem.indexOf(u8, out.data.items, "\"seq\":3") != null);
}
