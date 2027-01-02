//! Runtime diagnostics of the daemon. A detached daemon has no stderr and the
//! node that started it may be gone, so they go to a file of its own, bounded
//! in size and in rate. Messages name terminals by address only: what programs
//! print, their titles and arguments never belong here.
const std = @import("std");
const c = std.c;
const sys = @import("../common/sys.zig");

pub const Topic = enum { persist, holder, respawn, client, stop, socket };

const MAX_BYTES: usize = 1 << 20;
const WINDOW_MS: i64 = 60_000;
const BURST: u32 = 20;

const Rate = struct { window_start_ms: ?i64 = null, sent: u32 = 0, suppressed: u32 = 0 };

pub const Diag = struct {
    /// Null: stderr.
    path: ?[]const u8 = null,
    max_bytes: usize = MAX_BYTES,
    rates: std.EnumArray(Topic, Rate) = .initFill(.{}),

    pub fn report(self: *Diag, topic: Topic, comptime fmt: []const u8, args: anytype) void {
        const now = sys.nowMs();
        const r = self.rates.getPtr(topic);
        if (r.window_start_ms == null or now - r.window_start_ms.? >= WINDOW_MS) {
            const dropped = r.suppressed;
            r.* = .{ .window_start_ms = now };
            if (dropped > 0) self.write(topic, "{d} similar messages suppressed", .{dropped});
        }
        if (r.sent >= BURST) {
            r.suppressed +|= 1;
            return;
        }
        r.sent += 1;
        self.write(topic, fmt, args);
    }

    fn write(self: *Diag, topic: Topic, comptime fmt: []const u8, args: anytype) void {
        var msg_buf: [512]u8 = undefined;
        var fixed = std.Io.Writer.fixed(&msg_buf);
        // A message longer than the buffer is cut, not lost.
        fixed.print(fmt, args) catch {};
        const msg = fixed.buffered();
        // One line per message, whatever an error text or a socket path holds.
        for (msg) |*b| {
            if (b.* < 0x20 or b.* == 0x7f) b.* = '?';
        }

        var line_buf: [640]u8 = undefined;
        const path = self.path orelse {
            const line = std.fmt.bufPrint(&line_buf, "termcore: {t}: {s}\n", .{ topic, msg }) catch return;
            _ = sys.writeAllFd(2, line);
            return;
        };
        const secs: std.time.epoch.EpochSeconds = .{ .secs = @intCast(@divTrunc(@max(sys.wallMs(), 0), 1000)) };
        const yd = secs.getEpochDay().calculateYearDay();
        const md = yd.calculateMonthDay();
        const ds = secs.getDaySeconds();
        const line = std.fmt.bufPrint(&line_buf, "{d:0>4}-{d:0>2}-{d:0>2}T{d:0>2}:{d:0>2}:{d:0>2}Z [{d}] {t}: {s}\n", .{
            yd.year,              md.month.numeric(),      md.day_index + 1,
            ds.getHoursIntoDay(), ds.getMinutesIntoHour(), ds.getSecondsIntoMinute(),
            c.getpid(),           topic,                   msg,
        }) catch return;
        self.append(path, line);
    }

    fn append(self: *const Diag, path: []const u8, line: []const u8) void {
        var path_buf: [sys.PATH_MAX]u8 = undefined;
        const z = sys.bufPrintZ(&path_buf, "{s}", .{path}) catch return;
        var fd = openLog(z) orelse return;
        defer _ = c.close(fd);
        var st: sys.Stat = undefined;
        if (!sys.fstatFd(fd, &st)) return;
        if (st.size > 0 and @as(usize, @intCast(st.size)) + line.len > self.max_bytes) {
            var old_buf: [sys.PATH_MAX]u8 = undefined;
            const old = sys.bufPrintZ(&old_buf, "{s}.1", .{path}) catch return;
            // Without room for a new file the bound still holds: the message is lost.
            if (c.rename(z.ptr, old.ptr) != 0) return;
            const next = openLog(z) orelse return;
            _ = c.close(fd);
            fd = next;
        }
        _ = sys.writeAllFd(fd, line);
    }
};

/// Opens a regular file of this user, 0600; never a link, a device or a FIFO.
fn openLog(path: [:0]const u8) ?c_int {
    const fd = c.open(path.ptr, .{
        .ACCMODE = .WRONLY,
        .CREAT = true,
        .APPEND = true,
        .NOFOLLOW = true,
        .NONBLOCK = true,
        .CLOEXEC = true,
    }, @as(c.mode_t, 0o600));
    if (fd < 0) return null;
    var st: sys.Stat = undefined;
    if (!sys.fstatFd(fd, &st) or !sys.isRegMode(st.mode) or st.uid != c.geteuid() or c.fchmod(fd, 0o600) != 0) {
        _ = c.close(fd);
        return null;
    }
    return fd;
}

test "the log is private, bounded to two files and limited in rate" {
    const a = std.testing.allocator;
    const path = try std.fmt.allocPrint(a, "/tmp/termcore-diag-{d}-{d}", .{ c.getpid(), sys.nowMs() });
    defer a.free(path);
    var zb: [2][sys.PATH_MAX]u8 = undefined;
    const cur = try sys.bufPrintZ(&zb[0], "{s}", .{path});
    const old = try sys.bufPrintZ(&zb[1], "{s}.1", .{path});
    defer {
        _ = c.unlink(cur.ptr);
        _ = c.unlink(old.ptr);
    }

    var d: Diag = .{ .path = path, .max_bytes = 512 };
    for (0..100) |i| d.report(.holder, "terminal t{d}\nlost", .{i});
    try std.testing.expectEqual(@as(u32, 100 - BURST), d.rates.get(.holder).suppressed);
    // Another topic has its own budget.
    d.report(.stop, "last", .{});

    var st: sys.Stat = undefined;
    for ([_][:0]const u8{ cur, old }) |p| {
        try std.testing.expect(sys.lstatPath(p.ptr, &st));
        try std.testing.expectEqual(@as(u32, 0o600), @as(u32, @intCast(st.mode & 0o777)));
        try std.testing.expect(st.size > 0 and st.size <= 512);
    }
    var buf: [1024]u8 = undefined;
    const text = sys.readFileSmall(cur.ptr, &buf).?;
    try std.testing.expect(std.mem.endsWith(u8, text, "stop: last\n"));
    try std.testing.expect(std.mem.indexOf(u8, text, "t19?lost") != null);
}
