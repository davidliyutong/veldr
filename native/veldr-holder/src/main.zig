const std = @import("std");
const pty = @import("pty.zig");
const pipe = @import("pipe.zig");

const Mode = union(enum) {
    pty: std.process.Init.Minimal,
    pipe: std.process.Args.Iterator,
};

pub fn main(init: std.process.Init.Minimal) u8 {
    var args = init.args.iterate();
    _ = args.next();
    const mode: Mode = if (std.mem.eql(u8, args.next() orelse "", "--pipe")) .{ .pipe = args } else .{ .pty = init };
    return switch (mode) {
        .pty => |startup| pty.run(startup),
        .pipe => |rest| pipe.run(rest),
    };
}

test {
    _ = @import("terminal");
    _ = pty;
    _ = pipe;
}
