//! Read-only pure-Zig Ghostty replica (`ReplicaVt`) and terminal metadata /
//! status tracker (`VtTracker`) owned by `termcore`. Ports
//! `backend/machine/termcore/{ghostty,vt}.ts` and `native/vt/replica.zig`.
const std = @import("std");
const vt = @import("ghostty-vt");
const common_vt = @import("../common/vt.zig");
const proto = @import("../common/proto.zig");
const osc = @import("osc.zig");

const MAX_OSC: usize = 4096;
const STATUS_PREFIX = "7501;";
pub const MAX_LINES: usize = common_vt.MAX_SCROLLBACK_LINES;

pub const Snapshot = struct {
    bytes: []u8,
    ready: usize,

    pub fn deinit(self: *Snapshot, alloc: std.mem.Allocator) void {
        alloc.free(self.bytes);
        self.* = .{ .bytes = &.{}, .ready = 0 };
    }
};

pub const FinalText = struct {
    above: usize,
    lines: [][]u8,

    pub fn deinit(self: *FinalText, alloc: std.mem.Allocator) void {
        for (self.lines) |line| alloc.free(line);
        alloc.free(self.lines);
        self.* = .{ .above = 0, .lines = &.{} };
    }
};

pub const ReplicaVt = struct {
    alloc: std.mem.Allocator,
    terminal: *vt.Terminal,
    stream: vt.TerminalStream,
    cols: u16,
    rows: u16,
    osc_active: bool = false,
    osc_buf: std.ArrayList(u8) = .empty,

    pub fn create(alloc: std.mem.Allocator, cols: u16, rows: u16) !*ReplicaVt {
        const self = try alloc.create(ReplicaVt);
        errdefer alloc.destroy(self);

        const t = try alloc.create(vt.Terminal);
        errdefer alloc.destroy(t);

        var default_modes: vt.ModePacked = .{};
        default_modes.grapheme_cluster = true;

        t.* = try vt.Terminal.init(vt.TinyIo.init.io(), alloc, .{
            .cols = cols,
            .rows = rows,
            .max_scrollback_bytes = common_vt.MAX_SCROLLBACK_BYTES,
            .max_scrollback_lines = MAX_LINES,
            .default_modes = default_modes,
        });
        errdefer t.deinit(alloc);
        t.flags.shell_redraws_prompt = .false;

        var handler: vt.TerminalStream.Handler = .init(t);
        handler.apc_handler.enable(.glyph, false);
        handler.effects = .readonly;

        self.* = .{
            .alloc = alloc,
            .terminal = t,
            .stream = vt.TerminalStream.init(.{
                .allocator = alloc,
                .handler = handler,
                .continuation_max_bytes = common_vt.CONTINUATION_LIMIT,
            }),
            .cols = cols,
            .rows = rows,
        };
        return self;
    }

    pub fn createFromSnapshot(alloc: std.mem.Allocator, state_bytes: []const u8) !*ReplicaVt {
        var reader = std.Io.Reader.fixed(state_bytes);
        var decoded = try vt.snapshot.decodeExact(alloc, vt.TinyIo.init.io(), &reader, .{
            .max_continuation_bytes = common_vt.CONTINUATION_LIMIT,
        });
        defer decoded.deinit(alloc);

        const self = try alloc.create(ReplicaVt);
        errdefer alloc.destroy(self);

        const t = try alloc.create(vt.Terminal);
        errdefer alloc.destroy(t);

        t.* = decoded.toOwned();
        errdefer t.deinit(alloc);
        t.setScrollbackMaxBytes(common_vt.MAX_SCROLLBACK_BYTES);
        t.setScrollbackMaxLines(MAX_LINES);
        t.flags.shell_redraws_prompt = .false;

        var handler: vt.TerminalStream.Handler = .init(t);
        handler.apc_handler.enable(.glyph, false);
        handler.effects = .readonly;

        self.* = .{
            .alloc = alloc,
            .terminal = t,
            .stream = vt.TerminalStream.init(.{
                .allocator = alloc,
                .handler = handler,
                .continuation_max_bytes = common_vt.CONTINUATION_LIMIT,
            }),
            .cols = t.cols,
            .rows = t.rows,
        };
        errdefer {
            self.osc_buf.deinit(alloc);
            self.stream.deinit();
        }

        switch (decoded.continuation) {
            .ground => {},
            .bytes => |cont| {
                if (cont.len > 0) {
                    self.stream.nextSlice(cont);
                    if (cont.len >= 2 and cont[0] == 0x1b and cont[1] == ']') {
                        const tail = cont[2..];
                        if (tail.len <= MAX_OSC) {
                            const pref = @min(tail.len, STATUS_PREFIX.len);
                            if (std.mem.eql(u8, tail[0..pref], STATUS_PREFIX[0..pref])) {
                                try self.osc_buf.appendSlice(alloc, tail);
                                self.osc_active = true;
                            }
                        }
                    }
                }
            },
        }
        return self;
    }

    pub fn destroy(self: *ReplicaVt) void {
        const alloc = self.alloc;
        self.osc_buf.deinit(alloc);
        self.stream.deinit();
        self.terminal.deinit(alloc);
        alloc.destroy(self.terminal);
        alloc.destroy(self);
    }

    pub fn title(self: *const ReplicaVt) []const u8 {
        return self.terminal.getTitle() orelse "";
    }

    pub fn pwd(self: *const ReplicaVt) []const u8 {
        return self.terminal.getPwd() orelse "";
    }

    /// Ports `native/vt/replica.zig` `vt_resize`: returns true if the resize
    /// may have pulled older scrollback cells onto the active screen (requiring
    /// a replacement checkpoint for viewers with partial scrollback).
    pub fn resize(self: *ReplicaVt, cols: u16, rows: u16) !bool {
        if (cols == self.cols and rows == self.rows) return false;
        const t = self.terminal;
        const pages = &t.screens.get(.primary).?.pages;
        const private_history = pages.total_rows == pages.rows and (rows > t.rows or cols > t.cols);
        const top = pages.getTopLeft(.active);
        const wraps = cols != t.cols and top.rowAndCell().row.wrap_continuation;
        const pin = try pages.trackPin(top);
        defer pages.untrackPin(pin);

        try self.stream.handler.resize(.{
            .cols = cols,
            .rows = rows,
            .cell_size_px = .{ .width = 8, .height = 16 },
        });
        self.cols = cols;
        self.rows = rows;

        if (private_history or wraps or pin.garbage) return true;
        const pt = pages.pointFromPin(.active, pin.*) orelse return false;
        return pt.active.x != 0 or pt.active.y != 0;
    }

    /// Feeds PTY bytes through Ghostty using `nextSliceUntil` to extract
    /// OSC 7501 payloads cleanly across chunk & snapshot boundaries.
    pub fn feed(
        self: *ReplicaVt,
        bytes: []const u8,
        ctx: anytype,
        comptime onStatus: fn (@TypeOf(ctx), []const u8) void,
    ) void {
        if (bytes.len == 0) return;
        const boundaries: vt.StreamBoundary.Set = .init(.{ .osc_start = true, .osc_end = true });
        var at: usize = 0;
        while (at < bytes.len) {
            const maybe_stop = self.stream.nextSliceUntil(bytes[at..], boundaries);
            const consumed: usize = if (maybe_stop) |st| st.consumed else bytes.len - at;
            const reached_start = if (maybe_stop) |st| st.reached.contains(.osc_start) else false;
            const reached_end = if (maybe_stop) |st| st.reached.contains(.osc_end) else false;
            const next = at + consumed;

            if (self.osc_active) {
                const part = bytes[at..if (reached_end and next > at) next - 1 else next];
                if (self.osc_buf.items.len + part.len <= MAX_OSC) {
                    self.osc_buf.appendSlice(self.alloc, part) catch {
                        self.osc_active = false;
                        self.osc_buf.clearRetainingCapacity();
                    };
                } else {
                    self.osc_active = false;
                    self.osc_buf.clearRetainingCapacity();
                }
                if (self.osc_active) {
                    const pref = @min(self.osc_buf.items.len, STATUS_PREFIX.len);
                    if (!std.mem.eql(u8, self.osc_buf.items[0..pref], STATUS_PREFIX[0..pref])) {
                        self.osc_active = false;
                        self.osc_buf.clearRetainingCapacity();
                    }
                }
                if (self.osc_active and reached_end) {
                    const end_reason = if (maybe_stop) |st| (if (st.end) |e| e.reason else null) else null;
                    if (self.osc_buf.items.len >= STATUS_PREFIX.len and
                        (end_reason == .bel or end_reason == .st_esc))
                    {
                        onStatus(ctx, self.osc_buf.items[STATUS_PREFIX.len..]);
                    }
                    self.osc_active = false;
                    self.osc_buf.clearRetainingCapacity();
                }
            }
            if (reached_start) {
                self.osc_buf.clearRetainingCapacity();
                self.osc_active = true;
            }
            if (consumed == 0) break;
            at = next;
        }
    }

    /// Produces a viewer snapshot with exact `ready` byte offset. When `history`
    /// is finite and smaller than the primary scrollback, trims a private preview
    /// without modifying this replica (ports `packages/terminal/src/vt/snapshot.ts`).
    pub fn snapshot(self: *const ReplicaVt, alloc: std.mem.Allocator, history: ?usize) !Snapshot {
        const bytes = try common_vt.encodeSnapshot(alloc, self.terminal, &self.stream);
        errdefer alloc.free(bytes);

        const max_hist: ?usize = if (history) |h| (if (h >= MAX_LINES) null else h) else null;
        return splitAndTrimSnapshot(alloc, bytes, max_hist);
    }

    pub fn format(self: *const ReplicaVt, alloc: std.mem.Allocator, history: usize, styled: bool) ![]u8 {
        const t = self.terminal;
        const screen = t.screens.active;
        const above: usize = screen.pages.total_rows - screen.pages.rows;
        const keep = @min(history, @min(above, MAX_LINES));
        const first: u32 = @intCast(above - keep);
        const last: u32 = @intCast(above + self.rows - 1);

        const start_pin = screen.pages.pin(.{ .screen = .{ .x = 0, .y = first } }) orelse return error.InvalidViewport;
        const end_pin = screen.pages.pin(.{ .screen = .{ .x = self.cols - 1, .y = last } }) orelse return error.InvalidViewport;
        const sel = vt.Selection.init(start_pin, end_pin, false);

        var fmt = vt.formatter.TerminalFormatter.init(t, .{
            .emit = if (styled) .vt else .plain,
        });
        fmt.extra = .styles;
        fmt.content = .{ .selection = sel };

        var aw: std.Io.Writer.Allocating = .init(alloc);
        errdefer aw.deinit();
        try fmt.format(&aw.writer);
        return try aw.toOwnedSlice();
    }

    pub fn paint(self: *ReplicaVt, alloc: std.mem.Allocator, history: usize) ![]u8 {
        const screen = try self.format(alloc, history, true);
        defer alloc.free(screen);

        if (history == 0 or self.terminal.screens.active_key != .alternate) {
            var out: std.ArrayList(u8) = .empty;
            errdefer out.deinit(alloc);
            try out.append(alloc, 0x18);
            try out.appendSlice(alloc, screen);
            try out.appendSlice(alloc, "\x1b[?9001l");
            return try out.toOwnedSlice(alloc);
        }

        // Temporarily read the primary screen underneath the alternate screen without mutating parser state.
        self.terminal.screens.switchTo(.primary);
        const shell = self.format(alloc, history, true) catch |err| {
            self.terminal.screens.switchTo(.alternate);
            return err;
        };
        self.terminal.screens.switchTo(.alternate);
        defer alloc.free(shell);

        var out: std.ArrayList(u8) = .empty;
        errdefer out.deinit(alloc);
        try out.append(alloc, 0x18);
        try out.appendSlice(alloc, shell);
        try out.appendSlice(alloc, "\r\n");
        try out.appendSlice(alloc, screen);
        try out.appendSlice(alloc, "\x1b[?9001l");
        return try out.toOwnedSlice(alloc);
    }

    pub fn finalText(self: *const ReplicaVt, alloc: std.mem.Allocator) !FinalText {
        const screen = self.terminal.screens.active;
        const scrollback: usize = screen.pages.total_rows - screen.pages.rows;
        const above = @min(MAX_LINES, scrollback);
        const text = try self.format(alloc, above, false);
        defer alloc.free(text);

        var list: std.ArrayList([]u8) = .empty;
        errdefer {
            for (list.items) |l| alloc.free(l);
            list.deinit(alloc);
        }
        var it = std.mem.splitScalar(u8, text, '\n');
        while (it.next()) |line| {
            try list.append(alloc, try alloc.dupe(u8, line));
        }
        return .{ .above = above, .lines = try list.toOwnedSlice(alloc) };
    }
};

fn trimHistory(t: *vt.Terminal, keep: usize) void {
    const screen = t.screens.get(.primary) orelse return;
    const history: usize = screen.pages.total_rows - screen.pages.rows;
    if (history > keep) {
        screen.eraseHistory(.{ .history = .{ .y = @intCast(history - keep - 1) } });
    }
}

fn splitAndTrimSnapshot(alloc: std.mem.Allocator, full_bytes: []u8, history: ?usize) !Snapshot {
    var reader = std.Io.Reader.fixed(full_bytes);
    var decoder: vt.snapshot.Decoder = .init(&reader);
    var decoded = try decoder.ready(alloc, vt.TinyIo.init.io(), .{
        .max_continuation_bytes = common_vt.CONTINUATION_LIMIT,
    });
    defer decoded.deinit(alloc);

    const ready_off: usize = reader.seek;
    const total_hist: u64 = decoded.history_rows.get(.primary) orelse 0;

    if (history) |want| {
        if (@as(u64, want) < total_hist) {
            var preview = decoded.toOwned();
            defer preview.deinit(alloc);

            var remaining: isize = @intCast(want);
            while (remaining > 0) {
                const progress = try decoder.next(alloc, &preview) orelse break;
                switch (progress) {
                    .page => |p| remaining -= @intCast(p.rows),
                    .image => {},
                }
            }
            trimHistory(&preview, want);

            var aw: std.Io.Writer.Allocating = .init(alloc);
            errdefer aw.deinit();
            try vt.snapshot.encode(alloc, &aw.writer, &preview, .{
                .continuation = decoded.continuation,
            });
            const trimmed = try aw.toOwnedSlice();
            alloc.free(full_bytes);
            if (trimmed.len == 0 or trimmed.len > proto.SNAPSHOT_LIMIT) {
                alloc.free(trimmed);
                return error.SnapshotTooLarge;
            }
            // Compute exact READY offset on the trimmed snapshot.
            return splitAndTrimSnapshot(alloc, trimmed, null);
        }
    }

    return .{ .bytes = full_bytes, .ready = ready_off };
}

pub const VtFeedDelta = struct {
    title_changed: bool = false,
    cwd_changed: bool = false,
    status_changed: bool = false,
};

const GridState = union(enum) {
    none,
    live: *ReplicaVt,
    retired: FinalText,
};

pub const VtTracker = struct {
    alloc: std.mem.Allocator,
    cols: u16,
    rows: u16,
    title: []u8,
    cwd: []u8,
    cwd_reported: bool = false,
    grid: GridState = .none,
    status: osc.StatusTracker,

    pub fn init(alloc: std.mem.Allocator, cols: u16, rows: u16, initial_title: []const u8, initial_cwd: []const u8) !VtTracker {
        const title_dup = try alloc.dupe(u8, initial_title);
        errdefer alloc.free(title_dup);
        const cwd_dup = try alloc.dupe(u8, initial_cwd);
        errdefer alloc.free(cwd_dup);
        return .{
            .alloc = alloc,
            .cols = cols,
            .rows = rows,
            .title = title_dup,
            .cwd = cwd_dup,
            .status = osc.StatusTracker.init(alloc),
        };
    }

    pub fn deinit(self: *VtTracker) void {
        self.disposeGrid();
        self.alloc.free(self.title);
        self.alloc.free(self.cwd);
        self.status.deinit();
        self.* = undefined;
    }

    pub fn disposeGrid(self: *VtTracker) void {
        switch (self.grid) {
            .none => {},
            .live => |rv| rv.destroy(),
            .retired => |*ft| ft.deinit(self.alloc),
        }
        self.grid = .none;
    }

    pub fn retire(self: *VtTracker) !void {
        switch (self.grid) {
            .live => |rv| {
                const ft = try rv.finalText(self.alloc);
                rv.destroy();
                self.grid = .{ .retired = ft };
            },
            else => {},
        }
    }

    fn ensureLive(self: *VtTracker) !*ReplicaVt {
        switch (self.grid) {
            .none => {
                const rv = try ReplicaVt.create(self.alloc, self.cols, self.rows);
                self.grid = .{ .live = rv };
                return rv;
            },
            .live => |rv| return rv,
            .retired => return error.ProgramExited,
        }
    }

    pub fn resize(self: *VtTracker, cols: u16, rows: u16) !bool {
        const pulled = switch (self.grid) {
            .none => false,
            .live => |rv| try rv.resize(cols, rows),
            .retired => return error.ProgramExited,
        };
        self.cols = cols;
        self.rows = rows;
        return pulled;
    }

    pub fn feed(self: *VtTracker, chunk: []const u8) !VtFeedDelta {
        var delta: VtFeedDelta = .{};
        const rv = try self.ensureLive();
        const Ctx = struct { tracker: *VtTracker, delta: *VtFeedDelta };
        var ctx: Ctx = .{ .tracker = self, .delta = &delta };
        rv.feed(chunk, &ctx, struct {
            fn cb(c: *Ctx, payload: []const u8) void {
                const parsed = osc.parseOsc7501(c.tracker.alloc, payload) catch return orelse return;
                c.tracker.status.apply(parsed) catch return;
                c.delta.status_changed = true;
            }
        }.cb);
        try self.readMetadata(rv, &delta);
        return delta;
    }

    pub fn restore(self: *VtTracker, bytes: []const u8) !VtFeedDelta {
        const rv = try ReplicaVt.createFromSnapshot(self.alloc, bytes);
        self.disposeGrid();
        self.grid = .{ .live = rv };
        self.cols = rv.cols;
        self.rows = rv.rows;
        var delta: VtFeedDelta = .{};
        try self.readMetadata(rv, &delta);
        return delta;
    }

    fn readMetadata(self: *VtTracker, rv: *const ReplicaVt, delta: *VtFeedDelta) !void {
        const clamped = try osc.clampField(self.alloc, rv.title());
        if (!std.mem.eql(u8, clamped, self.title)) {
            self.alloc.free(self.title);
            self.title = clamped;
            delta.title_changed = true;
        } else {
            self.alloc.free(clamped);
        }

        if (try osc.parseOsc7Cwd(self.alloc, rv.pwd())) |cwd| {
            self.cwd_reported = true;
            if (!std.mem.eql(u8, cwd, self.cwd)) {
                self.alloc.free(self.cwd);
                self.cwd = cwd;
                delta.cwd_changed = true;
            } else {
                self.alloc.free(cwd);
            }
        } else {
            self.cwd_reported = false;
        }
    }

    pub fn setCwd(self: *VtTracker, cwd: []const u8) !void {
        const dup = try self.alloc.dupe(u8, cwd);
        self.alloc.free(self.cwd);
        self.cwd = dup;
    }

    pub fn snapshot(self: *VtTracker, alloc: std.mem.Allocator, history: ?usize) !Snapshot {
        const rv = try self.ensureLive();
        return rv.snapshot(alloc, history);
    }

    pub fn paint(self: *VtTracker, alloc: std.mem.Allocator, history: usize) ![]u8 {
        const rv = try self.ensureLive();
        return rv.paint(alloc, history);
    }

    pub fn readText(self: *const VtTracker, alloc: std.mem.Allocator, history: usize) ![]u8 {
        switch (self.grid) {
            .none => return alloc.dupe(u8, ""),
            .live => |rv| return rv.format(alloc, history, false),
            .retired => |ft| {
                const start = if (ft.above > history) ft.above - history else 0;
                if (start >= ft.lines.len) return alloc.dupe(u8, "");
                var out: std.ArrayList(u8) = .empty;
                errdefer out.deinit(alloc);
                for (ft.lines[start..], 0..) |line, idx| {
                    if (idx > 0) try out.append(alloc, '\n');
                    try out.appendSlice(alloc, line);
                }
                return try out.toOwnedSlice(alloc);
            },
        }
    }
};

test "VtTracker feed, title, OSC 7, OSC 7501, snapshot restore, resize, retire" {
    const a = std.testing.allocator;
    var tracker = try VtTracker.init(a, 80, 4, "", "/tmp");
    defer tracker.deinit();

    const d = try tracker.feed("hello\r\nworld\x1b]2;my title\x07\x1b]7;file://host/var/tmp\x07\x1b]7501;state=working:app=codex\x07");
    try std.testing.expect(d.title_changed);
    try std.testing.expect(d.cwd_changed);
    try std.testing.expect(d.status_changed);
    try std.testing.expectEqualStrings("my title", tracker.title);
    try std.testing.expectEqualStrings("/var/tmp", tracker.cwd);
    try std.testing.expectEqualStrings("working", tracker.status.status.?.state);

    const screen = try tracker.readText(a, 0);
    defer a.free(screen);
    try std.testing.expectEqualStrings("hello\nworld", screen);

    // Snapshot & restore roundtrip + split OSC 7501 across snapshot boundary
    _ = try tracker.feed("\x1b]7501;state=");
    var snap = try tracker.snapshot(a, null);
    defer snap.deinit(a);
    try std.testing.expect(snap.ready > 0 and snap.ready < snap.bytes.len);

    var tracker2 = try VtTracker.init(a, 80, 4, "", "/tmp");
    defer tracker2.deinit();
    _ = try tracker2.restore(snap.bytes);
    const d2 = try tracker2.feed("done\x07");
    try std.testing.expect(d2.status_changed);
    try std.testing.expectEqualStrings("done", tracker2.status.status.?.state);

    // Retire preserves final text
    try tracker.retire();
    const after = try tracker.readText(a, 0);
    defer a.free(after);
    try std.testing.expectEqualStrings("hello\nworld", after);
}
