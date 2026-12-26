const std = @import("std");
const core = @import("core/main.zig");

pub fn main(init: std.process.Init.Minimal) u8 {
    return core.run(init);
}

test {
    _ = @import("core/diag.zig");
    _ = @import("core/osc.zig");
    _ = @import("core/vt.zig");
    _ = @import("core/store.zig");
    _ = @import("core/proc.zig");
    _ = @import("core/output.zig");
    _ = @import("core/events.zig");
    _ = @import("core/hc_wire.zig");
    _ = @import("core/holder_client.zig");
    _ = @import("core/server.zig");
    _ = core;
}
