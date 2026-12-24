//! Foreground process inspection (Linux `/proc` + macOS `sysctl`/`proc_pidinfo`),
//! `isInteractiveShell`, `defaultShell` (including `herdr-core/config.toml`), and
//! `cleanEnv` (product-name-free via configurable keep-prefix).
const std = @import("std");
const c = std.c;
const json = @import("../common/json.zig");
const sys = @import("../common/sys.zig");

pub const Foreground = struct {
    pid: i32,
    name: []u8,
    argv: ?[][]u8 = null,
    cwd: []u8,

    pub fn deinit(self: *Foreground, alloc: std.mem.Allocator) void {
        alloc.free(self.name);
        if (self.argv) |arr| {
            for (arr) |s| alloc.free(s);
            alloc.free(arr);
        }
        alloc.free(self.cwd);
        self.* = undefined;
    }

    pub fn clone(self: *const Foreground, alloc: std.mem.Allocator) !Foreground {
        const name = try alloc.dupe(u8, self.name);
        errdefer alloc.free(name);
        const cwd = try alloc.dupe(u8, self.cwd);
        errdefer alloc.free(cwd);
        var argv_copy: ?[][]u8 = null;
        if (self.argv) |arr| {
            const copy = try alloc.alloc([]u8, arr.len);
            var filled: usize = 0;
            errdefer {
                for (copy[0..filled]) |s| alloc.free(s);
                alloc.free(copy);
            }
            for (arr, 0..) |s, i| {
                copy[i] = try alloc.dupe(u8, s);
                filled = i + 1;
            }
            argv_copy = copy;
        }
        return .{ .pid = self.pid, .name = name, .argv = argv_copy, .cwd = cwd };
    }

    pub fn writeJson(self: *const Foreground, w: *json.Writer) !void {
        try w.beginObject();
        try w.field("pid");
        try w.int(self.pid);
        try w.field("name");
        try w.string(self.name);
        try w.field("argv");
        if (self.argv) |arr| {
            try w.beginArray();
            for (arr) |s| try w.string(s);
            try w.endArray();
        } else {
            try w.nullVal();
        }
        try w.field("cwd");
        try w.string(self.cwd);
        try w.endObject();
    }
};

pub fn sameForeground(a: ?*const Foreground, b: ?*const Foreground) bool {
    if (a == null and b == null) return true;
    if (a == null or b == null) return false;
    const x = a.?;
    const y = b.?;
    if (x.pid != y.pid) return false;
    if (!std.mem.eql(u8, x.name, y.name)) return false;
    if (!std.mem.eql(u8, x.cwd, y.cwd)) return false;
    if (x.argv == null and y.argv == null) return true;
    if (x.argv == null or y.argv == null) return false;
    const ax = x.argv.?;
    const ay = y.argv.?;
    if (ax.len != ay.len) return false;
    for (ax, ay) |sx, sy| {
        if (!std.mem.eql(u8, sx, sy)) return false;
    }
    return true;
}

const INTERACTIVE_SHELLS = [_][]const u8{
    "sh",  "bash", "zsh",  "fish", "dash",   "ksh",   "mksh",
    "ash", "csh",  "tcsh", "nu",   "elvish", "xonsh",
};

fn isInteractiveShellName(raw: []const u8) bool {
    const base = if (std.mem.lastIndexOfScalar(u8, raw, '/')) |idx| raw[idx + 1 ..] else raw;
    const stripped = std.mem.trimStart(u8, base, "-");
    if (stripped.len == 0 or stripped.len > 16) return false;
    var lower: [16]u8 = undefined;
    for (stripped, 0..) |ch, i| {
        lower[i] = if (ch >= 'A' and ch <= 'Z') ch + 32 else ch;
    }
    const name = lower[0..stripped.len];
    for (INTERACTIVE_SHELLS) |s| {
        if (std.mem.eql(u8, name, s)) return true;
    }
    return false;
}

/// Whether `argv` starts an interactive Unix shell rather than a direct program or `-c`/script wrapper.
pub fn isInteractiveShell(argv_opt: ?[]const []const u8) bool {
    const argv = argv_opt orelse return false;
    if (argv.len == 0 or argv[0].len == 0) return false;
    if (!isInteractiveShellName(argv[0])) return false;
    var i: usize = 1;
    while (i < argv.len) : (i += 1) {
        const arg = argv[i];
        if (std.mem.eql(u8, arg, "--")) return i == argv.len - 1;
        if (std.mem.eql(u8, arg, "-o") or
            std.mem.eql(u8, arg, "+o") or
            std.mem.eql(u8, arg, "--rcfile") or
            std.mem.eql(u8, arg, "--init-file") or
            std.mem.eql(u8, arg, "-C"))
        {
            i += 1;
            continue;
        }
        if (std.mem.eql(u8, arg, "--command") or std.mem.startsWith(u8, arg, "--command=")) return false;
        if (std.mem.startsWith(u8, arg, "--")) continue;
        if (arg.len > 1 and arg[0] == '-') {
            if (std.mem.indexOfScalar(u8, arg[1..], 'c') != null) return false;
            continue;
        }
        if (arg.len > 1 and arg[0] == '+') continue;
        return false;
    }
    return true;
}

pub fn isInteractiveShellOwned(argv_opt: ?[]const []u8) bool {
    const argv = argv_opt orelse return false;
    if (argv.len == 0 or argv[0].len == 0) return false;
    if (!isInteractiveShellName(argv[0])) return false;
    var i: usize = 1;
    while (i < argv.len) : (i += 1) {
        const arg = argv[i];
        if (std.mem.eql(u8, arg, "--")) return i == argv.len - 1;
        if (std.mem.eql(u8, arg, "-o") or
            std.mem.eql(u8, arg, "+o") or
            std.mem.eql(u8, arg, "--rcfile") or
            std.mem.eql(u8, arg, "--init-file") or
            std.mem.eql(u8, arg, "-C"))
        {
            i += 1;
            continue;
        }
        if (std.mem.eql(u8, arg, "--command") or std.mem.startsWith(u8, arg, "--command=")) return false;
        if (std.mem.startsWith(u8, arg, "--")) continue;
        if (arg.len > 1 and arg[0] == '-') {
            if (std.mem.indexOfScalar(u8, arg[1..], 'c') != null) return false;
            continue;
        }
        if (arg.len > 1 and arg[0] == '+') continue;
        return false;
    }
    return true;
}

const ParentInfo = struct {
    ppid: i32,
    name: []u8,
    tpgid: ?i32 = null,
};

// macOS struct kinfo_proc (64-bit) offsets matching `backend/machine/sys/proc.ts`.
const KINFO_SIZE = 648;
const KINFO_PID_OFF = 40;
const KINFO_COMM_OFF = 243;
const KINFO_COMM_LEN = 17;
const KINFO_PPID_OFF = 560;
const KINFO_TPGID_OFF = 576;

// macOS PROC_PIDVNODEPATHINFO (flavor 9) layout.
const DARWIN_CWD_FLAVOR: c_int = 9;
const DARWIN_CWD_SIZE: c_int = 2 * (152 + 1024);
const DARWIN_CWD_PATH_OFF: usize = 152;
const DARWIN_CWD_MAX_PATH: usize = 1024;

fn darwinKinfo(pid: i32) ?[KINFO_SIZE]u8 {
    if (comptime !sys.is_darwin) return null;
    var mib = [4]c_int{ 1, 14, 1, pid }; // CTL_KERN, KERN_PROC, KERN_PROC_PID, pid
    var out: [KINFO_SIZE]u8 = @splat(0);
    var size: usize = out.len;
    if (c.sysctl(&mib, 4, &out, &size, null, 0) != 0) return null;
    if (size < KINFO_SIZE) return null;
    if (std.mem.readInt(i32, out[KINFO_PID_OFF .. KINFO_PID_OFF + 4], .little) != pid) return null;
    return out;
}

fn darwinArgv(alloc: std.mem.Allocator, pid: i32) !?[][]u8 {
    if (comptime !sys.is_darwin) return null;
    var mib = [3]c_int{ 1, 49, pid }; // CTL_KERN, KERN_PROCARGS2, pid
    var size: usize = 0;
    if (c.sysctl(&mib, 3, null, &size, null, 0) != 0) return null;
    const cap: usize = @min(size, @as(usize, 64 << 10));
    if (cap < 4) return null;
    const buf = try alloc.alloc(u8, cap);
    defer alloc.free(buf);
    var actual = cap;
    if (c.sysctl(&mib, 3, buf.ptr, &actual, null, 0) != 0) return null;
    const b = buf[0..@min(actual, cap)];
    if (b.len < 4) return null;
    const argc = std.mem.readInt(i32, b[0..4], .little);
    if (argc <= 0 or argc > 4096) return null;

    var i: usize = 4;
    // Skip exec path
    const exec_end = std.mem.indexOfScalarPos(u8, b, i, 0) orelse return null;
    i = exec_end + 1;
    while (i < b.len and b[i] == 0) : (i += 1) {}

    var list: std.ArrayList([]u8) = .empty;
    errdefer {
        for (list.items) |s| alloc.free(s);
        list.deinit(alloc);
    }
    var a: i32 = 0;
    while (a < argc) : (a += 1) {
        const end = std.mem.indexOfScalarPos(u8, b, i, 0) orelse {
            for (list.items) |s| alloc.free(s);
            list.deinit(alloc);
            return null;
        };
        try list.append(alloc, try alloc.dupe(u8, b[i..end]));
        i = end + 1;
    }
    return try list.toOwnedSlice(alloc);
}

fn linuxStatInfo(alloc: std.mem.Allocator, pid: i32) !?ParentInfo {
    var path_buf: [64]u8 = undefined;
    const path = sys.bufPrintZ(&path_buf, "/proc/{d}/stat", .{pid}) catch return null;
    var buf: [2048]u8 = undefined;
    const s = sys.readFileSmall(path, &buf) orelse return null;
    const open_p = std.mem.indexOfScalar(u8, s, '(') orelse return null;
    const close_p = std.mem.lastIndexOfScalar(u8, s, ')') orelse return null;
    if (close_p <= open_p) return null;

    var it = std.mem.tokenizeAny(u8, s[close_p + 1 ..], " \t\r\n");
    var idx: usize = 0;
    var ppid: i32 = 0;
    var tpgid: ?i32 = null;
    while (it.next()) |tok| : (idx += 1) {
        if (idx == 1) ppid = std.fmt.parseInt(i32, tok, 10) catch 0;
        if (idx == 5) {
            if (std.fmt.parseInt(i32, tok, 10)) |v| {
                if (v > 0) tpgid = v;
            } else |_| {}
            break;
        }
    }
    return .{
        .ppid = ppid,
        .name = try alloc.dupe(u8, s[open_p + 1 .. close_p]),
        .tpgid = tpgid,
    };
}

fn linuxCmdline(alloc: std.mem.Allocator, pid: i32) !?[][]u8 {
    var path_buf: [64]u8 = undefined;
    const path = sys.bufPrintZ(&path_buf, "/proc/{d}/cmdline", .{pid}) catch return null;
    const fd = c.open(path.ptr, .{ .ACCMODE = .RDONLY, .CLOEXEC = true });
    if (fd < 0) return null;
    defer _ = c.close(fd);

    var raw: std.ArrayList(u8) = .empty;
    defer raw.deinit(alloc);
    var tmp: [4096]u8 = undefined;
    while (raw.items.len < 64 << 10) {
        const n = c.read(fd, &tmp, tmp.len);
        if (n < 0) {
            if (sys.getErrno() == sys.errInt(.INTR)) continue;
            return null;
        }
        if (n == 0) break;
        try raw.appendSlice(alloc, tmp[0..@intCast(n)]);
    }
    if (raw.items.len == 0) return null;

    var list: std.ArrayList([]u8) = .empty;
    errdefer {
        for (list.items) |s| alloc.free(s);
        list.deinit(alloc);
    }
    var it = std.mem.splitScalar(u8, raw.items, 0);
    while (it.next()) |part| {
        try list.append(alloc, try alloc.dupe(u8, part));
    }
    while (list.items.len > 0 and list.items[list.items.len - 1].len == 0) {
        alloc.free(list.pop().?);
    }
    if (list.items.len == 0) {
        list.deinit(alloc);
        return null;
    }
    return try list.toOwnedSlice(alloc);
}

pub fn processCwd(alloc: std.mem.Allocator, pid: i32) !?[]u8 {
    if (pid <= 0) return null;
    if (comptime sys.is_linux) {
        var path_buf: [64]u8 = undefined;
        const link_path = sys.bufPrintZ(&path_buf, "/proc/{d}/cwd", .{pid}) catch return null;
        var out_buf: [sys.PATH_MAX]u8 = undefined;
        const n = c.readlink(link_path.ptr, &out_buf, out_buf.len);
        if (n <= 0) return null;
        return try alloc.dupe(u8, out_buf[0..@intCast(n)]);
    } else if (comptime sys.is_darwin) {
        var info: [DARWIN_CWD_SIZE]u8 = @splat(0);
        if (sys.darwinProcPidInfo(pid, DARWIN_CWD_FLAVOR, 0, &info, DARWIN_CWD_SIZE) != DARWIN_CWD_SIZE) {
            return null;
        }
        const slice = info[DARWIN_CWD_PATH_OFF .. DARWIN_CWD_PATH_OFF + DARWIN_CWD_MAX_PATH];
        const end = std.mem.indexOfScalar(u8, slice, 0) orelse slice.len;
        if (end == 0 or slice[0] != '/') return null;
        return try alloc.dupe(u8, slice[0..end]);
    } else {
        return null;
    }
}

pub fn resolveForeground(
    alloc: std.mem.Allocator,
    root_pid: ?i32,
    fallback_cwd: []const u8,
    fallback_argv: ?[]const []u8,
) !?Foreground {
    const rpid = root_pid orelse return null;
    if (rpid <= 0) return null;

    if (comptime sys.is_linux) {
        const root = (try linuxStatInfo(alloc, rpid)) orelse return null;
        defer alloc.free(root.name);

        var fg_pid = rpid;
        var fg_name: []u8 = undefined;
        if (root.tpgid) |tp| {
            if (tp != rpid) {
                if (try linuxStatInfo(alloc, tp)) |leader| {
                    fg_pid = tp;
                    fg_name = leader.name;
                } else {
                    fg_name = try alloc.dupe(u8, root.name);
                }
            } else {
                fg_name = try alloc.dupe(u8, root.name);
            }
        } else {
            fg_name = try alloc.dupe(u8, root.name);
        }
        errdefer alloc.free(fg_name);

        var argv = try linuxCmdline(alloc, fg_pid);
        if (argv == null) {
            if (fg_pid == rpid) {
                if (fallback_argv) |fb| {
                    argv = try dupeStringSlice(alloc, fb);
                }
            } else {
                const one = try alloc.alloc([]u8, 1);
                errdefer alloc.free(one);
                one[0] = try alloc.dupe(u8, fg_name);
                argv = one;
            }
        }
        errdefer if (argv) |arr| {
            for (arr) |s| alloc.free(s);
            alloc.free(arr);
        };

        const cwd = (try processCwd(alloc, fg_pid)) orelse try alloc.dupe(u8, fallback_cwd);
        return .{ .pid = fg_pid, .name = fg_name, .argv = argv, .cwd = cwd };
    } else if (comptime sys.is_darwin) {
        const root_k = darwinKinfo(rpid) orelse return null;
        const tpgid_raw = std.mem.readInt(i32, root_k[KINFO_TPGID_OFF .. KINFO_TPGID_OFF + 4], .little);
        const leader_k = if (tpgid_raw > 0) darwinKinfo(tpgid_raw) else null;

        const fg_pid: i32 = if (leader_k != null) tpgid_raw else rpid;
        const chosen_k = leader_k orelse root_k;
        const comm_raw = chosen_k[KINFO_COMM_OFF .. KINFO_COMM_OFF + KINFO_COMM_LEN];
        const comm_end = std.mem.indexOfScalar(u8, comm_raw, 0) orelse comm_raw.len;
        const fg_name = try alloc.dupe(u8, comm_raw[0..comm_end]);
        errdefer alloc.free(fg_name);

        var argv = try darwinArgv(alloc, fg_pid);
        if (argv == null) {
            if (fg_pid == rpid and fallback_argv != null and fallback_argv.?.len > 0) {
                argv = try dupeStringSlice(alloc, fallback_argv.?);
            } else {
                const one = try alloc.alloc([]u8, 1);
                errdefer alloc.free(one);
                const label = if (fg_name.len > 0) fg_name else blk: {
                    if (fallback_argv != null and fallback_argv.?.len > 0) {
                        const first = fallback_argv.?[0];
                        if (std.mem.lastIndexOfScalar(u8, first, '/')) |idx| break :blk first[idx + 1 ..];
                        break :blk first;
                    }
                    break :blk "";
                };
                one[0] = try alloc.dupe(u8, label);
                argv = one;
            }
        }
        errdefer if (argv) |arr| {
            for (arr) |s| alloc.free(s);
            alloc.free(arr);
        };

        const cwd = (try processCwd(alloc, fg_pid)) orelse try alloc.dupe(u8, fallback_cwd);
        return .{ .pid = fg_pid, .name = fg_name, .argv = argv, .cwd = cwd };
    } else {
        return null;
    }
}

fn dupeStringSlice(alloc: std.mem.Allocator, src: []const []u8) ![][]u8 {
    const out = try alloc.alloc([]u8, src.len);
    var filled: usize = 0;
    errdefer {
        for (out[0..filled]) |s| alloc.free(s);
        alloc.free(out);
    }
    for (src, 0..) |s, i| {
        out[i] = try alloc.dupe(u8, s);
        filled = i + 1;
    }
    return out;
}

/// Parses `shell = ["...", ...]` from `<XDG_CONFIG_HOME|HOME/.config>/herdr-core/config.toml`
/// if present, otherwise returns `[$SHELL, "-l"]` on macOS or `[$SHELL]` on Linux.
pub fn defaultShell(alloc: std.mem.Allocator, home: []const u8) ![][]u8 {
    var cfg_buf: [sys.PATH_MAX]u8 = undefined;
    const xdg = getEnvSlice("XDG_CONFIG_HOME");
    const cfg_path = if (xdg != null and xdg.?.len > 0)
        sys.bufPrintZ(&cfg_buf, "{s}/herdr-core/config.toml", .{xdg.?}) catch null
    else
        sys.bufPrintZ(&cfg_buf, "{s}/.config/herdr-core/config.toml", .{home}) catch null;

    if (cfg_path) |p| {
        var file_buf: [16384]u8 = undefined;
        if (sys.readFileSmall(p, &file_buf)) |content| {
            if (try parseTomlShellArray(alloc, content)) |arr| return arr;
        }
    }

    const sh = blk: {
        if (getEnvSlice("SHELL")) |v| {
            if (v.len > 0) break :blk v;
        }
        break :blk "/bin/sh";
    };
    if (comptime sys.is_darwin) {
        const out = try alloc.alloc([]u8, 2);
        errdefer alloc.free(out);
        out[0] = try alloc.dupe(u8, sh);
        errdefer alloc.free(out[0]);
        out[1] = try alloc.dupe(u8, "-l");
        return out;
    } else {
        const out = try alloc.alloc([]u8, 1);
        errdefer alloc.free(out);
        out[0] = try alloc.dupe(u8, sh);
        return out;
    }
}

/// Minimal top-level TOML extractor for `shell = ["...", "..."]` (supports `#` comments,
/// basic `"..."` and literal `'...'` strings, and ignores keys inside `[section]` tables).
fn parseTomlShellArray(alloc: std.mem.Allocator, content: []const u8) !?[][]u8 {
    var in_section = false;
    var lines = std.mem.splitScalar(u8, content, '\n');
    while (lines.next()) |raw_line| {
        const trimmed = std.mem.trim(u8, raw_line, " \t\r");
        if (trimmed.len == 0 or trimmed[0] == '#') continue;
        if (trimmed[0] == '[') {
            in_section = true;
            continue;
        }
        if (in_section) continue;
        const eq = std.mem.indexOfScalar(u8, trimmed, '=') orelse continue;
        const key = std.mem.trim(u8, trimmed[0..eq], " \t");
        if (!std.mem.eql(u8, key, "shell")) continue;
        const rhs = std.mem.trim(u8, trimmed[eq + 1 ..], " \t");
        if (rhs.len < 2 or rhs[0] != '[') return null;

        var items: std.ArrayList([]u8) = .empty;
        errdefer {
            for (items.items) |s| alloc.free(s);
            items.deinit(alloc);
        }
        var p: usize = 1;
        while (p < rhs.len) {
            while (p < rhs.len and (rhs[p] == ' ' or rhs[p] == '\t' or rhs[p] == ',')) : (p += 1) {}
            if (p >= rhs.len or rhs[p] == ']') break;
            if (rhs[p] == '"') {
                p += 1;
                var s: std.ArrayList(u8) = .empty;
                errdefer s.deinit(alloc);
                while (p < rhs.len and rhs[p] != '"') {
                    if (rhs[p] == '\\' and p + 1 < rhs.len) {
                        p += 1;
                        try s.append(alloc, rhs[p]);
                    } else {
                        try s.append(alloc, rhs[p]);
                    }
                    p += 1;
                }
                if (p >= rhs.len or rhs[p] != '"') return null;
                p += 1;
                try items.append(alloc, try s.toOwnedSlice(alloc));
            } else if (rhs[p] == '\'') {
                p += 1;
                const start = p;
                while (p < rhs.len and rhs[p] != '\'') : (p += 1) {}
                if (p >= rhs.len or rhs[p] != '\'') return null;
                try items.append(alloc, try alloc.dupe(u8, rhs[start..p]));
                p += 1;
            } else {
                return null;
            }
        }
        if (items.items.len == 0 or items.items[0].len == 0) {
            for (items.items) |s| alloc.free(s);
            items.deinit(alloc);
            return null;
        }
        return try items.toOwnedSlice(alloc);
    }
    return null;
}

const AGENT_SESSION_VARS = [_][]const u8{
    "CLAUDECODE",
    "CLAUDE_CODE_CHILD_SESSION",
    "CLAUDE_CODE_CHILD_NOTES_DIR",
    "CLAUDE_CODE_ENTRYPOINT",
    "CLAUDE_CODE_EXECPATH",
    "CLAUDE_CODE_SESSION_ID",
    "CLAUDE_CODE_SESSION_ATTENDED",
    "CLAUDE_CODE_MESSAGING_SOCKET",
    "CLAUDE_CODE_MESSAGING_TOKEN",
    "CLAUDE_CODE_BRIDGE_SESSION_ID",
    "CLAUDE_PID",
    "CLAUDE_EFFORT",
    "CLAUDE_PLUGIN_DATA",
    "CODEX_THREAD_ID",
    "CODEX_SESSION_ID",
    "CODEX_TOOL_CALL_ID",
    "CODEX_COMPANION_SESSION_ID",
    "CODEX_COMPANION_TRANSCRIPT_PATH",
};

/// Matches `backend/machine/env.ts` `inheritedVar` with a caller-supplied keep prefix
/// (zero hardcoded product name in `native/`).
pub fn inheritedVar(key: []const u8, keep_env_prefix: []const u8) bool {
    if (std.mem.eql(u8, key, "TMUX") or
        std.mem.eql(u8, key, "TMUX_PANE") or
        std.mem.eql(u8, key, "STY") or
        std.mem.eql(u8, key, "ZELLIJ")) return false;
    for (AGENT_SESSION_VARS) |v| {
        if (std.mem.eql(u8, key, v)) return false;
    }
    if (std.mem.startsWith(u8, key, "HC_") or std.mem.startsWith(u8, key, "ZELLIJ_")) return false;
    if (std.mem.startsWith(u8, key, "HERDR_")) {
        return keep_env_prefix.len > 0 and std.mem.startsWith(u8, key, keep_env_prefix);
    }
    return true;
}

/// Builds a sanitized NULL-terminated `envp` merging `cleanEnv(environ)` + `overrides`.
pub fn buildChildEnv(
    alloc: std.mem.Allocator,
    keep_env_prefix: []const u8,
    overrides: *const std.StringArrayHashMapUnmanaged([]const u8),
) ![:null]?[*:0]u8 {
    var map: std.StringArrayHashMapUnmanaged([]const u8) = .empty;
    defer map.deinit(alloc);

    var i: usize = 0;
    while (c.environ[i]) |entry_ptr| : (i += 1) {
        const entry = std.mem.span(entry_ptr);
        const eq = std.mem.indexOfScalar(u8, entry, '=') orelse continue;
        const k = entry[0..eq];
        const v = entry[eq + 1 ..];
        if (!inheritedVar(k, keep_env_prefix)) continue;
        try map.put(alloc, k, v);
    }
    for (overrides.keys(), overrides.values()) |k, v| {
        try map.put(alloc, k, v);
    }

    const out = try alloc.allocSentinel(?[*:0]u8, map.count(), null);
    var filled: usize = 0;
    errdefer {
        for (out[0..filled]) |p| {
            if (p) |z| alloc.free(std.mem.span(z));
        }
        alloc.free(out);
    }
    for (map.keys(), map.values(), 0..) |k, v, idx| {
        const kv = try std.fmt.allocPrintSentinel(alloc, "{s}={s}", .{ k, v }, 0);
        out[idx] = kv.ptr;
        filled = idx + 1;
    }
    return out;
}

pub fn freeChildEnv(alloc: std.mem.Allocator, envp: [:null]?[*:0]u8) void {
    for (envp) |p| {
        if (p) |z| alloc.free(std.mem.span(z));
    }
    alloc.free(envp);
}

pub fn getEnvSlice(name: []const u8) ?[]const u8 {
    var i: usize = 0;
    while (c.environ[i]) |entry_ptr| : (i += 1) {
        const entry = std.mem.span(entry_ptr);
        if (entry.len > name.len and entry[name.len] == '=' and std.mem.eql(u8, entry[0..name.len], name)) {
            return entry[name.len + 1 ..];
        }
    }
    return null;
}

test "isInteractiveShell matches TS behavior" {
    try std.testing.expect(isInteractiveShell(&.{"/bin/sh"}));
    try std.testing.expect(isInteractiveShell(&.{ "/bin/zsh", "-l" }));
    try std.testing.expect(isInteractiveShell(&.{"-zsh"}));
    try std.testing.expect(isInteractiveShell(&.{"-bash"}));
    try std.testing.expect(isInteractiveShell(&.{ "/bin/bash", "--login", "-i" }));
    try std.testing.expect(isInteractiveShell(&.{ "/bin/bash", "--rcfile", "/tmp/rc" }));
    try std.testing.expect(!isInteractiveShell(&.{ "/bin/sh", "-c", "echo hi" }));
    try std.testing.expect(!isInteractiveShell(&.{ "/bin/bash", "-lc", "echo hi" }));
    try std.testing.expect(!isInteractiveShell(&.{ "/bin/bash", "script.sh" }));
    try std.testing.expect(!isInteractiveShell(&.{ "codex", "--remote", "ws://127.0.0.1:9000" }));
    try std.testing.expect(!isInteractiveShell(&.{"/usr/bin/python3"}));
}

test "inheritedVar strips multiplexers, HC_*, agent vars, and foreign HERDR_*" {
    try std.testing.expect(!inheritedVar("TMUX", "APP_"));
    try std.testing.expect(!inheritedVar("HC_SESSION", "APP_"));
    try std.testing.expect(!inheritedVar("CLAUDECODE", "APP_"));
    try std.testing.expect(!inheritedVar("HERDR_PANE_ID", "APP_"));
    try std.testing.expect(inheritedVar("HERDR_FOO", "HERDR_"));
    try std.testing.expect(inheritedVar("PATH", "APP_"));
}

test "parseTomlShellArray extracts shell override" {
    const a = std.testing.allocator;
    const toml =
        \\# comment
        \\shell = ["/bin/zsh", "-l"]
        \\[other]
        \\shell = ["/bin/false"]
    ;
    const arr = (try parseTomlShellArray(a, toml)).?;
    defer {
        for (arr) |s| a.free(s);
        a.free(arr);
    }
    try std.testing.expectEqual(@as(usize, 2), arr.len);
    try std.testing.expectEqualStrings("/bin/zsh", arr[0]);
    try std.testing.expectEqualStrings("-l", arr[1]);
}

test "resolveForeground works for self" {
    const a = std.testing.allocator;
    var fg = (try resolveForeground(a, c.getpid(), "/tmp", null)).?;
    defer fg.deinit(a);
    try std.testing.expect(fg.pid > 0);
    try std.testing.expect(fg.cwd.len > 0);
}
