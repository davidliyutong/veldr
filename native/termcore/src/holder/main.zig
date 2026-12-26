//! Pure-Zig drop-in replacement for `native/pty-holder/pty-holder.c`.
//! Implements 100% of `native/pty-holder/protocol.h` v1 over a single-threaded
//! `poll()` event loop with Ghostty's pure-Zig `ghostty-vt` module.
const std = @import("std");
const c = std.c;
const proto = @import("../common/proto.zig");
const queue = @import("../common/queue.zig");
const json = @import("../common/json.zig");
const sys = @import("../common/sys.zig");
const vt_mod = @import("../common/vt.zig");

const CLIENT_OUTBUF_MAX: usize = 512 * 1024;
const CLIENT_STALL_TIMEOUT_MS: i64 = 5000;
const REPLAY_CHUNK_SIZE: usize = 32 * 1024;
const REPLAY_HIGH_WATER: usize = 128 * 1024;
const PTY_INBUF_MAX: usize = 2 * 1024 * 1024;
const STOP_SIGTERM_WAIT_MS: i64 = 500;
const STOP_SIGKILL_WAIT_MS: i64 = 500;
const SOCK_CHECK_INTERVAL_MS: i64 = 30_000;
const SPAWNED_READY_FD: c_int = 3;

/// Global self-pipe write end for async-signal-safe wakeup.
var g_sig_write_fd: std.atomic.Value(c_int) = .init(-1);

fn onSignal(signo: c.SIG) callconv(.c) void {
    const saved = sys.getErrno();
    const fd = g_sig_write_fd.load(.monotonic);
    if (fd >= 0) {
        const b: [1]u8 = .{if (signo == c.SIG.CHLD) 'C' else 'T'};
        _ = c.write(fd, &b, 1);
    }
    sys.setErrno(saved);
}

const StartupStage = enum(u16) {
    unknown = 0,
    args = 1,
    openpty = 2,
    sock_bind = 3,
    exit_reserve = 4,
    fork = 5,
    setsid = 6,
    tiocsctty = 7,
    dup2 = 8,
    chdir = 9,
    execvp = 10,
    nonblock = 11,

    fn name(self: StartupStage) []const u8 {
        return switch (self) {
            .args => "args",
            .openpty => "openpty",
            .sock_bind => "sock_bind",
            .exit_reserve => "exit_reserve",
            .fork => "fork",
            .setsid => "setsid",
            .tiocsctty => "tiocsctty",
            .dup2 => "dup2",
            .chdir => "chdir",
            .execvp => "execvp",
            .nonblock => "nonblock",
            .unknown => "startup",
        };
    }
};

const ExecError = extern struct {
    stage: u16,
    errnum: i32,
};

fn writeStderr(msg: []const u8) void {
    _ = sys.writeAllFd(2, msg);
}

fn writeStdout(msg: []const u8) void {
    _ = sys.writeAllFd(1, msg);
}

fn reportStartupErrorStage(ready_fd: c_int, stage: StartupStage, msg: []const u8, errnum: c_int) void {
    var raw_buf: [512]u8 = undefined;
    const raw = if (errnum != 0)
        std.fmt.bufPrint(&raw_buf, "{s}: {s}", .{ msg, sys.errStr(errnum) }) catch msg
    else
        std.fmt.bufPrint(&raw_buf, "{s}", .{msg}) catch msg;

    if (ready_fd >= 0) {
        var esc_buf: [768]u8 = undefined;
        const escaped = json.escapeIntoBuf(&esc_buf, raw);
        var line_buf: [1024]u8 = undefined;
        const line = if (sys.errnoSymbol(errnum)) |sym|
            std.fmt.bufPrint(
                &line_buf,
                "{{\"ok\":false,\"stage\":\"{s}\",\"errno\":\"{s}\",\"errnum\":{d},\"error\":\"{s}\"}}\n",
                .{ stage.name(), sym, errnum, escaped },
            ) catch return
        else
            std.fmt.bufPrint(
                &line_buf,
                "{{\"ok\":false,\"stage\":\"{s}\",\"errnum\":{d},\"error\":\"{s}\"}}\n",
                .{ stage.name(), errnum, escaped },
            ) catch return;
        _ = sys.writeAllFd(ready_fd, line);
    } else {
        var err_buf: [600]u8 = undefined;
        const line = std.fmt.bufPrint(&err_buf, "pty-holder: {s}\n", .{raw}) catch return;
        writeStderr(line);
    }
}

fn reportStartupError(ready_fd: c_int, msg: []const u8, errnum: c_int) void {
    reportStartupErrorStage(ready_fd, .unknown, msg, errnum);
}

const FlowState = enum { live, await_replay, replay };

const ClientState = struct {
    fd: c_int = -1,
    in: queue.ByteQueue = .{},
    out: queue.ByteQueue = .{},
    flow: FlowState = .live,
    snapshot: ?[]u8 = null,
    snapshot_off: usize = 0,
    replay_cursor: u64 = 0,
    last_write_ms: i64 = 0,
    connected_while_alive: bool = false,
    exited_queued: bool = false,
    total_out_queued: u64 = 0,
    total_out_written: u64 = 0,
    exited_flush_mark: u64 = 0,

    fn close(self: *ClientState, alloc: std.mem.Allocator) void {
        if (self.fd >= 0) {
            _ = c.close(self.fd);
            self.fd = -1;
        }
        self.in.deinit(alloc);
        self.out.deinit(alloc);
        if (self.snapshot) |snap| {
            alloc.free(snap);
            self.snapshot = null;
        }
        self.* = .{};
    }

    fn exitedFlushed(self: *const ClientState) bool {
        return self.exited_queued and self.total_out_written >= self.exited_flush_mark;
    }
};

const HolderState = struct {
    alloc: std.mem.Allocator,
    sock_path: [:0]const u8,
    sock_dev: sys.Dev = 0,
    sock_ino: sys.Ino = 0,
    sock_bound: bool = false,
    exit_res_fd: c_int = -1,
    exit_res_path_buf: [sys.PATH_MAX]u8 = @splat(0),
    exit_res_path_len: usize = 0,

    listen_fd: c_int = -1,
    master_fd: c_int = -1,
    sig_read_fd: c_int = -1,
    sig_write_fd: c_int = -1,

    child_pid: c.pid_t = 0,
    child_pgid: c.pid_t = 0,
    cols: u16 = proto.DEFAULT_COLS,
    rows: u16 = proto.DEFAULT_ROWS,
    exit_grace_ms: u32 = proto.DEFAULT_EXIT_GRACE,

    child_exited: bool = false,
    exit_code: i32 = 0,
    exit_signal: i32 = 0,
    exit_grace_deadline_ms: i64 = 0,

    stopping: bool = false,
    sigkill_sent: bool = false,
    stop_kill_deadline_ms: i64 = 0,
    done: bool = false,
    next_sock_check_ms: i64 = 0,

    vt: ?*vt_mod.HolderVt = null,
    ring: queue.RingBuf = .{},
    pty_in: queue.ByteQueue = .{},
    client: ClientState = .{},

    fn hasExitResPath(self: *const HolderState) bool {
        return self.exit_res_path_len > 0;
    }

    fn exitResPathZ(self: *const HolderState) [*:0]const u8 {
        return @ptrCast(&self.exit_res_path_buf);
    }

    fn deinit(self: *HolderState, unlink_res_if_owned: bool) void {
        if (self.listen_fd >= 0) {
            _ = c.close(self.listen_fd);
            self.listen_fd = -1;
        }
        if (self.master_fd >= 0) {
            _ = c.close(self.master_fd);
            self.master_fd = -1;
        }
        self.cleanupExitReservation(unlink_res_if_owned);
        self.unlinkOwnedSocket();
        // Close the client socket only after unlinking our listen socket so
        // callers awaiting EOF from MSG_STOP observe the socket already gone.
        self.client.close(self.alloc);
        g_sig_write_fd.store(-1, .monotonic);
        if (self.sig_read_fd >= 0) {
            _ = c.close(self.sig_read_fd);
            self.sig_read_fd = -1;
        }
        if (self.sig_write_fd >= 0) {
            _ = c.close(self.sig_write_fd);
            self.sig_write_fd = -1;
        }
        self.pty_in.deinit(self.alloc);
        if (self.vt) |hv| {
            hv.destroy();
            self.vt = null;
        }
        self.ring.deinit(self.alloc);
    }

    fn socketLost(self: *const HolderState) bool {
        if (!self.sock_bound) return false;
        var cur: sys.Stat = undefined;
        if (!sys.lstatPath(self.sock_path.ptr, &cur)) {
            const e = sys.getErrno();
            return e == sys.errInt(.NOENT) or e == sys.errInt(.NOTDIR);
        }
        if (self.sock_dev == 0 and self.sock_ino == 0) return false;
        return cur.dev != self.sock_dev or cur.ino != self.sock_ino;
    }

    fn unlinkOwnedSocket(self: *HolderState) void {
        if (!self.sock_bound) return;
        var cur: sys.Stat = undefined;
        if (sys.lstatPath(self.sock_path.ptr, &cur) and
            cur.dev == self.sock_dev and cur.ino == self.sock_ino)
        {
            _ = c.unlink(self.sock_path.ptr);
        }
        self.sock_bound = false;
    }

    fn cleanupExitReservation(self: *HolderState, unlink_file: bool) void {
        if (self.exit_res_fd >= 0) {
            _ = c.close(self.exit_res_fd);
            self.exit_res_fd = -1;
        }
        if (self.hasExitResPath()) {
            if (unlink_file) _ = c.unlink(self.exitResPathZ());
            self.exit_res_path_buf[0] = 0;
            self.exit_res_path_len = 0;
        }
    }

    fn reserveExitRecord(self: *HolderState, ready_fd: c_int) bool {
        var res_buf: [sys.PATH_MAX]u8 = undefined;
        const res_path = proto.formatSiblingPath(self.sock_path, proto.EXIT_RES_SUFFIX, &res_buf) orelse return true;
        const fd = c.open(
            res_path.ptr,
            .{ .ACCMODE = .RDWR, .CREAT = true, .EXCL = true, .NOFOLLOW = true, .CLOEXEC = true },
            @as(c.mode_t, 0o600),
        );
        if (fd < 0) {
            const e = sys.getErrno();
            if (sys.isSpaceOrRoErrno(e)) {
                reportStartupErrorStage(ready_fd, .exit_reserve, "failed to reserve exit record", e);
                return false;
            }
            return true;
        }
        const fr = sys.posixFallocate(fd, 0, proto.EXIT_RES_BYTES);
        if (fr != 0 and sys.isSpaceOrRoErrno(fr)) {
            _ = c.close(fd);
            _ = c.unlink(res_path.ptr);
            reportStartupErrorStage(ready_fd, .exit_reserve, "failed to allocate exit record", fr);
            return false;
        }
        const zeros: [proto.EXIT_RES_BYTES]u8 = @splat(0);
        if (!sys.pwriteAllFd(fd, &zeros, 0) or c.fsync(fd) != 0) {
            const e = sys.getErrno();
            _ = c.close(fd);
            _ = c.unlink(res_path.ptr);
            if (sys.isSpaceOrRoErrno(e)) {
                reportStartupErrorStage(ready_fd, .exit_reserve, "failed to write exit record reservation", e);
                return false;
            }
            return true;
        }
        self.exit_res_fd = fd;
        @memcpy(self.exit_res_path_buf[0 .. res_path.len + 1], res_path.ptr[0 .. res_path.len + 1]);
        self.exit_res_path_len = res_path.len;
        return true;
    }

    fn writeExitRecord(self: *HolderState) void {
        if (!self.sock_bound or self.socketLost()) {
            self.cleanupExitReservation(false);
            return;
        }
        var path_buf: [sys.PATH_MAX]u8 = undefined;
        const exit_path = proto.formatSiblingPath(self.sock_path, proto.EXIT_SUFFIX, &path_buf) orelse return;
        var line_buf: [64]u8 = undefined;
        const line = std.fmt.bufPrint(&line_buf, "{d} {d} {d}\n", .{ self.exit_code, self.exit_signal, self.child_pid }) catch return;

        if (self.exit_res_fd >= 0 and self.hasExitResPath()) {
            const fd = self.exit_res_fd;
            self.exit_res_fd = -1;
            var ok = sys.pwriteAllFd(fd, line, 0) and c.ftruncate(fd, @intCast(line.len)) == 0 and c.fsync(fd) == 0;
            if (c.close(fd) != 0) ok = false;
            if (ok and c.rename(self.exitResPathZ(), exit_path.ptr) == 0) {
                self.exit_res_path_buf[0] = 0;
                self.exit_res_path_len = 0;
                return;
            }
            _ = c.unlink(self.exitResPathZ());
            self.exit_res_path_buf[0] = 0;
            self.exit_res_path_len = 0;
        }

        // Fallback when reservation was unavailable.
        var tmp_buf: [sys.PATH_MAX]u8 = undefined;
        const tmp_path = sys.bufPrintZ(&tmp_buf, "{s}.{d}.tmp", .{ exit_path, c.getpid() }) catch return;
        const fd = c.open(
            tmp_path.ptr,
            .{ .ACCMODE = .WRONLY, .CREAT = true, .EXCL = true, .NOFOLLOW = true, .CLOEXEC = true },
            @as(c.mode_t, 0o600),
        );
        if (fd < 0) return;
        var ok = sys.writeAllFd(fd, line);
        if (c.close(fd) != 0) ok = false;
        if (!ok or c.rename(tmp_path.ptr, exit_path.ptr) != 0) {
            _ = c.unlink(tmp_path.ptr);
        }
    }

    fn clientFlush(self: *HolderState) void {
        const cl = &self.client;
        while (cl.fd >= 0 and cl.out.pending() > 0) {
            const slice = cl.out.readable();
            const n = c.write(cl.fd, slice.ptr, slice.len);
            if (n > 0) {
                cl.out.consume(self.alloc, @intCast(n));
                cl.total_out_written += @intCast(n);
                cl.last_write_ms = sys.nowMs();
                continue;
            }
            if (n < 0) {
                const e = sys.getErrno();
                if (e == sys.errInt(.INTR)) continue;
                if (e == sys.errInt(.AGAIN)) break;
            }
            const exit_now = self.child_exited and cl.connected_while_alive and cl.exitedFlushed();
            cl.close(self.alloc);
            if (exit_now) self.done = true;
            return;
        }
    }

    fn clientQueueFrame2(self: *HolderState, kind: u8, p1: []const u8, p2: []const u8) bool {
        const cl = &self.client;
        if (cl.fd < 0) return false;
        const payload_len = p1.len + p2.len;
        if (payload_len > proto.MAX_PAYLOAD) return false;
        const total = proto.HEADER_SIZE + payload_len;

        if (cl.out.pending() + total > CLIENT_OUTBUF_MAX) {
            self.clientFlush();
            if (cl.fd < 0) return false;
            if (cl.out.pending() + total > CLIENT_OUTBUF_MAX) return false;
        }

        const was_empty = cl.out.pending() == 0;
        if (!cl.out.reserve(self.alloc, total, CLIENT_OUTBUF_MAX)) return false;

        const hdr = proto.encodeHeader(kind, @intCast(payload_len));
        cl.out.appendReserved(&hdr);
        cl.out.appendReserved(p1);
        cl.out.appendReserved(p2);
        cl.total_out_queued += total;
        if (was_empty) cl.last_write_ms = sys.nowMs();
        return true;
    }

    fn clientQueueHello(self: *HolderState) bool {
        var buf: [512]u8 = undefined;
        const slice = std.fmt.bufPrint(
            &buf,
            "{{\"v\":{d},\"snapshot\":{s},\"pid\":{d},\"pgid\":{d},\"cols\":{d},\"rows\":{d}," ++
                "\"exited\":{s},\"exit_code\":{d},\"signal\":{d}," ++
                "\"ring_start_seq\":{d},\"ring_end_seq\":{d}}}",
            .{
                proto.PROTO_VERSION,
                if (self.vt != null) "true" else "false",
                self.child_pid,
                self.child_pgid,
                self.cols,
                self.rows,
                if (self.child_exited) "true" else "false",
                self.exit_code,
                self.exit_signal,
                self.ring.startSeq(),
                self.ring.end_seq,
            },
        ) catch return false;
        return self.clientQueueFrame2(proto.MSG_HELLO, slice, &.{});
    }

    fn clientQueueExited(self: *HolderState) bool {
        const cl = &self.client;
        if (cl.fd < 0 or cl.exited_queued) return true;
        var buf: [128]u8 = undefined;
        const slice = std.fmt.bufPrint(&buf, "{{\"exit_code\":{d},\"signal\":{d}}}", .{ self.exit_code, self.exit_signal }) catch return false;
        if (!self.clientQueueFrame2(proto.MSG_EXITED, slice, &.{})) return false;
        cl.exited_queued = true;
        cl.exited_flush_mark = cl.total_out_queued;
        return true;
    }

    fn clientQueueData(self: *HolderState, end_seq: u64, data: []const u8) bool {
        var seq_be: [8]u8 = undefined;
        proto.putU64Be(&seq_be, end_seq);
        return self.clientQueueFrame2(proto.MSG_DATA, &seq_be, data);
    }

    fn clientQueueReplayEnd(self: *HolderState, end_seq: u64) bool {
        var seq_be: [8]u8 = undefined;
        proto.putU64Be(&seq_be, end_seq);
        return self.clientQueueFrame2(proto.MSG_REPLAY_END, &seq_be, &.{});
    }

    fn clientPumpReplay(self: *HolderState) void {
        const cl = &self.client;
        while (cl.fd >= 0 and cl.flow == .replay) {
            if (cl.out.pending() >= REPLAY_HIGH_WATER) break;
            if (cl.snapshot) |snap| {
                var hdr: [16]u8 = undefined;
                proto.putU64Be(hdr[0..8], cl.replay_cursor);
                proto.putU32Be(hdr[8..12], @intCast(snap.len));
                proto.putU32Be(hdr[12..16], @intCast(cl.snapshot_off));
                const n = @min(snap.len - cl.snapshot_off, REPLAY_CHUNK_SIZE);
                if (!self.clientQueueFrame2(proto.MSG_CHECKPOINT, &hdr, snap[cl.snapshot_off .. cl.snapshot_off + n])) break;
                cl.snapshot_off += n;
                if (cl.snapshot_off == snap.len) {
                    self.alloc.free(snap);
                    cl.snapshot = null;
                    cl.snapshot_off = 0;
                }
                continue;
            }
            const rstart = self.ring.startSeq();
            if (cl.replay_cursor < rstart) {
                if (self.vt) |hv| {
                    // Wait for the client socket buffer to drain before taking a fresh
                    // checkpoint so output floods coalesce into one fresher snapshot
                    // without ever aborting an already-started MSG_CHECKPOINT.
                    if (cl.out.pending() > 0) {
                        self.clientFlush();
                        if (cl.fd < 0 or cl.out.pending() > 0) return;
                    }
                    const snap = hv.snapshot(self.alloc) catch {
                        cl.close(self.alloc);
                        return;
                    };
                    cl.snapshot = snap;
                    cl.snapshot_off = 0;
                    cl.replay_cursor = self.ring.end_seq;
                    continue;
                } else {
                    cl.replay_cursor = rstart;
                }
            }
            if (cl.replay_cursor >= self.ring.end_seq) {
                if (!self.clientQueueReplayEnd(self.ring.end_seq)) break;
                cl.flow = .live;
                if (self.child_exited and !cl.exited_queued) {
                    if (!self.clientQueueExited()) {
                        cl.close(self.alloc);
                        return;
                    }
                }
                break;
            }
            const chunk = self.ring.slice(cl.replay_cursor, REPLAY_CHUNK_SIZE);
            if (chunk.len == 0) break;
            const next_seq = cl.replay_cursor + @as(u64, chunk.len);
            if (!self.clientQueueData(next_seq, chunk)) break;
            cl.replay_cursor = next_seq;
        }
        self.clientFlush();
    }

    fn flushPtyIn(self: *HolderState) void {
        while (self.master_fd >= 0 and self.pty_in.pending() > 0) {
            const slice = self.pty_in.readable();
            const n = c.write(self.master_fd, slice.ptr, slice.len);
            if (n > 0) {
                self.pty_in.consume(self.alloc, @intCast(n));
                continue;
            }
            if (n < 0) {
                const e = sys.getErrno();
                if (e == sys.errInt(.INTR)) continue;
                if (e == sys.errInt(.AGAIN)) break;
            }
            self.pty_in.deinit(self.alloc);
            break;
        }
    }

    fn writePtyInput(self: *HolderState, data: []const u8) void {
        if (self.master_fd < 0 or data.len == 0) return;
        var offset: usize = 0;
        if (self.pty_in.pending() == 0) {
            while (offset < data.len) {
                const n = c.write(self.master_fd, data.ptr + offset, data.len - offset);
                if (n > 0) {
                    offset += @intCast(n);
                    continue;
                }
                if (n < 0) {
                    const e = sys.getErrno();
                    if (e == sys.errInt(.INTR)) continue;
                    if (e == sys.errInt(.AGAIN)) break;
                }
                return;
            }
        }
        if (offset < data.len) {
            _ = self.pty_in.append(self.alloc, data[offset..], PTY_INBUF_MAX);
        }
    }

    fn onVtWritePty(ctx: ?*anyopaque, data: []const u8) void {
        const self: *HolderState = @ptrCast(@alignCast(ctx.?));
        self.writePtyInput(data);
    }

    fn emitPtyBytes(self: *HolderState, data: []const u8) bool {
        if (data.len == 0) return false;
        if (self.vt) |hv| hv.write(data);
        self.ring.append(data);

        const cl = &self.client;
        if (cl.fd >= 0 and cl.flow == .live) {
            if (!self.clientQueueData(self.ring.end_seq, data)) {
                if (cl.fd < 0) return false;
                cl.flow = .replay;
                cl.replay_cursor = self.ring.end_seq - @as(u64, data.len);
                return false;
            }
            return true;
        }
        return false;
    }

    /// Drains readable PTY bytes; returns true if master hit EOF/EIO and was closed.
    fn drainPtyMaster(self: *HolderState, max_reads: usize) bool {
        var buf: [16384]u8 = undefined;
        var queued = false;
        defer if (queued) self.clientFlush();
        var i: usize = 0;
        while (i < max_reads and self.master_fd >= 0) : (i += 1) {
            const n = c.read(self.master_fd, &buf, buf.len);
            if (n > 0) {
                if (self.emitPtyBytes(buf[0..@intCast(n)])) queued = true;
                continue;
            }
            if (n < 0) {
                const e = sys.getErrno();
                if (e == sys.errInt(.INTR)) continue;
                if (e == sys.errInt(.AGAIN)) return false;
            }
            _ = c.close(self.master_fd);
            self.master_fd = -1;
            self.pty_in.deinit(self.alloc);
            return true;
        }
        return false;
    }

    fn deliverSignal(self: *HolderState, signo: c_int) void {
        if (self.child_exited or self.child_pgid <= 0) return;
        const fg: c.pid_t = if (self.master_fd >= 0) sys.getTcPgrp(self.master_fd) else -1;
        const sig_int = @as(c_int, @intCast(@backingInt(c.SIG.INT)));
        const sig_quit = @as(c_int, @intCast(@backingInt(c.SIG.QUIT)));
        const sig_tstp = @as(c_int, @intCast(@backingInt(c.SIG.TSTP)));
        const sig_hup = @as(c_int, @intCast(@backingInt(c.SIG.HUP)));
        const sig_term = @as(c_int, @intCast(@backingInt(c.SIG.TERM)));
        const sig_kill = @as(c_int, @intCast(@backingInt(c.SIG.KILL)));
        const sig_cont = @as(c_int, @intCast(@backingInt(c.SIG.CONT)));
        const sig_winch = @as(c_int, @intCast(@backingInt(c.SIG.WINCH)));

        if (signo == sig_int or signo == sig_quit or signo == sig_tstp) {
            if (fg > 0 and fg != self.child_pgid) {
                if (sys.killPid(-fg, signo) == 0) return;
            }
            if (sys.killPid(-self.child_pgid, signo) != 0 and sys.getErrno() == sys.errInt(.SRCH) and self.child_pid > 0) {
                _ = sys.killPid(self.child_pid, signo);
            }
            return;
        }
        if (signo == sig_hup or signo == sig_term or signo == sig_kill or signo == sig_cont or signo == sig_winch) {
            if (fg > 0 and fg != self.child_pgid) {
                _ = sys.killPid(-fg, signo);
            }
            if (sys.killPid(-self.child_pgid, signo) != 0 and sys.getErrno() == sys.errInt(.SRCH) and self.child_pid > 0) {
                _ = sys.killPid(self.child_pid, signo);
            }
            return;
        }
        if (sys.killPid(-self.child_pgid, signo) != 0 and sys.getErrno() == sys.errInt(.SRCH) and self.child_pid > 0) {
            _ = sys.killPid(self.child_pid, signo);
        }
    }

    fn beginStop(self: *HolderState) void {
        self.stopping = true;
        if (self.child_exited) {
            self.done = true;
            return;
        }
        if (!self.sigkill_sent and self.stop_kill_deadline_ms == 0) {
            self.deliverSignal(@intCast(@backingInt(c.SIG.TERM)));
            self.stop_kill_deadline_ms = sys.nowMs() + STOP_SIGTERM_WAIT_MS;
        }
    }

    fn reapChild(self: *HolderState) void {
        if (self.child_exited or self.child_pid <= 0) return;
        var wstatus: c_int = 0;
        var r: c.pid_t = 0;
        while (true) {
            r = c.waitpid(self.child_pid, &wstatus, c.W.NOHANG);
            if (r < 0 and sys.getErrno() == sys.errInt(.INTR)) continue;
            break;
        }
        if (r != self.child_pid) {
            if (r < 0 and sys.getErrno() == sys.errInt(.CHILD)) {
                self.child_exited = true;
                self.exit_code = -1;
                self.exit_signal = 0;
            } else {
                return;
            }
        } else {
            const ws: u32 = @bitCast(wstatus);
            if (!c.W.IFEXITED(ws) and !c.W.IFSIGNALED(ws)) return;
            if (self.master_fd >= 0) {
                _ = self.drainPtyMaster(256);
                if (self.master_fd >= 0) {
                    _ = c.close(self.master_fd);
                    self.master_fd = -1;
                    self.pty_in.deinit(self.alloc);
                }
            }
            self.child_exited = true;
            if (c.W.IFEXITED(ws)) {
                self.exit_code = @intCast(c.W.EXITSTATUS(ws));
                self.exit_signal = 0;
            } else {
                self.exit_code = -1;
                self.exit_signal = @intCast(@backingInt(c.W.TERMSIG(ws)));
            }
        }

        if (!self.stopping) self.writeExitRecord();

        if (self.client.fd >= 0 and self.client.flow == .live and !self.client.exited_queued) {
            if (!self.clientQueueExited()) {
                self.client.close(self.alloc);
            } else {
                self.clientFlush();
            }
        }

        if (self.stopping) {
            self.done = true;
            return;
        }

        self.exit_grace_deadline_ms = sys.nowMs() + @as(i64, self.exit_grace_ms);
        if (self.exit_grace_ms == 0 and (self.client.fd < 0 or self.client.exitedFlushed())) {
            self.done = true;
        }
    }

    fn acceptClients(self: *HolderState) void {
        while (true) {
            const cfd = c.accept(self.listen_fd, null, null);
            if (cfd < 0) {
                const e = sys.getErrno();
                if (e == sys.errInt(.INTR)) continue;
                break;
            }
            if (!sys.setCloexec(cfd) or !sys.setNonblock(cfd)) {
                _ = c.close(cfd);
                continue;
            }
            if (!sys.verifyPeerUid(cfd)) {
                _ = c.close(cfd);
                continue;
            }
            if (self.client.fd >= 0) self.client.close(self.alloc);
            self.client = .{
                .fd = cfd,
                .flow = if (self.vt != null) .await_replay else .live,
                .last_write_ms = sys.nowMs(),
                .connected_while_alive = !self.child_exited,
            };
            if (!self.clientQueueHello()) {
                self.client.close(self.alloc);
                continue;
            }
            if (self.child_exited and self.vt == null) {
                if (!self.clientQueueExited()) {
                    self.client.close(self.alloc);
                    continue;
                }
            }
            self.clientFlush();
        }
    }

    fn dispatchClientFrame(self: *HolderState, kind: u8, payload: []const u8) bool {
        switch (kind) {
            proto.MSG_INPUT => {
                self.writePtyInput(payload);
                return true;
            },
            proto.MSG_DISPLAY => {
                const hv = self.vt orelse return false;
                if (payload.len != 14) return false;
                hv.applyDisplay(payload[0..14]);
                return true;
            },
            proto.MSG_RESIZE => {
                if (payload.len != 4) return false;
                const cols = proto.getU16Be(payload[0..2]);
                const rows = proto.getU16Be(payload[2..4]);
                if (cols == 0 or rows == 0 or (self.vt != null and !proto.validGrid(cols, rows))) return true;
                if (self.cols == cols and self.rows == rows) return true;
                if (self.vt) |hv| {
                    hv.resize(cols, rows) catch return false;
                    self.ring.len = 0;
                    self.ring.end_seq += 1;
                    var seq_be: [8]u8 = undefined;
                    proto.putU64Be(&seq_be, self.ring.end_seq);
                    if (self.client.flow == .live and !self.clientQueueFrame2(proto.MSG_GRID, &seq_be, payload)) {
                        self.client.flow = .replay;
                        self.client.replay_cursor = self.ring.end_seq - 1;
                    }
                }
                self.cols = cols;
                self.rows = rows;
                if (self.master_fd >= 0) sys.setWinsize(self.master_fd, cols, rows);
                return true;
            },
            proto.MSG_SIGNAL => {
                if (payload.len != 4) return false;
                const raw_sig = proto.getU32Be(payload[0..4]);
                if (raw_sig > std.math.maxInt(c_int)) return true;
                const signo: c_int = @intCast(raw_sig);
                if (!sys.isAllowedSignal(signo)) return true;
                self.deliverSignal(signo);
                return true;
            },
            proto.MSG_REPLAY => {
                if (payload.len != 8) return false;
                const from_seq = proto.getU64Be(payload[0..8]);
                if (self.client.flow == .replay or from_seq > self.ring.end_seq) return false;
                self.client.flow = .replay;
                self.client.replay_cursor = from_seq;
                self.clientPumpReplay();
                return self.client.fd >= 0;
            },
            proto.MSG_STATUS => {
                if (payload.len != 0) return false;
                if (!self.clientQueueHello()) return false;
                self.clientFlush();
                return self.client.fd >= 0;
            },
            proto.MSG_STOP => {
                if (payload.len != 0) return false;
                self.beginStop();
                return true;
            },
            else => return false,
        }
    }

    fn handleClientRead(self: *HolderState) void {
        const cl = &self.client;
        var tmp: [16384]u8 = undefined;
        const max_in = proto.HEADER_SIZE + proto.MAX_PAYLOAD;

        var iter: usize = 0;
        while (iter < 8 and cl.fd >= 0) : (iter += 1) {
            const n = c.read(cl.fd, &tmp, tmp.len);
            if (n > 0) {
                if (!cl.in.append(self.alloc, tmp[0..@intCast(n)], max_in + tmp.len)) {
                    cl.close(self.alloc);
                    return;
                }
                while (cl.fd >= 0 and cl.in.pending() >= proto.HEADER_SIZE) {
                    const avail = cl.in.readable();
                    const dec = proto.decodeHeader(avail[0..proto.HEADER_SIZE]);
                    if (dec.length > proto.MAX_PAYLOAD) {
                        cl.close(self.alloc);
                        return;
                    }
                    const frame_len = proto.HEADER_SIZE + @as(usize, dec.length);
                    if (avail.len < frame_len) break;
                    const payload = avail[proto.HEADER_SIZE..frame_len];
                    const ok = self.dispatchClientFrame(dec.kind, payload);
                    if (cl.fd < 0) return;
                    if (!ok) {
                        cl.close(self.alloc);
                        return;
                    }
                    cl.in.consume(self.alloc, frame_len);
                    if (self.done) return;
                }
                continue;
            }
            if (n < 0) {
                const e = sys.getErrno();
                if (e == sys.errInt(.INTR)) continue;
                if (e == sys.errInt(.AGAIN)) break;
            }
            const exit_now = self.child_exited and cl.connected_while_alive and cl.exitedFlushed();
            cl.close(self.alloc);
            if (exit_now) self.done = true;
            return;
        }
    }

    fn handleSigPipe(self: *HolderState) void {
        var buf: [64]u8 = undefined;
        var saw_term = false;
        var saw_chld = false;
        while (true) {
            const n = c.read(self.sig_read_fd, &buf, buf.len);
            if (n > 0) {
                for (buf[0..@intCast(n)]) |b| {
                    if (b == 'T') saw_term = true else if (b == 'C') saw_chld = true;
                }
                continue;
            }
            if (n < 0 and sys.getErrno() == sys.errInt(.INTR)) continue;
            break;
        }
        if (saw_chld) self.reapChild();
        if (saw_term) self.beginStop();
    }

    fn computePollTimeoutMs(self: *const HolderState, now: i64) c_int {
        var timeout: c_int = -1;
        const clamp = struct {
            fn minT(cur: c_int, rem: i64, floor: c_int) c_int {
                const t: c_int = if (rem <= 0)
                    floor
                else if (rem > std.math.maxInt(c_int))
                    std.math.maxInt(c_int)
                else
                    @intCast(rem);
                return if (cur < 0 or t < cur) t else cur;
            }
        }.minT;

        if (self.stopping and !self.child_exited and self.stop_kill_deadline_ms > 0) {
            timeout = clamp(timeout, self.stop_kill_deadline_ms - now, 1);
        }
        if (self.child_exited and !self.stopping) {
            timeout = clamp(timeout, self.exit_grace_deadline_ms - now, 0);
        }
        if (self.master_fd < 0 and !self.child_exited) {
            if (timeout < 0 or 2000 < timeout) timeout = 2000;
        }
        if (self.client.fd < 0 and !self.stopping and !self.child_exited) {
            timeout = clamp(timeout, self.next_sock_check_ms - now, 0);
        }
        const cl = &self.client;
        if (cl.fd >= 0 and (cl.out.pending() > 0 or cl.flow == .replay)) {
            timeout = clamp(timeout, (cl.last_write_ms + CLIENT_STALL_TIMEOUT_MS) - now, 1);
        }
        return timeout;
    }

    fn runEventLoop(self: *HolderState) void {
        while (!self.done) {
            var pfds: [4]c.pollfd = undefined;
            var nfds: usize = 0;
            var idx_sig: ?usize = null;
            var idx_listen: ?usize = null;
            var idx_master: ?usize = null;
            var idx_client: ?usize = null;

            idx_sig = nfds;
            pfds[nfds] = .{ .fd = self.sig_read_fd, .events = c.POLL.IN, .revents = 0 };
            nfds += 1;

            if (self.listen_fd >= 0) {
                idx_listen = nfds;
                pfds[nfds] = .{ .fd = self.listen_fd, .events = c.POLL.IN, .revents = 0 };
                nfds += 1;
            }
            if (self.master_fd >= 0) {
                idx_master = nfds;
                var mev: i16 = c.POLL.IN;
                if (self.pty_in.pending() > 0) mev |= c.POLL.OUT;
                pfds[nfds] = .{
                    .fd = self.master_fd,
                    .events = mev,
                    .revents = 0,
                };
                nfds += 1;
            }
            if (self.client.fd >= 0) {
                idx_client = nfds;
                var ev: i16 = c.POLL.IN;
                if (self.client.out.pending() > 0 or self.client.flow == .replay) ev |= c.POLL.OUT;
                pfds[nfds] = .{ .fd = self.client.fd, .events = ev, .revents = 0 };
                nfds += 1;
            }

            var now = sys.nowMs();
            const timeout = self.computePollTimeoutMs(now);
            const rc = c.poll(&pfds, @intCast(nfds), timeout);
            if (rc < 0) {
                if (sys.getErrno() == sys.errInt(.INTR)) continue;
                break;
            }

            if (idx_sig) |i| {
                if ((pfds[i].revents & c.POLL.IN) != 0) {
                    self.handleSigPipe();
                    if (self.done) break;
                }
            }
            if (idx_master) |i| {
                if (self.master_fd >= 0) {
                    const rev = pfds[i].revents;
                    if ((rev & (c.POLL.IN | c.POLL.HUP | c.POLL.ERR)) != 0) {
                        if (self.drainPtyMaster(16)) self.reapChild();
                    }
                    if (self.master_fd >= 0 and (rev & c.POLL.OUT) != 0) {
                        self.flushPtyIn();
                    }
                    if (self.done) break;
                }
            }
            if (idx_client) |i| {
                if (self.client.fd >= 0) {
                    const rev = pfds[i].revents;
                    if ((rev & c.POLL.OUT) != 0) {
                        self.clientFlush();
                        if (self.client.fd >= 0 and self.client.flow == .replay) self.clientPumpReplay();
                    }
                    if (self.client.fd >= 0 and (rev & (c.POLL.IN | c.POLL.HUP | c.POLL.ERR)) != 0) {
                        self.handleClientRead();
                    }
                    if (self.done) break;
                }
            }
            if (idx_listen) |i| {
                if ((pfds[i].revents & c.POLL.IN) != 0) {
                    self.acceptClients();
                    if (self.done) break;
                }
            }

            now = sys.nowMs();

            if (self.master_fd < 0 and !self.child_exited) {
                self.reapChild();
                if (self.done) break;
            }
            if (self.client.fd >= 0 and (self.client.out.pending() > 0 or self.client.flow == .replay)) {
                if (now - self.client.last_write_ms >= CLIENT_STALL_TIMEOUT_MS) {
                    self.client.close(self.alloc);
                }
            }
            if (self.stopping and !self.child_exited and self.stop_kill_deadline_ms > 0 and now >= self.stop_kill_deadline_ms) {
                if (!self.sigkill_sent) {
                    self.deliverSignal(@intCast(@backingInt(c.SIG.KILL)));
                    self.sigkill_sent = true;
                    self.stop_kill_deadline_ms = now + STOP_SIGKILL_WAIT_MS;
                } else {
                    self.done = true;
                }
            }
            if (self.child_exited and !self.stopping and now >= self.exit_grace_deadline_ms) {
                self.done = true;
            }
            if (self.client.fd >= 0) {
                self.next_sock_check_ms = 0;
            }
            if (self.client.fd < 0 and !self.stopping and !self.child_exited and now >= self.next_sock_check_ms) {
                self.next_sock_check_ms = now + SOCK_CHECK_INTERVAL_MS;
                if (self.socketLost()) self.beginStop();
            }
        }
    }
};

fn validateAndPrepareSockPath(sock_path: [:0]const u8, ready_fd: c_int) bool {
    if (sock_path.len == 0 or sock_path.len >= sys.UNIX_PATH_MAX) {
        reportStartupErrorStage(ready_fd, .sock_bind, "unix socket path is empty or exceeds sun_path limit", sys.errInt(.NAMETOOLONG));
        return false;
    }

    var st: sys.Stat = undefined;
    if (sys.lstatPath(sock_path.ptr, &st)) {
        if (!sys.isSocketMode(st.mode)) {
            reportStartupError(ready_fd, "socket path exists and is not a unix socket", 0);
            return false;
        }
        var in_prog = false;
        if (sys.connectUnixNonblock(sock_path, &in_prog)) |probe_fd| {
            _ = c.close(probe_fd);
            reportStartupError(ready_fd, "socket path is already served by a live process", sys.errInt(.ADDRINUSE));
            return false;
        } else {
            const e = sys.getErrno();
            if (e != sys.errInt(.CONNREFUSED) and e != sys.errInt(.NOENT)) {
                reportStartupError(ready_fd, "socket path is already served by a live process", sys.errInt(.ADDRINUSE));
                return false;
            }
        }
        if (c.unlink(sock_path.ptr) != 0 and sys.getErrno() != sys.errInt(.NOENT)) {
            reportStartupError(ready_fd, "failed to remove stale socket", sys.getErrno());
            return false;
        }
    } else if (sys.getErrno() != sys.errInt(.NOENT)) {
        reportStartupError(ready_fd, "failed to stat socket path", sys.getErrno());
        return false;
    }

    if (std.mem.lastIndexOfScalar(u8, sock_path, '/')) |slash| {
        if (slash > 0) {
            if (!sys.mkdirP0700(sock_path[0..slash])) {
                reportStartupErrorStage(ready_fd, .sock_bind, "failed to create socket parent directory", sys.getErrno());
                return false;
            }
        }
    }
    return true;
}

fn bindUnixSocket(sock_path: [:0]const u8, out_dev: *sys.Dev, out_ino: *sys.Ino, ready_fd: c_int) c_int {
    if (sock_path.len == 0 or sock_path.len >= sys.UNIX_PATH_MAX) {
        reportStartupError(ready_fd, "unix socket path exceeds sun_path limit", 0);
        return -1;
    }
    const fd = c.socket(c.AF.UNIX, c.SOCK.STREAM, 0);
    if (fd < 0) {
        reportStartupError(ready_fd, "socket(AF_UNIX) failed", sys.getErrno());
        return -1;
    }
    if (!sys.setCloexec(fd) or !sys.setNonblock(fd)) {
        reportStartupError(ready_fd, "fcntl on listen socket failed", sys.getErrno());
        _ = c.close(fd);
        return -1;
    }

    var addr: c.sockaddr.un = std.mem.zeroes(c.sockaddr.un);
    addr.family = c.AF.UNIX;
    @memcpy(addr.path[0..sock_path.len], sock_path);

    const old_umask = c.umask(0o077);
    const bind_rc = c.bind(fd, @ptrCast(&addr), @sizeOf(c.sockaddr.un));
    const bind_err = sys.getErrno();
    const chmod_rc: c_int = if (bind_rc == 0) c.chmod(sock_path.ptr, 0o600) else -1;
    const chmod_err = sys.getErrno();
    _ = c.umask(old_umask);

    if (bind_rc != 0) {
        reportStartupErrorStage(ready_fd, .sock_bind, "bind(AF_UNIX) failed", bind_err);
        _ = c.close(fd);
        return -1;
    }
    if (chmod_rc != 0) {
        reportStartupErrorStage(ready_fd, .sock_bind, "chmod(0600) on socket failed", chmod_err);
        _ = c.unlink(sock_path.ptr);
        _ = c.close(fd);
        return -1;
    }
    if (c.listen(fd, 8) != 0) {
        reportStartupErrorStage(ready_fd, .sock_bind, "listen(AF_UNIX) failed", sys.getErrno());
        _ = c.unlink(sock_path.ptr);
        _ = c.close(fd);
        return -1;
    }

    var st: sys.Stat = undefined;
    if (sys.lstatPath(sock_path.ptr, &st)) {
        out_dev.* = st.dev;
        out_ino.* = st.ino;
    } else {
        out_dev.* = 0;
        out_ino.* = 0;
    }
    return fd;
}

fn spawnPtyChild(
    st: *HolderState,
    cwd: ?[:0]const u8,
    child_argv: []const [:0]const u8,
    ready_fd: c_int,
) bool {
    const pty = sys.openPty(st.cols, st.rows) orelse {
        reportStartupErrorStage(ready_fd, .openpty, "openpty failed", sys.getErrno());
        return false;
    };
    const master_fd = pty.master;
    const slave_fd = pty.slave;

    var exec_pipe: [2]c.fd_t = .{ -1, -1 };
    if (c.pipe(&exec_pipe) != 0) {
        reportStartupError(ready_fd, "pipe(exec_pipe) failed", sys.getErrno());
        _ = c.close(master_fd);
        _ = c.close(slave_fd);
        return false;
    }
    _ = sys.setCloexec(exec_pipe[0]);
    _ = sys.setCloexec(exec_pipe[1]);

    // Prepare NULL-terminated argv array BEFORE fork (async-signal-safe).
    const argv_ptrs = st.alloc.alloc(?[*:0]const u8, child_argv.len + 1) catch {
        reportStartupError(ready_fd, "failed to allocate child argv", sys.errInt(.NOMEM));
        _ = c.close(master_fd);
        _ = c.close(slave_fd);
        _ = c.close(exec_pipe[0]);
        _ = c.close(exec_pipe[1]);
        return false;
    };
    defer st.alloc.free(argv_ptrs);
    for (child_argv, 0..) |a, idx| argv_ptrs[idx] = a.ptr;
    argv_ptrs[child_argv.len] = null;

    const pid = c.fork();
    if (pid < 0) {
        reportStartupErrorStage(ready_fd, .fork, "fork(child) failed", sys.getErrno());
        _ = c.close(master_fd);
        _ = c.close(slave_fd);
        _ = c.close(exec_pipe[0]);
        _ = c.close(exec_pipe[1]);
        return false;
    }

    if (pid == 0) {
        // Child: restore signals, setsid, controlling TTY, dup2 stdio, close extra FDs, chdir, execvp.
        sys.unblockAllSignals();
        const reset_sigs = [_]c.SIG{
            c.SIG.CHLD, c.SIG.TERM, c.SIG.INT,  c.SIG.QUIT, c.SIG.PIPE,
            c.SIG.HUP,  c.SIG.TSTP, c.SIG.TTIN, c.SIG.TTOU, c.SIG.USR1,
            c.SIG.USR2,
        };
        for (reset_sigs) |s| sys.resetSignal(s);

        if (c.setsid() < 0) {
            const ee: ExecError = .{ .stage = @backingInt(StartupStage.setsid), .errnum = sys.getErrno() };
            _ = sys.writeAllFd(exec_pipe[1], std.mem.asBytes(&ee));
            sys.exitImmediate(126);
        }
        if (!sys.setControllingTty(slave_fd)) {
            const ee: ExecError = .{ .stage = @backingInt(StartupStage.tiocsctty), .errnum = sys.getErrno() };
            _ = sys.writeAllFd(exec_pipe[1], std.mem.asBytes(&ee));
            sys.exitImmediate(126);
        }
        if (c.dup2(slave_fd, 0) < 0 or c.dup2(slave_fd, 1) < 0 or c.dup2(slave_fd, 2) < 0) {
            const ee: ExecError = .{ .stage = @backingInt(StartupStage.dup2), .errnum = sys.getErrno() };
            _ = sys.writeAllFd(exec_pipe[1], std.mem.asBytes(&ee));
            sys.exitImmediate(126);
        }

        sys.closeExtraFds(exec_pipe[1]);

        if (cwd) |dir| {
            if (dir.len > 0 and c.chdir(dir.ptr) != 0) {
                const ee: ExecError = .{ .stage = @backingInt(StartupStage.chdir), .errnum = sys.getErrno() };
                _ = sys.writeAllFd(exec_pipe[1], std.mem.asBytes(&ee));
                sys.exitImmediate(126);
            }
        }

        _ = sys.execVp(child_argv[0].ptr, @ptrCast(argv_ptrs.ptr));
        const ee: ExecError = .{ .stage = @backingInt(StartupStage.execvp), .errnum = sys.getErrno() };
        _ = sys.writeAllFd(exec_pipe[1], std.mem.asBytes(&ee));
        sys.exitImmediate(127);
    }

    // Parent
    _ = c.close(slave_fd);
    _ = c.close(exec_pipe[1]);

    var child_err: ExecError = .{ .stage = 0, .errnum = 0 };
    const err_bytes = std.mem.asBytes(&child_err);
    var got: usize = 0;
    while (got < err_bytes.len) {
        const n = c.read(exec_pipe[0], err_bytes.ptr + got, err_bytes.len - got);
        if (n < 0) {
            if (sys.getErrno() == sys.errInt(.INTR)) continue;
            break;
        }
        if (n == 0) break;
        got += @intCast(n);
    }
    _ = c.close(exec_pipe[0]);

    if (got == err_bytes.len) {
        var wst: c_int = 0;
        while (c.waitpid(pid, &wst, 0) < 0 and sys.getErrno() == sys.errInt(.INTR)) {}
        _ = c.close(master_fd);
        const stage: StartupStage = std.enums.fromInt(StartupStage, child_err.stage) orelse .unknown;
        const msg: []const u8 = switch (stage) {
            .chdir => "chdir failed",
            .execvp => "execvp failed",
            .setsid => "setsid failed",
            .tiocsctty => "ioctl(TIOCSCTTY) failed",
            .dup2 => "dup2 failed",
            else => "failed to exec child command",
        };
        reportStartupErrorStage(ready_fd, stage, msg, child_err.errnum);
        return false;
    }

    if (!sys.setNonblock(master_fd)) {
        reportStartupErrorStage(ready_fd, .nonblock, "fcntl(O_NONBLOCK) on PTY master failed", sys.getErrno());
        _ = sys.killPid(-pid, @intCast(@backingInt(c.SIG.KILL)));
        var wst: c_int = 0;
        while (c.waitpid(pid, &wst, 0) < 0 and sys.getErrno() == sys.errInt(.INTR)) {}
        _ = c.close(master_fd);
        return false;
    }

    st.master_fd = master_fd;
    st.child_pid = pid;
    st.child_pgid = pid;
    return true;
}

const Options = struct {
    sock_path: [:0]const u8 = "",
    cwd: ?[:0]const u8 = null,
    cols: u16 = proto.DEFAULT_COLS,
    rows: u16 = proto.DEFAULT_ROWS,
    ring_bytes: usize = proto.DEFAULT_RING_BYTES,
    exit_grace_ms: u32 = proto.DEFAULT_EXIT_GRACE,
    terminal: bool = false,
    detach: bool = false,
    detach_arg: usize = 0,
    ready_fd: c_int = -1,
    child_argv: []const [:0]const u8 = &.{},
};

fn printUsage(fd: c_int) void {
    const usage =
        "Usage: pty-holder --sock <path> [--cols <N>] [--rows <N>] [--cwd <dir>]\n" ++
        "                  [--terminal] [--ring-bytes <N>] [--exit-grace-ms <N>] [--detach] -- <argv...>\n";
    _ = sys.writeAllFd(fd, usage);
}

fn parseStrictU64(s: []const u8) ?u64 {
    if (s.len == 0 or s[0] == '-' or s[0] == '+') return null;
    return std.fmt.parseInt(u64, s, 10) catch null;
}

const ParseResult = union(enum) {
    ok: Options,
    exit_ok,
    exit_usage,
};

fn parseArgs(argv: []const [:0]const u8) ParseResult {
    var opts: Options = .{};
    var i: usize = 1;
    while (i < argv.len) {
        const arg: []const u8 = argv[i];
        if (std.mem.eql(u8, arg, "--")) {
            i += 1;
            break;
        }
        if (std.mem.eql(u8, arg, "--help") or std.mem.eql(u8, arg, "-h")) {
            printUsage(1);
            return .exit_ok;
        }
        if (std.mem.eql(u8, arg, "--version")) {
            var buf: [32]u8 = undefined;
            const s = std.fmt.bufPrint(&buf, "pty-holder {d}\n", .{proto.PROTO_VERSION}) catch unreachable;
            writeStdout(s);
            return .exit_ok;
        }
        if (std.mem.eql(u8, arg, "--terminal")) {
            opts.terminal = true;
            i += 1;
            continue;
        }
        if (std.mem.eql(u8, arg, "--detach")) {
            if (opts.detach) {
                writeStderr("pty-holder: --detach given twice\n");
                return .exit_usage;
            }
            opts.detach = true;
            opts.detach_arg = i;
            i += 1;
            continue;
        }
        if (std.mem.eql(u8, arg, "--ready-fd")) {
            if (i + 1 >= argv.len) {
                writeStderr("pty-holder: --ready-fd is internal\n");
                return .exit_usage;
            }
            const v = parseStrictU64(argv[i + 1]) orelse {
                writeStderr("pty-holder: --ready-fd is internal\n");
                return .exit_usage;
            };
            if (v < 3 or v > 1024) {
                writeStderr("pty-holder: --ready-fd is internal\n");
                return .exit_usage;
            }
            opts.ready_fd = @intCast(v);
            i += 2;
            continue;
        }
        if (std.mem.eql(u8, arg, "--sock")) {
            if (i + 1 >= argv.len) {
                writeStderr("pty-holder: --sock requires an argument\n");
                return .exit_usage;
            }
            opts.sock_path = argv[i + 1];
            i += 2;
            continue;
        }
        if (std.mem.eql(u8, arg, "--cwd")) {
            if (i + 1 >= argv.len) {
                writeStderr("pty-holder: --cwd requires an argument\n");
                return .exit_usage;
            }
            opts.cwd = argv[i + 1];
            i += 2;
            continue;
        }
        if (std.mem.eql(u8, arg, "--cols")) {
            const v = if (i + 1 < argv.len) parseStrictU64(argv[i + 1]) else null;
            if (v == null or v.? < 1 or v.? > 65535) {
                writeStderr("pty-holder: --cols must be an integer in 1..65535\n");
                return .exit_usage;
            }
            opts.cols = @intCast(v.?);
            i += 2;
            continue;
        }
        if (std.mem.eql(u8, arg, "--rows")) {
            const v = if (i + 1 < argv.len) parseStrictU64(argv[i + 1]) else null;
            if (v == null or v.? < 1 or v.? > 65535) {
                writeStderr("pty-holder: --rows must be an integer in 1..65535\n");
                return .exit_usage;
            }
            opts.rows = @intCast(v.?);
            i += 2;
            continue;
        }
        if (std.mem.eql(u8, arg, "--ring-bytes")) {
            var v = (if (i + 1 < argv.len) parseStrictU64(argv[i + 1]) else null) orelse {
                writeStderr("pty-holder: --ring-bytes must be a non-negative integer\n");
                return .exit_usage;
            };
            if (v < proto.MIN_RING_BYTES) v = proto.MIN_RING_BYTES;
            if (v > proto.MAX_RING_BYTES) v = proto.MAX_RING_BYTES;
            opts.ring_bytes = @intCast(v);
            i += 2;
            continue;
        }
        if (std.mem.eql(u8, arg, "--exit-grace-ms")) {
            var v = (if (i + 1 < argv.len) parseStrictU64(argv[i + 1]) else null) orelse {
                writeStderr("pty-holder: --exit-grace-ms must be a non-negative integer\n");
                return .exit_usage;
            };
            if (v > proto.MAX_EXIT_GRACE) v = proto.MAX_EXIT_GRACE;
            opts.exit_grace_ms = @intCast(v);
            i += 2;
            continue;
        }
        var msg_buf: [256]u8 = undefined;
        const msg = std.fmt.bufPrint(&msg_buf, "pty-holder: unknown option: {s}\n", .{arg}) catch "pty-holder: unknown option\n";
        writeStderr(msg);
        printUsage(2);
        return .exit_usage;
    }

    if (opts.detach and opts.ready_fd >= 0) {
        writeStderr("pty-holder: --ready-fd is internal\n");
        return .exit_usage;
    }
    if (opts.sock_path.len == 0) {
        writeStderr("pty-holder: --sock is required\n");
        printUsage(2);
        return .exit_usage;
    }
    if (i >= argv.len or argv[i].len == 0) {
        writeStderr("pty-holder: missing child command after --\n");
        printUsage(2);
        return .exit_usage;
    }
    if (opts.terminal and !proto.validGrid(opts.cols, opts.rows)) {
        writeStderr("pty-holder: terminal grid too large\n");
        return .exit_usage;
    }
    opts.child_argv = argv[i..];
    return .{ .ok = opts };
}

fn runHolder(alloc: std.mem.Allocator, opts: *const Options, initial_ready_fd: c_int) u8 {
    var ready_fd = initial_ready_fd;
    var st: HolderState = .{
        .alloc = alloc,
        .sock_path = opts.sock_path,
        .cols = opts.cols,
        .rows = opts.rows,
        .exit_grace_ms = opts.exit_grace_ms,
    };
    var succeeded = false;
    defer {
        if (ready_fd >= 0) _ = c.close(ready_fd);
        const unlink_res = if (succeeded) !st.socketLost() else true;
        st.deinit(unlink_res);
    }

    if (!validateAndPrepareSockPath(opts.sock_path, ready_fd)) return 1;

    st.ring = queue.RingBuf.init(alloc, opts.ring_bytes) catch {
        reportStartupError(ready_fd, "failed to allocate ring buffer", sys.errInt(.NOMEM));
        return 1;
    };

    var sp: [2]c.fd_t = .{ -1, -1 };
    if (c.pipe(&sp) != 0) {
        reportStartupError(ready_fd, "pipe(sig_pipe) failed", sys.getErrno());
        return 1;
    }
    if (!sys.setCloexec(sp[0]) or !sys.setCloexec(sp[1]) or !sys.setNonblock(sp[0]) or !sys.setNonblock(sp[1])) {
        reportStartupError(ready_fd, "fcntl on sig_pipe failed", sys.getErrno());
        _ = c.close(sp[0]);
        _ = c.close(sp[1]);
        return 1;
    }
    st.sig_read_fd = sp[0];
    st.sig_write_fd = sp[1];
    g_sig_write_fd.store(sp[1], .monotonic);

    sys.ignoreSignal(c.SIG.PIPE);
    sys.ignoreSignal(c.SIG.HUP);

    if (!sys.installSignalHandler(c.SIG.CHLD, &onSignal, c.SA.RESTART | c.SA.NOCLDSTOP)) {
        reportStartupError(ready_fd, "sigaction(SIGCHLD) failed", sys.getErrno());
        return 1;
    }
    if (!sys.installSignalHandler(c.SIG.TERM, &onSignal, c.SA.RESTART) or
        !sys.installSignalHandler(c.SIG.INT, &onSignal, c.SA.RESTART))
    {
        reportStartupError(ready_fd, "sigaction(SIGTERM/SIGINT) failed", sys.getErrno());
        return 1;
    }

    if (opts.terminal) {
        st.vt = vt_mod.HolderVt.create(alloc, st.cols, st.rows, &st, &HolderState.onVtWritePty) catch {
            reportStartupError(ready_fd, "failed to initialize terminal", sys.errInt(.NOMEM));
            return 1;
        };
    }

    if (!spawnPtyChild(&st, opts.cwd, opts.child_argv, ready_fd)) return 1;

    st.listen_fd = bindUnixSocket(opts.sock_path, &st.sock_dev, &st.sock_ino, ready_fd);
    if (st.listen_fd < 0) {
        if (st.child_pgid > 0) _ = sys.killPid(-st.child_pgid, @intCast(@backingInt(c.SIG.KILL)));
        var wst: c_int = 0;
        while (c.waitpid(st.child_pid, &wst, 0) < 0 and sys.getErrno() == sys.errInt(.INTR)) {}
        return 1;
    }
    st.sock_bound = true;

    if (!st.reserveExitRecord(ready_fd)) {
        if (st.child_pgid > 0) _ = sys.killPid(-st.child_pgid, @intCast(@backingInt(c.SIG.KILL)));
        var wst: c_int = 0;
        while (c.waitpid(st.child_pid, &wst, 0) < 0 and sys.getErrno() == sys.errInt(.INTR)) {}
        return 1;
    }

    if (ready_fd >= 0) {
        var esc_sock_buf: [512]u8 = undefined;
        const esc_sock = json.escapeIntoBuf(&esc_sock_buf, opts.sock_path);
        var ready_buf: [1024]u8 = undefined;
        const ready_json = std.fmt.bufPrint(
            &ready_buf,
            "{{\"ok\":true,\"holder_pid\":{d},\"pid\":{d},\"pgid\":{d},\"cols\":{d},\"rows\":{d},\"sock\":\"{s}\"}}\n",
            .{ c.getpid(), st.child_pid, st.child_pgid, st.cols, st.rows, esc_sock },
        ) catch "";
        const told = ready_json.len > 0 and sys.writeAllFd(ready_fd, ready_json);
        _ = c.close(ready_fd);
        ready_fd = -1;
        if (!told) {
            if (st.child_pgid > 0) _ = sys.killPid(-st.child_pgid, @intCast(@backingInt(c.SIG.KILL)));
            var wst: c_int = 0;
            while (c.waitpid(st.child_pid, &wst, 0) < 0 and sys.getErrno() == sys.errInt(.INTR)) {}
            return 1;
        }
        const devnull = c.open("/dev/null", .{ .ACCMODE = .RDWR });
        if (devnull >= 0) {
            _ = c.dup2(devnull, 0);
            _ = c.dup2(devnull, 1);
            _ = c.dup2(devnull, 2);
            if (devnull > 2) _ = c.close(devnull);
        }
    }

    succeeded = true;
    st.reapChild();
    st.runEventLoop();
    return 0;
}

pub fn run(init: std.process.Init.Minimal) u8 {
    const alloc = std.heap.c_allocator;

    var argv_list: std.ArrayList([:0]const u8) = .empty;
    defer argv_list.deinit(alloc);
    var it = init.args.iterate();
    while (it.next()) |arg| {
        argv_list.append(alloc, arg) catch {
            writeStderr("pty-holder: out of memory\n");
            return 1;
        };
    }
    const raw_argv = argv_list.items;

    const opts = switch (parseArgs(raw_argv)) {
        .ok => |o| o,
        .exit_ok => return 0,
        .exit_usage => return 2,
    };

    if (opts.ready_fd >= 0) {
        _ = sys.setCloexec(opts.ready_fd);
        if (c.setsid() < 0) {
            reportStartupError(opts.ready_fd, "setsid(--detach) failed", sys.getErrno());
            _ = c.close(opts.ready_fd);
            return 1;
        }
        return runHolder(alloc, &opts, opts.ready_fd);
    }

    if (!opts.detach) {
        return runHolder(alloc, &opts, -1);
    }

    var ready_pipe: [2]c.fd_t = .{ -1, -1 };
    if (c.pipe(&ready_pipe) != 0) {
        var msg_buf: [256]u8 = undefined;
        const msg = std.fmt.bufPrint(&msg_buf, "pty-holder: pipe(ready) failed: {s}\n", .{sys.errStr(sys.getErrno())}) catch "pty-holder: pipe(ready) failed\n";
        writeStderr(msg);
        return 1;
    }
    _ = sys.setCloexec(ready_pipe[0]);
    _ = sys.setCloexec(ready_pipe[1]);

    var pid: c.pid_t = -1;
    if (comptime sys.is_darwin) {
        const w = c.fcntl(ready_pipe[1], c.F.DUPFD_CLOEXEC, @as(c_int, 10));
        if (w >= 0) {
            pid = sys.spawnDisclaimedDarwin(alloc, raw_argv, opts.detach_arg, w, SPAWNED_READY_FD);
            _ = c.close(w);
        }
        if (pid > 0) {
            _ = c.close(ready_pipe[1]);
            ready_pipe[1] = -1;
        }
    }

    if (pid < 0) {
        pid = c.fork();
    }
    if (pid < 0) {
        var msg_buf: [256]u8 = undefined;
        const msg = std.fmt.bufPrint(&msg_buf, "pty-holder: fork(--detach) failed: {s}\n", .{sys.errStr(sys.getErrno())}) catch "pty-holder: fork(--detach) failed\n";
        writeStderr(msg);
        _ = c.close(ready_pipe[0]);
        if (ready_pipe[1] >= 0) _ = c.close(ready_pipe[1]);
        return 1;
    }

    if (pid == 0) {
        _ = c.close(ready_pipe[0]);
        if (c.setsid() < 0) {
            reportStartupError(ready_pipe[1], "setsid(--detach) failed", sys.getErrno());
            _ = c.close(ready_pipe[1]);
            sys.exitImmediate(1);
        }
        const rc = runHolder(alloc, &opts, ready_pipe[1]);
        sys.exitImmediate(rc);
    }

    if (ready_pipe[1] >= 0) _ = c.close(ready_pipe[1]);
    var buf: [1024]u8 = undefined;
    var used: usize = 0;
    while (used < buf.len - 1) {
        const n = c.read(ready_pipe[0], buf[used..].ptr, buf.len - 1 - used);
        if (n < 0) {
            if (sys.getErrno() == sys.errInt(.INTR)) continue;
            break;
        }
        if (n == 0) break;
        used += @intCast(n);
    }
    _ = c.close(ready_pipe[0]);
    const out = buf[0..used];

    if (used > 0 and std.mem.startsWith(u8, out, "{\"ok\":true")) {
        writeStdout(out);
        return 0;
    }

    var wst: c_int = 0;
    while (c.waitpid(pid, &wst, 0) < 0 and sys.getErrno() == sys.errInt(.INTR)) {}
    if (used > 0 and std.mem.startsWith(u8, out, "{\"ok\":false")) {
        writeStdout(out);
        if (out[used - 1] != '\n') writeStdout("\n");
    } else if (used > 0) {
        writeStderr("pty-holder: startup failed: ");
        writeStderr(out);
        if (out[used - 1] != '\n') writeStderr("\n");
    } else {
        writeStderr("pty-holder: detached holder exited before signaling readiness\n");
    }
    return 1;
}

test "parseArgs validates flags and clamps limits" {
    const argv = [_][:0]const u8{
        "pty-holder",
        "--detach",
        "--terminal",
        "--sock",
        "/tmp/t1.sock",
        "--cols",
        "120",
        "--rows",
        "40",
        "--ring-bytes",
        "10",
        "--exit-grace-ms",
        "9999999",
        "--",
        "/bin/sh",
        "-c",
        "echo hi",
    };
    const res = parseArgs(&argv);
    const o = switch (res) {
        .ok => |v| v,
        else => return error.UnexpectedParseFailure,
    };
    try std.testing.expect(o.detach);
    try std.testing.expectEqual(@as(usize, 1), o.detach_arg);
    try std.testing.expect(o.terminal);
    try std.testing.expectEqualStrings("/tmp/t1.sock", o.sock_path);
    try std.testing.expectEqual(@as(u16, 120), o.cols);
    try std.testing.expectEqual(@as(u16, 40), o.rows);
    try std.testing.expectEqual(proto.MIN_RING_BYTES, o.ring_bytes);
    try std.testing.expectEqual(proto.MAX_EXIT_GRACE, o.exit_grace_ms);
    try std.testing.expectEqual(@as(usize, 3), o.child_argv.len);
}

test "clientPumpReplay waits for cl.out drain before snapshotting and never aborts in-flight checkpoint" {
    const a = std.testing.allocator;
    var fds: [2]c.fd_t = .{ -1, -1 };
    try std.testing.expectEqual(@as(c_int, 0), c.pipe(&fds));
    defer if (fds[0] >= 0) {
        _ = c.close(fds[0]);
    };
    try std.testing.expect(sys.setNonblock(fds[0]));
    try std.testing.expect(sys.setNonblock(fds[1]));

    var st: HolderState = .{
        .alloc = a,
        .sock_path = "",
        .ring = try queue.RingBuf.init(a, proto.MIN_RING_BYTES),
    };
    defer st.deinit(false);
    st.vt = try vt_mod.HolderVt.create(a, 80, 24, &st, &HolderState.onVtWritePty);
    st.client = .{
        .fd = fds[1],
        .flow = .replay,
        .replay_cursor = 0,
        .last_write_ms = sys.nowMs(),
    };

    // Overflow ring so replay_cursor (0) < ring.startSeq() and a checkpoint is needed.
    const big = try a.alloc(u8, proto.MIN_RING_BYTES + 1024);
    defer a.free(big);
    @memset(big, 'Z');
    _ = st.emitPtyBytes(big);
    try std.testing.expect(st.ring.startSeq() > 0);

    // Fill pipe buffer so cl.out.pending() > 0 persists across clientFlush() (EAGAIN).
    const fill = try a.alloc(u8, 32 * 1024);
    defer a.free(fill);
    @memset(fill, 'P');
    while (st.client.out.pending() == 0) {
        try std.testing.expect(st.clientQueueFrame2(proto.MSG_DATA, &.{ 0, 0, 0, 0, 0, 0, 0, 1 }, fill));
        st.clientFlush();
    }
    try std.testing.expect(st.client.out.pending() > 0);

    // With cl.out.pending() > 0, clientPumpReplay MUST coalesce (not mint snapshot yet).
    st.clientPumpReplay();
    try std.testing.expect(st.client.snapshot == null);
    try std.testing.expectEqual(@as(u64, 0), st.client.replay_cursor);

    // Drain read end so cl.out drains to 0, then clientPumpReplay takes ONE fresh snapshot.
    var rbuf: [65536]u8 = undefined;
    while (st.client.out.pending() > 0) {
        while (c.read(fds[0], &rbuf, rbuf.len) > 0) {}
        st.clientFlush();
    }
    try std.testing.expectEqual(@as(usize, 0), st.client.out.pending());
    st.clientPumpReplay();
    // Snapshot was either streamed completely into .live or is currently in-flight with replay_cursor >= ring.end_seq.
    try std.testing.expect(st.client.replay_cursor >= st.ring.end_seq or st.client.flow == .live);
}
