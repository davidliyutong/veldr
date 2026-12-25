//! Bounded circular ring buffer and dynamic byte FIFO queue shared by
//! `pty-holder` and `termcore`.
const std = @import("std");

pub const RingBuf = struct {
    buf: []u8 = &.{},
    head: usize = 0,
    len: usize = 0,
    end_seq: u64 = 0,

    pub fn init(alloc: std.mem.Allocator, cap: usize) !RingBuf {
        // Left unwritten: a quiet terminal then never commits the ring's pages.
        return .{ .buf = try alloc.alloc(u8, cap) };
    }

    pub fn deinit(self: *RingBuf, alloc: std.mem.Allocator) void {
        if (self.buf.len > 0) alloc.free(self.buf);
        self.* = .{};
    }

    pub fn startSeq(self: *const RingBuf) u64 {
        return self.end_seq - @as(u64, self.len);
    }

    pub fn append(self: *RingBuf, data: []const u8) void {
        if (data.len == 0 or self.buf.len == 0) return;
        const cap = self.buf.len;
        if (data.len >= cap) {
            @memcpy(self.buf, data[data.len - cap ..]);
            self.head = 0;
            self.len = cap;
            self.end_seq += @as(u64, data.len);
            return;
        }
        const first = @min(cap - self.head, data.len);
        @memcpy(self.buf[self.head .. self.head + first], data[0..first]);
        if (data.len > first) {
            @memcpy(self.buf[0 .. data.len - first], data[first..]);
        }
        self.head = (self.head + data.len) % cap;
        self.len = @min(self.len + data.len, cap);
        self.end_seq += @as(u64, data.len);
    }

    /// Returns a contiguous slice starting at `seq` (caller ensures `startSeq() <= seq < end_seq`).
    pub fn slice(self: *const RingBuf, seq: u64, max_len: usize) []const u8 {
        if (self.len == 0 or seq >= self.end_seq) return &.{};
        const start = self.startSeq();
        if (seq < start) return &.{};
        const skip: usize = @intCast(seq - start);
        const avail: usize = @intCast(self.end_seq - seq);
        const cap = self.buf.len;
        const oldest = (self.head + cap - self.len) % cap;
        const pos = (oldest + skip) % cap;
        const contig = cap - pos;
        const take = @min(@min(avail, contig), max_len);
        return self.buf[pos .. pos + take];
    }
};

pub const ByteQueue = struct {
    buf: []u8 = &.{},
    off: usize = 0,
    len: usize = 0,

    pub fn deinit(self: *ByteQueue, alloc: std.mem.Allocator) void {
        if (self.buf.len > 0) alloc.free(self.buf);
        self.* = .{};
    }

    pub fn pending(self: *const ByteQueue) usize {
        return self.len - self.off;
    }

    pub fn readable(self: *const ByteQueue) []const u8 {
        return self.buf[self.off..self.len];
    }

    pub fn consume(self: *ByteQueue, alloc: std.mem.Allocator, n: usize) void {
        self.off += n;
        if (self.off >= self.len) {
            self.off = 0;
            self.len = 0;
            if (self.buf.len > 65536) {
                self.deinit(alloc);
            }
        } else if (self.off >= self.buf.len / 2 and self.off > 4096) {
            const rem = self.len - self.off;
            std.mem.copyForwards(u8, self.buf[0..rem], self.buf[self.off..self.len]);
            self.off = 0;
            self.len = rem;
        }
    }

    pub fn reserve(self: *ByteQueue, alloc: std.mem.Allocator, add: usize, max_cap: usize) bool {
        const pend = self.len - self.off;
        if (add > max_cap or pend > max_cap - add) return false;
        if (self.buf.len - self.len >= add) return true;
        if (self.off > 0) {
            std.mem.copyForwards(u8, self.buf[0..pend], self.buf[self.off..self.len]);
            self.off = 0;
            self.len = pend;
            if (self.buf.len - self.len >= add) return true;
        }
        const need = pend + add;
        var new_cap: usize = if (self.buf.len > 0) self.buf.len else @min(@as(usize, 16384), max_cap);
        while (new_cap < need) {
            if (new_cap >= max_cap / 2) {
                new_cap = max_cap;
                break;
            }
            new_cap *= 2;
        }
        if (new_cap < need) new_cap = need;
        if (new_cap > max_cap) return false;
        const nb = alloc.realloc(self.buf, new_cap) catch return false;
        self.buf = nb;
        return true;
    }

    pub fn append(self: *ByteQueue, alloc: std.mem.Allocator, data: []const u8, max_cap: usize) bool {
        if (data.len == 0) return true;
        if (!self.reserve(alloc, data.len, max_cap)) return false;
        @memcpy(self.buf[self.len .. self.len + data.len], data);
        self.len += data.len;
        return true;
    }

    /// Writes directly into reserved space after `reserve(...)` succeeded.
    pub fn appendReserved(self: *ByteQueue, data: []const u8) void {
        if (data.len == 0) return;
        @memcpy(self.buf[self.len .. self.len + data.len], data);
        self.len += data.len;
    }
};

test "RingBuf wraparound and overflow" {
    var r = try RingBuf.init(std.testing.allocator, 8);
    defer r.deinit(std.testing.allocator);

    r.append("abcde");
    try std.testing.expectEqual(@as(u64, 0), r.startSeq());
    try std.testing.expectEqual(@as(u64, 5), r.end_seq);
    try std.testing.expectEqualStrings("cde", r.slice(2, 10));

    r.append("123456"); // total 11 -> holds "de123456" [3..11)
    try std.testing.expectEqual(@as(u64, 3), r.startSeq());
    try std.testing.expectEqual(@as(u64, 11), r.end_seq);
    const s1 = r.slice(3, 10);
    try std.testing.expectEqualStrings("de123", s1);
    const s2 = r.slice(3 + s1.len, 10);
    try std.testing.expectEqualStrings("456", s2);

    r.append("0123456789"); // larger than cap -> holds "23456789" [13..21)
    try std.testing.expectEqual(@as(u64, 13), r.startSeq());
    try std.testing.expectEqual(@as(u64, 21), r.end_seq);
    try std.testing.expectEqualStrings("23456789", r.slice(13, 16));
}

test "ByteQueue append consume and max_cap" {
    var q: ByteQueue = .{};
    defer q.deinit(std.testing.allocator);

    try std.testing.expect(q.append(std.testing.allocator, "hello", 16));
    try std.testing.expect(q.append(std.testing.allocator, " world", 16));
    try std.testing.expect(!q.append(std.testing.allocator, "123456", 16));
    try std.testing.expectEqualStrings("hello world", q.readable());
    q.consume(std.testing.allocator, 6);
    try std.testing.expectEqualStrings("world", q.readable());
    q.consume(std.testing.allocator, 5);
    try std.testing.expectEqual(@as(usize, 0), q.pending());
}
