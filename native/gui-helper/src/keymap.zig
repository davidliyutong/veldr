//! The node allocates transient slots. Only empty non-modifier keycodes
//! above the renderer's evdev+8 physical range (9..135) are offered. The
//! helper tracks what it installed so MappingNotify from its own requests
//! does not invalidate the node's LRU or make its mappings look occupied.
const std = @import("std");
const proto = @import("proto.zig");
const x11 = @import("x11.zig");

pub const Keymap = struct {
    codes: [proto.max_free_keycodes]u8 = undefined,
    len: usize = 0,
    installed: [256]u32 = @splat(0),
    reserved: [256]bool = @splat(false),

    pub fn available(k: *const Keymap) []const u8 {
        return k.codes[0..k.len];
    }

    /// Refreshes after a real keyboard or modifier MappingNotify. Reports
    /// changes to the pool, including an externally cleared cached slot.
    pub fn refresh(k: *Keymap, x: *x11.Conn) x11.Error!bool {
        const first: u8 = @max(136, x.min_keycode);
        if (first > x.max_keycode) return false;
        const modifiers = try x.modifierKeys();
        const r = try x.keyboardMapping(first, x.max_keycode - first + 1);
        return k.update(first, @as(usize, r[1]) * 4, r[32..], &modifiers);
    }

    fn update(k: *Keymap, first: usize, stride: usize, rows: []const u8, modifiers: *const [256]bool) bool {
        const end = first + rows.len / stride;
        var eligible: [256]bool = @splat(false);
        var invalidated = false;
        for (first..end) |code| {
            const row = rows[(code - first) * stride ..][0..stride];
            const was = k.installed[code];
            const own = was != 0 and x11.get32(row, 0) == was and matches(row, was);
            if (was != 0 and (!own or modifiers[code])) {
                k.installed[code] = 0;
                invalidated = true;
            }
            eligible[code] = !modifiers[code] and (own or matches(row, 0));
        }

        // Keep eligible slots in place when a lower-numbered slot becomes
        // free. A code the node can still use must stay in the advertised pool.
        var codes: [proto.max_free_keycodes]u8 = undefined;
        var n: usize = 0;
        for (k.available()) |code| {
            if (!eligible[code]) continue;
            eligible[code] = false;
            codes[n] = code;
            n += 1;
        }
        for (first..end) |code| {
            if (n == codes.len) break;
            if (!eligible[code]) continue;
            codes[n] = @intCast(code);
            k.reserved[code] = true;
            n += 1;
        }
        const changed = invalidated or !std.mem.eql(u8, k.available(), codes[0..n]);
        @memcpy(k.codes[0..n], codes[0..n]);
        k.len = n;
        return changed;
    }

    pub fn map(k: *Keymap, x: *x11.Conn, code: u8, sym: u32) x11.Error!void {
        if (std.mem.indexOfScalar(u8, k.available(), code) == null or k.installed[code] == sym) return;
        try x.changeKeysym(code, sym);
        k.installed[code] = sym;
    }

    pub fn accepts(k: *const Keymap, code: u8) bool {
        return !k.reserved[code] or k.installed[code] != 0;
    }

    /// X11 keymaps belong to the server and outlive a client connection.
    /// Re-check the mappings before restoring our slots to NoSymbol.
    pub fn restore(k: *Keymap, x: *x11.Conn) x11.Error!void {
        if (std.mem.allEqual(u32, &k.installed, 0)) return;
        _ = try k.refresh(x);
        for (k.installed, 0..) |sym, code| if (sym != 0) try x.changeKeysym(@intCast(code), 0);
    }
};

fn matches(row: []const u8, sym: u32) bool {
    for (0..row.len / 4) |i| {
        const entry = x11.get32(row, i * 4);
        if (entry != 0 and entry != sym) return false;
    }
    return true;
}

test "a new free slot does not evict a mapping from the full pool" {
    const first = 136;
    const count = proto.max_free_keycodes + 1;
    const last = first + count - 1;
    const sym = 0x01004f60;
    const modifiers: [256]bool = @splat(false);
    var map: Keymap = .{};
    var rows: [count * 4]u8 = @splat(0);
    x11.put32(&rows, 0xffbe);
    try std.testing.expect(map.update(first, 4, &rows, &modifiers));
    try std.testing.expectEqual(proto.max_free_keycodes, map.len);
    try std.testing.expectEqual(last, map.available()[map.len - 1]);

    map.installed[last] = sym;
    x11.put32(rows[(count - 1) * 4 ..], sym);
    x11.put32(&rows, 0);
    try std.testing.expect(!map.update(first, 4, &rows, &modifiers));
    try std.testing.expectEqual(last, map.available()[map.len - 1]);
    try std.testing.expect(map.accepts(last));

    // An external client takes the slot. The next refresh can admit the
    // newly free code and will reject late input for the former slot.
    x11.put32(rows[(count - 1) * 4 ..], 0xffbe);
    try std.testing.expect(map.update(first, 4, &rows, &modifiers));
    try std.testing.expectEqual(first, map.available()[map.len - 1]);
    try std.testing.expectEqual(0, map.installed[last]);
    try std.testing.expect(!map.accepts(last));
    try std.testing.expect(map.accepts(38));
}

test "identical levels retain a mapping and external clearing invalidates it" {
    const code = 200;
    const sym = 0x01004f60;
    const modifiers: [256]bool = @splat(false);
    var map: Keymap = .{};
    var row: [8]u8 = @splat(0);
    try std.testing.expect(map.update(code, 8, &row, &modifiers));
    try std.testing.expect(!map.accepts(code));
    map.installed[code] = sym;
    x11.put32(&row, sym);
    x11.put32(row[4..], sym);
    try std.testing.expect(!map.update(code, 8, &row, &modifiers));
    try std.testing.expect(map.accepts(code));
    @memset(&row, 0);
    try std.testing.expect(map.update(code, 8, &row, &modifiers));
    try std.testing.expectEqualSlices(u8, &.{code}, map.available());
    try std.testing.expect(!map.accepts(code));
}
