//! Bridges the private display's CLIPBOARD selection. Each incoming
//! conversion has its own requestor window so a late owner reply cannot
//! satisfy a newer request. There is at most one conversion in flight.
const std = @import("std");
const proto = @import("proto.zig");
const sys = @import("sys.zig");
const x11 = @import("x11.zig");

const timeout_us = 3 * std.time.us_per_s;

const Transfer = struct {
    window: x11.Window,
    owner: x11.Window,
    target: x11.Atom,
    seq: u32,
    time: u32,
    deadline: i64,
    incremental: bool = false,
    len: usize = 0,
};

pub const Clipboard = struct {
    x: *x11.Conn,
    out: *proto.Writer,
    window: x11.Window,
    selection: x11.Atom,
    utf8: x11.Atom,
    targets: x11.Atom,
    property: x11.Atom,
    incr: x11.Atom,
    owned: [proto.max_clipboard]u8 = undefined,
    owned_len: ?usize = null,
    received: [proto.max_clipboard]u8 = undefined,
    transfer: ?Transfer = null,

    pub fn init(x: *x11.Conn, out: *proto.Writer, fixes: x11.Ext, window: x11.Window, utf8: x11.Atom) x11.Error!Clipboard {
        const selection = try x.internAtom("CLIPBOARD");
        const targets = try x.internAtom("TARGETS");
        const property = try x.internAtom("_GUI_CLIPBOARD");
        const incr = try x.internAtom("INCR");
        try x.check(try x.xfixesSelectClipboard(fixes, window, selection));
        return .{ .x = x, .out = out, .window = window, .selection = selection, .utf8 = utf8, .targets = targets, .property = property, .incr = incr };
    }

    fn emit(c: *Clipboard, seq: u32, owner: x11.Window, text: []const u8) x11.Error!void {
        const at = try c.out.begin(.clipboard);
        try c.out.int(u32, seq);
        try c.out.int(u32, owner);
        try c.out.int(u32, @intCast(text.len));
        try c.out.bytes(text);
        c.out.finish(at);
    }

    fn cancel(c: *Clipboard) x11.Error!void {
        if (c.transfer) |t| try c.x.destroyWindow(t.window);
        c.transfer = null;
    }

    pub fn pollTimeout(c: *Clipboard) i32 {
        const t = c.transfer orelse return -1;
        return pollMillis(t.deadline - sys.nowUs());
    }

    pub fn expire(c: *Clipboard) x11.Error!void {
        if (c.pollTimeout() == 0) try c.finish("");
    }

    pub fn set(c: *Clipboard, seq: u32, text: []const u8) x11.Error!void {
        try c.cancel();
        try c.x.setSelectionOwner(c.selection, c.window);
        if (try c.x.getSelectionOwner(c.selection) != c.window) {
            c.owned_len = null;
            return;
        }
        @memcpy(c.owned[0..text.len], text);
        c.owned_len = text.len;
        try c.emit(seq, c.window, text);
    }

    pub fn request(c: *Clipboard, seq: u32) x11.Error!void {
        const owner = try c.x.getSelectionOwner(c.selection);
        if (owner == c.window) return c.emit(seq, owner, c.owned[0 .. c.owned_len orelse 0]);
        if (c.transfer) |*t| {
            if (t.owner == owner) {
                t.seq = seq;
                return;
            }
        }
        try c.start(owner, seq, 0);
    }

    pub fn changed(c: *Clipboard, e: *const [32]u8) x11.Error!void {
        if (e[0] & 0x80 != 0 or x11.get32(e, 4) != c.window or x11.get32(e, 12) != c.selection) return;
        const owner = x11.get32(e, 8);
        if (owner == c.window or owner != try c.x.getSelectionOwner(c.selection)) return;
        c.owned_len = null;
        const seq = if (c.transfer) |t| t.seq else 0;
        try c.start(owner, seq, x11.get32(e, 16));
    }

    fn start(c: *Clipboard, owner: x11.Window, seq: u32, time: u32) x11.Error!void {
        try c.cancel();
        if (owner == 0) {
            if (seq != 0) try c.emit(seq, 0, "");
            return;
        }
        const window = c.x.newId();
        _ = try c.x.createInputOnly(window, c.x.root);
        _ = try c.x.changeWindowAttributes(window, 0x800, &.{x11.PropertyChange});
        c.transfer = .{ .window = window, .owner = owner, .target = c.utf8, .seq = seq, .time = time, .deadline = sys.nowUs() + timeout_us };
        try c.x.convertSelection(window, c.selection, c.utf8, c.property, time);
    }

    pub fn clear(c: *Clipboard, e: *const [32]u8) x11.Error!void {
        if (e[0] & 0x80 != 0 or x11.get32(e, 8) != c.window or x11.get32(e, 12) != c.selection) return;
        if (try c.x.getSelectionOwner(c.selection) != c.window) c.owned_len = null;
    }

    pub fn serve(c: *Clipboard, e: *const [32]u8) x11.Error!void {
        if (e[0] & 0x80 != 0 or x11.get32(e, 8) != c.window or x11.get32(e, 16) != c.selection) return;
        const requestor = x11.get32(e, 12);
        const target = x11.get32(e, 20);
        const property = x11.get32(e, 24);
        const dest = if (property == 0) target else property; // ICCCM obsolete clients
        const sent = if (c.owned_len) |len| try c.serveData(requestor, target, dest, c.owned[0..len]) else false;
        var reply: [32]u8 = @splat(0);
        reply[0] = x11.SelectionNotify;
        @memcpy(reply[4..8], e[4..8]); // time
        @memcpy(reply[8..20], e[12..24]); // requestor, selection, target
        if (sent) x11.put32(reply[20..], dest);
        try c.x.sendEvent(requestor, 0, &reply);
    }

    fn serveData(c: *Clipboard, requestor: x11.Window, target: x11.Atom, prop: x11.Atom, text: []const u8) x11.Error!bool {
        if (target == c.targets) {
            var atoms: [12]u8 = undefined;
            x11.put32(atoms[0..], c.targets);
            x11.put32(atoms[4..], c.utf8);
            x11.put32(atoms[8..], x11.STRING);
            // A UTF-8 sequence for U+0100 or higher starts at 0xc4.
            const latin1 = for (text) |b| {
                if (b >= 0xc4) break false;
            } else true;
            try c.x.changeProperty(requestor, prop, x11.ATOM, 32, atoms[0..if (latin1) @as(usize, 12) else 8]);
        } else if (target == c.utf8) {
            if (24 + ((text.len + 3) & ~@as(usize, 3)) > @as(usize, c.x.max_req) * 4) return false;
            try c.x.changeProperty(requestor, prop, target, 8, text);
        } else if (target == x11.STRING) {
            var buf: [proto.max_clipboard]u8 = undefined;
            const latin1 = toLatin1(text, &buf) orelse return false;
            if (24 + ((latin1.len + 3) & ~@as(usize, 3)) > @as(usize, c.x.max_req) * 4) return false;
            try c.x.changeProperty(requestor, prop, target, 8, latin1);
        } else return false;
        return true;
    }

    pub fn receivedNotify(c: *Clipboard, e: *const [32]u8) x11.Error!void {
        const t = c.transfer orelse return;
        if (t.incremental or x11.get32(e, 8) != t.window or x11.get32(e, 12) != c.selection or x11.get32(e, 16) != t.target) return;
        const property = x11.get32(e, 20);
        if (property == 0 and t.target == c.utf8) {
            c.transfer.?.target = x11.STRING;
            return c.x.convertSelection(t.window, c.selection, x11.STRING, c.property, t.time);
        }
        if (property == c.property) return c.read(t);
        try c.finish("");
    }

    pub fn propertyNotify(c: *Clipboard, e: *const [32]u8) x11.Error!void {
        const t = c.transfer orelse return;
        if (t.incremental and e[0] & 0x80 == 0 and e[16] == 0 and x11.get32(e, 4) == t.window and x11.get32(e, 8) == c.property) try c.read(t);
    }

    fn read(c: *Clipboard, t: Transfer) x11.Error!void {
        const p = c.x.readProperty(t.window, c.property, x11.AnyPropertyType, proto.max_clipboard - t.len + 4, true) catch |err| {
            if (err == error.XError) return c.finish("");
            return err;
        };
        if (p.remaining != 0 or p.data.len > proto.max_clipboard - t.len) return c.finish("");
        if (!t.incremental and p.typ == c.incr and p.format == 32 and p.data.len == 4) {
            if (x11.get32(p.data, 0) > proto.max_clipboard) return c.finish("");
            c.transfer.?.incremental = true;
        } else if (t.incremental and p.typ == 0) {
            // Several PropertyNotify events may have been queued for one value.
            return;
        } else if (p.typ != t.target or p.format != 8) {
            try c.finish("");
        } else if (t.incremental and p.data.len == 0) {
            try c.finishText(t, c.received[0..t.len]);
        } else if (t.incremental) {
            @memcpy(c.received[t.len..][0..p.data.len], p.data);
            c.transfer.?.len += p.data.len;
        } else {
            // Copy before checking the selection owner, which borrows the same reply buffer.
            @memcpy(c.received[0..p.data.len], p.data);
            try c.finishText(t, c.received[0..p.data.len]);
        }
    }

    fn finishText(c: *Clipboard, t: Transfer, text: []const u8) x11.Error!void {
        if (t.target == c.utf8) return c.finish(if (std.unicode.utf8ValidateSlice(text)) text else "");
        var buf: [proto.max_clipboard]u8 = undefined;
        try c.finish(fromLatin1(text, &buf) orelse "");
    }

    fn finish(c: *Clipboard, text: []const u8) x11.Error!void {
        const t = c.transfer orelse return;
        const current = try c.x.getSelectionOwner(c.selection);
        try c.cancel();
        if (current != t.owner) {
            if (t.seq != 0) try c.start(current, t.seq, 0);
            return;
        }
        if (text.len != 0 or t.seq != 0) try c.emit(t.seq, t.owner, text);
    }
};

fn pollMillis(remaining_us: i64) i32 {
    const quantum = std.time.us_per_ms;
    return @intCast(@divTrunc(@max(0, remaining_us) + quantum - 1, quantum));
}

/// The caller supplies UTF-8 validated by the node protocol.
fn toLatin1(text: []const u8, out: []u8) ?[]const u8 {
    var len: usize = 0;
    var it = std.unicode.Utf8View.initUnchecked(text).iterator();
    while (it.nextCodepoint()) |cp| {
        if (cp > 0xff or len == out.len) return null;
        out[len] = @intCast(cp);
        len += 1;
    }
    return out[0..len];
}

fn fromLatin1(text: []const u8, out: []u8) ?[]const u8 {
    var len: usize = 0;
    for (text) |b| {
        if (out.len - len < @as(usize, if (b < 0x80) 1 else 2)) return null;
        len += std.unicode.utf8Encode(b, out[len..]) catch unreachable;
    }
    return out[0..len];
}

test "clipboard STRING converts Latin-1 and refuses unrepresentable UTF-8" {
    var latin1: [8]u8 = undefined;
    var utf8: [8]u8 = undefined;
    try std.testing.expectEqualStrings("caf\xe9", toLatin1("café", &latin1).?);
    try std.testing.expectEqualStrings("café", fromLatin1("caf\xe9", &utf8).?);
    try std.testing.expect(toLatin1("你好", &latin1) == null);
}

test "Latin-1 expansion accepts 48 KiB and rejects a conversion beyond it" {
    var latin1: [proto.max_clipboard / 2 + 1]u8 = @splat(0xe9);
    var utf8: [proto.max_clipboard]u8 = undefined;
    const text = fromLatin1(latin1[0 .. latin1.len - 1], &utf8).?;
    try std.testing.expectEqual(proto.max_clipboard, text.len);
    try std.testing.expect(toLatin1(text, latin1[0 .. latin1.len - 2]) == null);
    try std.testing.expectEqual(latin1.len - 1, toLatin1(text, latin1[0 .. latin1.len - 1]).?.len);
    try std.testing.expect(fromLatin1(&latin1, &utf8) == null);
}

test "clipboard poll timeout rounds positive microseconds up" {
    try std.testing.expectEqual(@as(i32, 0), pollMillis(-1500));
    try std.testing.expectEqual(@as(i32, 0), pollMillis(0));
    try std.testing.expectEqual(@as(i32, 1), pollMillis(1));
    try std.testing.expectEqual(@as(i32, 1), pollMillis(1000));
    try std.testing.expectEqual(@as(i32, 2), pollMillis(1001));
}
