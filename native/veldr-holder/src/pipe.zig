// The agent inherits the three data pipes directly. fd 3 (commands) and
// fd 4 (events) are private to the holder. Never write on fd 1 or fd 2.
const std = @import("std");
const c = std.c;
const sys = @import("terminal").sys;
const process = @import("process.zig");
const commands = 3;
const events = 4;
const kill_signal = @backingInt(c.SIG.KILL);
const term_signal = @backingInt(c.SIG.TERM);

fn report(comptime fmt: []const u8, args: anytype) bool {
    var buf: [256]u8 = undefined;
    const line = std.fmt.bufPrint(&buf, fmt ++ "\n", args) catch return false;
    return sys.writeAllFd(events, line);
}

const Event = union(enum) { command: u8, exit, lost };

fn event(signals: process.Signals, timeout: c_int) Event {
    var fds = [_]c.pollfd{
        .{ .fd = commands, .events = c.POLL.IN, .revents = 0 },
        .{ .fd = signals.read_fd, .events = c.POLL.IN, .revents = 0 },
    };
    while (true) {
        const n = c.poll(&fds, fds.len, timeout);
        if (n < 0 and sys.getErrno() == sys.errInt(.INTR)) continue;
        if (n <= 0) return .lost;
        if (fds[1].revents != 0) {
            const pending = signals.drain();
            if (pending.stop) return .lost;
            if (pending.child) return .exit;
        }
        if (fds[0].revents != 0) {
            var byte: [1]u8 = undefined;
            if (c.read(commands, &byte, 1) != 1) return .lost;
            return .{ .command = byte[0] };
        }
    }
}

// A child stalled before setsid or in exec must not hide control EOF.
// The root remains our unreaped child throughout both waits.
const Receipt = union(enum) { byte: u8, eof, lost };

fn receipt(fd: c_int, signals: process.Signals) Receipt {
    var fds = [_]c.pollfd{
        .{ .fd = commands, .events = c.POLL.IN, .revents = 0 },
        .{ .fd = signals.read_fd, .events = c.POLL.IN, .revents = 0 },
        .{ .fd = fd, .events = c.POLL.IN, .revents = 0 },
    };
    while (true) {
        const n = c.poll(&fds, fds.len, 10000);
        if (n < 0 and sys.getErrno() == sys.errInt(.INTR)) continue;
        if (n <= 0 or fds[0].revents != 0) return .lost;
        if (fds[1].revents != 0 and signals.drain().stop) return .lost;
        if (fds[2].revents != 0) {
            var byte: [1]u8 = undefined;
            const count = c.read(fd, &byte, 1);
            if (count < 0 and sys.getErrno() == sys.errInt(.INTR)) continue;
            return switch (count) {
                0 => .eof,
                1 => .{ .byte = byte[0] },
                else => .lost,
            };
        }
    }
}

fn ownerLost(pid: c.pid_t, announced: bool) u8 {
    // A lost owner cannot hand the conversation to a successor.
    if (!announced) sys.sleepMs(1000);
    _ = sys.killPid(-pid, term_signal);
    sys.sleepMs(2000);
    _ = sys.killPid(-pid, kill_signal);
    return 1;
}

fn supervise(pid: c.pid_t, signals: process.Signals) u8 {
    var announced = false;
    while (true) {
        // A fast exit can share the wakeup for the exec receipt.
        if (!announced) {
            if (process.status(pid, .hold)) |result| {
                if (!report("exit {d} {d}", .{ result.code, result.signal })) break;
                announced = true;
            }
        }
        switch (event(signals, -1)) {
            .lost => break,
            .exit => continue,
            .command => |op| {
                if (op == 255 and announced) return 0;
                if (sys.isAllowedSignal(op)) _ = sys.killPid(-pid, op);
            },
        }
    }
    return ownerLost(pid, announced);
}

pub fn run(rest: std.process.Args.Iterator) u8 {
    var it = rest;
    if (!std.mem.eql(u8, it.next() orelse "", "--")) return 2;
    const alloc = std.heap.c_allocator;
    var argv: std.ArrayList(?[*:0]const u8) = .empty;
    defer argv.deinit(alloc);
    while (it.next()) |arg| argv.append(alloc, arg.ptr) catch return 1;
    if (argv.items.len == 0 or argv.items[0].?[0] != '/') return 2;
    argv.append(alloc, null) catch return 1;
    var signals = process.Signals.open() orelse return 1;
    defer signals.close();
    var gate: [2]c_int = undefined;
    var ready: [2]c_int = undefined;
    if (c.pipe(&gate) != 0 or c.pipe(&ready) != 0 or !sys.setCloexec(ready[1])) return 1;
    const pid = c.fork();
    if (pid < 0) return 1;
    if (pid == 0) {
        _ = c.close(commands);
        _ = c.close(events);
        _ = c.close(gate[1]);
        _ = c.close(ready[0]);
        if (!process.newSession()) sys.exitImmediate(126);
        if (!sys.writeAllFd(ready[1], "P")) sys.exitImmediate(126);
        var byte: [1]u8 = undefined;
        if (c.read(gate[0], &byte, 1) != 1 or byte[0] != 1) sys.exitImmediate(126);
        sys.closeExtraFds(ready[1]);
        _ = sys.execVp(argv.items[0].?, @ptrCast(argv.items.ptr));
        _ = sys.writeAllFd(ready[1], "E");
        sys.exitImmediate(127);
    }
    _ = c.close(gate[0]);
    _ = c.close(ready[1]);
    for (0..3) |fd| _ = c.close(@intCast(fd));
    defer process.wait(pid);
    defer _ = c.close(gate[1]);
    defer _ = c.close(ready[0]);
    var released = false;
    defer if (!released) {
        _ = sys.killPid(pid, kill_signal);
    };
    const initial = receipt(ready[0], signals);
    if (initial != .byte or initial.byte != 'P') return 1;
    if (!report("pid {d}", .{pid})) return 1;
    const gate_event = event(signals, 10000);
    if (gate_event != .command or gate_event.command != 1 or !sys.writeAllFd(gate[1], "\x01")) return 1;
    released = true;
    switch (receipt(ready[0], signals)) {
        .lost => return ownerLost(pid, false),
        .byte => return 1, // exec failed
        .eof => {},
    }
    if (!report("ready", .{})) return ownerLost(pid, false);
    return supervise(pid, signals);
}
