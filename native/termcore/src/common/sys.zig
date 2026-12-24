//! Cross-platform POSIX (Linux glibc/musl + macOS) libc wrappers shared by
//! `pty-holder` and `termcore`. Uses `std.c` for ABI-accurate platform structs
//! and minimal `extern "c"` declarations for symbols outside `std.c` (no Apple
//! SDK headers, no Linux `libutil`).
const std = @import("std");
const builtin = @import("builtin");
const c = std.c;

pub const is_darwin = builtin.os.tag == .macos;
pub const is_linux = builtin.os.tag == .linux;

pub const PATH_MAX = 4096;
pub const UNIX_PATH_MAX = @typeInfo(@FieldType(c.sockaddr.un, "path")).array.len;

extern "c" fn strerror(errnum: c_int) [*:0]const u8;
extern "c" fn tcgetpgrp(fd: c_int) c.pid_t;
extern "c" fn execvp(file: [*:0]const u8, argv: [*:null]const ?[*:0]const u8) c_int;
extern "c" fn dirfd(dirp: *c.DIR) c_int;
extern "c" fn kill(pid: c.pid_t, sig: c_int) c_int;
extern "c" fn _exit(status: c_int) noreturn;

const ioctl_c = if (is_darwin or builtin.abi.isGnu()) struct {
    pub extern "c" fn ioctl(fd: c_int, request: c_ulong, ...) c_int;
} else struct {
    pub extern "c" fn ioctl(fd: c_int, request: c_int, ...) c_int;
};

fn ioctlVal(fd: c_int, request: u32, arg: usize) c_int {
    if (comptime is_darwin or builtin.abi.isGnu()) {
        return ioctl_c.ioctl(fd, @as(c_ulong, request), arg);
    } else {
        return ioctl_c.ioctl(fd, @bitCast(request), arg);
    }
}

// macOS-only libSystem symbols (resolved against Zig's bundled libSystem.tbd).
const darwin_ext = if (is_darwin) struct {
    pub extern "c" fn openpty(
        amaster: *c_int,
        aslave: *c_int,
        name: ?[*:0]u8,
        termp: ?*anyopaque,
        winp: ?*c.winsize,
    ) c_int;
    pub extern "c" fn getpeereid(fd: c_int, euid: *c.uid_t, egid: *c.gid_t) c_int;
    pub extern "c" fn proc_pidinfo(pid: c_int, flavor: c_int, arg: u64, buffer: ?*anyopaque, buffersize: c_int) c_int;
    pub const RTLD_DEFAULT: ?*anyopaque = @ptrFromInt(@as(usize, @bitCast(@as(isize, -2))));
    pub const DisclaimFn = *const fn (*c.posix_spawnattr_t, c_int) callconv(.c) c_int;
} else struct {};

// Linux-only libc symbols.
const linux_ext = if (is_linux) struct {
    pub extern "c" fn posix_fallocate(fd: c_int, offset: c.off_t, len: c.off_t) c_int;
} else struct {};

pub fn getErrno() c_int {
    return c._errno().*;
}

pub fn setErrno(e: c_int) void {
    c._errno().* = e;
}

pub fn errInt(e: c.E) c_int {
    return @intCast(@backingInt(e));
}

pub fn errStr(errnum: c_int) []const u8 {
    return std.mem.span(strerror(errnum));
}

pub fn errnoSymbol(errnum: c_int) ?[]const u8 {
    if (errnum == errInt(.NOSPC)) return "ENOSPC";
    if (errnum == errInt(.DQUOT)) return "EDQUOT";
    if (errnum == errInt(.ROFS)) return "EROFS";
    if (errnum == errInt(.ACCES)) return "EACCES";
    if (errnum == errInt(.PERM)) return "EPERM";
    if (errnum == errInt(.NOENT)) return "ENOENT";
    if (errnum == errInt(.MFILE)) return "EMFILE";
    if (errnum == errInt(.NFILE)) return "ENFILE";
    if (errnum == errInt(.AGAIN)) return "EAGAIN";
    if (errnum == errInt(.NAMETOOLONG)) return "ENAMETOOLONG";
    if (errnum == errInt(.BUSY)) return "EBUSY";
    if (errnum == errInt(.ADDRINUSE)) return "EADDRINUSE";
    if (errnum == errInt(.NOMEM)) return "ENOMEM";
    if (errnum == errInt(.NOTDIR)) return "ENOTDIR";
    return null;
}

pub fn isSpaceOrRoErrno(errnum: c_int) bool {
    return errnum == errInt(.NOSPC) or errnum == errInt(.ROFS) or errnum == errInt(.DQUOT);
}

pub fn nowMs() i64 {
    var ts: c.timespec = undefined;
    if (c.clock_gettime(c.CLOCK.MONOTONIC, &ts) != 0) return 0;
    return @as(i64, @intCast(ts.sec)) * 1000 + @divTrunc(@as(i64, @intCast(ts.nsec)), 1_000_000);
}

pub fn wallMs() i64 {
    var ts: c.timespec = undefined;
    if (c.clock_gettime(c.CLOCK.REALTIME, &ts) != 0) return 0;
    return @as(i64, @intCast(ts.sec)) * 1000 + @divTrunc(@as(i64, @intCast(ts.nsec)), 1_000_000);
}

pub fn sleepMs(ms: u32) void {
    var req: c.timespec = .{
        .sec = @intCast(ms / 1000),
        .nsec = @intCast(@as(u64, ms % 1000) * 1_000_000),
    };
    var rem: c.timespec = undefined;
    while (c.nanosleep(&req, &rem) != 0) {
        if (getErrno() != errInt(.INTR)) return;
        req = rem;
    }
}

pub fn setCloexec(fd: c_int) bool {
    const flags = c.fcntl(fd, c.F.GETFD);
    if (flags < 0) return false;
    return c.fcntl(fd, c.F.SETFD, flags | c.FD_CLOEXEC) == 0;
}

pub fn clearCloexec(fd: c_int) bool {
    const flags = c.fcntl(fd, c.F.GETFD);
    if (flags < 0) return false;
    return c.fcntl(fd, c.F.SETFD, flags & ~@as(c_int, c.FD_CLOEXEC)) == 0;
}

pub fn setNonblock(fd: c_int) bool {
    const flags = c.fcntl(fd, c.F.GETFL);
    if (flags < 0) return false;
    const nb: c_int = @bitCast(c.O{ .NONBLOCK = true });
    return c.fcntl(fd, c.F.SETFL, flags | nb) == 0;
}

pub fn writeAllFd(fd: c_int, data: []const u8) bool {
    var off: usize = 0;
    while (off < data.len) {
        const n = c.write(fd, data.ptr + off, data.len - off);
        if (n < 0) {
            if (getErrno() == errInt(.INTR)) continue;
            return false;
        }
        if (n == 0) return false;
        off += @intCast(n);
    }
    return true;
}

pub fn pwriteAllFd(fd: c_int, data: []const u8, offset: c.off_t) bool {
    var off: usize = 0;
    while (off < data.len) {
        const n = c.pwrite(fd, data.ptr + off, data.len - off, offset + @as(c.off_t, @intCast(off)));
        if (n < 0) {
            if (getErrno() == errInt(.INTR)) continue;
            return false;
        }
        if (n == 0) return false;
        off += @intCast(n);
    }
    return true;
}

const LinuxStat = switch (builtin.cpu.arch) {
    .x86_64 => extern struct {
        dev: u64,
        ino: u64,
        nlink: u64,
        mode: u32,
        uid: u32,
        gid: u32,
        __pad0: u32,
        rdev: u64,
        size: i64,
        blksize: i64,
        blocks: i64,
        atim: c.timespec,
        mtim: c.timespec,
        ctim: c.timespec,
        __unused: [3]i64,

        comptime {
            std.debug.assert(@sizeOf(@This()) == 144);
        }

        pub fn mtime(self: *const @This()) c.timespec {
            return self.mtim;
        }
    },
    .aarch64 => extern struct {
        dev: u64,
        ino: u64,
        mode: u32,
        nlink: u32,
        uid: u32,
        gid: u32,
        rdev: u64,
        __pad1: u64,
        size: i64,
        blksize: i32,
        __pad2: i32,
        blocks: i64,
        atim: c.timespec,
        mtim: c.timespec,
        ctim: c.timespec,
        __unused: [2]u32,

        comptime {
            std.debug.assert(@sizeOf(@This()) == 128);
        }

        pub fn mtime(self: *const @This()) c.timespec {
            return self.mtim;
        }
    },
    else => @compileError("unsupported Linux architecture for LinuxStat"),
};

pub const Stat = if (is_linux) LinuxStat else c.Stat;
pub const Dev = @FieldType(Stat, "dev");
pub const Ino = @FieldType(Stat, "ino");

pub fn bufPrintZ(buf: []u8, comptime fmt: []const u8, args: anytype) ![:0]u8 {
    if (buf.len == 0) return error.NoSpaceLeft;
    const s = try std.fmt.bufPrint(buf[0 .. buf.len - 1], fmt, args);
    buf[s.len] = 0;
    return buf[0..s.len :0];
}

pub fn lstatPath(path: [*:0]const u8, st: *Stat) bool {
    if (comptime is_linux) {
        const rc = std.os.linux.syscall4(
            .newfstatat,
            @bitCast(@as(isize, std.os.linux.AT.FDCWD)),
            @intFromPtr(path),
            @intFromPtr(st),
            std.os.linux.AT.SYMLINK_NOFOLLOW,
        );
        const e = std.os.linux.errno(rc);
        if (e != .SUCCESS) {
            setErrno(@intCast(@backingInt(e)));
            return false;
        }
        return true;
    } else {
        return c.fstatat(c.AT.FDCWD, path, st, c.AT.SYMLINK_NOFOLLOW) == 0;
    }
}

pub fn statPath(path: [*:0]const u8, st: *Stat) bool {
    if (comptime is_linux) {
        const rc = std.os.linux.syscall4(
            .newfstatat,
            @bitCast(@as(isize, std.os.linux.AT.FDCWD)),
            @intFromPtr(path),
            @intFromPtr(st),
            0,
        );
        const e = std.os.linux.errno(rc);
        if (e != .SUCCESS) {
            setErrno(@intCast(@backingInt(e)));
            return false;
        }
        return true;
    } else {
        return c.fstatat(c.AT.FDCWD, path, st, 0) == 0;
    }
}

pub fn fstatFd(fd: c_int, st: *Stat) bool {
    if (comptime is_linux) {
        const rc = std.os.linux.syscall2(.fstat, @bitCast(@as(isize, fd)), @intFromPtr(st));
        const e = std.os.linux.errno(rc);
        if (e != .SUCCESS) {
            setErrno(@intCast(@backingInt(e)));
            return false;
        }
        return true;
    } else {
        return c.fstat(fd, st) == 0;
    }
}

pub fn isSocketMode(mode: @FieldType(Stat, "mode")) bool {
    return (mode & c.S.IFMT) == c.S.IFSOCK;
}

pub fn isRegMode(mode: @FieldType(Stat, "mode")) bool {
    return (mode & c.S.IFMT) == c.S.IFREG;
}

pub fn isDirMode(mode: @FieldType(Stat, "mode")) bool {
    return (mode & c.S.IFMT) == c.S.IFDIR;
}

pub fn statMtimeMs(st: *const Stat) i64 {
    const ts = st.mtime();
    return @as(i64, @intCast(ts.sec)) * 1000 + @divTrunc(@as(i64, @intCast(ts.nsec)), 1_000_000);
}

pub fn mkdirP0700(dir: []const u8) bool {
    if (dir.len == 0 or std.mem.eql(u8, dir, ".")) return true;
    if (dir.len >= PATH_MAX) {
        setErrno(errInt(.NAMETOOLONG));
        return false;
    }
    var buf: [PATH_MAX]u8 = undefined;
    @memcpy(buf[0..dir.len], dir);
    var len = dir.len;
    while (len > 1 and buf[len - 1] == '/') len -= 1;
    buf[len] = 0;

    var i: usize = 1;
    while (i < len) : (i += 1) {
        if (buf[i] == '/') {
            buf[i] = 0;
            if (c.mkdir(@ptrCast(&buf), 0o700) != 0 and getErrno() != errInt(.EXIST)) return false;
            buf[i] = '/';
        }
    }
    if (c.mkdir(@ptrCast(&buf), 0o700) != 0 and getErrno() != errInt(.EXIST)) return false;
    return true;
}

pub const PeerCred = struct {
    pid: i32,
    uid: u32,
};

pub fn peerCred(fd: c_int) ?PeerCred {
    if (comptime is_linux) {
        const Ucred = extern struct { pid: i32, uid: u32, gid: u32 };
        var cred: Ucred = .{ .pid = 0, .uid = 0, .gid = 0 };
        var len: c.socklen_t = @sizeOf(Ucred);
        if (c.getsockopt(fd, c.SOL.SOCKET, c.SO.PEERCRED, &cred, &len) != 0 or len != @sizeOf(Ucred)) {
            return null;
        }
        return .{ .pid = cred.pid, .uid = cred.uid };
    } else if (comptime is_darwin) {
        // SOL_LOCAL (0), LOCAL_PEERCRED (1) -> struct xucred (76 bytes: version u32, uid u32, ...)
        var xucred: [76]u8 = @splat(0);
        var xlen: c.socklen_t = xucred.len;
        if (c.getsockopt(fd, 0, 1, &xucred, &xlen) != 0 or xlen < 8) return null;
        const uid = std.mem.readInt(u32, xucred[4..8], .little);
        // SOL_LOCAL (0), LOCAL_PEERPID (2)
        var pid: i32 = 0;
        var plen: c.socklen_t = @sizeOf(i32);
        if (c.getsockopt(fd, 0, 2, &pid, &plen) != 0 or plen != @sizeOf(i32)) return null;
        return .{ .pid = pid, .uid = uid };
    } else {
        @compileError("unsupported platform for peerCred");
    }
}

pub fn verifyPeerUid(fd: c_int) bool {
    if (comptime is_darwin) {
        var uid: c.uid_t = std.math.maxInt(c.uid_t);
        var gid: c.gid_t = std.math.maxInt(c.gid_t);
        if (darwin_ext.getpeereid(fd, &uid, &gid) != 0) return false;
        return uid == c.geteuid();
    } else {
        const cred = peerCred(fd) orelse return false;
        return cred.uid == c.geteuid();
    }
}

const TIOCSWINSZ: u32 = if (is_darwin) 0x80087467 else c.T.IOCSWINSZ;
const TIOCSCTTY: u32 = if (is_darwin) 0x20007461 else c.T.IOCSCTTY;

pub fn openPty(cols: u16, rows: u16) ?struct { master: c_int, slave: c_int } {
    var ws: c.winsize = .{
        .row = rows,
        .col = cols,
        .xpixel = 0,
        .ypixel = 0,
    };
    if (comptime is_darwin) {
        var master: c_int = -1;
        var slave: c_int = -1;
        if (darwin_ext.openpty(&master, &slave, null, null, &ws) != 0) return null;
        _ = setCloexec(master);
        _ = setCloexec(slave);
        _ = ioctlVal(master, TIOCSWINSZ, @intFromPtr(&ws));
        return .{ .master = master, .slave = slave };
    } else if (comptime is_linux) {
        // Direct /dev/ptmx open: zero libutil dependency on glibc 2.17 and static musl.
        const master = c.open("/dev/ptmx", .{ .ACCMODE = .RDWR, .NOCTTY = true, .CLOEXEC = true });
        if (master < 0) return null;
        errdefer _ = c.close(master);

        var unlock: c_int = 0;
        if (ioctlVal(master, c.T.IOCSPTLCK, @intFromPtr(&unlock)) != 0) {
            const e = getErrno();
            _ = c.close(master);
            setErrno(e);
            return null;
        }
        var ptn: c_uint = 0;
        if (ioctlVal(master, c.T.IOCGPTN, @intFromPtr(&ptn)) != 0) {
            const e = getErrno();
            _ = c.close(master);
            setErrno(e);
            return null;
        }
        var path_buf: [64]u8 = undefined;
        const slave_path = bufPrintZ(&path_buf, "/dev/pts/{d}", .{ptn}) catch {
            _ = c.close(master);
            setErrno(errInt(.NAMETOOLONG));
            return null;
        };
        const slave = c.open(slave_path.ptr, .{ .ACCMODE = .RDWR, .NOCTTY = true, .CLOEXEC = true });
        if (slave < 0) {
            const e = getErrno();
            _ = c.close(master);
            setErrno(e);
            return null;
        }
        _ = ioctlVal(master, TIOCSWINSZ, @intFromPtr(&ws));
        _ = ioctlVal(slave, TIOCSWINSZ, @intFromPtr(&ws));
        return .{ .master = master, .slave = slave };
    } else {
        @compileError("unsupported platform for openPty");
    }
}

pub fn setWinsize(fd: c_int, cols: u16, rows: u16) void {
    var ws: c.winsize = .{ .row = rows, .col = cols, .xpixel = 0, .ypixel = 0 };
    _ = ioctlVal(fd, TIOCSWINSZ, @intFromPtr(&ws));
}

pub fn setControllingTty(slave_fd: c_int) bool {
    return ioctlVal(slave_fd, TIOCSCTTY, 0) == 0;
}

pub fn getTcPgrp(fd: c_int) c.pid_t {
    return tcgetpgrp(fd);
}

pub fn killPid(pid: c.pid_t, signo: c_int) c_int {
    return kill(pid, signo);
}

pub fn execVp(file: [*:0]const u8, argv: [*:null]const ?[*:0]const u8) c_int {
    return execvp(file, argv);
}

pub fn exitImmediate(code: u8) noreturn {
    _exit(@intCast(code));
}

fn emptySigset() c.sigset_t {
    var mask: c.sigset_t = undefined;
    _ = c.sigemptyset(&mask);
    return mask;
}

pub fn ignoreSignal(sig: c.SIG) void {
    var sa: c.Sigaction = .{
        .handler = .{ .handler = c.SIG.IGN },
        .mask = emptySigset(),
        .flags = 0,
    };
    _ = c.sigaction(sig, &sa, null);
}

pub fn resetSignal(sig: c.SIG) void {
    var sa: c.Sigaction = .{
        .handler = .{ .handler = c.SIG.DFL },
        .mask = emptySigset(),
        .flags = 0,
    };
    _ = c.sigaction(sig, &sa, null);
}

pub fn installSignalHandler(sig: c.SIG, handler: *const fn (c.SIG) callconv(.c) void, flags: c_uint) bool {
    var sa: c.Sigaction = .{
        .handler = .{ .handler = handler },
        .mask = emptySigset(),
        .flags = flags,
    };
    return c.sigaction(sig, &sa, null) == 0;
}

pub fn unblockAllSignals() void {
    const empty = emptySigset();
    _ = c.sigprocmask(c.SIG.SETMASK, &empty, null);
}

pub fn posixFallocate(fd: c_int, offset: c.off_t, len: c.off_t) c_int {
    if (comptime is_linux) {
        return linux_ext.posix_fallocate(fd, offset, len);
    } else {
        return 0;
    }
}

pub fn flockTryEx(fd: c_int) bool {
    return c.flock(fd, c.LOCK.EX | c.LOCK.NB) == 0;
}

pub fn flockUnlock(fd: c_int) void {
    _ = c.flock(fd, c.LOCK.UN);
}

pub fn closeExtraFds(keep_fd: c_int) void {
    const fd_dir: [*:0]const u8 = if (comptime is_linux) "/proc/self/fd" else "/dev/fd";
    if (c.opendir(fd_dir)) |d| {
        const dfd = dirfd(d);
        while (c.readdir(d)) |ent| {
            const name_ptr: [*:0]const u8 = @ptrCast(&ent.name);
            const name = std.mem.span(name_ptr);
            if (name.len == 0 or name[0] < '0' or name[0] > '9') continue;
            const v = std.fmt.parseInt(c_int, name, 10) catch continue;
            if (v <= 2 or v == dfd or v == keep_fd) continue;
            _ = c.close(v);
        }
        _ = c.closedir(d);
        return;
    }
    var fd: c_int = 3;
    while (fd < 4096) : (fd += 1) {
        if (fd != keep_fd) _ = c.close(fd);
    }
}

/// The 10-signal allowlist enforced by both `pty-holder` and `termcore`.
pub fn isAllowedSignal(signo: c_int) bool {
    return signo == @as(c_int, @intCast(@backingInt(c.SIG.HUP))) or
        signo == @as(c_int, @intCast(@backingInt(c.SIG.INT))) or
        signo == @as(c_int, @intCast(@backingInt(c.SIG.QUIT))) or
        signo == @as(c_int, @intCast(@backingInt(c.SIG.TERM))) or
        signo == @as(c_int, @intCast(@backingInt(c.SIG.KILL))) or
        signo == @as(c_int, @intCast(@backingInt(c.SIG.TSTP))) or
        signo == @as(c_int, @intCast(@backingInt(c.SIG.CONT))) or
        signo == @as(c_int, @intCast(@backingInt(c.SIG.WINCH))) or
        signo == @as(c_int, @intCast(@backingInt(c.SIG.USR1))) or
        signo == @as(c_int, @intCast(@backingInt(c.SIG.USR2)));
}

pub fn signalNumberFromName(name: []const u8) ?c_int {
    if (std.mem.eql(u8, name, "SIGHUP")) return @intCast(@backingInt(c.SIG.HUP));
    if (std.mem.eql(u8, name, "SIGINT")) return @intCast(@backingInt(c.SIG.INT));
    if (std.mem.eql(u8, name, "SIGQUIT")) return @intCast(@backingInt(c.SIG.QUIT));
    if (std.mem.eql(u8, name, "SIGTERM")) return @intCast(@backingInt(c.SIG.TERM));
    if (std.mem.eql(u8, name, "SIGKILL")) return @intCast(@backingInt(c.SIG.KILL));
    if (std.mem.eql(u8, name, "SIGTSTP")) return @intCast(@backingInt(c.SIG.TSTP));
    if (std.mem.eql(u8, name, "SIGCONT")) return @intCast(@backingInt(c.SIG.CONT));
    if (std.mem.eql(u8, name, "SIGWINCH")) return @intCast(@backingInt(c.SIG.WINCH));
    if (std.mem.eql(u8, name, "SIGUSR1")) return @intCast(@backingInt(c.SIG.USR1));
    if (std.mem.eql(u8, name, "SIGUSR2")) return @intCast(@backingInt(c.SIG.USR2));
    return null;
}

/// Connects a non-blocking unix stream socket. Returns fd >= 0 on immediate connect
/// or EINPROGRESS (sets `in_progress.* = true`), or null on error (errno preserved).
pub fn connectUnixNonblock(sock_path: []const u8, in_progress: *bool) ?c_int {
    in_progress.* = false;
    if (sock_path.len == 0 or sock_path.len >= UNIX_PATH_MAX) {
        setErrno(errInt(.NAMETOOLONG));
        return null;
    }
    const fd = c.socket(c.AF.UNIX, c.SOCK.STREAM, 0);
    if (fd < 0) return null;
    if (!setCloexec(fd) or !setNonblock(fd)) {
        const e = getErrno();
        _ = c.close(fd);
        setErrno(e);
        return null;
    }
    var addr: c.sockaddr.un = std.mem.zeroes(c.sockaddr.un);
    addr.family = c.AF.UNIX;
    @memcpy(addr.path[0..sock_path.len], sock_path);
    const rc = c.connect(fd, @ptrCast(&addr), @sizeOf(c.sockaddr.un));
    if (rc == 0) return fd;
    const e = getErrno();
    if (e == errInt(.INPROGRESS) or e == errInt(.AGAIN)) {
        in_progress.* = true;
        return fd;
    }
    _ = c.close(fd);
    setErrno(e);
    return null;
}

/// Checks whether a socket path has the exact same `(dev, ino)` as `observed` and is owned by `geteuid()`.
pub fn sameOwnedSocket(path: [*:0]const u8, observed: *const Stat) bool {
    var cur: Stat = undefined;
    if (!lstatPath(path, &cur)) return false;
    return isSocketMode(cur.mode) and cur.dev == observed.dev and cur.ino == observed.ino and cur.uid == c.geteuid();
}

/// Removes `path` only if it is still the exact same user-owned socket as `observed`.
pub fn removeRefusedSocket(path: [*:0]const u8, observed: *const Stat) bool {
    if (!sameOwnedSocket(path, observed)) return false;
    return c.unlink(path) == 0 or getErrno() == errInt(.NOENT);
}

/// macOS `spawn_disclaimed` helper using `dlsym(RTLD_DEFAULT, "responsibility_spawnattrs_setdisclaim")`.
/// Returns child pid > 0 on success, or -1 if unsupported/failed (caller falls back to `fork`).
pub fn spawnDisclaimedDarwin(
    alloc: std.mem.Allocator,
    raw_argv: []const [:0]const u8,
    detach_arg_idx: usize,
    ready_wfd: c_int,
    spawned_ready_fd: c_int,
) c.pid_t {
    if (comptime !is_darwin) {
        return -1;
    } else {
        const sym = c.dlsym(darwin_ext.RTLD_DEFAULT, "responsibility_spawnattrs_setdisclaim") orelse return -1;
        const disclaim: darwin_ext.DisclaimFn = @ptrCast(@alignCast(sym));

        var exe_buf: [PATH_MAX]u8 = undefined;
        var exe_size: u32 = exe_buf.len;
        if (c._NSGetExecutablePath(&exe_buf, &exe_size) != 0) return -1;
        const exe_z: [*:0]const u8 = @ptrCast(&exe_buf);

        var fd_buf: [16]u8 = undefined;
        const fd_z = bufPrintZ(&fd_buf, "{d}", .{spawned_ready_fd}) catch return -1;

        var args = alloc.alloc(?[*:0]const u8, raw_argv.len + 3) catch return -1;
        defer alloc.free(args);
        var n: usize = 0;
        args[n] = exe_z;
        n += 1;
        args[n] = "--ready-fd";
        n += 1;
        args[n] = fd_z.ptr;
        n += 1;
        for (raw_argv[1..], 1..) |arg, idx| {
            if (idx == detach_arg_idx) continue;
            args[n] = arg.ptr;
            n += 1;
        }
        args[n] = null;

        var pid: c.pid_t = -1;
        var attr: c.posix_spawnattr_t = undefined;
        var fa: c.posix_spawn_file_actions_t = undefined;
        const attr_ok = c.posix_spawnattr_init(&attr) == 0;
        defer if (attr_ok) {
            _ = c.posix_spawnattr_destroy(&attr);
        };
        const fa_ok = c.posix_spawn_file_actions_init(&fa) == 0;
        defer if (fa_ok) {
            _ = c.posix_spawn_file_actions_destroy(&fa);
        };

        if (attr_ok and fa_ok and
            disclaim(&attr, 1) == 0 and
            c.posix_spawn_file_actions_adddup2(&fa, ready_wfd, spawned_ready_fd) == 0)
        {
            const envp: [*:null]const ?[*:0]const u8 = @ptrCast(c.environ);
            if (c.posix_spawn(&pid, exe_z, &fa, &attr, @ptrCast(args.ptr), envp) != 0) {
                pid = -1;
            }
        }
        return pid;
    }
}

/// Exposes macOS `proc_pidinfo` for `core/proc.zig`.
pub fn darwinProcPidInfo(pid: c_int, flavor: c_int, arg: u64, buffer: ?*anyopaque, buffersize: c_int) c_int {
    if (comptime is_darwin) {
        return darwin_ext.proc_pidinfo(pid, flavor, arg, buffer, buffersize);
    } else {
        return -1;
    }
}

/// Process start token for PID-reuse detection (matches `backend/machine/sys/proc.ts`).
pub fn startToken(pid: i32, buf: []u8) ?[]const u8 {
    if (pid <= 0) return null;
    if (comptime is_darwin) {
        var mib = [4]c_int{ 1, 14, 1, pid }; // CTL_KERN, KERN_PROC, KERN_PROC_PID, pid
        var kinfo: [648]u8 = @splat(0);
        var sz: usize = kinfo.len;
        if (c.sysctl(&mib, 4, &kinfo, &sz, null, 0) != 0) return null;
        if (sz < 648) return null;
        const kpid = std.mem.readInt(i32, kinfo[40..44], .little);
        if (kpid != pid) return null;
        const tv_sec = std.mem.readInt(i64, kinfo[0..8], .little);
        const tv_usec = std.mem.readInt(i32, kinfo[8..12], .little);
        return std.fmt.bufPrint(buf, "{d}.{d}", .{ tv_sec, tv_usec }) catch null;
    } else if (comptime is_linux) {
        var path_buf: [64]u8 = undefined;
        const stat_path = bufPrintZ(&path_buf, "/proc/{d}/stat", .{pid}) catch return null;
        var stat_buf: [2048]u8 = undefined;
        const stat_s = readFileSmall(stat_path, &stat_buf) orelse return null;
        const close_paren = std.mem.lastIndexOfScalar(u8, stat_s, ')') orelse return null;
        var it = std.mem.tokenizeAny(u8, stat_s[close_paren + 1 ..], " \t\r\n");
        var field: usize = 0;
        var start_ticks: ?[]const u8 = null;
        while (it.next()) |tok| : (field += 1) {
            if (field == 19) {
                start_ticks = tok;
                break;
            }
        }
        const ticks = start_ticks orelse return null;
        var boot_buf: [128]u8 = undefined;
        const boot_raw = readFileSmall("/proc/sys/kernel/random/boot_id", &boot_buf) orelse return null;
        const boot = std.mem.trim(u8, boot_raw, " \t\r\n");
        return std.fmt.bufPrint(buf, "{s}:{s}", .{ boot, ticks }) catch null;
    } else {
        return null;
    }
}

pub fn readFileSmall(path: [*:0]const u8, buf: []u8) ?[]const u8 {
    const fd = c.open(path, .{ .ACCMODE = .RDONLY, .CLOEXEC = true });
    if (fd < 0) return null;
    defer _ = c.close(fd);
    var total: usize = 0;
    while (total < buf.len) {
        const n = c.read(fd, buf.ptr + total, buf.len - total);
        if (n < 0) {
            if (getErrno() == errInt(.INTR)) continue;
            return null;
        }
        if (n == 0) break;
        total += @intCast(n);
    }
    return buf[0..total];
}

test "signals allowlist and lookup" {
    const sigint = signalNumberFromName("SIGINT").?;
    try std.testing.expect(isAllowedSignal(sigint));
    try std.testing.expect(signalNumberFromName("SIGPIPE") == null);
    try std.testing.expect(!isAllowedSignal(@intCast(@backingInt(c.SIG.PIPE))));
}

test "openPty allocates working master/slave pair" {
    const pty = openPty(80, 24) orelse return error.OpenPtyFailed;
    defer _ = c.close(pty.master);
    defer _ = c.close(pty.slave);
    try std.testing.expect(pty.master >= 0);
    try std.testing.expect(pty.slave >= 0);
    setWinsize(pty.master, 100, 30);
}

test "startToken works for self" {
    var buf: [128]u8 = undefined;
    const tok = startToken(c.getpid(), &buf);
    try std.testing.expect(tok != null);
    try std.testing.expect(tok.?.len > 0);
}
