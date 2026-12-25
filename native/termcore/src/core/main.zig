//! CLI entrypoint and daemon launcher for standalone `termcore`.
//! Handles `--detach`, `--lock-fd` (inherited flock from node with immediate
//! FD_CLOEXEC so `pty-holder` children never inherit the lock), `--lock`,
//! `--stop-all`, readiness JSON, and `SIGTERM` clean detach.
const std = @import("std");
const c = std.c;
const json = @import("../common/json.zig");
const sys = @import("../common/sys.zig");
const server_mod = @import("server.zig");
const hc = @import("holder_client.zig");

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

fn writeStderr(msg: []const u8) void {
    _ = sys.writeAllFd(2, msg);
}

fn writeStdout(msg: []const u8) void {
    _ = sys.writeAllFd(1, msg);
}

fn reportError(ready_fd: c_int, stage: []const u8, msg: []const u8, errnum: c_int) void {
    var raw_buf: [512]u8 = undefined;
    const raw = if (errnum != 0)
        std.fmt.bufPrint(&raw_buf, "{s}: {s}", .{ msg, sys.errStr(errnum) }) catch msg
    else
        msg;

    if (ready_fd >= 0) {
        var esc_buf: [768]u8 = undefined;
        const escaped = json.escapeIntoBuf(&esc_buf, raw);
        var line_buf: [1024]u8 = undefined;
        const line = if (sys.errnoSymbol(errnum)) |sym|
            std.fmt.bufPrint(
                &line_buf,
                "{{\"ok\":false,\"stage\":\"{s}\",\"errno\":\"{s}\",\"errnum\":{d},\"error\":\"{s}\"}}\n",
                .{ stage, sym, errnum, escaped },
            ) catch return
        else
            std.fmt.bufPrint(
                &line_buf,
                "{{\"ok\":false,\"stage\":\"{s}\",\"errnum\":{d},\"error\":\"{s}\"}}\n",
                .{ stage, errnum, escaped },
            ) catch return;
        _ = sys.writeAllFd(ready_fd, line);
    } else {
        var err_buf: [600]u8 = undefined;
        const line = std.fmt.bufPrint(&err_buf, "termcore: {s}\n", .{raw}) catch return;
        writeStderr(line);
    }
}

const CliOptions = struct {
    sock_path: []const u8 = "",
    pty_dir: []const u8 = "",
    exec_dir: []const u8 = "",
    db_path: []const u8 = "",
    holder_bin: []const u8 = "",
    session: []const u8 = "",
    home: []const u8 = "",
    version: []const u8 = "internal-dev",
    digest: []const u8 = "",
    holder_digest: []const u8 = "",
    meta_path: ?[]const u8 = null,
    keep_env_prefix: []const u8 = "",
    lock_fd: c_int = -1,
    lock_path: ?[]const u8 = null,
    detach: bool = false,
    stop_all: bool = false,
    heartbeat_ms: i64 = 15_000,
    fg_poll_ms: i64 = 1000,
    exit_grace_ms: ?u32 = null,
    ring_bytes: ?usize = null,
    reattach_timeout_ms: i64 = 3000,
    reattach_waits_ms: [3]i64 = .{ 0, 500, 2000 },
    reattach_live_wait_ms: i64 = 10_000,
    finished_retention_ms: i64 = server_mod.FINISHED_RETENTION_MS,
    max_db_pages: ?u64 = null,
    log_path: ?[]const u8 = null,
    owner_grace_ms: ?i64 = null,
};

fn printUsage(fd: c_int) void {
    const usage =
        "Usage: termcore --sock <path> --pty-dir <dir> --exec-dir <dir> --db <path>\n" ++
        "                --holder-bin <path> --session <name> --home <dir>\n" ++
        "                [--version <v>] [--digest <hex>] [--holder-digest <hex>]\n" ++
        "                [--meta <path>] [--lock-fd <fd> | --lock <path>]\n" ++
        "                [--keep-env-prefix <prefix>] [--log <path>]\n" ++
        "                [--owner-grace-ms <ms>] [--detach]\n" ++
        "       termcore --stop-all --pty-dir <dir> [--exec-dir <dir>]\n";
    _ = sys.writeAllFd(fd, usage);
}

const ParseResult = union(enum) { ok: CliOptions, exit_ok, exit_usage };

fn parseArgs(argv: []const [:0]const u8) ParseResult {
    var o: CliOptions = .{};
    var i: usize = 1;
    while (i < argv.len) {
        const arg: []const u8 = argv[i];
        if (std.mem.eql(u8, arg, "--help") or std.mem.eql(u8, arg, "-h")) {
            printUsage(1);
            return .exit_ok;
        }
        if (std.mem.eql(u8, arg, "--version-info")) {
            writeStdout("termcore 1\n");
            return .exit_ok;
        }
        if (std.mem.eql(u8, arg, "--detach")) {
            o.detach = true;
            i += 1;
            continue;
        }
        if (std.mem.eql(u8, arg, "--stop-all")) {
            o.stop_all = true;
            i += 1;
            continue;
        }
        if (i + 1 >= argv.len) {
            writeStderr("termcore: missing option value\n");
            return .exit_usage;
        }
        const val: []const u8 = argv[i + 1];
        if (std.mem.eql(u8, arg, "--sock")) {
            o.sock_path = val;
        } else if (std.mem.eql(u8, arg, "--pty-dir")) {
            o.pty_dir = val;
        } else if (std.mem.eql(u8, arg, "--exec-dir")) {
            o.exec_dir = val;
        } else if (std.mem.eql(u8, arg, "--db")) {
            o.db_path = val;
        } else if (std.mem.eql(u8, arg, "--holder-bin")) {
            o.holder_bin = val;
        } else if (std.mem.eql(u8, arg, "--session")) {
            o.session = val;
        } else if (std.mem.eql(u8, arg, "--home")) {
            o.home = val;
        } else if (std.mem.eql(u8, arg, "--version")) {
            o.version = val;
        } else if (std.mem.eql(u8, arg, "--digest")) {
            o.digest = val;
        } else if (std.mem.eql(u8, arg, "--holder-digest")) {
            o.holder_digest = val;
        } else if (std.mem.eql(u8, arg, "--meta")) {
            o.meta_path = val;
        } else if (std.mem.eql(u8, arg, "--keep-env-prefix")) {
            o.keep_env_prefix = val;
        } else if (std.mem.eql(u8, arg, "--log")) {
            o.log_path = val;
        } else if (std.mem.eql(u8, arg, "--owner-grace-ms")) {
            const ms = std.fmt.parseInt(u31, val, 10) catch return .exit_usage;
            if (ms == 0) return .exit_usage;
            o.owner_grace_ms = ms;
        } else if (std.mem.eql(u8, arg, "--lock")) {
            o.lock_path = val;
        } else if (std.mem.eql(u8, arg, "--lock-fd")) {
            const fd = std.fmt.parseInt(c_int, val, 10) catch {
                writeStderr("termcore: invalid --lock-fd\n");
                return .exit_usage;
            };
            if (fd < 3 or fd > 1024) {
                writeStderr("termcore: --lock-fd must be in 3..1024\n");
                return .exit_usage;
            }
            o.lock_fd = fd;
        } else if (std.mem.eql(u8, arg, "--heartbeat-ms")) {
            o.heartbeat_ms = std.fmt.parseInt(i64, val, 10) catch return .exit_usage;
        } else if (std.mem.eql(u8, arg, "--fg-poll-ms")) {
            o.fg_poll_ms = std.fmt.parseInt(i64, val, 10) catch return .exit_usage;
        } else if (std.mem.eql(u8, arg, "--exit-grace-ms")) {
            o.exit_grace_ms = std.fmt.parseInt(u32, val, 10) catch return .exit_usage;
        } else if (std.mem.eql(u8, arg, "--ring-bytes")) {
            o.ring_bytes = std.fmt.parseInt(usize, val, 10) catch return .exit_usage;
        } else if (std.mem.eql(u8, arg, "--reattach-timeout-ms")) {
            o.reattach_timeout_ms = std.fmt.parseInt(i64, val, 10) catch return .exit_usage;
        } else if (std.mem.eql(u8, arg, "--reattach-waits-ms")) {
            var it = std.mem.splitScalar(u8, val, ',');
            var idx: usize = 0;
            while (it.next()) |part| {
                if (idx >= 3) return .exit_usage;
                o.reattach_waits_ms[idx] = std.fmt.parseInt(i64, part, 10) catch return .exit_usage;
                idx += 1;
            }
            if (idx == 0) return .exit_usage;
            while (idx < 3) : (idx += 1) o.reattach_waits_ms[idx] = o.reattach_waits_ms[idx - 1];
        } else if (std.mem.eql(u8, arg, "--reattach-live-wait-ms")) {
            o.reattach_live_wait_ms = std.fmt.parseInt(i64, val, 10) catch return .exit_usage;
        } else if (std.mem.eql(u8, arg, "--finished-retention-ms")) {
            o.finished_retention_ms = std.fmt.parseInt(i64, val, 10) catch return .exit_usage;
        } else if (std.mem.eql(u8, arg, "--max-db-pages")) {
            const mp = std.fmt.parseInt(u64, val, 10) catch return .exit_usage;
            if (mp == 0) return .exit_usage;
            o.max_db_pages = mp;
        } else {
            writeStderr("termcore: unknown option\n");
            printUsage(2);
            return .exit_usage;
        }
        i += 2;
    }

    if (o.stop_all) {
        if (o.pty_dir.len == 0) {
            writeStderr("termcore: --stop-all requires --pty-dir\n");
            return .exit_usage;
        }
        return .{ .ok = o };
    }

    if (o.sock_path.len == 0 or o.pty_dir.len == 0 or o.db_path.len == 0 or o.holder_bin.len == 0) {
        writeStderr("termcore: --sock, --pty-dir, --db, and --holder-bin are required\n");
        printUsage(2);
        return .exit_usage;
    }
    return .{ .ok = o };
}

fn runDaemon(alloc: std.mem.Allocator, opts: *const CliOptions, initial_ready_fd: c_int) u8 {
    var ready_fd = initial_ready_fd;
    var lock_fd = opts.lock_fd;
    var owns_lock_unlock = false;

    // Immediately set FD_CLOEXEC on inherited lock_fd so spawned pty-holders NEVER inherit the lock!
    // Never call flockUnlock on an inherited --lock-fd: closing the fd releases the flock only once
    // the last fd on the open file description closes, without unlocking the spawning parent on error.
    if (lock_fd >= 0) {
        _ = sys.setCloexec(lock_fd);
    } else if (opts.lock_path) |lp| {
        var lp_buf: [sys.PATH_MAX]u8 = undefined;
        const lp_z = sys.bufPrintZ(&lp_buf, "{s}", .{lp}) catch {
            reportError(ready_fd, "lock", "lock path too long", sys.errInt(.NAMETOOLONG));
            if (ready_fd >= 0) _ = c.close(ready_fd);
            return 1;
        };
        const fd = c.open(lp_z.ptr, .{ .ACCMODE = .RDWR, .CREAT = true, .NOFOLLOW = true, .CLOEXEC = true }, @as(c.mode_t, 0o600));
        if (fd < 0) {
            reportError(ready_fd, "lock", "failed to open lock file", sys.getErrno());
            if (ready_fd >= 0) _ = c.close(ready_fd);
            return 1;
        }
        if (!sys.flockTryEx(fd)) {
            _ = c.close(fd);
            reportError(ready_fd, "lock", "another termcore holds the lock", sys.errInt(.BUSY));
            if (ready_fd >= 0) _ = c.close(ready_fd);
            return 1;
        }
        lock_fd = fd;
        owns_lock_unlock = true;
    }

    defer {
        if (ready_fd >= 0) _ = c.close(ready_fd);
        if (lock_fd >= 0) {
            if (owns_lock_unlock) sys.flockUnlock(lock_fd);
            _ = c.close(lock_fd);
        }
    }

    var sp: [2]c.fd_t = .{ -1, -1 };
    if (c.pipe(&sp) != 0) {
        reportError(ready_fd, "startup", "pipe(sig_pipe) failed", sys.getErrno());
        return 1;
    }
    defer {
        g_sig_write_fd.store(-1, .monotonic);
        if (sp[0] >= 0) _ = c.close(sp[0]);
        if (sp[1] >= 0) _ = c.close(sp[1]);
    }
    _ = sys.setCloexec(sp[0]);
    _ = sys.setCloexec(sp[1]);
    _ = sys.setNonblock(sp[0]);
    _ = sys.setNonblock(sp[1]);
    g_sig_write_fd.store(sp[1], .monotonic);

    sys.ignoreSignal(c.SIG.PIPE);
    sys.ignoreSignal(c.SIG.HUP);
    _ = sys.installSignalHandler(c.SIG.CHLD, &onSignal, c.SA.RESTART | c.SA.NOCLDSTOP);
    _ = sys.installSignalHandler(c.SIG.TERM, &onSignal, c.SA.RESTART);
    _ = sys.installSignalHandler(c.SIG.INT, &onSignal, c.SA.RESTART);

    var exec_dir_buf: [sys.PATH_MAX]u8 = undefined;
    const exec_dir = if (opts.exec_dir.len > 0) opts.exec_dir else blk: {
        const parent = if (std.mem.lastIndexOfScalar(u8, opts.pty_dir, '/')) |idx| opts.pty_dir[0..idx] else ".";
        break :blk std.fmt.bufPrint(&exec_dir_buf, "{s}/pty-exec", .{parent}) catch opts.pty_dir;
    };

    const home = if (opts.home.len > 0) opts.home else (proc.getEnvSlice("HOME") orelse "/tmp");

    var srv = server_mod.Server.init(alloc, .{
        .sock_path = opts.sock_path,
        .pty_dir = opts.pty_dir,
        .exec_dir = exec_dir,
        .db_path = opts.db_path,
        .holder_bin = opts.holder_bin,
        .session = opts.session,
        .home = home,
        .version = opts.version,
        .digest = opts.digest,
        .holder_digest = opts.holder_digest,
        .meta_path = opts.meta_path,
        .keep_env_prefix = opts.keep_env_prefix,
        .heartbeat_ms = opts.heartbeat_ms,
        .fg_poll_ms = opts.fg_poll_ms,
        .exit_grace_ms = opts.exit_grace_ms,
        .ring_bytes = opts.ring_bytes,
        .reattach_timeout_ms = opts.reattach_timeout_ms,
        .reattach_waits_ms = opts.reattach_waits_ms,
        .reattach_live_wait_ms = opts.reattach_live_wait_ms,
        .finished_retention_ms = opts.finished_retention_ms,
        .max_db_pages = opts.max_db_pages,
        .log_path = opts.log_path,
        .owner_grace_ms = opts.owner_grace_ms,
    });
    defer srv.shutdown();

    srv.start() catch |err| {
        const errnum: c_int = switch (err) {
            error.AddressInUse => sys.errInt(.ADDRINUSE),
            error.SqliteFull => sys.errInt(.NOSPC),
            error.SqliteReadonly => sys.errInt(.ROFS),
            else => sys.getErrno(),
        };
        reportError(ready_fd, "startup", @errorName(err), errnum);
        return 1;
    };

    if (ready_fd >= 0) {
        var ready_buf: [512]u8 = undefined;
        const ready_json = std.fmt.bufPrint(
            &ready_buf,
            "{{\"ok\":true,\"pid\":{d},\"core_id\":\"{s}\",\"socket_ino\":\"{d}\"}}\n",
            .{ c.getpid(), srv.core_id, srv.sock_ino },
        ) catch "";
        const told = ready_json.len > 0 and sys.writeAllFd(ready_fd, ready_json);
        _ = c.close(ready_fd);
        ready_fd = -1;
        if (!told) return 1;

        const devnull = c.open("/dev/null", .{ .ACCMODE = .RDWR });
        if (devnull >= 0) {
            _ = c.dup2(devnull, 0);
            _ = c.dup2(devnull, 1);
            _ = c.dup2(devnull, 2);
            if (devnull > 2) _ = c.close(devnull);
        }
    }

    srv.runLoop(sp[0]);
    return 0;
}

const proc = @import("proc.zig");

pub fn run(init: std.process.Init.Minimal) u8 {
    const alloc = std.heap.c_allocator;

    var argv_list: std.ArrayList([:0]const u8) = .empty;
    defer argv_list.deinit(alloc);
    var it = init.args.iterate();
    while (it.next()) |arg| {
        argv_list.append(alloc, arg) catch {
            writeStderr("termcore: out of memory\n");
            return 1;
        };
    }

    const opts = switch (parseArgs(argv_list.items)) {
        .ok => |o| o,
        .exit_ok => return 0,
        .exit_usage => return 2,
    };

    if (opts.stop_all) {
        var dirs_buf: [2][]const u8 = undefined;
        var n_dirs: usize = 0;
        dirs_buf[n_dirs] = opts.pty_dir;
        n_dirs += 1;
        if (opts.exec_dir.len > 0) {
            dirs_buf[n_dirs] = opts.exec_dir;
            n_dirs += 1;
        }
        const survivors = hc.stopHoldersAndOrphans(alloc, &.{}, dirs_buf[0..n_dirs]);
        if (survivors == 0) return 0;
        var buf: [96]u8 = undefined;
        writeStderr(std.fmt.bufPrint(&buf, "termcore: {d} terminal holder(s) did not stop\n", .{survivors}) catch "");
        return 1;
    }

    if (!opts.detach) {
        return runDaemon(alloc, &opts, -1);
    }

    var ready_pipe: [2]c.fd_t = .{ -1, -1 };
    if (c.pipe(&ready_pipe) != 0) {
        writeStderr("termcore: pipe(ready) failed\n");
        return 1;
    }
    _ = sys.setCloexec(ready_pipe[0]);
    _ = sys.setCloexec(ready_pipe[1]);

    const pid = c.fork();
    if (pid < 0) {
        writeStderr("termcore: fork(--detach) failed\n");
        _ = c.close(ready_pipe[0]);
        _ = c.close(ready_pipe[1]);
        return 1;
    }

    if (pid == 0) {
        _ = c.close(ready_pipe[0]);
        if (c.setsid() < 0) {
            reportError(ready_pipe[1], "setsid", "setsid(--detach) failed", sys.getErrno());
            _ = c.close(ready_pipe[1]);
            sys.exitImmediate(1);
        }
        const rc = runDaemon(alloc, &opts, ready_pipe[1]);
        sys.exitImmediate(rc);
    }

    _ = c.close(ready_pipe[1]);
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
        writeStderr("termcore: startup failed: ");
        writeStderr(out);
        if (out[used - 1] != '\n') writeStderr("\n");
    } else {
        writeStderr("termcore: detached daemon exited before signaling readiness\n");
    }
    return 1;
}

test "parseArgs supports daemon and stop-all modes" {
    const a1 = [_][:0]const u8{
        "termcore",
        "--detach",
        "--sock",
        "/tmp/hc.sock",
        "--pty-dir",
        "/tmp/pty",
        "--db",
        "/tmp/termcore.db",
        "--holder-bin",
        "/tmp/pty-holder",
        "--lock-fd",
        "7",
    };
    const r1 = parseArgs(&a1);
    const o1 = switch (r1) {
        .ok => |v| v,
        else => return error.UnexpectedFailure,
    };
    try std.testing.expect(o1.detach);
    try std.testing.expectEqual(@as(c_int, 7), o1.lock_fd);

    const a2 = [_][:0]const u8{ "termcore", "--stop-all", "--pty-dir", "/tmp/pty" };
    const r2 = parseArgs(&a2);
    const o2 = switch (r2) {
        .ok => |v| v,
        else => return error.UnexpectedFailure,
    };
    try std.testing.expect(o2.stop_all);
}
