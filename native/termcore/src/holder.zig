const std = @import("std");
const holder = @import("holder/main.zig");

pub fn main(init: std.process.Init.Minimal) u8 {
    return holder.run(init);
}

test {
    _ = @import("common/proto.zig");
    _ = @import("common/queue.zig");
    _ = @import("common/json.zig");
    _ = @import("common/sys.zig");
    _ = @import("common/vt.zig");
    _ = holder;
}
