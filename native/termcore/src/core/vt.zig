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
        const max_hist: ?usize = if (history) |h| (if (h >= MAX_LINES) null else h) else null;
        const primary_hist: usize = if (self.terminal.screens.get(.primary)) |ps|
            ps.pages.total_rows - ps.pages.rows
        else
            0;

        // Full-snapshot fast path: 1 encode, 0 decodes, 0 copies.
        if (max_hist == null or max_hist.? >= primary_hist) {
            const bytes = try common_vt.encodeSnapshot(alloc, self.terminal, &self.stream);
            errdefer alloc.free(bytes);
            const ready = try findReadyOffset(bytes);
            return .{ .bytes = bytes, .ready = ready };
        }

        // Bounded-history trim path: encode only the newest K history pages needed
        // to cover `want` rows, decode + trim the private preview, re-encode with
        // exact `screen.header.history_rows == want`, and locate READY zero-alloc.
        const want = max_hist.?;
        const bounded = try encodeBoundedHistorySnapshot(alloc, self.terminal, &self.stream, want);
        defer alloc.free(bounded);
        return trimBoundedSnapshot(alloc, bounded, want);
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

/// Zero-allocation scanner walking Ghostty snapshot envelope and record headers
/// to return the exact byte offset immediately after the `READY` marker record.
pub fn findReadyOffset(bytes: []const u8) !usize {
    var reader = std.Io.Reader.fixed(bytes);
    try vt.snapshot.envelope.decode(&reader);
    while (reader.seek < bytes.len) {
        const header = try vt.snapshot.record.Header.decode(&reader);
        if (header.tag == .ready) {
            try vt.snapshot.checkpoint.decode(.ready, &reader, header);
            return reader.seek;
        }
        if (header.tag == .finish) return error.UnexpectedRecordTag;
        try reader.discardAll(header.payload_len);
    }
    return error.EndOfStream;
}

/// Encodes a valid Ghostty snapshot containing the full active screens and
/// continuation, plus ONLY the newest `K` primary history pages required so
/// `overlap_rows + collected_rows >= want` (typically 0..2 pages instead of
/// the entire 2000-row scrollback). Never mutates `terminal`.
fn encodeBoundedHistorySnapshot(
    alloc: std.mem.Allocator,
    terminal: *const vt.Terminal,
    stream: *const vt.TerminalStream,
    want: usize,
) ![]u8 {
    var cont_aw: std.Io.Writer.Allocating = .init(alloc);
    defer cont_aw.deinit();

    if (stream.continuation == null and stream.ground()) {
        // Untracked ground stream needs no continuation bytes.
    } else {
        try stream.writeContinuation(&cont_aw.writer);
    }
    const cont_bytes = cont_aw.written();
    const cont: vt.snapshot.Continuation = if (cont_bytes.len == 0) .ground else .{ .bytes = cont_bytes };
    try vt.snapshot.continuation.validate(cont);

    var snap_aw: std.Io.Writer.Allocating = .init(alloc);
    errdefer snap_aw.deinit();

    var stack_alloc_buf: [512]u8 = undefined;
    var stack_alloc: std.heap.BufferFirstAllocator = .init(&stack_alloc_buf, alloc);
    var rec_writer: vt.snapshot.record.Writer = .init(stack_alloc.allocator(), &snap_aw.writer);
    defer rec_writer.deinit();

    try vt.snapshot.envelope.encode(rec_writer.writer());
    try vt.snapshot.terminal.encode(terminal, &rec_writer);
    for (std.enums.values(vt.ScreenSet.Key)) |key| {
        const s = terminal.screens.get(key) orelse continue;
        try vt.snapshot.screen.encode(s, key, &rec_writer);
    }
    try vt.snapshot.continuation.encode(cont, &rec_writer);
    try vt.snapshot.checkpoint.encode(.ready, &rec_writer);

    for (std.enums.values(vt.ScreenSet.Key)) |key| {
        const s = terminal.screens.get(key) orelse continue;
        if (key != .primary) {
            try vt.snapshot.history.encode(s, key, &rec_writer, null);
            continue;
        }
        const active_top = s.pages.getTopLeft(.active);
        var collected_rows: usize = active_top.y;
        var page_count: u32 = 0;
        var node = active_top.node.prev;
        while (collected_rows < want) {
            const cur = node orelse break;
            collected_rows += cur.rows();
            page_count = std.math.add(u32, page_count, 1) catch return error.PageCountOverflow;
            node = cur.prev;
        }
        {
            const payload = rec_writer.begin(.history);
            errdefer rec_writer.cancel();
            const hdr: vt.snapshot.history.Header = .{
                .key = key,
                .page_count = page_count,
            };
            try hdr.encode(payload);
            try rec_writer.finish();
        }
        var enc_node = active_top.node.prev;
        var emitted: u32 = 0;
        while (emitted < page_count) : (emitted += 1) {
            const cur = enc_node.?;
            var preserved = try cur.pagePreservingState(alloc);
            defer preserved.deinit();
            try vt.snapshot.page.encode(preserved.page(), &rec_writer);
            enc_node = cur.prev;
        }
    }

    try vt.snapshot.checkpoint.encode(.finish, &rec_writer);
    const bytes = try snap_aw.toOwnedSlice();
    if (bytes.len == 0 or bytes.len > proto.SNAPSHOT_LIMIT) {
        alloc.free(bytes);
        return error.SnapshotTooLarge;
    }
    return bytes;
}

fn trimBoundedSnapshot(alloc: std.mem.Allocator, bounded_bytes: []const u8, want: usize) !Snapshot {
    var reader = std.Io.Reader.fixed(bounded_bytes);
    var decoder: vt.snapshot.Decoder = .init(&reader);
    var decoded = try decoder.ready(alloc, vt.TinyIo.init.io(), .{
        .max_continuation_bytes = common_vt.CONTINUATION_LIMIT,
    });
    defer decoded.deinit(alloc);

    var preview = decoded.toOwned();
    defer preview.deinit(alloc);

    while (try decoder.next(alloc, &preview)) |_| {}
    trimHistory(&preview, want);

    var aw: std.Io.Writer.Allocating = .init(alloc);
    errdefer aw.deinit();
    try vt.snapshot.encode(alloc, &aw.writer, &preview, .{
        .continuation = decoded.continuation,
    });
    const trimmed = try aw.toOwnedSlice();
    errdefer alloc.free(trimmed);
    if (trimmed.len == 0 or trimmed.len > proto.SNAPSHOT_LIMIT) {
        return error.SnapshotTooLarge;
    }
    const ready_off = try findReadyOffset(trimmed);
    return .{ .bytes = trimmed, .ready = ready_off };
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

const TestAction = union(enum) {
    feed: []const u8,
    resize: struct { cols: u16, rows: u16 },
};

fn runVt(alloc: std.mem.Allocator, cols: u16, rows: u16, actions: []const TestAction, split: bool) !VtTracker {
    var tr = try VtTracker.init(alloc, cols, rows, "", "/tmp");
    errdefer tr.deinit();
    for (actions) |act| {
        switch (act) {
            .feed => |bytes| {
                if (split) {
                    for (bytes) |b| _ = try tr.feed(&.{b});
                } else {
                    _ = try tr.feed(bytes);
                }
            },
            .resize => |sz| _ = try tr.resize(sz.cols, sz.rows),
        }
    }
    return tr;
}

fn expectScreen(cols: u16, rows: u16, actions: []const TestAction, split: bool, expected: []const u8) !void {
    const a = std.testing.allocator;
    var tr = try runVt(a, cols, rows, actions, split);
    defer tr.deinit();
    const got = try tr.readText(a, 0);
    defer a.free(got);
    try std.testing.expectEqualStrings(expected, got);
}

test "VtTracker control sequences, private CSI, DCS/APC/PM/SOS BEL, DECSTBM, REP, tabs, pending wrap" {
    const a = std.testing.allocator;

    // History paint behind alternate screen without disturbing pending escape sequence.
    {
        var tr = try runVt(a, 30, 3, &.{.{ .feed = "older\r\nsaved\r\nshell\r\nprompt\r\nready\x1b[?1049h\x1b[Heditor\x1b[2;" }}, false);
        defer tr.deinit();
        const painted = try tr.paint(a, 1);
        defer a.free(painted);
        var replay = try runVt(a, 30, 3, &.{.{ .feed = painted }}, false);
        defer replay.deinit();
        const rtxt = try replay.readText(a, 10);
        defer a.free(rtxt);
        try std.testing.expectEqualStrings("saved\nshell\nprompt\nready\neditor", rtxt);

        const s0 = try tr.readText(a, 0);
        defer a.free(s0);
        try std.testing.expectEqualStrings("editor", s0);
        _ = try tr.feed("3H!");
        const s1 = try tr.readText(a, 0);
        defer a.free(s1);
        try std.testing.expectEqualStrings("editor\n  !", s1);
        _ = try tr.feed("\x1b[?1049l");
        const s2 = try tr.readText(a, 10);
        defer a.free(s2);
        try std.testing.expectEqualStrings("older\nsaved\nshell\nprompt\nready", s2);
    }

    // Kitty keyboard, private prefixes, intermediates, BEL inside DCS/APC/PM/SOS, nested ESC.
    for ([_]bool{ false, true }) |split| {
        try expectScreen(10, 5, &.{.{ .feed = "hello\x1b[>1uworld" }}, split, "helloworld");
        try expectScreen(10, 5, &.{.{ .feed = "hello\x1b[<1uworld" }}, split, "helloworld");
        try expectScreen(10, 5, &.{.{ .feed = "hello\x1b[=0;1uworld" }}, split, "helloworld");
        try expectScreen(10, 5, &.{.{ .feed = "hello\x1b[1G\x1b[#Pworld" }}, split, "world");
        try expectScreen(10, 5, &.{.{ .feed = "hello\x1b[1G\x1b[ @X" }}, split, "Xello");
        try expectScreen(10, 5, &.{.{ .feed = "A\r\nB\r\nC\x1b[1;1;1;1;1T" }}, split, "A\nB\nC");
        try expectScreen(10, 3, &.{.{ .feed = "A\x1bPfoo\x07bar\x1b\\B" }}, split, "AB");
        try expectScreen(10, 3, &.{.{ .feed = "A\x1b_foo\x07bar\x1b\\B" }}, split, "AB");
        try expectScreen(10, 3, &.{.{ .feed = "A\x1b^foo\x07bar\x1b\\B" }}, split, "AB");
        try expectScreen(10, 3, &.{.{ .feed = "A\x1bXfoo\x07bar\x1b\\B" }}, split, "AB");
        try expectScreen(10, 3, &.{.{ .feed = "A\x1b]2;hi\x1b\x1b\\B" }}, split, "AB");
        try expectScreen(10, 3, &.{.{ .feed = "abc\x1b\x1b[1GX" }}, split, "Xbc");
        try expectScreen(10, 3, &.{.{ .feed = "abc\x1b[1\rGX" }}, split, "Xbc");
    }

    // DECSTBM, DECOM, IL/DL/SU/SD/RI/IND/NEL, DECSTR.
    try expectScreen(10, 5, &.{.{ .feed = "HDR\r\nL1\r\nL2\r\nL3\r\nFTR\x1b[2;4r\x1b[4;1H\r\nL4" }}, false, "HDR\nL2\nL3\nL4\nFTR");
    try expectScreen(10, 5, &.{.{ .feed = "HDR\r\nL1\r\nL2\r\nL3\r\nFTR\x1b[2;4r\x1b[2;1H\x1bMNEW" }}, false, "HDR\nNEW\nL1\nL2\nFTR");
    try expectScreen(10, 5, &.{.{ .feed = "HDR\r\nL1\r\nL2\r\nL3\r\nFTR\x1b[2;4r\x1b[2;1H\x1b[1LINS" }}, false, "HDR\nINS\nL1\nL2\nFTR");
    try expectScreen(10, 5, &.{.{ .feed = "HDR\r\nL1\r\nL2\r\nL3\r\nFTR\x1b[2;4r\x1b[2;1H\x1b[1M" }}, false, "HDR\nL2\nL3\n\nFTR");
    try expectScreen(10, 5, &.{.{ .feed = "HDR\r\nL1\r\nL2\r\nL3\r\nFTR\x1b[2;4r\x1b[1S\x1b[2;1HX" }}, false, "HDR\nX2\nL3\n\nFTR");
    try expectScreen(10, 5, &.{.{ .feed = "HDR\r\nL1\r\nL2\r\nL3\r\nFTR\x1b[2;4r\x1b[1;1H\x1b[1L" }}, false, "HDR\nL1\nL2\nL3\nFTR");
    try expectScreen(10, 5, &.{.{ .feed = "HDR\r\nL1\r\nL2\r\nL3\r\nFTR\x1b[2;4r\x1b[?6h\x1b[1;1HX\x1b[10;1HY" }}, false, "HDR\nX1\nL2\nY3\nFTR");
    try expectScreen(10, 5, &.{.{ .feed = "\x1b[2;4r\x1b[3;1H\x1b[5AX" }}, false, "\nX");
    try expectScreen(10, 5, &.{.{ .feed = "\x1b[2;4r\x1b[3;1H\x1b[5BX" }}, false, "\n\n\nX");
    try expectScreen(10, 5, &.{.{ .feed = "1\r\n2\r\n3\x1b[4;2rX" }}, false, "1\n2\n3X");
    {
        var tr = try runVt(a, 10, 3, &.{.{ .feed = "A\r\nB\r\nC\x1b[2;3r\x1b[1S" }}, false);
        defer tr.deinit();
        const txt = try tr.readText(a, 10);
        defer a.free(txt);
        try std.testing.expectEqualStrings("A\nC", txt);
    }
    try expectScreen(10, 5, &.{.{ .feed = "\x1b[2;4r\x1b[?6h\x1b[?7l\x1b[!p1234567890AB" }}, false, "\n1234567890\nAB");
    try expectScreen(10, 5, &.{.{ .feed = "ab\x1bDc\x1bEd" }}, false, "ab\n  c\nd");

    // REP, HPA/HPR/VPR, IRM, LNM, tab stops, DEC Special Graphics.
    try expectScreen(10, 3, &.{.{ .feed = "-\x1b[5bX" }}, false, "------X");
    try expectScreen(10, 3, &.{.{ .feed = "中\x1b[2bX" }}, false, "中中中X");
    try expectScreen(10, 3, &.{.{ .feed = "e\xcc\x81\x1b[3b" }}, false, "e\xcc\x81eee");
    try expectScreen(10, 5, &.{.{ .feed = "abcde\x1b[2`X\x1b[2aY\x1b[2eZ" }}, false, "aXcdY\n\n     Z");
    try expectScreen(10, 3, &.{.{ .feed = "abcd\x1b[2G\x1b[4hXY\x1b[4l" }}, false, "aXYbcd");
    try expectScreen(10, 3, &.{.{ .feed = "\x1b[20hab\ncd" }}, false, "ab\ncd");
    try expectScreen(12, 3, &.{.{ .feed = "\x1b[3g\x1b[4G\x1bH\x1b[9G\x1bH\x1b[1Ga\tb\tc\x1b[ZX" }}, false, "a  b    X");
    try expectScreen(10, 3, &.{.{ .feed = "\x1b(0lqqk\x1b(B" }}, false, "┌──┐");
    try expectScreen(10, 3, &.{.{ .feed = "\x1b)0\x0elqqk\x0flqqk" }}, false, "┌──┐lqqk");

    // Pending wrap, alt-1049 saved cursor, emoji grapheme clusters, EL wrap flags.
    try expectScreen(10, 3, &.{.{ .feed = "1234567890\tX" }}, false, "1234567890\nX");
    try expectScreen(10, 3, &.{.{ .feed = "L1\r\n1234567890\x1bMX" }}, false, "L1       X\n1234567890");
    try expectScreen(10, 3, &.{.{ .feed = "1234567890\x1bDX" }}, false, "1234567890\n         X");
    try expectScreen(10, 3, &.{.{ .feed = "ab\x1b7cd\x1b[?1049hX\x1b[?1049l\x1b8Y" }}, false, "abcdY");
    try expectScreen(10, 3, &.{.{ .feed = "1\xef\xb8\x8f\xe2\x83\xa3X\x1b[3GY" }}, false, "1\xef\xb8\x8f\xe2\x83\xa3Y");
    try expectScreen(10, 3, &.{.{ .feed = "👨‍👩‍👧‍👦X\x1b[3GY" }}, false, "👨‍👩‍👧‍👦Y");
    try expectScreen(10, 3, &.{.{ .feed = "🏳️‍🌈X\x1b[3GY" }}, false, "🏳️‍🌈Y");
    try expectScreen(6, 3, &.{ .{ .feed = "0123456789\x1b[1;3H\x1b[1K" }, .{ .resize = .{ .cols = 10, .rows = 3 } } }, false, "   3456789");
    try expectScreen(6, 3, &.{ .{ .feed = "0123456789\x1b[1;3H\x1b[0K" }, .{ .resize = .{ .cols = 10, .rows = 3 } } }, false, "01\n6789");
}

test "VtTracker narrow grids, 1x1 resize roundtrip, retire depth, scrollback bounds, erase & reflow" {
    const a = std.testing.allocator;
    for ([_]bool{ false, true }) |split| {
        try expectScreen(1, 5, &.{.{ .feed = "a中b" }}, split, "a\n\nb");
        try expectScreen(1, 5, &.{.{ .feed = "中b" }}, split, "\nb");
        try expectScreen(1, 5, &.{.{ .feed = "\x1b[?7la中" }}, split, "");
        try expectScreen(1, 5, &.{.{ .feed = "\x1b[?7la中b" }}, split, "b");
        try expectScreen(1, 5, &.{.{ .feed = "abcd" }}, split, "a\nb\nc\nd");
        try expectScreen(2, 5, &.{.{ .feed = "a中b文c" }}, split, "a\n中\nb\n文\nc");
        try expectScreen(3, 5, &.{.{ .feed = "ab中文c" }}, split, "ab\n中\n文c");
        try expectScreen(5, 1, &.{.{ .feed = "hello\r\nworld" }}, split, "world");
        try expectScreen(5, 1, &.{.{ .feed = "12345678" }}, split, "678");
    }

    try expectScreen(10, 5, &.{ .{ .feed = "hello world" }, .{ .resize = .{ .cols = 1, .rows = 1 } }, .{ .resize = .{ .cols = 10, .rows = 5 } } }, false, "hello worl\nd");
    try expectScreen(10, 5, &.{ .{ .feed = "1234567890ABCD" }, .{ .resize = .{ .cols = 4, .rows = 2 } }, .{ .resize = .{ .cols = 10, .rows = 5 } } }, false, "1234567890\nABCD");
    try expectScreen(10, 5, &.{ .{ .feed = "L1\r\nL2\r\nL3\r\nL4\r\nL5" }, .{ .resize = .{ .cols = 10, .rows = 2 } }, .{ .resize = .{ .cols = 10, .rows = 5 } } }, false, "L1\nL2\nL3\nL4\nL5");
    try expectScreen(10, 3, &.{ .{ .feed = "L1\r\nL2\r\nL3\r\nL4\r\nL5\x1b[1;1H" }, .{ .resize = .{ .cols = 10, .rows = 5 } } }, false, "L3\nL4\nL5");

    // Drained/retired terminal answers text reads identically at every history depth.
    for ([_][]const u8{ "end", "\r\n\r\n", "\x1b[2J", "\x1b[?1049h\x1b[Halt" }) |tail| {
        var tr = try runVt(a, 6, 3, &.{ .{ .feed = "0\r\n1234567890\r\n\r\n2\r\n3\r\n4\r\n5\r\n" }, .{ .feed = tail } }, false);
        defer tr.deinit();
        const depths = [_]usize{ 0, 1, 2, 3, 4, 20 };
        var before: [depths.len][]u8 = undefined;
        for (depths, 0..) |d, idx| before[idx] = try tr.readText(a, d);
        defer for (before) |b| a.free(b);
        try tr.retire();
        for (depths, 0..) |d, idx| {
            const after = try tr.readText(a, d);
            defer a.free(after);
            try std.testing.expectEqualStrings(before[idx], after);
        }
    }

    // Scrollback bounds + passive alt-screen read omits primary scrollback.
    {
        var tr = try VtTracker.init(a, 100, 4, "", "/tmp");
        defer tr.deinit();
        const long_line = @as([100]u8, @splat('x')) ++ "\r\n".*;
        for (0..6000) |_| _ = try tr.feed(&long_line);
        const all = try tr.readText(a, 5000);
        defer a.free(all);
        var line_count: usize = 1;
        for (all) |ch| {
            if (ch == '\n') line_count += 1;
        }
        try std.testing.expect(line_count <= 2004 and line_count > 1000);

        _ = try tr.feed("\x1b[?1049h\x1b[HALT");
        const alt = try tr.readText(a, 100);
        defer a.free(alt);
        try std.testing.expectEqualStrings("ALT", alt);
    }

    // Ring wrap order + erase scrollback (CSI 3 J) + soft-vs-hard wrap reflow.
    {
        var tr = try VtTracker.init(a, 12, 2, "", "/tmp");
        defer tr.deinit();
        var buf: std.ArrayList(u8) = .empty;
        defer buf.deinit(a);
        for (0..2010) |i| {
            if (i > 0) try buf.appendSlice(a, "\r\n");
            try buf.print(a, "{d}", .{i});
        }
        _ = try tr.feed(buf.items);
        const last4 = try tr.readText(a, 2);
        defer a.free(last4);
        try std.testing.expectEqualStrings("2006\n2007\n2008\n2009", last4);
        _ = try tr.feed("\x1b[3J");
        const cleared = try tr.readText(a, 5000);
        defer a.free(cleared);
        try std.testing.expectEqualStrings("2008\n2009", cleared);
        _ = try tr.feed("\r\n2010");
        const appended = try tr.readText(a, 5000);
        defer a.free(appended);
        try std.testing.expectEqualStrings("2008\n2009\n2010", appended);
    }
    {
        var tr = try VtTracker.init(a, 10, 6, "", "/tmp");
        defer tr.deinit();
        _ = try tr.feed("0123456789ABCDE\r\nnext");
        _ = try tr.resize(6, 6);
        const r1 = try tr.readText(a, 0);
        defer a.free(r1);
        try std.testing.expectEqualStrings("012345\n6789AB\nCDE\nnext", r1);
        _ = try tr.resize(20, 6);
        const r2 = try tr.readText(a, 0);
        defer a.free(r2);
        try std.testing.expectEqualStrings("0123456789ABCDE\nnext", r2);
        _ = try tr.feed("!");
        const r3 = try tr.readText(a, 0);
        defer a.free(r3);
        try std.testing.expectEqualStrings("0123456789ABCDE\nnext!", r3);
    }
}

test "VtTracker real program transcripts (vim, tmux/htop, git diff, codex/claude TUI, readline)" {
    const cases = [_]struct { cols: u16, rows: u16, actions: []const TestAction, expected: []const u8 }{
        .{
            .cols = 20,
            .rows = 5,
            .actions = &.{
                .{ .feed = "$ vim notes.txt\r\n" },
                .{ .feed = "\x1b[?1049h\x1b[2J\x1b[1;1Hline 1\r\nline 2\r\nline 3\r\nline 4\r\n\x1b[7m-- NORMAL --\x1b[27m\x1b[1;4r\x1b[4;1H\r\nline 5\x1b[1;1H\x1bMline 0" },
            },
            .expected = "line 0\nline 2\nline 3\nline 4\n-- NORMAL --",
        },
        .{
            .cols = 18,
            .rows = 5,
            .actions = &.{
                .{ .feed = "\x1b[2J\x1b[1;1H\x1b[1;36mCPU\x1b[0m [\x1b[32m|\x1b[4b\x1b[0m   50%]\r\n\x1b(0lq\x1b[15bk\x1b(B\r\nPID  CMD\r\n101  node\r\n\x1b[7m[0] main  12:00   \x1b[0m\x1b[3;4r\x1b[4;1H\r\n102  bun" },
            },
            .expected = "CPU [|||||   50%]\n┌────────────────┐\n101  node\n102  bun\n[0] main  12:00",
        },
        .{
            .cols = 18,
            .rows = 5,
            .actions = &.{
                .{ .feed = "\x1b[1mdiff --git a/x b/x\x1b[0m\r\n\x1b[36m@@ -1,2 +1,2 @@\x1b[0m\r\n\x1b[31m-old value foo bar\x1b[0m\r\n\x1b[32m+new value \x1b]8;;https://example.com\x1b\\baz\x1b]8;;\x1b\\ qux\x1b[0m" },
            },
            .expected = "diff --git a/x b/x\n@@ -1,2 +1,2 @@\n-old value foo bar\n+new value baz qux",
        },
        .{
            .cols = 16,
            .rows = 5,
            .actions = &.{
                .{ .feed = "\x1b]133;A\x07\x1b[>1u\x1b[?2026h╭─\x1b[1mAgent\x1b[0m─\x1b[6b╮\r\n│ ⠋ 思考中...\x1b[16G│\r\n│ 已完成检查中文显示│\r\n╰─\x1b[12b╯\x1b[?2026l\x1b[<1u\x1b_app-meta\x07ignored\x1b\\\x1b]133;D;0\x07" },
            },
            .expected = "╭─Agent───────╮\n│ ⠋ 思考中...  │\n│ 已完成检查中文\n显示│\n╰─────────────╯",
        },
        .{
            .cols = 20,
            .rows = 3,
            .actions = &.{
                .{ .feed = "$ echo helo\x1b[10G\x1b[4hl\x1b[4l\x1b[12G world\x1b[13G\x1b[1@\x1b[13G!\r\na\tb\tc\x1b[1G\x1b[2X" },
            },
            .expected = "$ echo hell !world\n        b       c",
        },
    };
    for (cases) |tc| {
        for ([_]bool{ false, true }) |split| {
            try expectScreen(tc.cols, tc.rows, tc.actions, split, tc.expected);
        }
    }
}

test "VtTracker reattachment: RIS reset, both-screens TUI, resized wrap, and byte-split checkpoint" {
    const a = std.testing.allocator;

    // 1. RIS (\x1bc) clears restored title and cwd_reported after split OSC 7501.
    {
        var live = try VtTracker.init(a, 80, 24, "", "/tmp");
        defer live.deinit();
        var next = try VtTracker.init(a, 1, 1, "", "/tmp");
        defer next.deinit();
        _ = try live.feed("\x1b]0;editor\x07\x1b]7;file://host/tmp/path%20here\x07\x1b]7501;state=w");
        var snap = try live.snapshot(a, null);
        defer snap.deinit(a);
        const dr = try next.restore(snap.bytes);
        try std.testing.expect(dr.title_changed and dr.cwd_changed);
        try std.testing.expectEqualStrings("editor", next.title);
        try std.testing.expectEqualStrings("/tmp/path here", next.cwd);

        const d2 = try next.feed("orking:app=agent\x07");
        try std.testing.expect(d2.status_changed);
        try std.testing.expectEqualStrings("working", next.status.status.?.state);
        try std.testing.expect(next.cwd_reported);

        const d3 = try next.feed("\x1bc");
        try std.testing.expect(d3.title_changed);
        try std.testing.expectEqualStrings("", next.title);
        try std.testing.expect(!next.cwd_reported);
    }

    // 2. Both screens TUI checkpoint.
    {
        var live = try runVt(a, 20, 4, &.{
            .{ .feed = "\x1b[?1049h\x1b[?1000;1002;1006h\x1b[?25lHeader" },
            .{ .feed = "\x1b[2;1H\x1b[32mDone\x1b[0m" },
        }, true);
        defer live.deinit();
        var snap = try live.snapshot(a, null);
        defer snap.deinit(a);
        var viewer = try VtTracker.init(a, 20, 4, "", "/tmp");
        defer viewer.deinit();
        _ = try viewer.restore(snap.bytes);
        const s0 = try viewer.readText(a, 0);
        defer a.free(s0);
        try std.testing.expectEqualStrings("Header\nDone", s0);
        _ = try viewer.feed("!");
        const s1 = try viewer.readText(a, 0);
        defer a.free(s1);
        try std.testing.expectEqualStrings("Header\nDone!", s1);
        _ = try viewer.feed("\x1b[?1049l");
        const s2 = try viewer.readText(a, 0);
        defer a.free(s2);
        try std.testing.expectEqualStrings("", s2);
    }

    // 3. Resized TUI next-write wrap parity.
    {
        var live = try runVt(a, 8, 4, &.{ .{ .feed = "\x1b[?1049h12345678\x1b[3;1Habc好" }, .{ .resize = .{ .cols = 5, .rows = 4 } } }, false);
        defer live.deinit();
        var snap = try live.snapshot(a, null);
        defer snap.deinit(a);
        var viewer = try VtTracker.init(a, 5, 4, "", "/tmp");
        defer viewer.deinit();
        _ = try viewer.restore(snap.bytes);
        _ = try viewer.feed("!");
        _ = try live.feed("!");
        const vt1 = try viewer.readText(a, 0);
        defer a.free(vt1);
        const vt2 = try live.readText(a, 0);
        defer a.free(vt2);
        try std.testing.expectEqualStrings(vt2, vt1);
    }

    // 4. Byte-by-byte split checkpoint across CSI + UTF-8.
    const raw = "A\x1b[2;3H好";
    for (1..raw.len) |i| {
        var live = try VtTracker.init(a, 10, 3, "", "/tmp");
        defer live.deinit();
        var viewer = try VtTracker.init(a, 10, 3, "", "/tmp");
        defer viewer.deinit();
        _ = try live.feed(raw[0..i]);
        var snap = try live.snapshot(a, null);
        defer snap.deinit(a);
        _ = try viewer.restore(snap.bytes);
        _ = try viewer.feed(raw[i..]);
        const got = try viewer.readText(a, 0);
        defer a.free(got);
        try std.testing.expectEqualStrings("A\n  好", got);
    }
}

test "findReadyOffset matches Decoder.ready and rejects malformed snapshots" {
    const a = std.testing.allocator;
    var tr = try VtTracker.init(a, 80, 10, "", "/tmp");
    defer tr.deinit();
    _ = try tr.feed("hello\r\nworld\x1b[2;");

    var full = try tr.snapshot(a, null);
    defer full.deinit(a);

    var r = std.Io.Reader.fixed(full.bytes);
    var dec: vt.snapshot.Decoder = .init(&r);
    var d = try dec.ready(a, vt.TinyIo.init.io(), .{ .max_continuation_bytes = common_vt.CONTINUATION_LIMIT });
    defer d.deinit(a);

    try std.testing.expectEqual(r.seek, full.ready);
    try std.testing.expectEqual(r.seek, try findReadyOffset(full.bytes));

    // Malformed snapshots fail cleanly without allocating.
    try std.testing.expectError(error.InvalidMagic, findReadyOffset("BADMAGIC\x01\x00"));
    try std.testing.expectError(error.EndOfStream, findReadyOffset(full.bytes[0..5]));
    try std.testing.expectError(error.EndOfStream, findReadyOffset(full.bytes[0 .. full.ready - 1]));

    // FINISH before READY returns UnexpectedRecordTag.
    var aw: std.Io.Writer.Allocating = .init(a);
    defer aw.deinit();
    var rw: vt.snapshot.record.Writer = .init(a, &aw.writer);
    defer rw.deinit();
    try vt.snapshot.envelope.encode(rw.writer());
    try vt.snapshot.checkpoint.encode(.finish, &rw);
    try std.testing.expectError(error.UnexpectedRecordTag, findReadyOffset(aw.written()));
}

test "encodeBoundedHistorySnapshot parity across history=0, 40, boundary, full, split CSI, and alt screen" {
    const a = std.testing.allocator;
    var tr = try VtTracker.init(a, 80, 20, "", "/tmp");
    defer tr.deinit();

    var big: std.ArrayList(u8) = .empty;
    defer big.deinit(a);
    for (0..900) |i| {
        try big.print(a, "LINE_{d:0>4}_abcdefghijklmnopqrstuvwxyz0123456789\r\n", .{i});
    }
    try big.appendSlice(a, "CUR_TAIL\x1b[2;");
    _ = try tr.feed(big.items);

    const primary_before = tr.grid.live.terminal.screens.get(.primary).?;
    const total_hist = primary_before.pages.total_rows - primary_before.pages.rows;
    try std.testing.expect(total_hist >= 880);

    // Check parity for history=0, 1, 40, total_hist-1, total_hist, and null (full).
    const caps = [_]?usize{ 0, 1, 40, total_hist - 1, total_hist, null };
    for (caps) |cap| {
        var snap = try tr.snapshot(a, cap);
        defer snap.deinit(a);

        // Verify exact READY offset matches full Ghostty decoder.
        var r = std.Io.Reader.fixed(snap.bytes);
        var dec: vt.snapshot.Decoder = .init(&r);
        var d = try dec.ready(a, vt.TinyIo.init.io(), .{ .max_continuation_bytes = common_vt.CONTINUATION_LIMIT });
        defer d.deinit(a);
        try std.testing.expectEqual(r.seek, snap.ready);

        // Verify Kaitai screen.header.history_rows matches expected exact row count.
        const expected_hist: u64 = if (cap) |w| @min(w, total_hist) else total_hist;
        try std.testing.expectEqual(expected_hist, d.history_rows.get(.primary).?);

        // Restore and verify history text + split CSI continuation parity.
        var restored = try VtTracker.init(a, 80, 20, "", "/tmp");
        defer restored.deinit();
        _ = try restored.restore(snap.bytes);

        const want_read: usize = @intCast(expected_hist);
        const live_txt = try tr.readText(a, want_read);
        defer a.free(live_txt);
        const got_txt = try restored.readText(a, 5000);
        defer a.free(got_txt);
        try std.testing.expectEqualStrings(live_txt, got_txt);

        // Feed remaining CSI bytes to verify split continuation survived intact:
        // row 2 (1-indexed) holds "LINE_0882_...", so ESC[2;5HX overwrites col 5 ('_') -> "LINEX0882_".
        _ = try restored.feed("5HX");
        const r_after = try restored.readText(a, 0);
        defer a.free(r_after);
        try std.testing.expect(std.mem.indexOf(u8, r_after, "LINEX0882_") != null);
    }

    // Original ReplicaVt must NOT be mutated by bounded trimming.
    try std.testing.expectEqual(total_hist, primary_before.pages.total_rows - primary_before.pages.rows);

    // Alternate screen active while primary holds ~900 scrollback rows.
    _ = try tr.feed("5H\x1b[?1049h\x1b[HALT_SCREEN_TOP\x1b[3;");
    for ([_]usize{ 0, 40 }) |want| {
        var alt_snap = try tr.snapshot(a, want);
        defer alt_snap.deinit(a);

        var r = std.Io.Reader.fixed(alt_snap.bytes);
        var dec: vt.snapshot.Decoder = .init(&r);
        var d = try dec.ready(a, vt.TinyIo.init.io(), .{ .max_continuation_bytes = common_vt.CONTINUATION_LIMIT });
        defer d.deinit(a);
        try std.testing.expectEqual(r.seek, alt_snap.ready);
        try std.testing.expectEqual(@as(u64, want), d.history_rows.get(.primary).?);

        var restored = try VtTracker.init(a, 80, 20, "", "/tmp");
        defer restored.deinit();
        _ = try restored.restore(alt_snap.bytes);
        _ = try restored.feed("2HY");
        const alt_txt = try restored.readText(a, 0);
        defer a.free(alt_txt);
        try std.testing.expectEqualStrings("ALT_SCREEN_TOP\n\n Y", alt_txt);

        // Leaving alt screen exposes primary with exact `want` history rows.
        _ = try restored.feed("\x1b[?1049l");
        const prim_after = restored.grid.live.terminal.screens.get(.primary).?;
        try std.testing.expectEqual(want, prim_after.pages.total_rows - prim_after.pages.rows);
    }
}
