//! The holder owns one session leader. Keep it waitable until the last
//! group signal so a recycled PID can never acquire the old group.
const std = @import("std");
const c = std.c;
const sys = @import("terminal").sys;
const mac = @import("builtin").os.tag == .macos;

extern "c" fn waitid(kind: c_int, id: c_uint, info: *c.siginfo_t, options: c_int) c_int;

var wake: std.atomic.Value(c_int) = .init(-1);

fn onSignal(signo: c.SIG) callconv(.c) void {
    const saved = sys.getErrno();
    const fd = wake.load(.monotonic);
    if (fd >= 0) {
        const b: [1]u8 = .{if (signo == c.SIG.CHLD) 'C' else 'T'};
        _ = c.write(fd, &b, 1);
    }
    sys.setErrno(saved);
}

pub const Signals = struct {
    read_fd: c.fd_t = -1,
    write_fd: c.fd_t = -1,

    pub fn open() ?Signals {
        var sp: [2]c.fd_t = undefined;
        if (c.pipe(&sp) != 0) return null;
        var s = Signals{ .read_fd = sp[0], .write_fd = sp[1] };
        for (sp) |fd| if (!sys.setCloexec(fd) or !sys.setNonblock(fd)) {
            s.close();
            return null;
        };
        wake.store(sp[1], .monotonic);
        sys.ignoreSignal(.PIPE);
        sys.ignoreSignal(.HUP);
        if (!sys.installSignalHandler(.CHLD, &onSignal, c.SA.RESTART | c.SA.NOCLDSTOP) or
            !sys.installSignalHandler(.TERM, &onSignal, c.SA.RESTART) or
            !sys.installSignalHandler(.INT, &onSignal, c.SA.RESTART))
        {
            s.close();
            return null;
        }
        return s;
    }

    pub fn close(self: *Signals) void {
        wake.store(-1, .monotonic);
        if (self.read_fd >= 0) _ = c.close(self.read_fd);
        if (self.write_fd >= 0) _ = c.close(self.write_fd);
        self.* = .{};
    }

    pub const Pending = struct { child: bool = false, stop: bool = false };
    pub fn drain(self: Signals) Pending {
        var buf: [64]u8 = undefined;
        var pending = Pending{};
        while (true) {
            const n = c.read(self.read_fd, &buf, buf.len);
            if (n > 0) {
                for (buf[0..@intCast(n)]) |b| {
                    if (b == 'T') pending.stop = true else if (b == 'C') pending.child = true;
                }
            } else if (n >= 0 or sys.getErrno() != sys.errInt(.INTR)) break;
        }
        return pending;
    }
};

// All allocation and argument validation must precede fork.
pub fn newSession() bool {
    sys.unblockAllSignals();
    for ([_]c.SIG{ .CHLD, .TERM, .INT, .QUIT, .PIPE, .HUP, .TSTP, .TTIN, .TTOU, .USR1, .USR2 }) |sig| sys.resetSignal(sig);
    return c.setsid() >= 0;
}

pub const Exit = struct {
    code: c_int = -1,
    signal: c_int = 0,
};

pub fn status(pid: c.pid_t, mode: enum { hold, reap }) ?Exit {
    if (pid <= 1) return null;
    const nowait: c_int = if (mac) 0x20 else 0x1000000;
    const flags = 4 | @as(c_int, c.W.NOHANG) | (if (mode == .hold) nowait else 0); // WEXITED, optionally WNOWAIT
    var info: c.siginfo_t = std.mem.zeroes(c.siginfo_t);
    while (waitid(1, @intCast(pid), &info, flags) != 0) {
        if (sys.getErrno() == sys.errInt(.INTR)) continue;
        if (mode == .reap and sys.getErrno() == sys.errInt(.CHILD)) return .{};
        return null;
    }
    if (info.code == 0) return null;
    const value = if (mac) info.status else info.fields.common.second.sigchld.status;
    return if (info.code == 1) .{ .code = value } else .{ .signal = value };
}

pub fn wait(pid: c.pid_t) void {
    var result: c_int = 0;
    while (c.waitpid(pid, &result, 0) < 0 and sys.getErrno() == sys.errInt(.INTR)) {}
}

pub fn abortStart(pid: c.pid_t, pgid: c.pid_t) void {
    if (pgid > 1) _ = sys.killPid(-pgid, @intCast(@backingInt(c.SIG.KILL)));
    wait(pid);
}
