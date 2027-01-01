//! Pure-Zig Ghostty VT wrapper for `holder` (`HolderVt`) and shared
//! snapshot encoding. Imports Ghostty's `ghostty-vt` module directly (no C ABI
//! archive, no WASM).
const std = @import("std");
const vt = @import("ghostty-vt");
const proto = @import("proto.zig");

pub const MAX_SCROLLBACK_BYTES: usize = 4 << 20;
pub const MAX_SCROLLBACK_LINES: usize = 2000;
pub const CONTINUATION_LIMIT: usize = 1 << 20;

/// Encodes a complete Ghostty snapshot of `terminal` + `stream` continuation
/// into an allocator-owned byte slice bounded by `proto.SNAPSHOT_LIMIT`.
pub fn encodeSnapshot(
    alloc: std.mem.Allocator,
    terminal: *const vt.Terminal,
    stream: *const vt.TerminalStream,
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

    var snap_aw: std.Io.Writer.Allocating = .init(alloc);
    errdefer snap_aw.deinit();

    try vt.snapshot.encode(alloc, &snap_aw.writer, terminal, .{ .continuation = cont });
    const bytes = try snap_aw.toOwnedSlice();
    if (bytes.len == 0 or bytes.len > proto.SNAPSHOT_LIMIT) {
        alloc.free(bytes);
        return error.SnapshotTooLarge;
    }
    return bytes;
}

/// Authoritative terminal emulator owned by `holder --terminal`.
/// Installs ONLY the safe reply effects (`write_pty`, `size`, `color_scheme`,
/// `device_attributes`); clipboard, notification, file, window, enquiry, and
/// OSC 7501 `program_status` callbacks remain null.
pub const HolderVt = struct {
    alloc: std.mem.Allocator,
    terminal: *vt.Terminal,
    stream: vt.TerminalStream,
    display: vt.size_report.Size,
    scheme: vt.device_status.ColorScheme = .dark,
    write_ctx: ?*anyopaque = null,
    write_fn: ?*const fn (?*anyopaque, []const u8) void = null,

    pub fn create(
        alloc: std.mem.Allocator,
        cols: u16,
        rows: u16,
        write_ctx: ?*anyopaque,
        write_fn: *const fn (?*anyopaque, []const u8) void,
    ) !*HolderVt {
        const self = try alloc.create(HolderVt);
        errdefer alloc.destroy(self);

        const t = try alloc.create(vt.Terminal);
        errdefer alloc.destroy(t);

        var default_modes: vt.ModePacked = .{};
        default_modes.grapheme_cluster = true;

        t.* = try vt.Terminal.init(vt.TinyIo.init.io(), alloc, .{
            .cols = cols,
            .rows = rows,
            .max_scrollback_bytes = MAX_SCROLLBACK_BYTES,
            .max_scrollback_lines = MAX_SCROLLBACK_LINES,
            .default_modes = default_modes,
        });
        errdefer t.deinit(alloc);
        t.flags.shell_redraws_prompt = .false;

        var handler: vt.TerminalStream.Handler = .init(t);
        handler.apc_handler.enable(.glyph, false);
        handler.effects = .readonly;
        handler.effects.write_pty = &onWritePty;
        handler.effects.size = &onSize;
        handler.effects.color_scheme = &onColorScheme;
        handler.effects.device_attributes = &onDeviceAttributes;

        self.* = .{
            .alloc = alloc,
            .terminal = t,
            .stream = vt.TerminalStream.init(.{
                .allocator = alloc,
                .handler = handler,
                .continuation_max_bytes = CONTINUATION_LIMIT,
            }),
            .display = .{
                .rows = rows,
                .columns = cols,
                .cell_width = 8,
                .cell_height = 16,
            },
            .scheme = .dark,
            .write_ctx = write_ctx,
            .write_fn = write_fn,
        };
        return self;
    }

    pub fn destroy(self: *HolderVt) void {
        const alloc = self.alloc;
        self.stream.deinit();
        self.terminal.deinit(alloc);
        alloc.destroy(self.terminal);
        alloc.destroy(self);
    }

    pub fn write(self: *HolderVt, bytes: []const u8) void {
        if (bytes.len == 0) return;
        self.stream.nextSlice(bytes);
    }

    pub fn resize(self: *HolderVt, cols: u16, rows: u16) !void {
        self.display.columns = cols;
        self.display.rows = rows;
        try self.stream.handler.resize(.{
            .cols = cols,
            .rows = rows,
            .cell_size_px = .{
                .width = self.display.cell_width,
                .height = self.display.cell_height,
            },
        });
    }

    /// Applies the 14-byte `PTY_MSG_DISPLAY` payload (`cell_w, cell_h, fg, bg, cursor, mask`).
    pub fn applyDisplay(self: *HolderVt, payload: *const [14]u8) void {
        const mask = payload[13];
        if ((mask & 8) != 0) {
            self.display.cell_width = proto.getU16Be(payload[0..2]);
            self.display.cell_height = proto.getU16Be(payload[2..4]);
        }
        if ((mask & 1) != 0) {
            self.terminal.colors.foreground.default = .{ .r = payload[4], .g = payload[5], .b = payload[6] };
            self.terminal.flags.dirty.palette = true;
        }
        if ((mask & 2) != 0) {
            const bg: vt.color.RGB = .{ .r = payload[7], .g = payload[8], .b = payload[9] };
            const luma: u32 = 299 * @as(u32, bg.r) + 587 * @as(u32, bg.g) + 114 * @as(u32, bg.b);
            const previous = self.scheme;
            self.scheme = if (luma < 128_000) .dark else .light;
            self.terminal.colors.background.default = bg;
            self.terminal.flags.dirty.palette = true;
            if (previous != self.scheme and self.terminal.modes.get(.report_color_scheme)) {
                self.stream.handler.vt(.device_status, .{ .request = .color_scheme });
            }
        }
        if ((mask & 4) != 0) {
            self.terminal.colors.cursor.default = .{ .r = payload[10], .g = payload[11], .b = payload[12] };
            self.terminal.flags.dirty.palette = true;
        }
    }

    pub fn snapshot(self: *const HolderVt, alloc: std.mem.Allocator) ![]u8 {
        return encodeSnapshot(alloc, self.terminal, &self.stream);
    }

    fn fromHandler(handler: *vt.TerminalStream.Handler) *HolderVt {
        const s: *vt.TerminalStream = @fieldParentPtr("handler", handler);
        return @fieldParentPtr("stream", s);
    }

    fn onWritePty(handler: *vt.TerminalStream.Handler, data: []const u8) void {
        const self = fromHandler(handler);
        if (self.write_fn) |f| f(self.write_ctx, data);
    }

    fn onSize(handler: *vt.TerminalStream.Handler) ?vt.size_report.Size {
        const self = fromHandler(handler);
        return self.display;
    }

    fn onColorScheme(handler: *vt.TerminalStream.Handler) ?vt.device_status.ColorScheme {
        const self = fromHandler(handler);
        return self.scheme;
    }

    fn onDeviceAttributes(_: *vt.TerminalStream.Handler) vt.device_attributes.Attributes {
        return .{};
    }
};

test "HolderVt replies to DA1/DA2/DA3, DSR/color scheme/size queries and suppresses unsafe queries" {
    const Capture = struct {
        buf: std.ArrayList(u8) = .empty,
        alloc: std.mem.Allocator,
        fn cb(ctx: ?*anyopaque, data: []const u8) void {
            const self: *@This() = @ptrCast(@alignCast(ctx.?));
            self.buf.appendSlice(self.alloc, data) catch {};
        }
    };
    var cap: Capture = .{ .alloc = std.testing.allocator };
    defer cap.buf.deinit(std.testing.allocator);

    const hv = try HolderVt.create(std.testing.allocator, 80, 24, &cap, &Capture.cb);
    defer hv.destroy();

    // DA1 / DA2 / DA3 queries reply with Ghostty default attributes.
    hv.write("\x1b[c");
    try std.testing.expectEqualStrings("\x1b[?62;22c", cap.buf.items);
    cap.buf.clearRetainingCapacity();
    hv.write("\x1b[>c");
    try std.testing.expect(std.mem.startsWith(u8, cap.buf.items, "\x1b[>"));
    try std.testing.expect(std.mem.endsWith(u8, cap.buf.items, "c"));
    cap.buf.clearRetainingCapacity();
    hv.write("\x1b[=c");
    try std.testing.expect(std.mem.startsWith(u8, cap.buf.items, "\x1bP!|"));
    cap.buf.clearRetainingCapacity();

    // CSI ? 996 n -> dark color scheme report
    hv.write("\x1b[?996n");
    try std.testing.expect(std.mem.indexOf(u8, cap.buf.items, "\x1b[?997;1n") != null);

    // Switch to light background -> CSI ? 996 n reports light (2)
    cap.buf.clearRetainingCapacity();
    var disp: [14]u8 = @splat(0);
    disp[7] = 0xff;
    disp[8] = 0xff;
    disp[9] = 0xff;
    disp[13] = 2;
    hv.applyDisplay(&disp);
    try std.testing.expectEqualStrings("", cap.buf.items);
    hv.write("\x1b[?996n");
    try std.testing.expect(std.mem.indexOf(u8, cap.buf.items, "\x1b[?997;2n") != null);

    // A subscriber gets one report per transition, even across repeated viewer updates.
    cap.buf.clearRetainingCapacity();
    hv.write("\x1b[?2031h");
    @memset(disp[7..10], 0x10);
    hv.applyDisplay(&disp);
    @memset(disp[7..10], 0x20);
    hv.applyDisplay(&disp);
    @memset(disp[7..10], 0xff);
    hv.applyDisplay(&disp);
    hv.write("\x1b[?2031l");
    @memset(disp[7..10], 0);
    hv.applyDisplay(&disp);
    try std.testing.expectEqualStrings("\x1b[?997;1n\x1b[?997;2n", cap.buf.items);

    // OSC 7501 ; ? and ENQ (0x05) MUST NOT elicit replies (callbacks are null).
    cap.buf.clearRetainingCapacity();
    hv.write("\x1b]7501;?\x07\x05");
    try std.testing.expectEqual(@as(usize, 0), cap.buf.items.len);

    // Snapshot roundtrip succeeds.
    hv.write("hello world\r\n");
    const snap = try hv.snapshot(std.testing.allocator);
    defer std.testing.allocator.free(snap);
    try std.testing.expect(snap.len > 0);
}
