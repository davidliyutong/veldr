// The saved output belongs to another program. Import only its history
// pages, never its active rows, modes, effects or pending parser input.
// The C API can restore older pages from the *same* snapshot only.
const terminal = @import("terminal/c/terminal.zig");

// Select an existing screen only for a synchronous formatter read. Sending
// a mode change would reset the alternate screen or disturb the parser.
pub export fn vt_format_screen(dest: terminal.Terminal, alternate: bool) void {
    const t = terminal.zigTerminal(dest) orelse return;
    t.screens.switchTo(if (alternate) .alternate else .primary);
}

pub export fn vt_prepend_history(dest: terminal.Terminal, source: terminal.Terminal) void {
    const live = terminal.zigTerminal(dest) orelse return;
    const saved = terminal.zigTerminal(source) orelse return;
    const to = &live.screens.get(.primary).?.pages;
    const from = &saved.screens.get(.primary).?.pages;
    if (to == from or to.cols != from.cols or from.total_rows <= from.rows) return;
    var it = from.pageIterator(.left_up, .{ .history = .{} }, null);
    while (it.next()) |chunk| {
        var allocation = to.allocatePage(chunk.node.capacity()) catch return;
        defer allocation.deinit();
        const page = allocation.page();
        page.size.rows = chunk.end - chunk.start;
        page.size.cols = chunk.node.cols();
        page.cloneFrom(chunk.node.page(), chunk.start, chunk.end) catch return;
        // Newer history wins when the user's scrollback budget is full.
        allocation.finalize(.prepend, .{}) catch return;
    }
}

// READY can contain incidental rows in the same page as the active area.
// Trim the *private* preview, including that overlap, before encoding it.
pub export fn vt_trim_history(dest: terminal.Terminal, keep: usize) void {
    const t = terminal.zigTerminal(dest) orelse return;
    const screen = t.screens.get(.primary).?;
    const history = screen.pages.total_rows - screen.pages.rows;
    if (history > keep) screen.eraseHistory(.{ .history = .{ .y = @intCast(history - keep - 1) } });
}

// A view may have less history than the holder, or an unrelated prelude.
// Ask Ghostty to track the first active cell through reflow. A resize that
// pulls older cells into the screen cannot be replayed from a grid alone.
// Return 1 for a replacement checkpoint, 0 for a grid, negative on error.
pub export fn vt_resize(dest: terminal.Terminal, cols: u16, rows: u16) i32 {
    const t = terminal.zigTerminal(dest) orelse return -1;
    const pages = &t.screens.get(.primary).?.pages;
    // With no shared history the top pin cannot reveal a viewer pulling
    // in its private prelude as the grid grows or wrapped lines coalesce.
    const private_history = pages.total_rows == pages.rows and (rows > t.rows or cols > t.cols);
    const top = pages.getTopLeft(.active);
    const wraps = cols != t.cols and top.rowAndCell().row.wrap_continuation;
    const pin = pages.trackPin(top) catch return -1;
    defer pages.untrackPin(pin);
    const result = terminal.resize(dest, cols, rows, 8, 16);
    if (result != .success) return @backingInt(result);
    if (private_history or wraps or pin.garbage) return 1;
    const point = pages.pointFromPin(.active, pin.*) orelse return 0;
    return @intFromBool(point.active.x != 0 or point.active.y != 0);
}
