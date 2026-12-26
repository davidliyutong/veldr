//! Non-blocking `pty-holder` client (`HolderConn`), detached spawner
//! (`HolderSpawner`), adoption discovery, exit-record management, and
//! cross-version `STOP` cleanup — porting `backend/machine/termcore/holder.ts`.
const std = @import("std");
const c = std.c;
const proto = @import("../common/proto.zig");
const queue = @import("../common/queue.zig");
const json = @import("../common/json.zig");
const sys = @import("../common/sys.zig");
const proc = @import("proc.zig");

pub const DEFAULT_TIMEOUT_MS: i64 = 5000;
pub const STOP_CLOSE_TIMEOUT_MS: i64 = 3000;
pub const RX_TURN_BYTES: usize = 64 * 1024;
const HOLDER_OUT_MAX: usize = 4 << 20;

pub const HolderInfo = struct {
    v: u32 = 1,
    snapshot: bool = false,
    pid: i32 = 0,
    pgid: i32 = 0,
    cols: u16 = 80,
    rows: u16 = 24,
    exited: bool = false,
    exit_code: i32 = 0,
    signal: i32 = 0,
    ring_start_seq: u64 = 0,
    ring_end_seq: u64 = 0,
};

pub const PtyExit = struct {
    exit_code: i32,
    signal: i32,
};

pub const ExitRecord = struct {
    exit_code: i32,
    signal: i32,
    pid: i32,
};

pub const HolderFrame = union(enum) {
    hello: HolderInfo,
    data: struct { seq: u64, bytes: []const u8 },
    exited: PtyExit,
    replay_end: u64,
    checkpoint: struct { seq: u64, bytes: []u8 },
    grid: struct { seq: u64, cols: u16, rows: u16 },
};

pub const ConnPhase = enum { connecting, await_hello, ready, closed };

pub const HolderConn = struct {
    alloc: std.mem.Allocator,
    fd: c_int = -1,
    sock_path: [:0]u8,
    expected_pid: ?i32 = null,
    prune_stale: bool = false,
    observed_stat: ?sys.Stat = null,
    phase: ConnPhase = .connecting,
    connect_deadline_ms: i64 = 0,
    timed_out_after_connect: bool = false,
    connect_errno: c_int = 0,
    fail_reason: ?[]u8 = null,

    in: queue.ByteQueue = .{},
    out: queue.ByteQueue = .{},
    rx_bytes_turn: usize = 0,
    yielded: bool = false,
    in_drain: bool = false,
    destroy_deferred: bool = false,

    info: HolderInfo = .{},
    exit_info: ?PtyExit = null,
    last_seq: u64 = 0,
    delivered: u64 = 0,

    // In-progress checkpoint reassembly
    ckpt_active: bool = false,
    ckpt_seq: u64 = 0,
    ckpt_total: usize = 0,
    ckpt_received: usize = 0,
    ckpt_buf: ?[]u8 = null,

    pub fn connect(
        alloc: std.mem.Allocator,
        sock_path: []const u8,
        expected_pid: ?i32,
        prune_stale: bool,
        timeout_ms: i64,
    ) !*HolderConn {
        const self = try alloc.create(HolderConn);
        errdefer alloc.destroy(self);
        const path_z = try alloc.dupeSentinel(u8, sock_path, 0);
        errdefer alloc.free(path_z);

        self.* = .{
            .alloc = alloc,
            .sock_path = path_z,
            .expected_pid = expected_pid,
            .prune_stale = prune_stale,
            .connect_deadline_ms = sys.nowMs() + timeout_ms,
        };

        var st: sys.Stat = undefined;
        if (prune_stale) {
            if (!sys.lstatPath(path_z.ptr, &st)) {
                self.connect_errno = sys.getErrno();
                self.phase = .closed;
                return self;
            }
            if (!sys.isSocketMode(st.mode)) {
                self.phase = .closed;
                return self;
            }
            self.observed_stat = st;
        }

        var in_prog = false;
        const fd = sys.connectUnixNonblock(sock_path, &in_prog) orelse {
            const e = sys.getErrno();
            self.connect_errno = e;
            if (e == sys.errInt(.CONNREFUSED) and prune_stale) {
                if (self.observed_stat) |*obs| _ = sys.removeRefusedSocket(path_z.ptr, obs);
            }
            self.phase = .closed;
            return self;
        };
        self.fd = fd;
        if (!in_prog) {
            self.onConnected();
        }
        return self;
    }

    pub fn destroy(self: *HolderConn) void {
        self.closeFd();
        if (self.in_drain) {
            self.destroy_deferred = true;
            return;
        }
        const alloc = self.alloc;
        self.in.deinit(alloc);
        self.out.deinit(alloc);
        if (self.ckpt_buf) |b| alloc.free(b);
        if (self.fail_reason) |r| alloc.free(r);
        alloc.free(self.sock_path);
        alloc.destroy(self);
    }

    pub fn closeFd(self: *HolderConn) void {
        if (self.fd >= 0) {
            _ = c.close(self.fd);
            self.fd = -1;
        }
        self.phase = .closed;
    }

    pub fn onConnected(self: *HolderConn) void {
        if (self.expected_pid) |want_pid| {
            const cred = sys.peerCred(self.fd) orelse {
                self.failWith("listener changed");
                return;
            };
            if (cred.pid != want_pid or cred.uid != c.geteuid()) {
                self.failWith("listener changed");
                return;
            }
        } else if (!sys.verifyPeerUid(self.fd)) {
            self.failWith("peer uid mismatch");
            return;
        }
        self.phase = .await_hello;
    }

    /// Completes an async EINPROGRESS connect when POLLOUT fires.
    pub fn finishConnect(self: *HolderConn) void {
        var so_err: c_int = 0;
        var len: c.socklen_t = @sizeOf(c_int);
        if (c.getsockopt(self.fd, c.SOL.SOCKET, c.SO.ERROR, &so_err, &len) != 0) {
            self.connect_errno = sys.getErrno();
            self.closeFd();
            return;
        }
        if (so_err != 0) {
            self.connect_errno = so_err;
            if (so_err == sys.errInt(.CONNREFUSED) and self.prune_stale) {
                if (self.observed_stat) |*obs| _ = sys.removeRefusedSocket(self.sock_path.ptr, obs);
            }
            self.closeFd();
            return;
        }
        self.onConnected();
    }

    pub fn failWith(self: *HolderConn, msg: []const u8) void {
        if (self.fail_reason == null) {
            self.fail_reason = self.alloc.dupe(u8, msg) catch null;
        }
        self.closeFd();
    }

    pub fn flushWrite(self: *HolderConn) void {
        while (self.fd >= 0 and self.out.pending() > 0) {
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
            self.closeFd();
            return;
        }
    }

    pub fn sendFrame(self: *HolderConn, kind: u8, payload: []const u8) bool {
        if (self.fd < 0 or self.phase == .closed) return false;
        if (payload.len > proto.MAX_PAYLOAD) return false;
        const total = proto.HEADER_SIZE + payload.len;
        if (self.out.pending() + total > HOLDER_OUT_MAX) {
            self.flushWrite();
            if (self.fd < 0) return false;
        }
        if (!self.out.reserve(self.alloc, total, HOLDER_OUT_MAX)) {
            self.closeFd();
            return false;
        }
        const hdr = proto.encodeHeader(kind, @intCast(payload.len));
        self.out.appendReserved(&hdr);
        self.out.appendReserved(payload);
        self.flushWrite();
        return self.fd >= 0;
    }

    pub fn sendInput(self: *HolderConn, data: []const u8) bool {
        if (data.len == 0) return true;
        var off: usize = 0;
        while (off < data.len) {
            const take = @min(data.len - off, proto.MAX_PAYLOAD);
            if (!self.sendFrame(proto.MSG_INPUT, data[off .. off + take])) return false;
            off += take;
        }
        return true;
    }

    pub fn sendResize(self: *HolderConn, cols: u16, rows: u16) bool {
        var p: [4]u8 = undefined;
        proto.putU16Be(p[0..2], cols);
        proto.putU16Be(p[2..4], rows);
        const ok = self.sendFrame(proto.MSG_RESIZE, &p);
        if (ok and !self.info.snapshot) {
            self.info.cols = cols;
            self.info.rows = rows;
        }
        return ok;
    }

    pub fn sendDisplay(self: *HolderConn, bytes: *const [14]u8) bool {
        if (!self.info.snapshot) return true;
        return self.sendFrame(proto.MSG_DISPLAY, bytes);
    }

    pub fn sendSignal(self: *HolderConn, signo: c_int) bool {
        var p: [4]u8 = undefined;
        proto.putU32Be(&p, @intCast(signo));
        return self.sendFrame(proto.MSG_SIGNAL, &p);
    }

    pub fn sendReplay(self: *HolderConn, from_seq: u64) bool {
        var p: [8]u8 = undefined;
        proto.putU64Be(&p, from_seq);
        self.delivered = from_seq;
        return self.sendFrame(proto.MSG_REPLAY, &p);
    }

    pub fn sendStatus(self: *HolderConn) bool {
        return self.sendFrame(proto.MSG_STATUS, &.{});
    }

    pub fn sendStop(self: *HolderConn) bool {
        return self.sendFrame(proto.MSG_STOP, &.{});
    }

    /// Reads available bytes from the socket. Returns true if socket hit EOF/error.
    pub fn readMore(self: *HolderConn) bool {
        if (self.fd < 0) return true;
        var tmp: [16384]u8 = undefined;
        const max_in = proto.HEADER_SIZE + proto.MAX_PAYLOAD + 65536;
        var reads: usize = 0;
        while (reads < 4 and self.fd >= 0) : (reads += 1) {
            const n = c.read(self.fd, &tmp, tmp.len);
            if (n > 0) {
                if (!self.in.append(self.alloc, tmp[0..@intCast(n)], max_in)) {
                    self.failWith("rx buffer overflow");
                    return true;
                }
                continue;
            }
            if (n < 0) {
                const e = sys.getErrno();
                if (e == sys.errInt(.INTR)) continue;
                if (e == sys.errInt(.AGAIN)) return false;
            }
            return true;
        }
        return false;
    }

    fn hasCompleteFrame(self: *const HolderConn) bool {
        if (self.in.pending() < proto.HEADER_SIZE) return false;
        const avail = self.in.readable();
        const dec = proto.decodeHeader(avail[0..proto.HEADER_SIZE]);
        if (dec.length > proto.MAX_PAYLOAD) return true;
        return avail.len >= proto.HEADER_SIZE + @as(usize, dec.length);
    }

    /// Drains complete frames from `self.in` up to `RX_TURN_BYTES` (or all if `final == true`).
    /// Returns `true` if `self` was destroyed re-entrantly by `onFrame` (caller must not touch `self`).
    pub fn drainFrames(
        self: *HolderConn,
        final: bool,
        ctx: anytype,
        comptime onFrame: fn (@TypeOf(ctx), *HolderConn, HolderFrame) void,
    ) bool {
        self.in_drain = true;
        self.rx_bytes_turn = 0;
        self.yielded = false;
        while (!self.destroy_deferred and self.phase != .closed and self.in.pending() >= proto.HEADER_SIZE) {
            const avail = self.in.readable();
            const dec = proto.decodeHeader(avail[0..proto.HEADER_SIZE]);
            if (dec.length > proto.MAX_PAYLOAD) {
                self.failWith("frame payload exceeds max");
                break;
            }
            const frame_len = proto.HEADER_SIZE + @as(usize, dec.length);
            if (avail.len < frame_len) break;

            const payload = avail[proto.HEADER_SIZE..frame_len];
            self.dispatchOne(dec.kind, payload, ctx, onFrame);
            if (self.destroy_deferred or self.phase == .closed) break;
            self.in.consume(self.alloc, frame_len);

            self.rx_bytes_turn += frame_len;
            if (!final and self.rx_bytes_turn >= RX_TURN_BYTES) {
                if (self.hasCompleteFrame()) {
                    self.yielded = true;
                }
                break;
            }
        }
        self.in_drain = false;
        if (self.destroy_deferred) {
            self.destroy();
            return true;
        }
        return false;
    }

    pub fn dispatchOne(
        self: *HolderConn,
        kind: u8,
        payload: []const u8,
        ctx: anytype,
        comptime onFrame: fn (@TypeOf(ctx), *HolderConn, HolderFrame) void,
    ) void {
        if (self.phase == .await_hello) {
            if (kind != proto.MSG_HELLO) {
                self.failWith("expected HELLO frame");
                return;
            }
            const info = parseHelloJson(self.alloc, payload) catch {
                self.failWith("invalid HELLO JSON");
                return;
            };
            self.info = info;
            self.last_seq = info.ring_end_seq;
            if (info.exited) {
                self.exit_info = .{ .exit_code = info.exit_code, .signal = info.signal };
            }
            self.phase = .ready;
            onFrame(ctx, self, .{ .hello = info });
            return;
        }

        if (self.ckpt_active and kind != proto.MSG_CHECKPOINT and kind != proto.MSG_HELLO) {
            self.failWith("interrupted checkpoint");
            return;
        }

        switch (kind) {
            proto.MSG_CHECKPOINT => {
                if (!self.info.snapshot or payload.len <= proto.HOLDER_CHECKPOINT_HEADER) {
                    self.failWith("invalid checkpoint");
                    return;
                }
                const seq = proto.getU64Be(payload[0..8]);
                const total: usize = proto.getU32Be(payload[8..12]);
                const offset: usize = proto.getU32Be(payload[12..16]);
                const data = payload[16..];
                if (!self.ckpt_active) {
                    if (total == 0 or total > proto.SNAPSHOT_LIMIT or offset != 0 or data.len > total) {
                        self.failWith("invalid checkpoint header");
                        return;
                    }
                    const buf = self.alloc.alloc(u8, total) catch {
                        self.failWith("oom");
                        return;
                    };
                    self.ckpt_buf = buf;
                    self.ckpt_seq = seq;
                    self.ckpt_total = total;
                    self.ckpt_received = 0;
                    self.ckpt_active = true;
                }
                if (seq != self.ckpt_seq or total != self.ckpt_total or offset != self.ckpt_received or
                    self.ckpt_received + data.len > self.ckpt_total)
                {
                    self.failWith("discontinuous checkpoint");
                    return;
                }
                const buf = self.ckpt_buf.?;
                @memcpy(buf[self.ckpt_received .. self.ckpt_received + data.len], data);
                self.ckpt_received += data.len;
                if (self.ckpt_received == self.ckpt_total) {
                    self.ckpt_active = false;
                    self.ckpt_buf = null;
                    self.ckpt_total = 0;
                    self.ckpt_received = 0;
                    self.last_seq = seq;
                    self.delivered = seq;
                    onFrame(ctx, self, .{ .checkpoint = .{ .seq = seq, .bytes = buf } });
                }
            },
            proto.MSG_GRID => {
                if (!self.info.snapshot or payload.len != 12) {
                    self.failWith("unexpected grid");
                    return;
                }
                const seq = proto.getU64Be(payload[0..8]);
                const cols = proto.getU16Be(payload[8..10]);
                const rows = proto.getU16Be(payload[10..12]);
                if (!proto.validGrid(cols, rows)) {
                    self.failWith("invalid grid");
                    return;
                }
                self.info.cols = cols;
                self.info.rows = rows;
                self.info.ring_end_seq = seq;
                self.last_seq = seq;
                self.delivered = seq;
                onFrame(ctx, self, .{ .grid = .{ .seq = seq, .cols = cols, .rows = rows } });
            },
            proto.MSG_HELLO => {
                const info = parseHelloJson(self.alloc, payload) catch {
                    self.failWith("invalid HELLO JSON");
                    return;
                };
                self.info = info;
                if (info.ring_end_seq > self.last_seq) self.last_seq = info.ring_end_seq;
                if (info.exited and self.exit_info == null) {
                    self.exit_info = .{ .exit_code = info.exit_code, .signal = info.signal };
                }
                onFrame(ctx, self, .{ .hello = info });
            },
            proto.MSG_DATA => {
                if (payload.len < 8) {
                    self.failWith("short DATA frame");
                    return;
                }
                const seq = proto.getU64Be(payload[0..8]);
                if (seq > self.last_seq) self.last_seq = seq;
                if (seq > self.info.ring_end_seq) self.info.ring_end_seq = seq;
                self.delivered = seq;
                onFrame(ctx, self, .{ .data = .{ .seq = seq, .bytes = payload[8..] } });
            },
            proto.MSG_EXITED => {
                const ex = parseExitedJson(self.alloc, payload) catch {
                    self.failWith("invalid EXITED JSON");
                    return;
                };
                self.info.exited = true;
                self.info.exit_code = ex.exit_code;
                self.info.signal = ex.signal;
                if (self.exit_info == null) {
                    self.exit_info = ex;
                    onFrame(ctx, self, .{ .exited = ex });
                }
            },
            proto.MSG_REPLAY_END => {
                if (payload.len != 8) {
                    self.failWith("invalid REPLAY_END");
                    return;
                }
                const end_seq = proto.getU64Be(payload[0..8]);
                if (end_seq > self.last_seq) self.last_seq = end_seq;
                onFrame(ctx, self, .{ .replay_end = end_seq });
            },
            else => self.failWith("unknown frame kind"),
        }
    }
};

pub fn parseHelloJson(alloc: std.mem.Allocator, payload: []const u8) !HolderInfo {
    var parsed = try std.json.parseFromSlice(std.json.Value, alloc, payload, .{});
    defer parsed.deinit();
    const obj = switch (parsed.value) {
        .object => |o| o,
        else => return error.InvalidHello,
    };
    const v = json.getInt(obj, "v") orelse return error.InvalidHello;
    if (v != proto.PROTO_VERSION) return error.UnsupportedVersion;
    const pid = json.getInt(obj, "pid") orelse return error.InvalidHello;
    const pgid = json.getInt(obj, "pgid") orelse return error.InvalidHello;
    const cols = json.getInt(obj, "cols") orelse return error.InvalidHello;
    const rows = json.getInt(obj, "rows") orelse return error.InvalidHello;
    const exited = json.getBool(obj, "exited") orelse return error.InvalidHello;
    const exit_code = json.getInt(obj, "exit_code") orelse return error.InvalidHello;
    const sig = json.getInt(obj, "signal") orelse return error.InvalidHello;
    const start_seq = json.extractU64Field(payload, "ring_start_seq") orelse (json.getU64(obj, "ring_start_seq") orelse return error.InvalidHello);
    const end_seq = json.extractU64Field(payload, "ring_end_seq") orelse (json.getU64(obj, "ring_end_seq") orelse return error.InvalidHello);
    const v_u32 = std.math.cast(u32, v) orelse return error.InvalidHello;
    const pid_i32 = std.math.cast(i32, pid) orelse return error.InvalidHello;
    const pgid_i32 = std.math.cast(i32, pgid) orelse return error.InvalidHello;
    const exit_i32 = std.math.cast(i32, exit_code) orelse return error.InvalidHello;
    const sig_i32 = std.math.cast(i32, sig) orelse return error.InvalidHello;
    return .{
        .v = v_u32,
        .snapshot = json.getBool(obj, "snapshot") orelse false,
        .pid = pid_i32,
        .pgid = pgid_i32,
        .cols = @intCast(@max(1, @min(65535, cols))),
        .rows = @intCast(@max(1, @min(65535, rows))),
        .exited = exited,
        .exit_code = exit_i32,
        .signal = sig_i32,
        .ring_start_seq = start_seq,
        .ring_end_seq = end_seq,
    };
}

pub fn parseExitedJson(alloc: std.mem.Allocator, payload: []const u8) !PtyExit {
    var parsed = try std.json.parseFromSlice(std.json.Value, alloc, payload, .{});
    defer parsed.deinit();
    const obj = switch (parsed.value) {
        .object => |o| o,
        else => return error.InvalidExited,
    };
    const exit_code = json.getInt(obj, "exit_code") orelse return error.InvalidExited;
    const sig = json.getInt(obj, "signal") orelse return error.InvalidExited;
    return .{
        .exit_code = std.math.cast(i32, exit_code) orelse return error.InvalidExited,
        .signal = std.math.cast(i32, sig) orelse return error.InvalidExited,
    };
}

pub const SpawnArgs = struct {
    holder_bin: []const u8,
    sock_path: []const u8,
    argv: []const []const u8,
    cols: u16 = 80,
    rows: u16 = 24,
    cwd: ?[]const u8 = null,
    terminal: bool = true,
    ring_bytes: ?usize = null,
    exit_grace_ms: ?u32 = null,
    keep_env_prefix: []const u8 = "",
    env_overrides: *const std.StringArrayHashMapUnmanaged([]const u8),
};

pub const SpawnFailure = struct {
    kind: []u8,
    message: []u8,

    pub fn deinit(self: *SpawnFailure, alloc: std.mem.Allocator) void {
        alloc.free(self.kind);
        alloc.free(self.message);
    }
};

pub const HolderSpawnResult = union(enum) {
    pending,
    ready: struct { holder_pid: i32, start_token: ?[]u8 },
    failed: SpawnFailure,
};

/// Non-blocking detached launcher for `pty-holder --detach`, polled in `termcore`'s event loop.
pub const HolderSpawner = struct {
    alloc: std.mem.Allocator,
    pid: c.pid_t = -1,
    stdout_fd: c_int = -1,
    stderr_fd: c_int = -1,
    stdout_buf: std.ArrayList(u8) = .empty,
    stderr_buf: std.ArrayList(u8) = .empty,
    deadline_ms: i64 = 0,
    reaped: bool = false,
    exit_status: c_int = 0,

    pub fn start(alloc: std.mem.Allocator, opts: SpawnArgs, timeout_ms: i64) !*HolderSpawner {
        if (opts.sock_path.len == 0 or opts.sock_path.len >= sys.UNIX_PATH_MAX) {
            return error.InvalidSocketPath;
        }
        if (opts.argv.len == 0 or opts.argv[0].len == 0) {
            return error.InvalidArgv;
        }
        if (std.mem.lastIndexOfScalar(u8, opts.sock_path, '/')) |slash| {
            if (slash > 0 and !sys.mkdirP0700(opts.sock_path[0..slash])) {
                return error.MkdirFailed;
            }
        }
        if (holderPathOccupied(opts.sock_path)) return error.SocketOccupied;

        // Build argv for pty-holder BEFORE fork.
        var args_owned: std.ArrayList([:0]u8) = .empty;
        defer {
            for (args_owned.items) |s| alloc.free(s);
            args_owned.deinit(alloc);
        }
        try args_owned.append(alloc, try alloc.dupeSentinel(u8, opts.holder_bin, 0));
        try args_owned.append(alloc, try alloc.dupeSentinel(u8, "--detach", 0));
        try args_owned.append(alloc, try alloc.dupeSentinel(u8, "--sock", 0));
        try args_owned.append(alloc, try alloc.dupeSentinel(u8, opts.sock_path, 0));
        try args_owned.append(alloc, try alloc.dupeSentinel(u8, "--cols", 0));
        try args_owned.append(alloc, try std.fmt.allocPrintSentinel(alloc, "{d}", .{opts.cols}, 0));
        try args_owned.append(alloc, try alloc.dupeSentinel(u8, "--rows", 0));
        try args_owned.append(alloc, try std.fmt.allocPrintSentinel(alloc, "{d}", .{opts.rows}, 0));
        if (opts.terminal) try args_owned.append(alloc, try alloc.dupeSentinel(u8, "--terminal", 0));
        if (opts.cwd) |dir| {
            if (dir.len > 0) {
                try args_owned.append(alloc, try alloc.dupeSentinel(u8, "--cwd", 0));
                try args_owned.append(alloc, try alloc.dupeSentinel(u8, dir, 0));
            }
        }
        if (opts.ring_bytes) |rb| {
            try args_owned.append(alloc, try alloc.dupeSentinel(u8, "--ring-bytes", 0));
            try args_owned.append(alloc, try std.fmt.allocPrintSentinel(alloc, "{d}", .{rb}, 0));
        }
        if (opts.exit_grace_ms) |eg| {
            try args_owned.append(alloc, try alloc.dupeSentinel(u8, "--exit-grace-ms", 0));
            try args_owned.append(alloc, try std.fmt.allocPrintSentinel(alloc, "{d}", .{eg}, 0));
        }
        try args_owned.append(alloc, try alloc.dupeSentinel(u8, "--", 0));
        for (opts.argv) |a| try args_owned.append(alloc, try alloc.dupeSentinel(u8, a, 0));

        const argv_ptrs = try alloc.alloc(?[*:0]const u8, args_owned.items.len + 1);
        defer alloc.free(argv_ptrs);
        for (args_owned.items, 0..) |s, i| argv_ptrs[i] = s.ptr;
        argv_ptrs[args_owned.items.len] = null;

        const envp = try proc.buildChildEnv(alloc, opts.keep_env_prefix, opts.env_overrides);
        defer proc.freeChildEnv(alloc, envp);

        var out_pipe: [2]c.fd_t = .{ -1, -1 };
        var err_pipe: [2]c.fd_t = .{ -1, -1 };
        if (c.pipe(&out_pipe) != 0) return error.PipeFailed;
        errdefer {
            if (out_pipe[0] >= 0) _ = c.close(out_pipe[0]);
            if (out_pipe[1] >= 0) _ = c.close(out_pipe[1]);
        }
        if (c.pipe(&err_pipe) != 0) return error.PipeFailed;
        errdefer {
            if (err_pipe[0] >= 0) _ = c.close(err_pipe[0]);
            if (err_pipe[1] >= 0) _ = c.close(err_pipe[1]);
        }
        _ = sys.setCloexec(out_pipe[0]);
        _ = sys.setCloexec(out_pipe[1]);
        _ = sys.setCloexec(err_pipe[0]);
        _ = sys.setCloexec(err_pipe[1]);
        _ = sys.setNonblock(out_pipe[0]);
        _ = sys.setNonblock(err_pipe[0]);

        const pid = c.fork();
        if (pid < 0) return error.ForkFailed;
        if (pid == 0) {
            const devnull = c.open("/dev/null", .{ .ACCMODE = .RDWR });
            if (devnull >= 0) {
                _ = c.dup2(devnull, 0);
                if (devnull > 2) _ = c.close(devnull);
            }
            _ = c.dup2(out_pipe[1], 1);
            _ = c.dup2(err_pipe[1], 2);
            sys.closeExtraFds(-1);
            _ = c.execve(args_owned.items[0].ptr, @ptrCast(argv_ptrs.ptr), @ptrCast(envp.ptr));
            sys.exitImmediate(127);
        }

        _ = c.close(out_pipe[1]);
        _ = c.close(err_pipe[1]);
        out_pipe[1] = -1;
        err_pipe[1] = -1;

        const self = try alloc.create(HolderSpawner);
        self.* = .{
            .alloc = alloc,
            .pid = pid,
            .stdout_fd = out_pipe[0],
            .stderr_fd = err_pipe[0],
            .deadline_ms = sys.nowMs() + timeout_ms,
        };
        return self;
    }

    pub fn destroy(self: *HolderSpawner) void {
        const alloc = self.alloc;
        if (self.stdout_fd >= 0) _ = c.close(self.stdout_fd);
        if (self.stderr_fd >= 0) _ = c.close(self.stderr_fd);
        if (self.pid > 0 and !self.reaped) {
            _ = sys.killPid(self.pid, @intCast(@backingInt(c.SIG.KILL)));
            var wst: c_int = 0;
            while (c.waitpid(self.pid, &wst, 0) < 0 and sys.getErrno() == sys.errInt(.INTR)) {}
        }
        self.stdout_buf.deinit(alloc);
        self.stderr_buf.deinit(alloc);
        alloc.destroy(self);
    }

    pub fn readPipe(self: *HolderSpawner, is_stderr: bool) void {
        const fd_ptr = if (is_stderr) &self.stderr_fd else &self.stdout_fd;
        const buf_ptr = if (is_stderr) &self.stderr_buf else &self.stdout_buf;
        if (fd_ptr.* < 0) return;
        var tmp: [2048]u8 = undefined;
        while (true) {
            const n = c.read(fd_ptr.*, &tmp, tmp.len);
            if (n > 0) {
                if (buf_ptr.items.len < 8192) {
                    const take = @min(@as(usize, @intCast(n)), 8192 - buf_ptr.items.len);
                    buf_ptr.appendSlice(self.alloc, tmp[0..take]) catch {};
                }
                continue;
            }
            if (n < 0) {
                const e = sys.getErrno();
                if (e == sys.errInt(.INTR)) continue;
                if (e == sys.errInt(.AGAIN)) return;
            }
            _ = c.close(fd_ptr.*);
            fd_ptr.* = -1;
            return;
        }
    }

    pub fn pollStatus(self: *HolderSpawner, now: i64) !HolderSpawnResult {
        if (!self.reaped and self.pid > 0) {
            var wst: c_int = 0;
            const r = c.waitpid(self.pid, &wst, c.W.NOHANG);
            if (r == self.pid) {
                self.reaped = true;
                self.exit_status = wst;
            }
        }
        if (self.stdout_fd < 0 and self.stderr_fd < 0 and self.reaped) {
            return self.parseOutcome();
        }
        if (now >= self.deadline_ms) {
            if (self.pid > 0 and !self.reaped) {
                _ = sys.killPid(self.pid, @intCast(@backingInt(c.SIG.KILL)));
                var wst: c_int = 0;
                while (c.waitpid(self.pid, &wst, 0) < 0 and sys.getErrno() == sys.errInt(.INTR)) {}
                self.reaped = true;
            }
            return .{ .failed = .{
                .kind = try self.alloc.dupe(u8, "spawn_failed"),
                .message = try self.alloc.dupe(u8, "pty-holder: launcher timed out"),
            } };
        }
        return .pending;
    }

    fn parseOutcome(self: *HolderSpawner) !HolderSpawnResult {
        const stdout = std.mem.trim(u8, self.stdout_buf.items, " \t\r\n");
        const stderr = std.mem.trim(u8, self.stderr_buf.items, " \t\r\n");
        const ws: u32 = @bitCast(self.exit_status);
        const exit_ok = c.W.IFEXITED(ws) and c.W.EXITSTATUS(ws) == 0;

        if (!exit_ok) {
            if (try parseStructuredStartupError(self.alloc, stdout, stderr)) |fail| {
                return .{ .failed = fail };
            }
            const detail = if (stderr.len > 0) stderr else if (stdout.len > 0) stdout else "startup failed";
            return .{ .failed = .{
                .kind = try self.alloc.dupe(u8, "spawn_failed"),
                .message = try std.fmt.allocPrint(self.alloc, "pty-holder: startup failed ({s})", .{detail}),
            } };
        }

        var parsed = std.json.parseFromSlice(std.json.Value, self.alloc, stdout, .{}) catch {
            return .{ .failed = .{
                .kind = try self.alloc.dupe(u8, "spawn_failed"),
                .message = try std.fmt.allocPrint(self.alloc, "pty-holder: invalid readiness JSON: {s}", .{stdout}),
            } };
        };
        defer parsed.deinit();
        const obj = switch (parsed.value) {
            .object => |o| o,
            else => {
                return .{ .failed = .{
                    .kind = try self.alloc.dupe(u8, "spawn_failed"),
                    .message = try self.alloc.dupe(u8, "pty-holder: invalid readiness JSON"),
                } };
            },
        };
        if (!(json.getBool(obj, "ok") orelse false)) {
            if (try parseStructuredStartupError(self.alloc, stdout, stderr)) |fail| {
                return .{ .failed = fail };
            }
            return .{ .failed = .{
                .kind = try self.alloc.dupe(u8, "spawn_failed"),
                .message = try self.alloc.dupe(u8, "pty-holder: startup reported failure"),
            } };
        }
        const hpid_raw = json.getInt(obj, "holder_pid") orelse 0;
        const hpid = std.math.cast(i32, hpid_raw) orelse 0;
        if (hpid <= 1) {
            return .{ .failed = .{
                .kind = try self.alloc.dupe(u8, "spawn_failed"),
                .message = try self.alloc.dupe(u8, "pty-holder: invalid launcher identity"),
            } };
        }
        var tok_buf: [128]u8 = undefined;
        const tok = if (sys.startToken(hpid, &tok_buf)) |t| try self.alloc.dupe(u8, t) else null;
        return .{ .ready = .{ .holder_pid = hpid, .start_token = tok } };
    }
};

fn parseStructuredStartupError(alloc: std.mem.Allocator, stdout: []const u8, stderr: []const u8) !?SpawnFailure {
    const candidates = [_][]const u8{ stdout, stderr };
    for (candidates) |raw| {
        if (raw.len == 0 or raw[0] != '{') continue;
        var parsed = std.json.parseFromSlice(std.json.Value, alloc, raw, .{}) catch continue;
        defer parsed.deinit();
        const obj = switch (parsed.value) {
            .object => |o| o,
            else => continue,
        };
        if (json.getBool(obj, "ok") != false) continue;
        const stage = json.getString(obj, "stage") orelse "";
        const err_sym = json.getString(obj, "errno") orelse "";
        const detail = json.getString(obj, "error") orelse raw;
        const kind = classifyErrnoSymbol(err_sym);
        const msg = if (stage.len > 0)
            try std.fmt.allocPrint(alloc, "pty-holder ({s}): {s}", .{ stage, detail })
        else
            try std.fmt.allocPrint(alloc, "pty-holder: {s}", .{detail});
        return .{ .kind = try alloc.dupe(u8, kind), .message = msg };
    }
    return null;
}

/// Maps POSIX errno symbols to `classifySystemError` kinds matching `backend/shared/lib/syserr.ts`.
pub fn classifyErrnoSymbol(sym: []const u8) []const u8 {
    if (std.mem.eql(u8, sym, "ENOSPC") or std.mem.eql(u8, sym, "EDQUOT")) return "no_space";
    if (std.mem.eql(u8, sym, "EROFS")) return "read_only_fs";
    if (std.mem.eql(u8, sym, "EACCES") or std.mem.eql(u8, sym, "EPERM")) return "denied";
    if (std.mem.eql(u8, sym, "EMFILE") or std.mem.eql(u8, sym, "ENFILE")) return "limit_exhausted";
    if (std.mem.eql(u8, sym, "ENOMEM")) return "no_memory";
    return "spawn_failed";
}

/// True unless `lstat` proves `ENOENT` (matching `holder.ts` `holderPathOccupied`).
pub fn holderPathOccupied(sock_path: []const u8) bool {
    var path_buf: [sys.PATH_MAX]u8 = undefined;
    const z = sys.bufPrintZ(&path_buf, "{s}", .{sock_path}) catch return true;
    var st: sys.Stat = undefined;
    if (sys.lstatPath(z.ptr, &st)) return true;
    return sys.getErrno() != sys.errInt(.NOENT);
}

/// Reads `<addr>.exit` (`"<exit_code> <signal> <pid>\n?"`) opened with `O_NOFOLLOW | O_NONBLOCK`.
pub fn readExitRecord(sock_path: []const u8) ?ExitRecord {
    var path_buf: [sys.PATH_MAX]u8 = undefined;
    const exit_path = proto.formatSiblingPath(sock_path, proto.EXIT_SUFFIX, &path_buf) orelse return null;
    const fd = c.open(exit_path.ptr, .{ .ACCMODE = .RDONLY, .NOFOLLOW = true, .NONBLOCK = true, .CLOEXEC = true });
    if (fd < 0) return null;
    defer _ = c.close(fd);
    var st: sys.Stat = undefined;
    if (!sys.fstatFd(fd, &st) or !sys.isRegMode(st.mode) or st.size > 64) return null;

    var buf: [64]u8 = undefined;
    var total: usize = 0;
    while (total < buf.len) {
        const n = c.read(fd, buf[total..].ptr, buf.len - total);
        if (n < 0) {
            if (sys.getErrno() == sys.errInt(.INTR)) continue;
            return null;
        }
        if (n == 0) break;
        total += @intCast(n);
    }
    const text = std.mem.trimEnd(u8, buf[0..total], "\n");
    var it = std.mem.splitScalar(u8, text, ' ');
    const s_code = it.next() orelse return null;
    const s_sig = it.next() orelse return null;
    const s_pid = it.next() orelse return null;
    if (it.next() != null) return null;

    const code = std.fmt.parseInt(i32, s_code, 10) catch return null;
    const sig = std.fmt.parseInt(i32, s_sig, 10) catch return null;
    const pid = std.fmt.parseInt(i32, s_pid, 10) catch return null;
    if (sig < 0 or sig > 255 or pid < 0) return null;
    return .{ .exit_code = code, .signal = sig, .pid = pid };
}

pub fn removeExitFileForSock(sock_path: []const u8) void {
    var path_buf: [sys.PATH_MAX]u8 = undefined;
    const exit_path = proto.formatSiblingPath(sock_path, proto.EXIT_SUFFIX, &path_buf) orelse return;
    _ = c.unlink(exit_path.ptr);
}

pub fn removeOrphanExitReservations(dir: []const u8, live_addrs: *const std.StringHashMapUnmanaged(void)) void {
    var dir_buf: [sys.PATH_MAX]u8 = undefined;
    const dir_z = sys.bufPrintZ(&dir_buf, "{s}", .{dir}) catch return;
    const d = c.opendir(dir_z.ptr) orelse return;
    defer _ = c.closedir(d);

    while (c.readdir(d)) |ent| {
        const name = std.mem.span(@as([*:0]const u8, @ptrCast(&ent.name)));
        if (!std.mem.endsWith(u8, name, proto.EXIT_RES_SUFFIX) or name.len <= proto.EXIT_RES_SUFFIX.len) continue;
        const addr = name[0 .. name.len - proto.EXIT_RES_SUFFIX.len];
        if (live_addrs.contains(addr)) continue;
        var sock_buf: [sys.PATH_MAX]u8 = undefined;
        const sock = std.fmt.bufPrint(&sock_buf, "{s}/{s}.sock", .{ dir, addr }) catch continue;
        if (holderPathOccupied(sock)) continue;
        var full_buf: [sys.PATH_MAX]u8 = undefined;
        const full = sys.bufPrintZ(&full_buf, "{s}/{s}", .{ dir, name }) catch continue;
        _ = c.unlink(full.ptr);
    }
}

pub fn removeExitRecords(
    dir: []const u8,
    older_than_ms: i64,
    live_addrs: ?*const std.StringHashMapUnmanaged(void),
    keep_ctx: ?*anyopaque,
    keep_fn: ?*const fn (?*anyopaque, []const u8, i32) bool,
) void {
    var dir_buf: [sys.PATH_MAX]u8 = undefined;
    const dir_z = sys.bufPrintZ(&dir_buf, "{s}", .{dir}) catch return;
    const d = c.opendir(dir_z.ptr) orelse return;
    defer _ = c.closedir(d);

    const now_wall = sys.wallMs();
    while (c.readdir(d)) |ent| {
        const name = std.mem.span(@as([*:0]const u8, @ptrCast(&ent.name)));
        const exit_pos = std.mem.lastIndexOf(u8, name, ".exit") orelse continue;
        const rest = name[exit_pos..];
        const is_exit = std.mem.eql(u8, rest, ".exit");
        const is_tmp = !is_exit and std.mem.startsWith(u8, rest, ".exit.") and std.mem.endsWith(u8, rest, ".tmp");
        if (!is_exit and !is_tmp) continue;
        const addr = name[0..exit_pos];

        var sock_buf: [sys.PATH_MAX]u8 = undefined;
        const sock = std.fmt.bufPrint(&sock_buf, "{s}/{s}.sock", .{ dir, addr }) catch continue;
        var full_buf: [sys.PATH_MAX]u8 = undefined;
        const full = sys.bufPrintZ(&full_buf, "{s}/{s}", .{ dir, name }) catch continue;

        if (is_exit) {
            if (keep_fn) |kf| {
                if (readExitRecord(sock)) |ex| {
                    if (kf(keep_ctx, addr, ex.pid)) continue;
                }
            }
        }
        if (older_than_ms > 0) {
            var st: sys.Stat = undefined;
            if (!sys.lstatPath(full.ptr, &st) or (now_wall - sys.statMtimeMs(&st)) <= older_than_ms) continue;
        }
        const is_live = if (live_addrs) |la| la.contains(addr) else false;
        if (!is_live and holderPathOccupied(sock)) continue;
        _ = c.unlink(full.ptr);
    }
    if (live_addrs) |la| removeOrphanExitReservations(dir, la);
}

pub const DiscoveredSock = struct {
    addr: []u8,
    sock_path: []u8,

    pub fn deinit(self: *DiscoveredSock, alloc: std.mem.Allocator) void {
        alloc.free(self.addr);
        alloc.free(self.sock_path);
    }
};

pub fn listHolderSockets(alloc: std.mem.Allocator, dir: []const u8) ![]DiscoveredSock {
    var dir_buf: [sys.PATH_MAX]u8 = undefined;
    const dir_z = sys.bufPrintZ(&dir_buf, "{s}", .{dir}) catch return try alloc.alloc(DiscoveredSock, 0);
    const d = c.opendir(dir_z.ptr) orelse return try alloc.alloc(DiscoveredSock, 0);
    defer _ = c.closedir(d);

    var list: std.ArrayList(DiscoveredSock) = .empty;
    errdefer {
        for (list.items) |*item| item.deinit(alloc);
        list.deinit(alloc);
    }
    while (c.readdir(d)) |ent| {
        const name = std.mem.span(@as([*:0]const u8, @ptrCast(&ent.name)));
        if (!std.mem.endsWith(u8, name, ".sock") or name.len <= ".sock".len) continue;
        var full_buf: [sys.PATH_MAX]u8 = undefined;
        const full_z = sys.bufPrintZ(&full_buf, "{s}/{s}", .{ dir, name }) catch continue;
        var st: sys.Stat = undefined;
        if (!sys.lstatPath(full_z.ptr, &st) or !sys.isSocketMode(st.mode)) continue;
        const addr = try alloc.dupe(u8, name[0 .. name.len - ".sock".len]);
        errdefer alloc.free(addr);
        const sock = try alloc.dupe(u8, full_z);
        try list.append(alloc, .{ .addr = addr, .sock_path = sock });
    }
    std.mem.sort(DiscoveredSock, list.items, {}, struct {
        fn lessThan(_: void, a: DiscoveredSock, b: DiscoveredSock) bool {
            return std.mem.lessThan(u8, a.addr, b.addr);
        }
    }.lessThan);
    return try list.toOwnedSlice(alloc);
}

pub const AdoptedHolder = struct {
    addr: []u8,
    conn: *HolderConn,
};

/// Discovers and attaches to all live `pty-holder` sockets in `pty_dir` in parallel
/// using a single bounded `poll()` loop (3s timeout, prunes ECONNREFUSED stale sockets).
pub fn discoverAndAttachHolders(alloc: std.mem.Allocator, pty_dir: []const u8, timeout_ms: i64) ![]AdoptedHolder {
    const socks = try listHolderSockets(alloc, pty_dir);
    defer {
        for (socks) |*s| s.deinit(alloc);
        alloc.free(socks);
    }
    if (socks.len == 0) return try alloc.alloc(AdoptedHolder, 0);

    const Pending = struct { addr: []const u8, conn: ?*HolderConn };
    var pending = try alloc.alloc(Pending, socks.len);
    for (pending) |*p| p.* = .{ .addr = &.{}, .conn = null };
    defer {
        for (pending) |p| {
            if (p.conn) |cn| cn.destroy();
        }
        alloc.free(pending);
    }
    for (socks, 0..) |s, i| {
        pending[i] = .{
            .addr = s.addr,
            .conn = try HolderConn.connect(alloc, s.sock_path, null, true, timeout_ms),
        };
    }

    const deadline = sys.nowMs() + timeout_ms;
    var pfds = try alloc.alloc(c.pollfd, socks.len);
    defer alloc.free(pfds);
    var map = try alloc.alloc(usize, socks.len);
    defer alloc.free(map);

    while (true) {
        var nfds: usize = 0;
        for (pending, 0..) |p, idx| {
            const cn = p.conn orelse continue;
            if (cn.phase == .connecting) {
                pfds[nfds] = .{ .fd = cn.fd, .events = c.POLL.OUT, .revents = 0 };
                map[nfds] = idx;
                nfds += 1;
            } else if (cn.phase == .await_hello) {
                pfds[nfds] = .{ .fd = cn.fd, .events = c.POLL.IN, .revents = 0 };
                map[nfds] = idx;
                nfds += 1;
            }
        }
        if (nfds == 0) break;
        const now = sys.nowMs();
        if (now >= deadline) break;
        const wait_ms: c_int = @intCast(@min(deadline - now, 250));
        const rc = c.poll(pfds.ptr, @intCast(nfds), wait_ms);
        if (rc < 0) {
            if (sys.getErrno() == sys.errInt(.INTR)) continue;
            break;
        }
        for (0..nfds) |i| {
            const rev = pfds[i].revents;
            if (rev == 0) continue;
            const conn = pending[map[i]].conn orelse continue;
            if (conn.phase == .connecting) {
                conn.finishConnect();
            } else if (conn.phase == .await_hello) {
                const eof = conn.readMore();
                // Drain ONLY the initial HELLO; leave trailing frames buffered for Server.bindHolder!
                if (conn.in.pending() >= proto.HEADER_SIZE) {
                    const avail = conn.in.readable();
                    const dec = proto.decodeHeader(avail[0..proto.HEADER_SIZE]);
                    if (dec.length > proto.MAX_PAYLOAD) {
                        conn.failWith("frame too large");
                    } else {
                        const flen = proto.HEADER_SIZE + @as(usize, dec.length);
                        if (avail.len >= flen) {
                            var dummy: u8 = 0;
                            conn.dispatchOne(dec.kind, avail[proto.HEADER_SIZE..flen], &dummy, struct {
                                fn cb(_: *u8, _: *HolderConn, _: HolderFrame) void {}
                            }.cb);
                            if (conn.phase != .closed) conn.in.consume(alloc, flen);
                        }
                    }
                }
                if (eof and conn.phase == .await_hello) conn.closeFd();
            }
        }
    }

    var out: std.ArrayList(AdoptedHolder) = .empty;
    errdefer {
        for (out.items) |a| {
            alloc.free(a.addr);
            a.conn.destroy();
        }
        out.deinit(alloc);
    }
    for (pending) |*p| {
        const cn = p.conn orelse continue;
        if (cn.phase == .ready) {
            const addr_dup = try alloc.dupe(u8, p.addr);
            errdefer alloc.free(addr_dup);
            try out.append(alloc, .{
                .addr = addr_dup,
                .conn = cn,
            });
            p.conn = null;
        } else {
            cn.destroy();
            p.conn = null;
        }
    }
    return try out.toOwnedSlice(alloc);
}

/// A holder being told to end: sends the cross-version empty `0x06 STOP` as soon
/// as the connection stands, without waiting for its `HELLO`, and is over once
/// the holder closes it. Never blocks: driven by the caller's `poll()`.
pub const Stopping = struct {
    conn: *HolderConn,
    state: enum { connecting, asked, over, failed } = .connecting,

    /// Takes over driving `conn`, which stays the caller's to destroy.
    pub fn begin(conn: *HolderConn) Stopping {
        var self: Stopping = .{ .conn = conn };
        self.advance();
        return self;
    }

    pub fn active(self: *const Stopping) bool {
        return self.state == .connecting or self.state == .asked;
    }

    pub fn events(self: *const Stopping) i16 {
        if (self.state == .connecting) return c.POLL.OUT;
        return if (self.conn.out.pending() > 0) c.POLL.IN | c.POLL.OUT else c.POLL.IN;
    }

    pub fn onReady(self: *Stopping, revents: i16) void {
        const cn = self.conn;
        if (self.state == .connecting) {
            cn.finishConnect();
            self.advance();
            return;
        }
        if ((revents & c.POLL.OUT) != 0) cn.flushWrite();
        if (cn.fd >= 0 and (revents & (c.POLL.IN | c.POLL.HUP | c.POLL.ERR)) != 0) {
            // What the program still prints is of no use.
            var discard_buf: [16384]u8 = undefined;
            const n = c.read(cn.fd, &discard_buf, discard_buf.len);
            const again = n < 0 and (sys.getErrno() == sys.errInt(.INTR) or sys.getErrno() == sys.errInt(.AGAIN));
            if (n <= 0 and !again) cn.closeFd();
        }
        if (cn.phase == .closed) self.state = .over;
    }

    fn advance(self: *Stopping) void {
        const cn = self.conn;
        switch (cn.phase) {
            .connecting => {},
            .await_hello => {
                // Only a holder that said hello is known for one without looking.
                const same = if (cn.observed_stat) |*obs| sys.sameOwnedSocket(cn.sock_path.ptr, obs) else true;
                self.state = if (same and cn.sendStop()) .asked else .failed;
            },
            .ready => self.state = if (cn.sendStop()) .asked else .failed,
            .closed => {
                const gone = cn.connect_errno == sys.errInt(.CONNREFUSED) or cn.connect_errno == sys.errInt(.NOENT);
                self.state = if (gone) .over else .failed;
            },
        }
    }
};

/// Drives all of `stops` side by side for up to `timeout_ms`; returns how many
/// holders were not seen to end.
fn waitStops(alloc: std.mem.Allocator, stops: []Stopping, timeout_ms: i64) usize {
    const deadline = sys.nowMs() + timeout_ms;
    if (alloc.alloc(c.pollfd, stops.len)) |pfds| {
        defer alloc.free(pfds);
        while (true) {
            var waiting = false;
            for (stops, pfds) |*s, *pfd| {
                waiting = waiting or s.active();
                // poll() ignores a negative descriptor.
                pfd.* = .{ .fd = if (s.active()) s.conn.fd else -1, .events = s.events(), .revents = 0 };
            }
            const now = sys.nowMs();
            if (!waiting or now >= deadline) break;
            const rc = c.poll(pfds.ptr, @intCast(pfds.len), @intCast(deadline - now));
            if (rc < 0 and sys.getErrno() != sys.errInt(.INTR)) break;
            if (rc <= 0) continue;
            for (stops, pfds) |*s, pfd| {
                if (pfd.revents != 0) s.onReady(pfd.revents);
            }
        }
    } else |_| {}
    var survivors: usize = 0;
    for (stops) |*s| {
        if (s.state != .over) survivors += 1;
        s.conn.closeFd();
    }
    return survivors;
}

/// Stops the holder listening on `sock_path`, waiting for it; `expected_pid`
/// refuses any other process that took the path over.
pub fn stopHolderAt(alloc: std.mem.Allocator, sock_path: []const u8, timeout_ms: i64, expected_pid: i32) void {
    const conn = HolderConn.connect(alloc, sock_path, expected_pid, false, timeout_ms) catch return;
    defer conn.destroy();
    _ = stopConnsSync(alloc, &.{conn}, timeout_ms);
}

/// Stops connected holders together; closes the connections and returns how
/// many holders were not seen to end in time.
pub fn stopConnsSync(alloc: std.mem.Allocator, conns: []const *HolderConn, timeout_ms: i64) usize {
    const stops = alloc.alloc(Stopping, conns.len) catch return conns.len;
    defer alloc.free(stops);
    for (stops, conns) |*s, conn| s.* = .begin(conn);
    return waitStops(alloc, stops, timeout_ms);
}

/// Stops the holders of `conns` and every other one listening in `dirs`, all at
/// once, and cleans up `.exitres`. Returns how many were not seen to end.
pub fn stopHoldersAndOrphans(alloc: std.mem.Allocator, conns: []const *HolderConn, dirs: []const []const u8) usize {
    var all: std.ArrayList(*HolderConn) = .empty;
    defer all.deinit(alloc);
    var held: std.StringHashMapUnmanaged(void) = .empty;
    defer held.deinit(alloc);
    var missed: usize = 0;
    for (conns) |conn| {
        // One without a connection is found by its socket below.
        if (conn.phase == .closed) continue;
        all.append(alloc, conn) catch {
            missed += 1;
            continue;
        };
        held.put(alloc, conn.sock_path, {}) catch {};
    }
    const orphans_from = all.items.len;
    defer for (all.items[orphans_from..]) |conn| conn.destroy();
    for (dirs) |dir| {
        const socks = listHolderSockets(alloc, dir) catch {
            missed += 1;
            continue;
        };
        defer {
            for (socks) |*s| s.deinit(alloc);
            alloc.free(socks);
        }
        for (socks) |s| {
            if (held.contains(s.sock_path)) continue;
            const conn = HolderConn.connect(alloc, s.sock_path, null, true, STOP_CLOSE_TIMEOUT_MS) catch {
                missed += 1;
                continue;
            };
            all.append(alloc, conn) catch {
                conn.destroy();
                missed += 1;
            };
        }
    }
    missed += stopConnsSync(alloc, all.items, STOP_CLOSE_TIMEOUT_MS);
    var empty: std.StringHashMapUnmanaged(void) = .empty;
    for (dirs) |dir| removeOrphanExitReservations(dir, &empty);
    return missed;
}

/// Ends `machine.exec` holders older than `stale_ms` and removes stale exit records.
pub fn pruneExecDir(alloc: std.mem.Allocator, exec_dir: []const u8, stale_ms: i64) void {
    const socks = listHolderSockets(alloc, exec_dir) catch return;
    defer {
        for (socks) |*s| s.deinit(alloc);
        alloc.free(socks);
    }
    var stale: std.ArrayList(*HolderConn) = .empty;
    defer {
        for (stale.items) |conn| conn.destroy();
        stale.deinit(alloc);
    }
    const now_wall = sys.wallMs();
    for (socks) |s| {
        var path_buf: [sys.PATH_MAX]u8 = undefined;
        const z = sys.bufPrintZ(&path_buf, "{s}", .{s.sock_path}) catch continue;
        var st: sys.Stat = undefined;
        if (!sys.lstatPath(z.ptr, &st) or !sys.isSocketMode(st.mode)) continue;
        if (now_wall - sys.statMtimeMs(&st) <= stale_ms) continue;
        const conn = HolderConn.connect(alloc, s.sock_path, null, true, STOP_CLOSE_TIMEOUT_MS) catch continue;
        stale.append(alloc, conn) catch conn.destroy();
    }
    _ = stopConnsSync(alloc, stale.items, STOP_CLOSE_TIMEOUT_MS);
    removeExitRecords(exec_dir, stale_ms, null, null, null);
}

test "parseHelloJson and readExitRecord" {
    const a = std.testing.allocator;
    const raw = "{\"v\":1,\"snapshot\":true,\"pid\":123,\"pgid\":123,\"cols\":80,\"rows\":24,\"exited\":false,\"exit_code\":0,\"signal\":0,\"ring_start_seq\":10,\"ring_end_seq\":9007199254740995}";
    const info = try parseHelloJson(a, raw);
    try std.testing.expect(info.snapshot);
    try std.testing.expectEqual(@as(i32, 123), info.pid);
    try std.testing.expectEqual(@as(u64, 9007199254740995), info.ring_end_seq);
}

test "HolderConn.drainFrames sets yielded only when another complete frame remains after RX_TURN_BYTES" {
    const a = std.testing.allocator;
    const sock_z = try a.dupeSentinel(u8, "/tmp/unused.sock", 0);
    const conn = try a.create(HolderConn);
    conn.* = .{
        .alloc = a,
        .sock_path = sock_z,
        .phase = .ready,
        .info = .{ .v = 1, .snapshot = false },
    };
    defer conn.destroy();

    const Counter = struct {
        frames: usize = 0,
        fn onFrame(self: *@This(), _: *HolderConn, _: HolderFrame) void {
            self.frames += 1;
        }
    };
    const appendDataFrame = struct {
        fn add(alloc: std.mem.Allocator, cn: *HolderConn, seq: u64, payload_len: usize) !void {
            const total = proto.HEADER_SIZE + 8 + payload_len;
            const buf = try alloc.alloc(u8, total);
            defer alloc.free(buf);
            const hdr = proto.encodeHeader(proto.MSG_DATA, @intCast(8 + payload_len));
            @memcpy(buf[0..proto.HEADER_SIZE], &hdr);
            proto.putU64Be(buf[proto.HEADER_SIZE .. proto.HEADER_SIZE + 8], seq);
            @memset(buf[proto.HEADER_SIZE + 8 ..], 'x');
            try std.testing.expect(cn.in.append(alloc, buf, proto.HEADER_SIZE + proto.MAX_PAYLOAD + 65536));
        }
    }.add;

    // 1. Exact >= RX_TURN_BYTES with NO trailing frame -> yielded MUST be false.
    try appendDataFrame(a, conn, 65536, 65536);
    var counter: Counter = .{};
    _ = conn.drainFrames(false, &counter, Counter.onFrame);
    try std.testing.expectEqual(@as(usize, 1), counter.frames);
    try std.testing.expect(!conn.yielded);

    // 2. >= RX_TURN_BYTES with only a partial header remaining -> yielded MUST be false.
    try appendDataFrame(a, conn, 131072, 65536);
    const partial_hdr = proto.encodeHeader(proto.MSG_DATA, 16);
    try std.testing.expect(conn.in.append(a, partial_hdr[0..3], proto.HEADER_SIZE + proto.MAX_PAYLOAD + 65536));
    _ = conn.drainFrames(false, &counter, Counter.onFrame);
    try std.testing.expectEqual(@as(usize, 2), counter.frames);
    try std.testing.expect(!conn.yielded);
    conn.in.consume(a, conn.in.pending());

    // 3. >= RX_TURN_BYTES with another complete frame remaining -> yielded MUST be true.
    try appendDataFrame(a, conn, 196608, 65536);
    try appendDataFrame(a, conn, 196612, 4);
    _ = conn.drainFrames(false, &counter, Counter.onFrame);
    try std.testing.expectEqual(@as(usize, 3), counter.frames);
    try std.testing.expect(conn.yielded);

    // Next turn drains the remaining frame and clears yielded.
    _ = conn.drainFrames(false, &counter, Counter.onFrame);
    try std.testing.expectEqual(@as(usize, 4), counter.frames);
    try std.testing.expect(!conn.yielded);
}
