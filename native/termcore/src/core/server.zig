// @state terminal-adoption | Host, address and holder connection | holder loss, core restart or exit | reconcile the recorded program before replay | detach on shutdown and reap confirmed exits | Connected holder, replay cursor and exit evidence
// @state-input terminal-records | An adopted process keeps its original address and recorded stop intent
//! Standalone hc daemon with a single-threaded POSIX poll loop.
const std = @import("std");
const c = std.c;
const proto = @import("../common/proto.zig");
const json = @import("../common/json.zig");
const sys = @import("../common/sys.zig");
const store_mod = @import("store.zig");
const vt_mod = @import("vt.zig");
const proc = @import("proc.zig");
const output_mod = @import("output.zig");
const events_mod = @import("events.zig");
const wire = @import("hc_wire.zig");
const hc = @import("holder_client.zig");
const diag_mod = @import("diag.zig");

pub const FINISHED_RETENTION_MS: i64 = 24 * 60 * 60_000;
const PRUNE_FINISHED_MS: i64 = 60 * 60_000;
const STALE_EXEC_MS: i64 = 10 * 60_000;
const DEFAULT_FG_POLL_MS: i64 = 1000;
const REATTACH_WAITS_MS = [_]i64{ 0, 500, 2000 };
const REATTACH_LIVE_WAIT_MS: i64 = 10_000;
const REATTACH_TIMEOUT_MS: i64 = 3000;
const SOCKET_CHECK_MS: i64 = 5000;
const EXEC_REPLAY_TIMEOUT_MS: i64 = 1000;
const EXEC_MAX_STDOUT_BYTES: usize = proto.DEFAULT_RING_BYTES;
const META_FLUSH_MS: i64 = 250;

pub const Config = struct {
    sock_path: []const u8,
    pty_dir: []const u8,
    exec_dir: []const u8,
    db_path: []const u8,
    holder_bin: []const u8,
    session: []const u8,
    home: []const u8,
    version: []const u8,
    digest: []const u8 = "",
    holder_digest: []const u8 = "",
    meta_path: ?[]const u8 = null,
    keep_env_prefix: []const u8 = "",
    heartbeat_ms: i64 = events_mod.DEFAULT_HEARTBEAT_MS,
    fg_poll_ms: i64 = DEFAULT_FG_POLL_MS,
    exit_grace_ms: ?u32 = null,
    ring_bytes: ?usize = null,
    reattach_timeout_ms: i64 = REATTACH_TIMEOUT_MS,
    reattach_waits_ms: [3]i64 = REATTACH_WAITS_MS,
    reattach_live_wait_ms: i64 = REATTACH_LIVE_WAIT_MS,
    finished_retention_ms: i64 = FINISHED_RETENTION_MS,
    max_db_pages: ?u64 = null,
    log_path: ?[]const u8 = null,
    owner_grace_ms: ?i64 = null,
};

/// Whether some node still answers for this daemon. A node of an earlier release
/// neither adopts a standalone daemon nor stops one, so a daemon that nobody
/// owns lets go by itself; its terminals wait for the next core.
const Ownership = union(enum) {
    /// Lives until it is told to go.
    unmanaged,
    owned,
    /// Detaches at this time unless an owner comes.
    orphaned_until_ms: i64,
};

const HistoryState = enum { current, pending, gap };

const ManagedTerminal = struct {
    alloc: std.mem.Allocator,
    meta: store_mod.PersistedTerminal,
    auto_rm: bool = false,
    meta_dirty: bool = false,
    foreground: ?proc.Foreground = null,
    stop_requested: bool = false,
    holder: ?*hc.HolderConn = null,
    last_seq: u64 = 0,
    history: HistoryState = .current,
    replay_pending: bool = false,
    replay_target: u64 = 0,
    pending_exit_after_replay: ?hc.PtyExit = null,

    // Non-blocking reattach state machine
    reattach_active: bool = false,
    reattach_attempt: usize = 0,
    reattach_next_at_ms: i64 = 0,
    reattach_conn: ?*hc.HolderConn = null,

    vt: vt_mod.VtTracker,
    output: output_mod.OutputWindow,
    streams: std.ArrayList(*output_mod.CreditStream) = .empty,

    fn create(alloc: std.mem.Allocator, meta: store_mod.PersistedTerminal, auto_rm: bool) !*ManagedTerminal {
        const self = try alloc.create(ManagedTerminal);
        errdefer alloc.destroy(self);
        const tracker = try vt_mod.VtTracker.init(alloc, meta.cols, meta.rows, meta.title, meta.cwd);
        const is_live = std.mem.eql(u8, meta.state, "live");
        self.* = .{
            .alloc = alloc,
            .meta = meta,
            .auto_rm = auto_rm,
            .history = if (is_live) .current else .gap,
            .vt = tracker,
            .output = output_mod.OutputWindow.init(alloc),
        };
        return self;
    }

    fn destroy(self: *ManagedTerminal) void {
        const alloc = self.alloc;
        if (self.holder) |h| {
            h.destroy();
            self.holder = null;
        }
        if (self.reattach_conn) |rc| {
            rc.destroy();
            self.reattach_conn = null;
        }
        if (self.foreground) |*fg| {
            fg.deinit(alloc);
            self.foreground = null;
        }
        self.streams.deinit(alloc);
        self.vt.deinit();
        self.output.deinit();
        self.meta.deinit(alloc);
        alloc.destroy(self);
    }

    fn writableHolder(self: *const ManagedTerminal) ?*hc.HolderConn {
        const h = self.holder orelse return null;
        if (!std.mem.eql(u8, self.meta.state, "live")) return null;
        if (h.phase != .ready or h.exit_info != null or self.stop_requested) return null;
        return h;
    }

    fn matchInfo(self: *const ManagedTerminal) events_mod.TerminalMatchInfo {
        return .{
            .address = self.meta.address,
            .name = self.meta.name,
            .parent = self.meta.parent,
            .labels = &self.meta.labels,
        };
    }

    fn setState(self: *ManagedTerminal, s: []const u8) !void {
        const dup = try self.alloc.dupe(u8, s);
        self.alloc.free(self.meta.state);
        self.meta.state = dup;
    }

    fn setReason(self: *ManagedTerminal, s: ?[]const u8) !void {
        const dup = if (s) |v| try self.alloc.dupe(u8, v) else null;
        if (self.meta.reason) |old| self.alloc.free(old);
        self.meta.reason = dup;
    }

    fn setTitle(self: *ManagedTerminal, s: []const u8) !void {
        const dup = try self.alloc.dupe(u8, s);
        self.alloc.free(self.meta.title);
        self.meta.title = dup;
    }

    fn setCwd(self: *ManagedTerminal, s: []const u8) !void {
        const dup = try self.alloc.dupe(u8, s);
        self.alloc.free(self.meta.cwd);
        self.meta.cwd = dup;
    }

    fn writeRecordJson(self: *const ManagedTerminal, w: *json.Writer) !void {
        const is_finished = std.mem.eql(u8, self.meta.state, "finished");
        const is_live = std.mem.eql(u8, self.meta.state, "live");
        const is_lost = std.mem.eql(u8, self.meta.state, "lost");
        const cwd = if (self.vt.cwd.len > 0) self.vt.cwd else self.meta.cwd;
        const title = if (self.vt.title.len > 0) self.vt.title else self.meta.title;
        const screen = self.vt.readText(self.alloc, 0) catch try self.alloc.dupe(u8, "");
        defer self.alloc.free(screen);

        try w.beginObject();
        try w.field("address");
        try w.string(self.meta.address);
        if (self.meta.restored_shell and is_live) {
            try w.field("restored_shell");
            try w.boolean(true);
        }
        try w.field("name");
        try w.optString(self.meta.name);
        try w.field("state");
        try w.string(self.meta.state);
        try w.field("argv");
        if (self.meta.argv) |arr| {
            try w.beginArray();
            for (arr) |s| try w.string(s);
            try w.endArray();
        } else {
            try w.nullVal();
        }
        try w.field("cwd");
        try w.string(cwd);
        try w.field("cols");
        try w.uint(self.meta.cols);
        try w.field("rows");
        try w.uint(self.meta.rows);
        try w.field("created_ms");
        try w.int(self.meta.created_ms);
        try w.field("finished_ms");
        try w.optInt(if (is_finished) self.meta.finished_ms else null);
        try w.field("pid");
        try w.optInt(if (is_lost) null else if (self.meta.pid) |p| @as(i64, p) else null);
        try w.field("parent");
        try w.optString(self.meta.parent);
        try w.field("labels");
        try w.beginObject();
        for (self.meta.labels.keys(), self.meta.labels.values()) |k, v| {
            try w.field(k);
            try w.string(v);
        }
        try w.endObject();
        try w.field("title");
        try w.string(title);
        try w.field("keep");
        try w.boolean(self.meta.keep);
        try w.field("reason");
        try w.optString(if (is_finished) self.meta.reason else null);
        try w.field("exit_code");
        try w.optInt(if (is_finished) (if (self.meta.exit_code) |ec| @as(i64, ec) else null) else null);
        try w.field("signal");
        try w.optInt(if (is_finished) (if (self.meta.signal) |sg| @as(i64, sg) else null) else null);
        try self.vt.status.writeSnapshotFields(w);
        try w.field("foreground");
        if (self.foreground) |*fg| try fg.writeJson(w) else try w.nullVal();
        try w.field("screen");
        try w.string(screen);
        try w.endObject();
    }
};

const PendingRun = struct {
    id: u64,
    client_id: u64,
    req_id_json: []u8,
    address: []u8,
    sock_path: []u8,
    provisional: store_mod.PersistedTerminal,
    auto_rm: bool,
    phase: enum { spawning, connecting } = .spawning,
    spawner: ?*hc.HolderSpawner = null,
    conn: ?*hc.HolderConn = null,
    holder_pid: i32 = 0,
    start_token: ?[]u8 = null,
    deadline_ms: i64 = 0,

    fn deinit(self: *PendingRun, alloc: std.mem.Allocator) void {
        alloc.free(self.req_id_json);
        alloc.free(self.address);
        alloc.free(self.sock_path);
        self.provisional.deinit(alloc);
        if (self.spawner) |sp| sp.destroy();
        if (self.conn) |cn| cn.destroy();
        if (self.start_token) |t| alloc.free(t);
    }
};

const PendingAttach = struct {
    client_id: u64,
    req_id_json: []u8,
    term_addr: []u8,
    holder_ptr: *hc.HolderConn,
    observe: bool,
    resize_notifications: bool,
    history: usize,
    sync_mode: output_mod.SyncMode,
    resumed: bool,
    stage: enum { wait_status, wait_seq } = .wait_status,
    target_seq: u64 = 0,
    cancelled: bool = false,
    deadline_ms: i64,

    fn deinit(self: *PendingAttach, alloc: std.mem.Allocator) void {
        alloc.free(self.req_id_json);
        alloc.free(self.term_addr);
        self.sync_mode.deinit(alloc);
    }
};

const PendingStop = struct {
    client_id: u64,
    req_id_json: []u8,
    term_addr: []u8,
    term_ptr: *ManagedTerminal,
    holder_ptr: *hc.HolderConn,
    remove_after: bool,
    deadline_ms: i64,

    fn deinit(self: *PendingStop, alloc: std.mem.Allocator) void {
        alloc.free(self.req_id_json);
        alloc.free(self.term_addr);
    }
};

const PendingExec = struct {
    id: u64,
    client_id: u64,
    req_id_json: []u8,
    sock_path: []u8,
    phase: enum { spawning, connecting, running, replaying, stopping } = .spawning,
    spawner: ?*hc.HolderSpawner = null,
    conn: ?*hc.HolderConn = null,
    holder_pid: i32 = 0,
    start_token: ?[]u8 = null,
    deadline_ms: i64 = 0,
    replay_deadline_ms: i64 = 0,
    stop_deadline_ms: i64 = 0,

    live_out: std.ArrayList(u8) = .empty,
    prefix_out: std.ArrayList(u8) = .empty,
    live_first_start: ?u64 = null,
    live_last_seq: u64 = 0,
    prefix_last_seq: u64 = 0,
    exit_info: ?hc.PtyExit = null,
    timed_out: bool = false,

    fn deinit(self: *PendingExec, alloc: std.mem.Allocator) void {
        alloc.free(self.req_id_json);
        alloc.free(self.sock_path);
        if (self.spawner) |sp| sp.destroy();
        if (self.conn) |cn| cn.destroy();
        if (self.start_token) |t| alloc.free(t);
        self.live_out.deinit(alloc);
        self.prefix_out.deinit(alloc);
    }
};

/// A holder whose terminal or command is no more, on its way out.
const RetiringHolder = struct {
    stop: hc.Stopping,
    sock_path: []u8,
    /// A `machine.exec` leaves no files behind.
    remove_files: bool,
    deadline_ms: i64,

    fn deinit(self: *RetiringHolder, alloc: std.mem.Allocator) void {
        self.stop.conn.destroy();
        alloc.free(self.sock_path);
    }
};

fn holderExit(meta: *const store_mod.PersistedTerminal, exit: ?hc.PtyExit) output_mod.ExitInfo {
    const is_stop = if (meta.reason) |r| std.mem.eql(u8, r, "stop_requested") else false;
    const is_sig_req = if (meta.reason) |r|
        std.mem.eql(u8, r, "signal_requested") and exit != null and exit.?.signal > 0 and meta.signal == exit.?.signal
    else
        false;
    const requested = is_stop or is_sig_req;
    const reason: []const u8 = if (requested)
        "killed"
    else if (exit == null or (meta.keep and exit.?.signal > 0))
        "holder_lost"
    else
        "exited";
    if (exit) |ex| {
        return .{
            .reason = reason,
            .exit_code = if (ex.signal > 0) null else if (ex.exit_code >= 0) ex.exit_code else null,
            .signal = if (ex.signal > 0) ex.signal else null,
        };
    }
    return .{ .reason = reason, .exit_code = null, .signal = null };
}

pub const Server = struct {
    alloc: std.mem.Allocator,
    cfg: Config,
    store: ?store_mod.Store = null,
    core_id: []u8 = &.{},
    listen_fd: c_int = -1,
    sock_dev: sys.Dev = 0,
    sock_ino: sys.Ino = 0,
    sock_bound: bool = false,
    meta_written: bool = false,

    terminals: std.StringArrayHashMapUnmanaged(*ManagedTerminal) = .empty,
    draining: std.ArrayList(*ManagedTerminal) = .empty,
    clients: std.ArrayList(*wire.HcClient) = .empty,
    next_client_id: u64 = 1,
    bus: events_mod.EventBus = undefined,

    pending_runs: std.ArrayList(*PendingRun) = .empty,
    next_run_id: u64 = 1,
    pending_attaches: std.ArrayList(*PendingAttach) = .empty,
    pending_stops: std.ArrayList(*PendingStop) = .empty,
    pending_execs: std.ArrayList(*PendingExec) = .empty,
    exec_counter: u64 = 1,
    retiring: std.ArrayList(*RetiringHolder) = .empty,
    ownership: Ownership = .unmanaged,
    diag: diag_mod.Diag,

    next_socket_check_ms: i64 = 0,
    next_fg_poll_ms: i64 = 0,
    next_prune_ms: i64 = 0,
    meta_flush_at_ms: ?i64 = null,
    yield_rr_idx: usize = 0,
    done: bool = false,
    stop_kill_terminals: bool = false,

    pub fn init(alloc: std.mem.Allocator, cfg: Config) Server {
        var srv: Server = .{ .alloc = alloc, .cfg = cfg, .diag = .{ .path = cfg.log_path } };
        srv.bus = events_mod.EventBus.init(alloc, .{
            .ctx = undefined,
            .writeFilteredTerminalsFn = &writeFilteredTerminalsCb,
        }, cfg.heartbeat_ms);
        return srv;
    }

    /// After a failure too, `shutdown` releases what was started.
    pub fn start(self: *Server) !void {
        self.bus.snapshot.ctx = self;
        if (!sys.mkdirP0700(self.cfg.pty_dir)) return error.MkdirFailed;
        if (std.mem.lastIndexOfScalar(u8, self.cfg.sock_path, '/')) |slash| {
            if (slash > 0 and !sys.mkdirP0700(self.cfg.sock_path[0..slash])) return error.MkdirFailed;
        }

        self.store = try store_mod.Store.open(self.alloc, self.cfg.db_path);
        const st = &self.store.?;
        self.core_id = try st.getCoreId();
        if (self.cfg.max_db_pages) |mp| {
            try st.setMaxPages(mp);
        }

        hc.pruneExecDir(self.alloc, self.cfg.exec_dir, STALE_EXEC_MS);
        try self.adoptHolders();
        try self.listenExclusive();

        _ = self.pruneFinished();
        const now = sys.nowMs();
        self.next_prune_ms = now + PRUNE_FINISHED_MS;
        self.next_socket_check_ms = now + SOCKET_CHECK_MS;
        if (self.cfg.owner_grace_ms) |ms| self.ownership = .{ .orphaned_until_ms = now + ms };
        self.next_fg_poll_ms = now + self.cfg.fg_poll_ms;
    }

    pub fn shutdown(self: *Server) void {
        const kill_terms = self.stop_kill_terminals;
        // The holders to end, stopped together at last.
        var live_conns: std.ArrayList(*hc.HolderConn) = .empty;
        defer live_conns.deinit(self.alloc);

        // Close listener immediately.
        if (self.listen_fd >= 0) {
            _ = c.close(self.listen_fd);
            self.listen_fd = -1;
        }

        // End clients (flushing any remaining output such as core.stop reply).
        const stop_exit: output_mod.ExitInfo = .{ .reason = "server_stop", .exit_code = null, .signal = null };
        for (self.clients.items) |cli| {
            cli.flushWrite();
            for (cli.streams.values()) |st| {
                if (kill_terms) {
                    st.disconnect(stop_exit);
                } else {
                    st.markClosed();
                }
                st.destroy();
            }
            for (cli.subs.values()) |sub| {
                self.bus.remove(sub);
                sub.close();
                sub.destroy();
            }
            cli.flushWrite();
            cli.destroy();
        }
        self.clients.deinit(self.alloc);
        self.clients = .empty;

        for (self.pending_runs.items) |pr| {
            if (kill_terms) {
                if (pr.conn) |cn| {
                    if (live_conns.append(self.alloc, cn)) |_| pr.conn = null else |_| {}
                }
            }
            pr.deinit(self.alloc);
            self.alloc.destroy(pr);
        }
        const had_pending_spawns = self.pending_runs.items.len > 0 or self.pending_execs.items.len > 0;
        self.pending_runs.deinit(self.alloc);
        for (self.pending_attaches.items) |pa| {
            pa.deinit(self.alloc);
            self.alloc.destroy(pa);
        }
        self.pending_attaches.deinit(self.alloc);
        for (self.pending_stops.items) |ps| {
            ps.deinit(self.alloc);
            self.alloc.destroy(ps);
        }
        self.pending_stops.deinit(self.alloc);
        for (self.pending_execs.items) |pe| {
            if (kill_terms) {
                if (pe.conn) |cn| {
                    if (live_conns.append(self.alloc, cn)) |_| pe.conn = null else |_| {}
                }
            }
            pe.deinit(self.alloc);
            self.alloc.destroy(pe);
        }
        self.pending_execs.deinit(self.alloc);
        // These have been told to stop; one still there is found by its socket.
        for (self.retiring.items) |rh| {
            rh.deinit(self.alloc);
            self.alloc.destroy(rh);
        }
        self.retiring.deinit(self.alloc);

        // Remove our hc.sock (only if inode matches) and termcore.meta.
        self.unlinkOwnedSocket();
        self.removeMetaFile();

        if (kill_terms) {
            const now_wall = sys.wallMs();
            for (self.terminals.values()) |term| {
                if (!std.mem.eql(u8, term.meta.state, "live")) continue;
                if (term.meta.keep) self.followCwd(term);
                if (term.holder) |h| {
                    // Left with the terminal, it is found by its socket.
                    if (live_conns.append(self.alloc, h)) |_| term.holder = null else |_| {}
                }
                const was_stop_req = if (term.meta.reason) |r| std.mem.eql(u8, r, "stop_requested") else false;
                term.setState("finished") catch {};
                term.meta.finished_ms = now_wall;
                term.setReason(if (was_stop_req) "killed" else "server_stop") catch {};
                term.meta.signal = null;
                if (term.foreground) |*fg| {
                    fg.deinit(self.alloc);
                    term.foreground = null;
                }
                if (self.store) |*st| {
                    if (term.meta.keep and !term.auto_rm) {
                        _ = self.persistTerm(st, term);
                    } else {
                        self.deleteRow(term.meta.address) catch {};
                    }
                }
            }
            const dirs = [_][]const u8{ self.cfg.pty_dir, self.cfg.exec_dir };
            var survivors = hc.stopHoldersAndOrphans(self.alloc, live_conns.items, &dirs);
            for (live_conns.items) |h| h.destroy();
            if (had_pending_spawns) {
                sys.sleepMs(40);
                survivors = hc.stopHoldersAndOrphans(self.alloc, &.{}, &dirs);
            }
            if (survivors > 0) self.diag.report(.stop, "{d} holder(s) did not stop", .{survivors});
        } else {
            for (self.terminals.values()) |term| {
                if (term.holder) |h| {
                    h.closeFd();
                }
            }
            // Flush any batched display metadata (title/cwd/cols/rows) before
            // closing SQLite so a successor termcore adopts the exact latest values.
            self.flushDirtyMetadata();
        }

        for (self.terminals.keys(), self.terminals.values()) |k, term| {
            self.alloc.free(k);
            term.destroy();
        }
        self.terminals.deinit(self.alloc);
        for (self.draining.items) |term| {
            term.destroy();
        }
        self.draining.deinit(self.alloc);
        self.bus.deinit();

        if (self.store) |*st| {
            st.close();
            self.store = null;
        }
        if (self.core_id.len > 0) {
            self.alloc.free(self.core_id);
            self.core_id = &.{};
        }
    }

    fn listenExclusive(self: *Server) !void {
        if (self.cfg.sock_path.len == 0 or self.cfg.sock_path.len >= sys.UNIX_PATH_MAX) {
            return error.InvalidSocketPath;
        }
        const slash = std.mem.lastIndexOfScalar(u8, self.cfg.sock_path, '/') orelse return error.InvalidSocketPath;
        const dir = self.cfg.sock_path[0..slash];
        var rand_bytes: [6]u8 = undefined;
        store_mod.fillRandomBytes(&rand_bytes);
        var tmp_buf: [sys.UNIX_PATH_MAX]u8 = undefined;
        const tmp_z = sys.bufPrintZ(&tmp_buf, "{s}/.{x:0>2}{x:0>2}{x:0>2}{x:0>2}{x:0>2}{x:0>2}", .{
            dir, rand_bytes[0], rand_bytes[1], rand_bytes[2], rand_bytes[3], rand_bytes[4], rand_bytes[5],
        }) catch return error.InvalidSocketPath;

        var target_buf: [sys.UNIX_PATH_MAX]u8 = undefined;
        const target_z = sys.bufPrintZ(&target_buf, "{s}", .{self.cfg.sock_path}) catch return error.InvalidSocketPath;

        const fd = c.socket(c.AF.UNIX, c.SOCK.STREAM, 0);
        if (fd < 0) return error.SocketFailed;
        errdefer _ = c.close(fd);
        if (!sys.setCloexec(fd) or !sys.setNonblock(fd)) return error.FcntlFailed;

        var addr: c.sockaddr.un = std.mem.zeroes(c.sockaddr.un);
        addr.family = c.AF.UNIX;
        @memcpy(addr.path[0..tmp_z.len], tmp_z);

        const old_umask = c.umask(0o077);
        const brc = c.bind(fd, @ptrCast(&addr), @sizeOf(c.sockaddr.un));
        const crc: c_int = if (brc == 0) c.chmod(tmp_z.ptr, 0o600) else -1;
        _ = c.umask(old_umask);
        if (brc != 0 or crc != 0) {
            _ = c.unlink(tmp_z.ptr);
            return error.BindFailed;
        }
        if (c.listen(fd, 64) != 0) {
            _ = c.unlink(tmp_z.ptr);
            return error.ListenFailed;
        }
        var st: sys.Stat = undefined;
        if (!sys.lstatPath(tmp_z.ptr, &st)) {
            _ = c.unlink(tmp_z.ptr);
            return error.BindFailed;
        }
        self.sock_dev = st.dev;
        self.sock_ino = st.ino;

        // Publish termcore.meta atomically BEFORE linking hc.sock into place so
        // concurrent ensureRunning() probes never see hc.sock without matching metadata.
        self.writeMetaFile() catch |err| {
            _ = c.unlink(tmp_z.ptr);
            return err;
        };

        if (c.link(tmp_z.ptr, target_z.ptr) != 0) {
            _ = c.unlink(tmp_z.ptr);
            self.removeMetaFile();
            return error.AddressInUse;
        }
        _ = c.unlink(tmp_z.ptr);

        self.listen_fd = fd;
        self.sock_bound = true;
    }

    fn unlinkOwnedSocket(self: *Server) void {
        if (!self.sock_bound) return;
        var path_buf: [sys.PATH_MAX]u8 = undefined;
        const z = sys.bufPrintZ(&path_buf, "{s}", .{self.cfg.sock_path}) catch return;
        var cur: sys.Stat = undefined;
        if (sys.lstatPath(z.ptr, &cur) and cur.dev == self.sock_dev and cur.ino == self.sock_ino) {
            _ = c.unlink(z.ptr);
        }
        self.sock_bound = false;
    }

    /// Whether hc.sock is gone or another's. Nobody can reach this daemon then,
    /// while its connections would keep every holder from ending by itself. An
    /// error that proves neither changes nothing.
    fn socketLost(self: *const Server) bool {
        var path_buf: [sys.PATH_MAX]u8 = undefined;
        const z = sys.bufPrintZ(&path_buf, "{s}", .{self.cfg.sock_path}) catch return false;
        var cur: sys.Stat = undefined;
        if (sys.lstatPath(z.ptr, &cur)) return cur.dev != self.sock_dev or cur.ino != self.sock_ino;
        const e = sys.getErrno();
        return e == sys.errInt(.NOENT) or e == sys.errInt(.NOTDIR);
    }

    /// Ends the daemon as SIGTERM does: the terminals go on in their holders.
    fn detach(self: *Server) void {
        self.stop_kill_terminals = false;
        self.done = true;
    }

    fn ownerLeft(self: *Server) void {
        if (self.ownership != .owned) return;
        for (self.clients.items) |cli| {
            if (cli.owner and !cli.closed) return;
        }
        self.ownership = .{ .orphaned_until_ms = sys.nowMs() + self.cfg.owner_grace_ms.? };
    }

    fn writeMetaFile(self: *Server) !void {
        const meta_path = self.cfg.meta_path orelse return;
        var w = json.Writer.init(self.alloc);
        defer w.deinit();
        try w.beginObject();
        try w.field("pid");
        try w.int(c.getpid());
        try w.field("core_id");
        try w.string(self.core_id);
        try w.field("version");
        try w.string(self.cfg.version);
        try w.field("digest");
        try w.string(self.cfg.digest);
        try w.field("holder_digest");
        try w.string(self.cfg.holder_digest);
        try w.field("socket_dev");
        var dev_buf: [32]u8 = undefined;
        const dev_s = try std.fmt.bufPrint(&dev_buf, "{d}", .{self.sock_dev});
        try w.string(dev_s);
        try w.field("socket_ino");
        var ino_buf: [32]u8 = undefined;
        const ino_s = try std.fmt.bufPrint(&ino_buf, "{d}", .{self.sock_ino});
        try w.string(ino_s);
        try w.endObject();
        try w.newline();

        var tmp_buf: [sys.PATH_MAX]u8 = undefined;
        const tmp_z = sys.bufPrintZ(&tmp_buf, "{s}.{d}.tmp", .{ meta_path, c.getpid() }) catch return error.MetaWriteFailed;
        var dst_buf: [sys.PATH_MAX]u8 = undefined;
        const dst_z = sys.bufPrintZ(&dst_buf, "{s}", .{meta_path}) catch return error.MetaWriteFailed;

        const fd = c.open(tmp_z.ptr, .{ .ACCMODE = .WRONLY, .CREAT = true, .TRUNC = true, .NOFOLLOW = true, .CLOEXEC = true }, @as(c.mode_t, 0o600));
        if (fd < 0) return error.MetaWriteFailed;
        var ok = sys.writeAllFd(fd, w.items()) and c.fsync(fd) == 0;
        if (c.close(fd) != 0) ok = false;
        if (ok and c.rename(tmp_z.ptr, dst_z.ptr) == 0) {
            self.meta_written = true;
            return;
        }
        _ = c.unlink(tmp_z.ptr);
        return error.MetaWriteFailed;
    }

    fn removeMetaFile(self: *Server) void {
        if (!self.meta_written) return;
        const meta_path = self.cfg.meta_path orelse return;
        var dst_buf: [sys.PATH_MAX]u8 = undefined;
        const dst_z = sys.bufPrintZ(&dst_buf, "{s}", .{meta_path}) catch return;
        // Open with O_NOFOLLOW and verify regular file owned by current UID before reading/unlinking.
        const fd = c.open(dst_z.ptr, .{ .ACCMODE = .RDONLY, .NOFOLLOW = true, .NONBLOCK = true, .CLOEXEC = true });
        if (fd < 0) {
            self.meta_written = false;
            return;
        }
        defer _ = c.close(fd);
        var st: sys.Stat = undefined;
        if (!sys.fstatFd(fd, &st) or !sys.isRegMode(st.mode) or st.uid != c.geteuid()) {
            self.meta_written = false;
            return;
        }
        var buf: [2048]u8 = undefined;
        var total: usize = 0;
        while (total < buf.len) {
            const n = c.read(fd, buf[total..].ptr, buf.len - total);
            if (n < 0) {
                if (sys.getErrno() == sys.errInt(.INTR)) continue;
                self.meta_written = false;
                return;
            }
            if (n == 0) break;
            total += @intCast(n);
        }
        const raw = buf[0..total];
        var pid_buf: [32]u8 = undefined;
        var ino_buf: [48]u8 = undefined;
        const pid_needle = std.fmt.bufPrint(&pid_buf, "\"pid\":{d},", .{c.getpid()}) catch "";
        const ino_needle = std.fmt.bufPrint(&ino_buf, "\"socket_ino\":\"{d}\"", .{self.sock_ino}) catch "";
        if (pid_needle.len > 0 and ino_needle.len > 0 and
            std.mem.indexOf(u8, raw, pid_needle) != null and
            std.mem.indexOf(u8, raw, ino_needle) != null)
        {
            _ = c.unlink(dst_z.ptr);
        }
        self.meta_written = false;
    }

    fn markDisplayDirty(self: *Server, term: *ManagedTerminal) void {
        if (!std.mem.eql(u8, term.meta.state, "live")) return;
        term.meta_dirty = true;
        if (self.meta_flush_at_ms == null) {
            self.meta_flush_at_ms = sys.nowMs() + META_FLUSH_MS;
        }
    }

    fn flushDirtyMetadata(self: *Server) void {
        self.meta_flush_at_ms = null;
        const st = &(self.store orelse {
            for (self.terminals.values()) |term| term.meta_dirty = false;
            return;
        });
        var entries: std.ArrayList(store_mod.DisplayUpdate) = .empty;
        defer entries.deinit(self.alloc);

        for (self.terminals.values()) |term| {
            if (!term.meta_dirty) continue;
            term.meta_dirty = false;
            if (!std.mem.eql(u8, term.meta.state, "live")) continue;
            const title = if (term.vt.title.len > 0) term.vt.title else term.meta.title;
            const cwd = if (term.vt.cwd.len > 0) term.vt.cwd else term.meta.cwd;
            entries.append(self.alloc, .{
                .address = term.meta.address,
                .title = title,
                .cwd = cwd,
                .cols = term.meta.cols,
                .rows = term.meta.rows,
            }) catch continue;
        }
        if (entries.items.len == 0) return;
        st.flushDisplayBatch(entries.items) catch |err| {
            self.diag.report(.persist, "display metadata batch not written: {s}", .{mapStoreErrKind(err)});
        };
    }

    fn tryPersistTerm(self: *Server, st: *store_mod.Store, term: *ManagedTerminal) !void {
        const prev_dirty = term.meta_dirty;
        term.meta_dirty = false;
        errdefer term.meta_dirty = prev_dirty;
        var copy = try term.meta.clone(self.alloc);
        defer copy.deinit(self.alloc);
        if (term.vt.cwd.len > 0) {
            const d = try self.alloc.dupe(u8, term.vt.cwd);
            self.alloc.free(copy.cwd);
            copy.cwd = d;
        }
        if (term.vt.title.len > 0) {
            const d = try self.alloc.dupe(u8, term.vt.title);
            self.alloc.free(copy.title);
            copy.title = d;
        }
        try st.upsertTerminal(&copy);
    }

    fn persistTerm(self: *Server, st: *store_mod.Store, term: *ManagedTerminal) bool {
        self.tryPersistTerm(st, term) catch |err| {
            self.diag.report(.persist, "record of {s} not written: {s}", .{ term.meta.address, mapStoreErrKind(err) });
            return false;
        };
        return true;
    }

    fn upsertRow(self: *Server, st: *store_mod.Store, row: *const store_mod.PersistedTerminal) void {
        st.upsertTerminal(row) catch |err| {
            self.diag.report(.persist, "record of {s} not written: {s}", .{ row.address, mapStoreErrKind(err) });
        };
    }

    fn deleteRow(self: *Server, address: []const u8) !void {
        if (self.terminals.get(address)) |term| term.meta_dirty = false;
        const st = &(self.store orelse return);
        _ = st.deleteTerminal(address) catch |err| {
            self.diag.report(.persist, "record of {s} not deleted: {s}", .{ address, mapStoreErrKind(err) });
            return err;
        };
    }

    fn adoptHolders(self: *Server) !void {
        const st = &self.store.?;
        st.pruneReplacementMarkers() catch {};

        var persisted: std.StringArrayHashMapUnmanaged(store_mod.PersistedTerminal) = .empty;
        defer {
            for (persisted.keys(), persisted.values()) |k, *v| {
                self.alloc.free(k);
                v.deinit(self.alloc);
            }
            persisted.deinit(self.alloc);
        }

        const rows = try st.listTerminals();
        defer self.alloc.free(rows);
        for (rows) |row| {
            try st.ensureNextAddressAbove(row.address);
            const k = try self.alloc.dupe(u8, row.address);
            try persisted.put(self.alloc, k, row);
        }

        var adopted: std.StringHashMapUnmanaged(void) = .empty;
        defer adopted.deinit(self.alloc);

        const discovered = try hc.discoverAndAttachHolders(self.alloc, self.cfg.pty_dir, 3000);
        defer self.alloc.free(discovered);
        var unrecorded: std.ArrayList(*hc.HolderConn) = .empty;
        defer {
            for (unrecorded.items) |conn| conn.destroy();
            unrecorded.deinit(self.alloc);
        }

        for (discovered) |d| {
            defer self.alloc.free(d.addr);
            try st.ensureNextAddressAbove(d.addr);
            const prev_ptr = persisted.getPtr(d.addr) orelse {
                self.diag.report(.holder, "stopping unrecorded holder {s}", .{d.addr});
                unrecorded.append(self.alloc, d.conn) catch |err| {
                    d.conn.destroy();
                    return err;
                };
                continue;
            };

            const same_sock = if (prev_ptr.sock_path) |sp| std.mem.eql(u8, sp, d.conn.sock_path) else false;
            if (d.conn.exit_info != null and prev_ptr.keep and prev_ptr.pid == d.conn.info.pid and same_sock) {
                if (std.mem.eql(u8, prev_ptr.state, "live")) {
                    const ex = holderExit(prev_ptr, d.conn.exit_info);
                    self.alloc.free(prev_ptr.state);
                    prev_ptr.state = try self.alloc.dupe(u8, "finished");
                    prev_ptr.finished_ms = sys.wallMs();
                    if (prev_ptr.reason) |r| self.alloc.free(r);
                    prev_ptr.reason = try self.alloc.dupe(u8, ex.reason);
                    prev_ptr.exit_code = ex.exit_code;
                    prev_ptr.signal = ex.signal;
                    self.upsertRow(st, prev_ptr);
                }
                var orig_st: sys.Stat = undefined;
                const had_orig = sys.lstatPath(d.conn.sock_path.ptr, &orig_st);
                _ = hc.stopConnsSync(self.alloc, &.{d.conn}, hc.STOP_CLOSE_TIMEOUT_MS);
                if (had_orig) {
                    var n: usize = 0;
                    while (n < 20) : (n += 1) {
                        var cur_st: sys.Stat = undefined;
                        if (!sys.lstatPath(d.conn.sock_path.ptr, &cur_st) or cur_st.ino != orig_st.ino) break;
                        sys.sleepMs(10);
                    }
                }
                d.conn.destroy();
                continue;
            }

            var base = try prev_ptr.clone(self.alloc);
            const changed = !std.mem.eql(u8, prev_ptr.state, "live") or prev_ptr.pid != d.conn.info.pid or !same_sock;
            if (base.sock_path) |old| self.alloc.free(old);
            base.sock_path = try self.alloc.dupe(u8, d.conn.sock_path);
            self.alloc.free(base.state);
            base.state = try self.alloc.dupe(u8, "live");
            base.cols = d.conn.info.cols;
            base.rows = d.conn.info.rows;
            base.pid = d.conn.info.pid;
            if (changed) {
                base.restored_shell = false;
                if (base.reason) |r| self.alloc.free(r);
                base.reason = null;
                base.signal = null;
                base.exit_code = null;
                base.finished_ms = null;
            }
            const term = try ManagedTerminal.create(self.alloc, base, false);
            const k = try self.alloc.dupe(u8, term.meta.address);
            try self.terminals.put(self.alloc, k, term);
            try adopted.put(self.alloc, term.meta.address, {});
            self.bindHolder(term, d.conn);
            if (std.mem.eql(u8, term.meta.state, "live") and term.holder != null) {
                term.foreground = proc.resolveForeground(self.alloc, term.meta.pid, term.meta.cwd, term.meta.argv) catch null;
                _ = self.persistTerm(st, term);
            }
        }

        const survivors = hc.stopConnsSync(self.alloc, unrecorded.items, hc.STOP_CLOSE_TIMEOUT_MS);
        if (survivors > 0) self.diag.report(.stop, "{d} unrecorded holder(s) did not stop", .{survivors});

        // Remove orphaned *.exitres before respawning kept terminals.
        var live_addrs: std.StringHashMapUnmanaged(void) = .empty;
        defer live_addrs.deinit(self.alloc);
        var ait = adopted.keyIterator();
        while (ait.next()) |kp| try live_addrs.put(self.alloc, kp.*, {});
        hc.removeOrphanExitReservations(self.cfg.pty_dir, &live_addrs);

        const now_wall = sys.wallMs();
        for (persisted.keys(), persisted.values()) |addr, *row| {
            if (adopted.contains(addr)) continue;
            var sock_buf: [sys.PATH_MAX]u8 = undefined;
            const socket = std.fmt.bufPrint(&sock_buf, "{s}/{s}.sock", .{ self.cfg.pty_dir, addr }) catch continue;
            if (self.deferIfOccupied(socket, row, null)) continue;

            const is_live_row = std.mem.eql(u8, row.state, "live");
            const same_sock = if (row.sock_path) |sp| std.mem.eql(u8, sp, socket) else false;
            const left = if (is_live_row and same_sock) hc.readExitRecord(socket) else null;
            if (is_live_row and self.deferIfOccupied(socket, row, null)) continue;

            const matched_exit: ?hc.PtyExit = if (left != null and row.pid != null and left.?.pid == row.pid.?)
                .{ .exit_code = left.?.exit_code, .signal = left.?.signal }
            else
                null;
            const recorded: ?output_mod.ExitInfo = if (is_live_row) holderExit(row, matched_exit) else null;

            if (recorded) |rec_ex| {
                if (!std.mem.eql(u8, rec_ex.reason, "holder_lost")) {
                    var copy = try row.clone(self.alloc);
                    self.alloc.free(copy.state);
                    copy.state = try self.alloc.dupe(u8, "finished");
                    copy.finished_ms = now_wall;
                    if (copy.reason) |r| self.alloc.free(r);
                    copy.reason = try self.alloc.dupe(u8, rec_ex.reason);
                    copy.exit_code = rec_ex.exit_code;
                    copy.signal = rec_ex.signal;
                    self.upsertRow(st, &copy);
                    const term = try ManagedTerminal.create(self.alloc, copy, false);
                    try self.terminals.put(self.alloc, try self.alloc.dupe(u8, addr), term);
                    continue;
                }
            }

            const should_respawn = row.keep and (blk: {
                if (recorded) |rec_ex| {
                    if (std.mem.eql(u8, rec_ex.reason, "holder_lost")) break :blk true;
                }
                if (row.reason) |r| {
                    if (std.mem.eql(u8, r, "server_stop") or std.mem.eql(u8, r, "holder_lost")) break :blk true;
                }
                break :blk false;
            });

            if (should_respawn) {
                if (self.respawnKeptSync(row)) |term| {
                    try self.terminals.put(self.alloc, try self.alloc.dupe(u8, addr), term);
                    if (std.mem.eql(u8, term.meta.state, "live") and term.holder != null) {
                        try live_addrs.put(self.alloc, term.meta.address, {});
                        st.saveReplacement(&term.meta) catch |err| {
                            self.diag.report(.persist, "new shell of {s} not recorded: {s}", .{ addr, mapStoreErrKind(err) });
                        };
                    }
                    continue;
                } else |err| self.diag.report(.respawn, "no new shell for kept {s}: {s}", .{ addr, @errorName(err) });
                if (self.deferIfOccupied(socket, row, null)) continue;
            }

            var copy = try row.clone(self.alloc);
            if (recorded) |rec_ex| {
                self.alloc.free(copy.state);
                copy.state = try self.alloc.dupe(u8, "finished");
                copy.finished_ms = now_wall;
                if (copy.reason) |r| self.alloc.free(r);
                copy.reason = try self.alloc.dupe(u8, rec_ex.reason);
                copy.exit_code = rec_ex.exit_code;
                copy.signal = rec_ex.signal;
                self.upsertRow(st, &copy);
            }
            const term = try ManagedTerminal.create(self.alloc, copy, false);
            try self.terminals.put(self.alloc, try self.alloc.dupe(u8, addr), term);
        }

        // Remove consumed exit records, keeping any whose DB row still says live with matching pid.
        hc.removeExitRecords(self.cfg.pty_dir, 0, &live_addrs, st, struct {
            fn keep(ctx: ?*anyopaque, a: []const u8, pid: i32) bool {
                const s: *store_mod.Store = @ptrCast(@alignCast(ctx.?));
                var row = (s.getTerminal(a) catch return false) orelse return false;
                defer row.deinit(s.alloc);
                return std.mem.eql(u8, row.state, "live") and row.pid == pid;
            }
        }.keep);
    }

    fn setTerminalDefaults(self: *Server, env: *std.StringArrayHashMapUnmanaged([]const u8)) !void {
        try env.put(self.alloc, "TERM", "xterm-256color");
        try env.put(self.alloc, "TERM_PROGRAM", "ghostty");
    }

    fn respawnKeptSync(self: *Server, row: *const store_mod.PersistedTerminal) !*ManagedTerminal {
        var sock_buf: [sys.PATH_MAX]u8 = undefined;
        const sock_path = try std.fmt.bufPrint(&sock_buf, "{s}/{s}.sock", .{ self.cfg.pty_dir, row.address });

        var cwd_ok = false;
        if (row.cwd.len > 0) {
            var cwd_buf: [sys.PATH_MAX]u8 = undefined;
            if (sys.bufPrintZ(&cwd_buf, "{s}", .{row.cwd})) |z| {
                var st: sys.Stat = undefined;
                cwd_ok = sys.statPath(z.ptr, &st);
            } else |_| {}
        }
        const cwd = if (cwd_ok) row.cwd else self.cfg.home;
        const argv_owned = try proc.defaultShell(self.alloc, self.cfg.home);
        var argv_transferred = false;
        errdefer if (!argv_transferred) {
            for (argv_owned) |s| self.alloc.free(s);
            self.alloc.free(argv_owned);
        };
        const argv_slices = try self.alloc.alloc([]const u8, argv_owned.len);
        defer self.alloc.free(argv_slices);
        for (argv_owned, 0..) |s, i| argv_slices[i] = s;

        var env_ov: std.StringArrayHashMapUnmanaged([]const u8) = .empty;
        defer env_ov.deinit(self.alloc);
        try self.setTerminalDefaults(&env_ov);
        try env_ov.put(self.alloc, "HC_TERMINAL_SOCKET", self.cfg.sock_path);
        try env_ov.put(self.alloc, "HC_TERMINAL_ID", row.address);

        const spawner = try hc.HolderSpawner.start(self.alloc, .{
            .holder_bin = self.cfg.holder_bin,
            .sock_path = sock_path,
            .argv = argv_slices,
            .cols = row.cols,
            .rows = row.rows,
            .cwd = cwd,
            .terminal = true,
            .ring_bytes = self.cfg.ring_bytes,
            .exit_grace_ms = self.cfg.exit_grace_ms,
            .keep_env_prefix = self.cfg.keep_env_prefix,
            .env_overrides = &env_ov,
        }, hc.DEFAULT_TIMEOUT_MS);
        defer spawner.destroy();

        // Synchronous poll during startup adoption.
        var holder_pid: i32 = 0;
        var start_tok: ?[]u8 = null;
        defer if (start_tok) |t| self.alloc.free(t);

        while (true) {
            var pfds: [2]c.pollfd = undefined;
            var nfds: usize = 0;
            if (spawner.stdout_fd >= 0) {
                pfds[nfds] = .{ .fd = spawner.stdout_fd, .events = c.POLL.IN, .revents = 0 };
                nfds += 1;
            }
            if (spawner.stderr_fd >= 0) {
                pfds[nfds] = .{ .fd = spawner.stderr_fd, .events = c.POLL.IN, .revents = 0 };
                nfds += 1;
            }
            if (nfds > 0) _ = c.poll(&pfds, @intCast(nfds), 50) else sys.sleepMs(10);
            spawner.readPipe(false);
            spawner.readPipe(true);
            switch (try spawner.pollStatus(sys.nowMs())) {
                .pending => continue,
                .ready => |r| {
                    holder_pid = r.holder_pid;
                    start_tok = r.start_token;
                    break;
                },
                .failed => |*f| {
                    var fm = f.*;
                    fm.deinit(self.alloc);
                    return error.RespawnFailed;
                },
            }
        }

        const conn = try hc.HolderConn.connect(self.alloc, sock_path, holder_pid, false, hc.DEFAULT_TIMEOUT_MS);
        errdefer {
            conn.destroy();
            if (start_tok) |born| {
                var tb: [128]u8 = undefined;
                if (sys.startToken(holder_pid, &tb)) |now_tok| {
                    if (std.mem.eql(u8, now_tok, born)) hc.stopHolderAt(self.alloc, sock_path, 1000, holder_pid);
                }
            }
        }

        // Wait for HELLO on the newly spawned holder.
        const deadline = sys.nowMs() + hc.DEFAULT_TIMEOUT_MS;
        while (conn.phase == .connecting or conn.phase == .await_hello) {
            const now = sys.nowMs();
            if (now >= deadline) return error.Timeout;
            var pfd = [1]c.pollfd{.{
                .fd = conn.fd,
                .events = if (conn.phase == .connecting) c.POLL.OUT else c.POLL.IN,
                .revents = 0,
            }};
            const rc = c.poll(&pfd, 1, @intCast(@min(deadline - now, 200)));
            if (rc < 0) {
                if (sys.getErrno() == sys.errInt(.INTR)) continue;
                return error.PollFailed;
            }
            if (rc == 0) continue;
            if (conn.phase == .connecting) {
                conn.finishConnect();
            } else {
                const eof = conn.readMore();
                if (conn.in.pending() >= proto.HEADER_SIZE) {
                    const avail = conn.in.readable();
                    const dec = proto.decodeHeader(avail[0..proto.HEADER_SIZE]);
                    if (dec.length <= proto.MAX_PAYLOAD and avail.len >= proto.HEADER_SIZE + dec.length) {
                        var dummy: u8 = 0;
                        conn.dispatchOne(dec.kind, avail[proto.HEADER_SIZE .. proto.HEADER_SIZE + dec.length], &dummy, struct {
                            fn cb(_: *u8, _: *hc.HolderConn, _: hc.HolderFrame) void {}
                        }.cb);
                        if (conn.phase != .closed) conn.in.consume(self.alloc, proto.HEADER_SIZE + dec.length);
                    }
                }
                if (eof and conn.phase == .await_hello) return error.ClosedBeforeHello;
            }
        }
        if (conn.phase != .ready) return error.ClosedBeforeHello;

        var meta = try row.clone(self.alloc);
        var meta_transferred = false;
        errdefer if (!meta_transferred) meta.deinit(self.alloc);
        meta.restored_shell = true;
        const new_title = try self.alloc.dupe(u8, "");
        self.alloc.free(meta.title);
        meta.title = new_title;
        const new_sock = try self.alloc.dupe(u8, sock_path);
        if (meta.sock_path) |old| self.alloc.free(old);
        meta.sock_path = new_sock;
        const new_state = try self.alloc.dupe(u8, "live");
        self.alloc.free(meta.state);
        meta.state = new_state;
        const new_cwd = try self.alloc.dupe(u8, cwd);
        self.alloc.free(meta.cwd);
        meta.cwd = new_cwd;
        if (meta.argv) |old| {
            for (old) |s| self.alloc.free(s);
            self.alloc.free(old);
        }
        meta.argv = argv_owned;
        argv_transferred = true;
        meta.cols = conn.info.cols;
        meta.rows = conn.info.rows;
        meta.pid = conn.info.pid;
        meta.created_ms = sys.wallMs();
        meta.finished_ms = null;
        if (meta.reason) |old| self.alloc.free(old);
        meta.reason = null;
        meta.exit_code = null;
        meta.signal = null;

        const term = try ManagedTerminal.create(self.alloc, meta, false);
        meta_transferred = true;
        self.bindHolder(term, conn);
        if (std.mem.eql(u8, term.meta.state, "live") and term.holder != null) {
            term.foreground = proc.resolveForeground(self.alloc, term.meta.pid, cwd, term.meta.argv) catch null;
        }
        return term;
    }

    fn deferIfOccupied(self: *Server, sock_path: []const u8, row: *const store_mod.PersistedTerminal, current: ?*ManagedTerminal) bool {
        if (!hc.holderPathOccupied(sock_path)) return false;
        self.diag.report(.holder, "{s} is lost: its holder's socket does not answer", .{row.address});
        if (current == null) {
            var copy = row.clone(self.alloc) catch return true;
            self.alloc.free(copy.state);
            copy.state = self.alloc.dupe(u8, "lost") catch {
                copy.deinit(self.alloc);
                return true;
            };
            const term = ManagedTerminal.create(self.alloc, copy, false) catch {
                copy.deinit(self.alloc);
                return true;
            };
            const k = self.alloc.dupe(u8, row.address) catch {
                term.destroy();
                return true;
            };
            self.terminals.put(self.alloc, k, term) catch {
                self.alloc.free(k);
                term.destroy();
            };
            return true;
        }
        const term = current.?;
        term.setState("lost") catch {};
        if (term.holder) |h| {
            h.destroy();
            term.holder = null;
        }
        if (term.foreground) |*fg| {
            fg.deinit(self.alloc);
            term.foreground = null;
        }
        term.history = .gap;
        self.disconnectAllStreams(term, null);
        _ = self.bus.emit(.{
            .type_name = "lost",
            .terminal = term.meta.address,
            .data_json = "{\"state\":\"lost\"}",
            .match_info = term.matchInfo(),
        });
        return true;
    }

    const HolderFrameCtx = struct { srv: *Server, term: *ManagedTerminal };

    fn bindHolder(self: *Server, term: *ManagedTerminal, conn: *hc.HolderConn) void {
        if (term.holder) |old| {
            if (old != conn) old.destroy();
        }
        term.holder = conn;
        term.reattach_active = false;
        term.reattach_attempt = 0;
        term.replay_pending = false;
        term.pending_exit_after_replay = null;

        const target = conn.info.ring_end_seq;
        if (conn.info.snapshot or target > term.last_seq or term.history == .pending) {
            if (term.history != .gap) term.history = .pending;
            term.replay_pending = true;
            term.replay_target = target;
            _ = conn.sendReplay(term.last_seq);
        }
        if (conn.exit_info) |ex| {
            if (term.replay_pending) {
                term.pending_exit_after_replay = ex;
            } else {
                self.handleHolderExit(term, ex);
                return;
            }
        }
        // Drain any trailing frames buffered behind initial HELLO.
        var destroyed = false;
        if (term.holder == conn and conn.phase == .ready and conn.in.pending() > 0) {
            var ctx: HolderFrameCtx = .{ .srv = self, .term = term };
            destroyed = conn.drainFrames(false, &ctx, onHolderFrame);
        }
        if (!destroyed and term.holder == conn and conn.phase == .closed) {
            self.handleHolderClosedUnexpected(term, conn);
        }
    }

    fn onHolderFrame(ctx: *HolderFrameCtx, conn: *hc.HolderConn, frame: hc.HolderFrame) void {
        const self = ctx.srv;
        const term = ctx.term;
        if (term.holder != conn) {
            if (frame == .checkpoint) self.alloc.free(frame.checkpoint.bytes);
            return;
        }
        switch (frame) {
            .checkpoint => |ck| {
                defer self.alloc.free(ck.bytes);
                if (ck.seq < term.last_seq) {
                    conn.failWith("checkpoint moved backwards");
                    return;
                }
                const delta = term.vt.restore(ck.bytes) catch {
                    conn.failWith("invalid snapshot");
                    return;
                };
                term.last_seq = ck.seq;
                term.history = .current;
                term.output.invalidate();
                self.recordGrid(term, term.vt.cols, term.vt.rows);
                self.recordEffects(term, delta);
                self.flushTermStreams(term);
                self.checkAttachBarriers(term, conn);
            },
            .grid => |g| {
                if (g.seq != term.last_seq + 1) {
                    conn.closeFd();
                    return;
                }
                self.applyGrid(term, g.cols, g.rows);
                term.last_seq = g.seq;
                self.checkAttachBarriers(term, conn);
            },
            .data => |d| {
                if (d.seq < @as(u64, d.bytes.len)) {
                    conn.failWith("invalid data sequence");
                    return;
                }
                if (conn.info.snapshot and d.seq - @as(u64, d.bytes.len) != term.last_seq) {
                    conn.closeFd();
                    return;
                }
                self.handleHolderData(term, d.bytes, d.seq);
                self.checkAttachBarriers(term, conn);
            },
            .replay_end => |end_seq| {
                if (term.replay_pending) {
                    term.replay_pending = false;
                    if (term.history == .pending) {
                        term.history = if (end_seq >= term.replay_target and end_seq <= term.last_seq) .current else .gap;
                    }
                    if (term.pending_exit_after_replay) |ex| {
                        term.pending_exit_after_replay = null;
                        self.handleHolderExit(term, ex);
                    }
                }
            },
            .hello => |info| {
                // Satisfy the oldest PendingAttach waiting for STATUS on this holder (FIFO).
                // Cancelled tombstones consume their own in-flight HELLO so subsequent attaches stay aligned.
                for (self.pending_attaches.items, 0..) |pa, idx| {
                    if (pa.holder_ptr == conn and pa.stage == .wait_status) {
                        if (pa.cancelled) {
                            _ = self.pending_attaches.orderedRemove(idx);
                            pa.deinit(self.alloc);
                            self.alloc.destroy(pa);
                        } else {
                            pa.stage = .wait_seq;
                            pa.target_seq = info.ring_end_seq;
                        }
                        break;
                    }
                }
                self.checkAttachBarriers(term, conn);
                if (info.exited and conn.exit_info != null and !term.replay_pending and std.mem.eql(u8, term.meta.state, "live")) {
                    self.handleHolderExit(term, conn.exit_info.?);
                }
            },
            .exited => |ex| {
                if (term.replay_pending) {
                    term.pending_exit_after_replay = ex;
                } else {
                    self.handleHolderExit(term, ex);
                }
            },
        }
    }

    fn handleHolderData(self: *Server, term: *ManagedTerminal, raw: []const u8, seq: u64) void {
        if (raw.len == 0 or seq < @as(u64, raw.len) or seq <= term.last_seq) return;
        var chunk = raw;
        const start_seq = seq - @as(u64, raw.len);
        if (start_seq > term.last_seq) term.history = .gap;
        if (start_seq < term.last_seq) {
            const skip: usize = @intCast(term.last_seq - start_seq);
            if (skip >= chunk.len) return;
            chunk = chunk[skip..];
        }
        const delta = term.vt.feed(chunk) catch return;
        term.last_seq = seq;
        term.output.append(chunk) catch {};
        self.flushTermStreams(term);
        self.recordEffects(term, delta);
    }

    fn recordEffects(self: *Server, term: *ManagedTerminal, delta: vt_mod.VtFeedDelta) void {
        if (delta.title_changed) {
            term.setTitle(term.vt.title) catch {};
            self.markDisplayDirty(term);
            var w = json.Writer.init(self.alloc);
            defer w.deinit();
            w.beginObject() catch return;
            w.field("title") catch return;
            w.string(term.meta.title) catch return;
            w.endObject() catch return;
            _ = self.bus.emit(.{
                .type_name = "title",
                .terminal = term.meta.address,
                .data_json = w.items(),
                .match_info = term.matchInfo(),
            });
        }
        if (delta.cwd_changed) {
            term.setCwd(term.vt.cwd) catch {};
            self.markDisplayDirty(term);
        }
        if (delta.status_changed) {
            var w = json.Writer.init(self.alloc);
            defer w.deinit();
            term.vt.status.writeSnapshotObject(&w) catch return;
            _ = self.bus.emit(.{
                .type_name = "status",
                .terminal = term.meta.address,
                .data_json = w.items(),
                .match_info = term.matchInfo(),
            });
        }
    }

    fn followCwd(self: *Server, term: *ManagedTerminal) void {
        if (term.vt.cwd_reported) return;
        const pid = term.meta.pid orelse return;
        const cwd = (proc.processCwd(self.alloc, pid) catch null) orelse return;
        defer self.alloc.free(cwd);
        const cur = if (term.vt.cwd.len > 0) term.vt.cwd else term.meta.cwd;
        if (std.mem.eql(u8, cwd, cur)) return;
        term.setCwd(cwd) catch {};
        term.vt.setCwd(cwd) catch {};
        self.markDisplayDirty(term);
    }

    fn applyGrid(self: *Server, term: *ManagedTerminal, cols: u16, rows: u16) void {
        term.output.resize(&term.vt, cols, rows) catch {};
        self.recordGrid(term, cols, rows);
        self.flushTermStreams(term);
    }

    fn recordGrid(self: *Server, term: *ManagedTerminal, cols: u16, rows: u16) void {
        if (term.meta.cols == cols and term.meta.rows == rows) return;
        term.meta.cols = cols;
        term.meta.rows = rows;
        self.markDisplayDirty(term);
        var w = json.Writer.init(self.alloc);
        defer w.deinit();
        w.beginObject() catch return;
        w.field("cols") catch return;
        w.uint(cols) catch return;
        w.field("rows") catch return;
        w.uint(rows) catch return;
        w.endObject() catch return;
        _ = self.bus.emit(.{
            .type_name = "size",
            .terminal = term.meta.address,
            .data_json = w.items(),
            .match_info = term.matchInfo(),
        });
    }

    fn flushClientStreams(self: *Server, cli: *wire.HcClient) void {
        while (!cli.closed and cli.streams_resume_pending) {
            cli.streams_resume_pending = false;
            const count = cli.streams.count();
            if (count == 0) break;

            var stack_chans: [64]u32 = undefined;
            var heap_chans: ?[]u32 = null;
            defer if (heap_chans) |hc_slice| self.alloc.free(hc_slice);
            const chans: []u32 = if (count <= stack_chans.len)
                stack_chans[0..count]
            else blk: {
                const buf = self.alloc.alloc(u32, count) catch break;
                heap_chans = buf;
                break :blk buf;
            };

            const keys = cli.streams.keys();
            const rr_start = cli.stream_rr_idx % count;
            for (0..count) |offset| {
                chans[offset] = keys[(rr_start + offset) % count];
            }

            var advanced: usize = 0;
            for (chans) |ch| {
                if (cli.closed or cli.stream_throttled) break;
                const st = cli.streams.get(ch) orelse continue;
                const t = self.findTerminalOrDraining(st.terminal_addr) orelse continue;
                if (st.flush(&t.output, &t.vt)) {
                    self.detachStream(t, st);
                }
                advanced += 1;
            }
            cli.stream_rr_idx = if (cli.streams.count() > 0)
                (rr_start + @max(advanced, 1)) % cli.streams.count()
            else
                0;

            if (!cli.closed and cli.write_dirty) cli.flushWrite();
        }
    }

    fn flushDirtyClients(self: *Server) void {
        var i: usize = 0;
        while (i < self.clients.items.len) {
            const cli = self.clients.items[i];
            if (cli.write_dirty) cli.flushWrite();
            if (!cli.closed and cli.streams_resume_pending) {
                self.flushClientStreams(cli);
            }
            if (cli.closed) {
                _ = self.clients.swapRemove(i);
                self.closeClient(cli);
                cli.destroy();
            } else {
                i += 1;
            }
        }
    }

    fn flushTermStreams(self: *Server, term: *ManagedTerminal) void {
        var i: usize = 0;
        while (i < term.streams.items.len) {
            const st = term.streams.items[i];
            if (st.flush(&term.output, &term.vt)) {
                self.detachStream(term, st);
            } else {
                i += 1;
            }
        }
    }

    fn disconnectAllStreams(self: *Server, term: *ManagedTerminal, exit: ?output_mod.ExitInfo) void {
        while (term.streams.items.len > 0) {
            const st = term.streams.items[0];
            st.disconnect(exit);
            self.detachStream(term, st);
        }
    }

    fn detachStream(self: *Server, term: *ManagedTerminal, st: *output_mod.CreditStream) void {
        for (term.streams.items, 0..) |item, idx| {
            if (item == st) {
                _ = term.streams.swapRemove(idx);
                break;
            }
        }
        for (self.clients.items) |cli| {
            if (cli.streams.get(st.channel)) |found| {
                if (found == st) {
                    _ = cli.streams.swapRemove(st.channel);
                    break;
                }
            }
        }
        st.destroy();
        self.releaseDrained(term);
    }

    fn findTerminalOrDraining(self: *Server, addr: []const u8) ?*ManagedTerminal {
        if (self.terminals.get(addr)) |t| return t;
        for (self.draining.items) |t| {
            if (std.mem.eql(u8, t.meta.address, addr)) return t;
        }
        return null;
    }

    fn releaseDrained(self: *Server, term: *ManagedTerminal) void {
        if (term.streams.items.len > 0 or !std.mem.eql(u8, term.meta.state, "finished")) return;
        term.output.invalidate();
        const still_registered = if (self.terminals.get(term.meta.address)) |t| t == term else false;
        if (!still_registered) {
            for (self.draining.items, 0..) |item, idx| {
                if (item == term) {
                    _ = self.draining.swapRemove(idx);
                    term.destroy();
                    return;
                }
            }
            term.vt.disposeGrid();
        } else if (!term.auto_rm) {
            term.vt.retire() catch {};
        }
    }

    fn handleHolderExit(self: *Server, term: *ManagedTerminal, exit: hc.PtyExit) void {
        self.finishTerminal(term, holderExit(&term.meta, exit));
    }

    fn finishTerminal(self: *Server, term: *ManagedTerminal, exit: output_mod.ExitInfo) void {
        if (!std.mem.eql(u8, term.meta.state, "live")) return;
        term.meta_dirty = false;
        term.meta.restored_shell = false;
        term.reattach_active = false;
        if (term.reattach_conn) |rc| {
            rc.destroy();
            term.reattach_conn = null;
        }
        const prev_holder = term.holder;
        term.holder = null;
        if (prev_holder) |h| {
            self.failAttachesForHolder(h, "unavailable", "terminal exited while attaching");
            h.destroy();
        }

        term.setState("finished") catch {};
        term.meta.finished_ms = sys.wallMs();
        term.setReason(exit.reason) catch {};
        term.meta.exit_code = exit.exit_code;
        term.meta.signal = exit.signal;
        if (term.foreground) |*fg| {
            fg.deinit(self.alloc);
            term.foreground = null;
        }
        _ = term.vt.status.clear();

        if (term.streams.items.len > 0) {
            var i: usize = 0;
            while (i < term.streams.items.len) {
                const st = term.streams.items[i];
                if (st.finishWithExit(exit, &term.output, &term.vt)) {
                    self.detachStream(term, st);
                } else {
                    i += 1;
                }
            }
        } else {
            self.releaseDrained(term);
        }

        if (term.auto_rm) {
            if (self.deleteRow(term.meta.address)) |_| {
                if (term.meta.sock_path) |sp| hc.removeExitFileForSock(sp);
            } else |_| {}
            self.dropTerminal(term);
        } else {
            const saved = if (self.store) |*st| self.persistTerm(st, term) else false;
            var w = json.Writer.init(self.alloc);
            defer w.deinit();
            w.beginObject() catch {};
            w.field("state") catch {};
            w.string("finished") catch {};
            w.field("finished_ms") catch {};
            w.optInt(term.meta.finished_ms) catch {};
            w.field("reason") catch {};
            w.string(exit.reason) catch {};
            w.field("exit_code") catch {};
            w.optInt(if (exit.exit_code) |ec| @as(i64, ec) else null) catch {};
            w.field("signal") catch {};
            w.optInt(if (exit.signal) |sg| @as(i64, sg) else null) catch {};
            w.endObject() catch {};
            _ = self.bus.emit(.{
                .type_name = "finished",
                .terminal = term.meta.address,
                .data_json = w.items(),
                .match_info = term.matchInfo(),
            });
            if (saved) {
                if (term.meta.sock_path) |sp| hc.removeExitFileForSock(sp);
            }
        }
    }

    /// Takes a finished terminal, whose record is deleted, out of the core.
    /// Viewers behind on its output still get the rest and how it ended.
    fn dropTerminal(self: *Server, term: *ManagedTerminal) void {
        term.meta_dirty = false;
        _ = self.bus.emit(.{
            .type_name = "removed",
            .terminal = term.meta.address,
            .data_json = "{}",
            .match_info = term.matchInfo(),
        });
        if (self.terminals.fetchSwapRemove(term.meta.address)) |kv| self.alloc.free(kv.key);
        if (term.streams.items.len > 0) {
            if (self.draining.append(self.alloc, term)) |_| return else |_| {}
            self.disconnectAllStreams(term, null);
        }
        term.destroy();
    }

    fn handleHolderClosedUnexpected(self: *Server, term: *ManagedTerminal, conn: *hc.HolderConn) void {
        self.failAttachesForHolder(conn, "unavailable", "holder disconnected while attaching");
        if (term.holder != conn or !std.mem.eql(u8, term.meta.state, "live")) return;
        if (conn.exit_info) |ex| {
            self.handleHolderExit(term, ex);
            return;
        }
        if (term.stop_requested) {
            self.finishTerminal(term, .{ .reason = "killed", .exit_code = null, .signal = null });
            return;
        }
        self.diag.report(.holder, "lost the connection to {s}: {s}", .{ term.meta.address, conn.fail_reason orelse "closed by the holder" });
        // Start non-blocking reattach state machine.
        if (term.history != .gap) term.history = .pending;
        term.reattach_active = true;
        term.reattach_attempt = 0;
        term.reattach_next_at_ms = sys.nowMs() + self.cfg.reattach_waits_ms[0];
        if (term.reattach_conn) |rc| {
            rc.destroy();
            term.reattach_conn = null;
        }
        // Keep conn closed until replaced (or finished).
        conn.closeFd();
    }

    fn stepReattach(self: *Server, term: *ManagedTerminal, now: i64) void {
        if (!term.reattach_active or !std.mem.eql(u8, term.meta.state, "live") or term.stop_requested) {
            term.reattach_active = false;
            return;
        }
        const sock_path = term.meta.sock_path orelse {
            term.reattach_active = false;
            self.finishTerminal(term, holderExit(&term.meta, null));
            return;
        };

        if (term.reattach_conn) |rc| {
            if (rc.phase == .ready) {
                term.reattach_conn = null;
                if (term.meta.pid != null and rc.info.pid != term.meta.pid.?) {
                    rc.destroy();
                    term.reattach_active = false;
                    self.finishReattachLost(term, sock_path);
                    return;
                }
                self.bindHolder(term, rc);
                return;
            }
            if ((rc.phase == .connecting or rc.phase == .await_hello) and now >= rc.connect_deadline_ms) {
                rc.timed_out_after_connect = (rc.phase == .await_hello);
                rc.closeFd();
            }
            if (rc.phase == .closed) {
                const timed_out_live = rc.timed_out_after_connect;
                const ce = rc.connect_errno;
                rc.destroy();
                term.reattach_conn = null;
                if (ce == sys.errInt(.CONNREFUSED) or ce == sys.errInt(.NOENT)) {
                    term.reattach_active = false;
                    self.finishReattachLost(term, sock_path);
                    return;
                }
                term.reattach_attempt += 1;
                if (!timed_out_live and term.reattach_attempt >= self.cfg.reattach_waits_ms.len) {
                    term.reattach_active = false;
                    self.finishReattachLost(term, sock_path);
                    return;
                }
                const wait_ms = if (term.reattach_attempt < self.cfg.reattach_waits_ms.len)
                    self.cfg.reattach_waits_ms[term.reattach_attempt]
                else
                    self.cfg.reattach_live_wait_ms;
                term.reattach_next_at_ms = now + wait_ms;
            }
            return;
        }

        if (now < term.reattach_next_at_ms) return;
        const rc = hc.HolderConn.connect(self.alloc, sock_path, null, true, self.cfg.reattach_timeout_ms) catch {
            term.reattach_active = false;
            self.finishReattachLost(term, sock_path);
            return;
        };
        term.reattach_conn = rc;
        if (rc.phase == .closed) {
            self.stepReattach(term, now);
        }
    }

    fn finishReattachLost(self: *Server, term: *ManagedTerminal, sock_path: []const u8) void {
        if (self.deferIfOccupied(sock_path, &term.meta, term)) return;
        if (hc.readExitRecord(sock_path)) |left| {
            if (self.deferIfOccupied(sock_path, &term.meta, term)) return;
            if (term.meta.pid != null and left.pid == term.meta.pid.?) {
                self.handleHolderExit(term, .{ .exit_code = left.exit_code, .signal = left.signal });
                return;
            }
        }
        self.diag.report(.holder, "the holder of {s} is gone and left no exit record", .{term.meta.address});
        self.finishTerminal(term, holderExit(&term.meta, null));
    }

    fn pruneFinished(self: *Server) usize {
        const cutoff = sys.wallMs() - self.cfg.finished_retention_ms;
        var pruned: usize = 0;
        var i: usize = 0;
        while (i < self.terminals.count()) {
            const term = self.terminals.values()[i];
            const m = &term.meta;
            const is_finished = std.mem.eql(u8, m.state, "finished");
            const fms = m.finished_ms orelse 0;
            const keep_respawnable = m.keep and (if (m.reason) |r|
                std.mem.eql(u8, r, "server_stop") or std.mem.eql(u8, r, "holder_lost")
            else
                false);
            if (!is_finished or fms > cutoff or keep_respawnable) {
                i += 1;
                continue;
            }
            // Kept, it is tried again the next time.
            self.deleteRow(m.address) catch {
                i += 1;
                continue;
            };
            self.dropTerminal(term);
            pruned += 1;
        }
        return pruned;
    }

    fn hasLiveTerminal(self: *const Server) bool {
        for (self.terminals.values()) |term| {
            if (std.mem.eql(u8, term.meta.state, "live")) return true;
        }
        return false;
    }

    fn refreshForeground(self: *Server, term: *ManagedTerminal) void {
        if (!std.mem.eql(u8, term.meta.state, "live")) return;
        const cur_cwd = if (term.vt.cwd.len > 0) term.vt.cwd else term.meta.cwd;
        var next = proc.resolveForeground(self.alloc, term.meta.pid, cur_cwd, term.meta.argv) catch return;
        const prev_ptr: ?*const proc.Foreground = if (term.foreground) |*fg| fg else null;
        const next_ptr: ?*const proc.Foreground = if (next) |*n| n else null;
        if (proc.sameForeground(prev_ptr, next_ptr)) {
            if (next) |*n| n.deinit(self.alloc);
            return;
        }

        const returned_to_shell = term.meta.pid != null and
            prev_ptr != null and prev_ptr.?.pid != term.meta.pid.? and
            next_ptr != null and next_ptr.?.pid == term.meta.pid.? and
            proc.isInteractiveShellOwned(term.meta.argv);

        if (term.foreground) |*old| old.deinit(self.alloc);
        term.foreground = next;

        const status_cleared = if (returned_to_shell) term.vt.status.clear() else false;
        const mi = term.matchInfo();

        {
            var w = json.Writer.init(self.alloc);
            defer w.deinit();
            if (term.foreground) |*fg| fg.writeJson(&w) catch return else w.nullVal() catch return;
            _ = self.bus.emit(.{
                .type_name = "foreground",
                .terminal = term.meta.address,
                .data_json = w.items(),
                .match_info = mi,
            });
        }
        if (status_cleared) {
            var w = json.Writer.init(self.alloc);
            defer w.deinit();
            term.vt.status.writeSnapshotObject(&w) catch return;
            _ = self.bus.emit(.{
                .type_name = "status",
                .terminal = term.meta.address,
                .data_json = w.items(),
                .match_info = mi,
            });
        }
    }

    fn pollForegrounds(self: *Server) void {
        for (self.terminals.values()) |term| {
            if (!std.mem.eql(u8, term.meta.state, "live")) continue;
            self.followCwd(term);
            self.refreshForeground(term);
        }
    }

    fn resolveTerminal(self: *Server, target: []const u8) ?*ManagedTerminal {
        const key = store_mod.stripLocalPrefix(target, self.core_id, self.cfg.session) orelse return null;
        if (self.terminals.get(key)) |t| return t;
        for (self.terminals.values()) |t| {
            if (!std.mem.eql(u8, t.meta.state, "finished")) {
                if (t.meta.name) |n| {
                    if (std.mem.eql(u8, n, key)) return t;
                }
            }
        }
        return null;
    }

    fn needTerminal(
        self: *Server,
        cli: *wire.HcClient,
        id_json: []const u8,
        target: []const u8,
        read_only: bool,
    ) ?*ManagedTerminal {
        const term = self.resolveTerminal(target) orelse {
            var msg_buf: [256]u8 = undefined;
            const msg = std.fmt.bufPrint(&msg_buf, "no terminal \"{s}\"", .{target}) catch "no terminal";
            cli.fail(id_json, "not_found", msg, -32000);
            return null;
        };
        if (std.mem.eql(u8, term.meta.state, "lost") and !read_only) {
            cli.fail(id_json, "unavailable", "terminal is not connected", -32000);
            return null;
        }
        return term;
    }

    fn findClientById(self: *Server, cid: u64) ?*wire.HcClient {
        for (self.clients.items) |cli| {
            if (cli.id == cid and !cli.closed) return cli;
        }
        return null;
    }

    fn writeFilteredTerminalsCb(ctx: *anyopaque, filter: *const events_mod.SubscribeFilter, w: *json.Writer) !void {
        const self: *Server = @ptrCast(@alignCast(ctx));
        try w.beginArray();
        for (self.terminals.values()) |term| {
            if (events_mod.terminalMatchesFilter(term.matchInfo(), filter)) {
                try term.writeRecordJson(w);
            }
        }
        try w.endArray();
    }

    // ------------------------------------------------------------------
    // Client accept & hc wire dispatch
    // ------------------------------------------------------------------

    fn acceptClients(self: *Server) void {
        while (true) {
            const cfd = c.accept(self.listen_fd, null, null);
            if (cfd < 0) {
                if (sys.getErrno() == sys.errInt(.INTR)) continue;
                break;
            }
            if (!sys.verifyPeerUid(cfd)) {
                self.diag.report(.client, "refused a connection of another user", .{});
                _ = c.close(cfd);
                continue;
            }
            if (!sys.setCloexec(cfd) or !sys.setNonblock(cfd)) {
                _ = c.close(cfd);
                continue;
            }
            const cli = wire.HcClient.create(self.alloc, self.next_client_id, cfd) catch {
                _ = c.close(cfd);
                continue;
            };
            self.next_client_id += 1;
            self.clients.append(self.alloc, cli) catch {
                cli.destroy();
                continue;
            };
        }
    }

    fn handleClientRead(self: *Server, cli: *wire.HcClient) void {
        var tmp: [16384]u8 = undefined;
        const max_in = wire.HEADER_LEN + wire.MAX_PAYLOAD;
        var iter: usize = 0;
        while (iter < 8 and !cli.closed and cli.fd >= 0) : (iter += 1) {
            const n = c.read(cli.fd, &tmp, tmp.len);
            if (n > 0) {
                if (!cli.in.append(self.alloc, tmp[0..@intCast(n)], max_in)) {
                    cli.closed = true;
                    return;
                }
                self.processClientInput(cli);
                continue;
            }
            if (n < 0) {
                const e = sys.getErrno();
                if (e == sys.errInt(.INTR)) continue;
                if (e == sys.errInt(.AGAIN)) return;
            }
            cli.closed = true;
            return;
        }
    }

    fn processClientInput(self: *Server, cli: *wire.HcClient) void {
        while (!cli.closed) {
            switch (cli.phase) {
                .handshake => {
                    const avail = cli.in.readable();
                    const nl = std.mem.indexOfScalar(u8, avail, '\n') orelse {
                        if (avail.len > wire.MAX_HELLO) cli.closed = true;
                        return;
                    };
                    if (nl > wire.MAX_HELLO) {
                        cli.closed = true;
                        return;
                    }
                    const line = std.mem.trimEnd(u8, avail[0..nl], "\r");
                    self.handleHandshakeLine(cli, line);
                    cli.in.consume(self.alloc, nl + 1);
                    if (cli.phase != .framed) return;
                },
                .framed => {
                    if (cli.in.pending() < wire.HEADER_LEN) return;
                    const avail = cli.in.readable();
                    const channel = std.mem.readInt(u32, avail[0..4], .little);
                    const kind = avail[4];
                    const plen = std.mem.readInt(u32, avail[5..9], .little);
                    if (plen > wire.MAX_PAYLOAD) {
                        cli.closed = true;
                        return;
                    }
                    const total = wire.HEADER_LEN + @as(usize, plen);
                    if (avail.len < total) return;
                    const payload = avail[wire.HEADER_LEN..total];
                    if (channel == 0) {
                        if (kind == output_mod.HcKind.data) {
                            self.handleRpc(cli, payload);
                        }
                    } else {
                        self.handleChannelFrame(cli, channel, kind, payload);
                    }
                    cli.in.consume(self.alloc, total);
                },
                .closing => return,
            }
        }
    }

    fn handleHandshakeLine(self: *Server, cli: *wire.HcClient, line: []const u8) void {
        var parsed = json.parse(self.alloc, line) catch {
            cli.queueRaw("{\"jsonrpc\":\"2.0\",\"id\":0,\"error\":{\"code\":-32700,\"message\":\"invalid handshake json\",\"data\":{\"kind\":\"usage\"}}}\n");
            cli.phase = .closing;
            cli.flushWrite();
            return;
        };
        defer parsed.deinit();

        const obj = switch (parsed.value) {
            .object => |o| o,
            else => {
                cli.queueRaw("{\"jsonrpc\":\"2.0\",\"id\":0,\"error\":{\"code\":-32700,\"message\":\"invalid handshake json\",\"data\":{\"kind\":\"usage\"}}}\n");
                cli.phase = .closing;
                cli.flushWrite();
                return;
            },
        };

        const id_json = blk: {
            if (obj.get("id")) |iv| {
                if (wire.formatJsonId(self.alloc, iv) catch null) |s| break :blk s;
            }
            break :blk self.alloc.dupe(u8, "0") catch return;
        };
        defer self.alloc.free(id_json);

        var framed = false;
        if (json.getObject(obj, "params")) |p| {
            if (json.getInt(p, "generation")) |g| {
                if (g != wire.GENERATION) {
                    var w = json.Writer.init(self.alloc);
                    defer w.deinit();
                    var msg_buf: [64]u8 = undefined;
                    const msg = std.fmt.bufPrint(&msg_buf, "unsupported generation {d}", .{g}) catch "unsupported generation";
                    w.beginObject() catch return;
                    w.field("jsonrpc") catch return;
                    w.string("2.0") catch return;
                    w.field("id") catch return;
                    w.raw(id_json) catch return;
                    w.field("error") catch return;
                    w.beginObject() catch return;
                    w.field("code") catch return;
                    w.int(-32000) catch return;
                    w.field("message") catch return;
                    w.string(msg) catch return;
                    w.field("data") catch return;
                    w.beginObject() catch return;
                    w.field("kind") catch return;
                    w.string("unsupported") catch return;
                    w.endObject() catch return;
                    w.endObject() catch return;
                    w.endObject() catch return;
                    w.newline() catch return;
                    cli.queueRaw(w.items());
                    cli.phase = .closing;
                    cli.flushWrite();
                    return;
                }
            }
            framed = json.getBool(p, "framed") orelse false;
        }

        var w = json.Writer.init(self.alloc);
        defer w.deinit();
        w.beginObject() catch return;
        w.field("jsonrpc") catch return;
        w.string("2.0") catch return;
        w.field("id") catch return;
        w.raw(id_json) catch return;
        w.field("result") catch return;
        wire.writeHelloResult(&w, self.cfg.version, framed, self.core_id, self.cfg.session) catch return;
        w.endObject() catch return;
        w.newline() catch return;
        cli.queueRaw(w.items());
        if (framed) {
            cli.phase = .framed;
        } else {
            cli.phase = .closing;
            cli.flushWrite();
        }
    }

    fn handleChannelFrame(self: *Server, cli: *wire.HcClient, channel: u32, kind: u8, payload: []const u8) void {
        if (cli.subs.get(channel)) |sub| {
            if (kind == output_mod.HcKind.credit and payload.len == 4) {
                sub.addCredit(std.mem.readInt(u32, payload[0..4], .little), self.bus.seq);
            } else if (kind == output_mod.HcKind.close) {
                _ = cli.subs.swapRemove(channel);
                self.bus.remove(sub);
                sub.close();
                sub.destroy();
            }
            return;
        }
        const st = cli.streams.get(channel) orelse return;
        const term = self.findTerminalOrDraining(st.terminal_addr);

        if ((kind == output_mod.HcKind.data or kind == output_mod.HcKind.automatic_input) and !st.observe) {
            if (term) |t| {
                if (t.writableHolder()) |h| {
                    const is_auto = kind == output_mod.HcKind.automatic_input;
                    if (!(is_auto and h.info.snapshot)) {
                        _ = h.sendInput(payload);
                    }
                }
            }
        } else if (kind == output_mod.HcKind.facts and !st.observe and payload.len < 1024) {
            if (term) |t| {
                if (t.writableHolder()) |h| {
                    var parsed = json.parse(self.alloc, payload) catch return;
                    defer parsed.deinit();
                    if (parsed.value == .object) {
                        if (wire.encodeDisplayFacts(parsed.value.object)) |bytes| {
                            _ = h.sendDisplay(&bytes);
                        }
                    }
                }
            }
        } else if (kind == output_mod.HcKind.credit and payload.len == 4) {
            if (term) |t| {
                if (st.addCredit(std.mem.readInt(u32, payload[0..4], .little), &t.output, &t.vt)) {
                    self.detachStream(t, st);
                }
            }
        } else if (kind == output_mod.HcKind.resize and !st.observe and payload.len == 4) {
            const cols = std.mem.readInt(u16, payload[0..2], .little);
            const rows = std.mem.readInt(u16, payload[2..4], .little);
            if (proto.validGrid(cols, rows)) {
                if (term) |t| self.resizeTerminal(t, cols, rows);
            }
        } else if (kind == output_mod.HcKind.focus and !st.observe and payload.len >= 1) {
            st.focused = payload[0] != 0;
        } else if (kind == output_mod.HcKind.close) {
            if (term) |t| {
                self.detachStream(t, st);
            } else {
                _ = cli.streams.swapRemove(channel);
                st.markClosed();
                st.destroy();
            }
        }
    }

    fn resizeTerminal(self: *Server, term: *ManagedTerminal, cols: u16, rows: u16) void {
        const h = term.writableHolder() orelse return;
        _ = h.sendResize(cols, rows);
        if (term.writableHolder() == h and !h.info.snapshot) {
            self.applyGrid(term, cols, rows);
        }
    }

    fn closeClient(self: *Server, cli: *wire.HcClient) void {
        for (cli.streams.values()) |st| {
            if (self.findTerminalOrDraining(st.terminal_addr)) |t| {
                for (t.streams.items, 0..) |item, idx| {
                    if (item == st) {
                        _ = t.streams.swapRemove(idx);
                        break;
                    }
                }
                st.markClosed();
                st.destroy();
                self.releaseDrained(t);
            } else {
                st.markClosed();
                st.destroy();
            }
        }
        cli.streams.clearRetainingCapacity();

        for (cli.subs.values()) |sub| {
            self.bus.remove(sub);
            sub.close();
            sub.destroy();
        }
        cli.subs.clearRetainingCapacity();
        if (cli.owner) self.ownerLeft();

        // Cancel pending attaches belonging to this client (preserving wait_status tombstones for FIFO STATUS replies).
        var i: usize = 0;
        while (i < self.pending_attaches.items.len) {
            const pa = self.pending_attaches.items[i];
            if (pa.client_id == cli.id) {
                if (pa.stage == .wait_status) {
                    pa.cancelled = true;
                    i += 1;
                } else {
                    _ = self.pending_attaches.orderedRemove(i);
                    pa.deinit(self.alloc);
                    self.alloc.destroy(pa);
                }
            } else {
                i += 1;
            }
        }
    }

    // ------------------------------------------------------------------
    // JSON-RPC dispatch (channel 0)
    // ------------------------------------------------------------------

    fn handleRpc(self: *Server, cli: *wire.HcClient, payload: []const u8) void {
        var parsed = json.parse(self.alloc, payload) catch |err| {
            if (err == error.TooDeep) {
                if (json.rawMember(self.alloc, payload, "id")) |raw_id| {
                    if (json.parse(self.alloc, raw_id)) |id| {
                        defer id.deinit();
                        if (wire.formatJsonId(self.alloc, id.value) catch null) |id_json| {
                            defer self.alloc.free(id_json);
                            cli.fail(id_json, "usage", "request nested too deeply", -32000);
                            return;
                        }
                    } else |_| {}
                }
            }
            self.diag.report(.client, "dropped a request that is no JSON: {s}", .{@errorName(err)});
            return;
        };
        defer parsed.deinit();
        const obj = switch (parsed.value) {
            .object => |o| o,
            else => return,
        };
        const method = json.getString(obj, "method") orelse return;
        const params_obj: std.json.ObjectMap = json.getObject(obj, "params") orelse .empty;

        // Notifications (no id): handle $/cancelRequest.
        const id_val = obj.get("id") orelse {
            if (std.mem.eql(u8, method, "$/cancelRequest")) {
                if (params_obj.get("id")) |cid_v| {
                    if (wire.formatJsonId(self.alloc, cid_v) catch null) |cid_s| {
                        defer self.alloc.free(cid_s);
                        self.cancelRequest(cli.id, cid_s);
                    }
                }
            }
            return;
        };
        if (id_val == .null) return;
        const id_json = (wire.formatJsonId(self.alloc, id_val) catch return) orelse return;
        defer self.alloc.free(id_json);

        const target = json.getString(params_obj, "terminal") orelse "";

        if (std.mem.eql(u8, method, "hello")) {
            var w = json.Writer.init(self.alloc);
            defer w.deinit();
            wire.writeHelloResult(&w, self.cfg.version, true, self.core_id, self.cfg.session) catch return;
            cli.replyRaw(id_json, w.items());
            return;
        }
        if (std.mem.eql(u8, method, "core.stop")) {
            cli.replyRaw(id_json, "{}");
            cli.flushWrite();
            self.stop_kill_terminals = true;
            self.done = true;
            return;
        }
        if (std.mem.eql(u8, method, "core.own")) {
            cli.owner = true;
            if (self.ownership != .unmanaged) self.ownership = .owned;
            cli.replyRaw(id_json, "{}");
            return;
        }
        if (std.mem.eql(u8, method, "core.inventory")) {
            // Keep terminal records and the document body inside the daemon.
            const st = &(self.store orelse {
                cli.fail(id_json, "unavailable", "terminal core is stopped", -32000);
                return;
            });
            const name = json.getString(params_obj, "name") orelse "";
            if (name.len == 0) {
                cli.fail(id_json, "usage", "doc name is required", -32000);
                return;
            }
            const version = st.documentVersion(name) catch |err| {
                cli.fail(id_json, mapStoreErrKind(err), "inventory failed", -32000);
                return;
            };
            var live: usize = 0;
            for (self.terminals.values()) |term| {
                if (std.mem.eql(u8, term.meta.state, "live")) live += 1;
            }
            var buf: [96]u8 = undefined;
            const body = std.fmt.bufPrint(&buf, "{{\"live\":{d},\"version\":{d}}}", .{ live, version }) catch return;
            cli.replyRaw(id_json, body);
            return;
        }
        if (std.mem.eql(u8, method, "core.prune")) {
            const n = self.pruneFinished();
            var buf: [64]u8 = undefined;
            const body = std.fmt.bufPrint(&buf, "{{\"pruned\":{d}}}", .{n}) catch "{\"pruned\":0}";
            cli.replyRaw(id_json, body);
            return;
        }
        if (std.mem.eql(u8, method, "terminal.run")) {
            self.rpcRun(cli, id_json, params_obj);
            return;
        }
        if (std.mem.eql(u8, method, "terminal.list")) {
            self.rpcList(cli, id_json, params_obj);
            return;
        }
        if (std.mem.eql(u8, method, "terminal.get")) {
            const term = self.needTerminal(cli, id_json, target, true) orelse return;
            self.refreshForeground(term);
            var w = json.Writer.init(self.alloc);
            defer w.deinit();
            term.writeRecordJson(&w) catch return;
            cli.replyRaw(id_json, w.items());
            return;
        }
        if (std.mem.eql(u8, method, "terminal.read")) {
            const term = self.needTerminal(cli, id_json, target, true) orelse return;
            const lines_raw = json.getInt(params_obj, "lines") orelse 0;
            const lines: usize = if (lines_raw > 0) @intCast(lines_raw) else 0;
            const text = term.vt.readText(self.alloc, lines) catch {
                cli.fail(id_json, "internal", "failed to read terminal", -32000);
                return;
            };
            defer self.alloc.free(text);
            var w = json.Writer.init(self.alloc);
            defer w.deinit();
            w.beginObject() catch return;
            w.field("text") catch return;
            w.string(text) catch return;
            w.field("complete") catch return;
            w.boolean(term.history == .current) catch return;
            w.field("how") catch return;
            w.string("screen") catch return;
            w.endObject() catch return;
            cli.replyRaw(id_json, w.items());
            return;
        }
        if (std.mem.eql(u8, method, "terminal.kill")) {
            self.rpcKill(cli, id_json, target, params_obj);
            return;
        }
        if (std.mem.eql(u8, method, "terminal.rm")) {
            self.rpcRm(cli, id_json, target, params_obj);
            return;
        }
        if (std.mem.eql(u8, method, "terminal.keep")) {
            const term = self.needTerminal(cli, id_json, target, false) orelse return;
            const prev_keep = term.meta.keep;
            term.meta.keep = if (params_obj.get("keep")) |kv| switch (kv) {
                .bool => |b| b,
                .null => false,
                .integer => |n| n != 0,
                else => true,
            } else true;
            if (self.store) |*st| {
                self.tryPersistTerm(st, term) catch |err| {
                    term.meta.keep = prev_keep;
                    cli.fail(id_json, mapStoreErrKind(err), st.lastErrMsg(), -32000);
                    return;
                };
            }
            var dw = json.Writer.init(self.alloc);
            defer dw.deinit();
            dw.beginObject() catch return;
            dw.field("keep") catch return;
            dw.boolean(term.meta.keep) catch return;
            dw.endObject() catch return;
            _ = self.bus.emit(.{
                .type_name = "keep",
                .terminal = term.meta.address,
                .data_json = dw.items(),
                .match_info = term.matchInfo(),
            });
            var rw = json.Writer.init(self.alloc);
            defer rw.deinit();
            term.writeRecordJson(&rw) catch return;
            cli.replyRaw(id_json, rw.items());
            return;
        }
        if (std.mem.eql(u8, method, "terminal.label")) {
            self.rpcLabel(cli, id_json, target, params_obj);
            return;
        }
        if (std.mem.eql(u8, method, "terminal.interrupt")) {
            const term = self.needTerminal(cli, id_json, target, false) orelse return;
            const h = term.writableHolder() orelse {
                cli.fail(id_json, "unavailable", "terminal is not connected", -32000);
                return;
            };
            _ = h.sendSignal(@intCast(@backingInt(c.SIG.INT)));
            cli.replyRaw(id_json, "{}");
            return;
        }
        if (std.mem.eql(u8, method, "terminal.attach")) {
            self.rpcAttach(cli, id_json, params_obj);
            return;
        }
        if (std.mem.eql(u8, method, "events.subscribe")) {
            self.rpcSubscribe(cli, id_json, params_obj);
            return;
        }
        if (std.mem.eql(u8, method, "doc.get")) {
            const st = &(self.store orelse {
                cli.fail(id_json, "unavailable", "terminal core is stopped", -32000);
                return;
            });
            const name = json.getString(params_obj, "name") orelse "";
            if (name.len == 0) {
                cli.fail(id_json, "usage", "doc name is required", -32000);
                return;
            }
            var doc = st.getDoc(name) catch |err| {
                cli.fail(id_json, mapStoreErrKind(err), "doc.get failed", -32000);
                return;
            };
            defer doc.deinit(self.alloc);
            var w = json.Writer.init(self.alloc);
            defer w.deinit();
            w.beginObject() catch return;
            w.field("name") catch return;
            w.string(doc.name) catch return;
            w.field("version") catch return;
            w.int(doc.version) catch return;
            w.field("value") catch return;
            w.raw(doc.value_json) catch return;
            w.endObject() catch return;
            cli.replyRaw(id_json, w.items());
            return;
        }
        if (std.mem.eql(u8, method, "doc.set")) {
            const st = &(self.store orelse {
                cli.fail(id_json, "unavailable", "terminal core is stopped", -32000);
                return;
            });
            const name = json.getString(params_obj, "name") orelse "";
            const val = params_obj.get("value") orelse {
                cli.fail(id_json, "usage", "doc name and value are required", -32000);
                return;
            };
            if (name.len == 0) {
                cli.fail(id_json, "usage", "doc name and value are required", -32000);
                return;
            }
            var vw = json.Writer.init(self.alloc);
            defer vw.deinit();
            json.writeValue(&vw, val) catch {
                cli.fail(id_json, "internal", "failed to serialize doc value", -32000);
                return;
            };
            const exp_ver = json.getInt(params_obj, "version");
            const res = st.setDoc(name, vw.items(), exp_ver) catch |err| {
                cli.fail(id_json, mapStoreErrKind(err), "doc.set failed", -32000);
                return;
            };
            switch (res) {
                .conflict => {
                    var msg_buf: [256]u8 = undefined;
                    const msg = std.fmt.bufPrint(&msg_buf, "document \"{s}\" version conflict", .{name}) catch "document version conflict";
                    cli.fail(id_json, "conflict", msg, -32000);
                },
                .ok => |ver| {
                    var w = json.Writer.init(self.alloc);
                    defer w.deinit();
                    w.beginObject() catch return;
                    w.field("name") catch return;
                    w.string(name) catch return;
                    w.field("version") catch return;
                    w.int(ver) catch return;
                    w.endObject() catch return;
                    _ = self.bus.emit(.{
                        .type_name = "doc",
                        .terminal = "",
                        .data_json = w.items(),
                        .doc_name = name,
                    });
                    cli.replyRaw(id_json, w.items());
                },
            }
            return;
        }
        if (std.mem.eql(u8, method, "templates.list")) {
            cli.replyRaw(id_json, "[]");
            return;
        }
        if (std.mem.eql(u8, method, "machine.exec")) {
            self.rpcExec(cli, id_json, params_obj);
            return;
        }

        var msg_buf: [256]u8 = undefined;
        const msg = std.fmt.bufPrint(&msg_buf, "unknown method \"{s}\"", .{method}) catch "unknown method";
        cli.fail(id_json, "unsupported", msg, -32601);
    }

    fn cancelRequest(self: *Server, client_id: u64, req_id_json: []const u8) void {
        var i: usize = 0;
        while (i < self.pending_attaches.items.len) {
            const pa = self.pending_attaches.items[i];
            if (!pa.cancelled and pa.client_id == client_id and std.mem.eql(u8, pa.req_id_json, req_id_json)) {
                if (self.findClientById(client_id)) |cli| {
                    cli.fail(pa.req_id_json, "canceled", "request canceled", -32800);
                }
                if (pa.stage == .wait_status) {
                    pa.cancelled = true;
                    i += 1;
                } else {
                    _ = self.pending_attaches.orderedRemove(i);
                    pa.deinit(self.alloc);
                    self.alloc.destroy(pa);
                }
            } else {
                i += 1;
            }
        }
        i = 0;
        while (i < self.pending_execs.items.len) {
            const pe = self.pending_execs.items[i];
            if (pe.client_id == client_id and std.mem.eql(u8, pe.req_id_json, req_id_json)) {
                _ = self.pending_execs.swapRemove(i);
                if (self.findClientById(client_id)) |cli| {
                    cli.fail(pe.req_id_json, "canceled", "request canceled", -32800);
                }
                self.retireExec(pe);
                pe.deinit(self.alloc);
                self.alloc.destroy(pe);
            } else {
                i += 1;
            }
        }
    }

    /// Tells a holder that no terminal or command needs any more to end, without
    /// making the loop wait for it. Takes over `conn`; without a working one the
    /// holder is found by its socket, if `pid` is still the one that was started.
    fn retireHolder(
        self: *Server,
        conn: ?*hc.HolderConn,
        sock_path: []const u8,
        pid: i32,
        start_token: ?[]const u8,
        remove_files: bool,
    ) void {
        const cn = blk: {
            if (conn) |cn| {
                if (cn.phase != .closed) break :blk cn;
                cn.destroy();
            }
            const alive = pid > 1 and start_token != null and born: {
                var tb: [128]u8 = undefined;
                const now_tok = sys.startToken(pid, &tb) orelse break :born false;
                break :born std.mem.eql(u8, now_tok, start_token.?);
            };
            if (alive) {
                if (hc.HolderConn.connect(self.alloc, sock_path, pid, false, hc.STOP_CLOSE_TIMEOUT_MS)) |cn| break :blk cn else |_| {}
            }
            if (remove_files) removeExecFiles(sock_path);
            return;
        };
        const rh = self.alloc.create(RetiringHolder) catch return cn.destroy();
        rh.* = .{
            .stop = .begin(cn),
            .sock_path = self.alloc.dupe(u8, sock_path) catch {
                self.alloc.destroy(rh);
                return cn.destroy();
            },
            .remove_files = remove_files,
            .deadline_ms = sys.nowMs() + hc.STOP_CLOSE_TIMEOUT_MS,
        };
        self.retiring.append(self.alloc, rh) catch {
            rh.deinit(self.alloc);
            self.alloc.destroy(rh);
        };
    }

    fn retireExec(self: *Server, pe: *PendingExec) void {
        const conn = pe.conn;
        pe.conn = null;
        self.retireHolder(conn, pe.sock_path, pe.holder_pid, pe.start_token, true);
    }

    fn removeExecFiles(sock_path: []const u8) void {
        var sb: [sys.PATH_MAX]u8 = undefined;
        if (sys.bufPrintZ(&sb, "{s}", .{sock_path})) |z| _ = c.unlink(z.ptr) else |_| {}
        hc.removeExitFileForSock(sock_path);
    }

    fn stepRetiring(self: *Server, now: i64) void {
        var i: usize = 0;
        while (i < self.retiring.items.len) {
            const rh = self.retiring.items[i];
            if (rh.stop.active() and now < rh.deadline_ms) {
                i += 1;
                continue;
            }
            _ = self.retiring.swapRemove(i);
            // One that did not end keeps its socket, by which a later core finds it.
            if (rh.stop.state == .over) {
                if (rh.remove_files) removeExecFiles(rh.sock_path);
            } else self.diag.report(.stop, "the holder at {s} did not stop", .{rh.sock_path});
            rh.deinit(self.alloc);
            self.alloc.destroy(rh);
        }
    }

    fn rpcList(self: *Server, cli: *wire.HcClient, id_json: []const u8, p: std.json.ObjectMap) void {
        const state_filter = json.getString(p, "state");
        const label_filter = if (p.get("labels")) |lv| (if (wire.isStringMap(lv)) lv.object else null) else null;

        var w = json.Writer.init(self.alloc);
        defer w.deinit();
        w.beginObject() catch return;
        w.field("terminals") catch return;
        w.beginArray() catch return;
        for (self.terminals.values()) |term| {
            if (state_filter) |sf| {
                if (sf.len > 0 and !std.mem.eql(u8, term.meta.state, sf)) continue;
            }
            if (label_filter) |lf| {
                var ok = true;
                var it = lf.iterator();
                while (it.next()) |e| {
                    const actual = term.meta.labels.get(e.key_ptr.*) orelse {
                        ok = false;
                        break;
                    };
                    if (!std.mem.eql(u8, actual, e.value_ptr.string)) {
                        ok = false;
                        break;
                    }
                }
                if (!ok) continue;
            }
            term.writeRecordJson(&w) catch return;
        }
        w.endArray() catch return;
        w.field("hidden_finished") catch return;
        w.int(0) catch return;
        w.field("machines") catch return;
        w.beginArray() catch return;
        w.endArray() catch return;
        w.endObject() catch return;
        cli.replyRaw(id_json, w.items());
    }

    fn rpcLabel(self: *Server, cli: *wire.HcClient, id_json: []const u8, target: []const u8, p: std.json.ObjectMap) void {
        const term = self.needTerminal(cli, id_json, target, false) orelse return;
        if (p.get("labels")) |lv| {
            if (!wire.isStringMap(lv)) {
                cli.fail(id_json, "usage", "labels must be a string map", -32000);
                return;
            }
        }

        // Clone labels so a SQLite failure (ENOSPC/EROFS) leaves in-memory state unchanged.
        var next_labels: std.StringArrayHashMapUnmanaged([]u8) = .empty;
        var next_owned = true;
        defer if (next_owned) {
            for (next_labels.keys(), next_labels.values()) |k, v| {
                self.alloc.free(k);
                self.alloc.free(v);
            }
            next_labels.deinit(self.alloc);
        };
        for (term.meta.labels.keys(), term.meta.labels.values()) |k, v| {
            const kd = self.alloc.dupe(u8, k) catch return;
            const vd = self.alloc.dupe(u8, v) catch {
                self.alloc.free(kd);
                return;
            };
            next_labels.put(self.alloc, kd, vd) catch {
                self.alloc.free(kd);
                self.alloc.free(vd);
                return;
            };
        }

        if (p.get("labels")) |lv| {
            var it = lv.object.iterator();
            while (it.next()) |e| {
                const k = e.key_ptr.*;
                const v = e.value_ptr.string;
                if (v.len == 0) {
                    if (next_labels.fetchSwapRemove(k)) |old| {
                        self.alloc.free(old.key);
                        self.alloc.free(old.value);
                    }
                } else {
                    if (next_labels.getPtr(k)) |vp| {
                        const dup = self.alloc.dupe(u8, v) catch continue;
                        self.alloc.free(vp.*);
                        vp.* = dup;
                    } else {
                        const kd = self.alloc.dupe(u8, k) catch continue;
                        const vd = self.alloc.dupe(u8, v) catch {
                            self.alloc.free(kd);
                            continue;
                        };
                        next_labels.put(self.alloc, kd, vd) catch {
                            self.alloc.free(kd);
                            self.alloc.free(vd);
                        };
                    }
                }
            }
        }
        if (json.getArray(p, "remove")) |rem| {
            for (rem.items) |elem| {
                if (elem != .string) continue;
                if (next_labels.fetchSwapRemove(elem.string)) |old| {
                    self.alloc.free(old.key);
                    self.alloc.free(old.value);
                }
            }
        }

        const prev_labels = term.meta.labels;
        term.meta.labels = next_labels;
        next_owned = false;
        if (self.store) |*st| {
            self.tryPersistTerm(st, term) catch |err| {
                const failed_labels = term.meta.labels;
                term.meta.labels = prev_labels;
                var fl = failed_labels;
                for (fl.keys(), fl.values()) |k, v| {
                    self.alloc.free(k);
                    self.alloc.free(v);
                }
                fl.deinit(self.alloc);
                cli.fail(id_json, mapStoreErrKind(err), st.lastErrMsg(), -32000);
                return;
            };
        }
        var old_l = prev_labels;
        for (old_l.keys(), old_l.values()) |k, v| {
            self.alloc.free(k);
            self.alloc.free(v);
        }
        old_l.deinit(self.alloc);

        var rw = json.Writer.init(self.alloc);
        defer rw.deinit();
        term.writeRecordJson(&rw) catch return;

        var dw = json.Writer.init(self.alloc);
        defer dw.deinit();
        dw.beginObject() catch return;
        dw.field("labels") catch return;
        dw.beginObject() catch return;
        for (term.meta.labels.keys(), term.meta.labels.values()) |k, v| {
            dw.field(k) catch return;
            dw.string(v) catch return;
        }
        dw.endObject() catch return;
        dw.field("record") catch return;
        dw.raw(rw.items()) catch return;
        dw.endObject() catch return;
        _ = self.bus.emit(.{
            .type_name = "labels",
            .terminal = term.meta.address,
            .data_json = dw.items(),
            .match_info = term.matchInfo(),
        });
        cli.replyRaw(id_json, rw.items());
    }

    fn rpcRun(self: *Server, cli: *wire.HcClient, id_json: []const u8, p: std.json.ObjectMap) void {
        const st = &(self.store orelse {
            cli.fail(id_json, "unavailable", "terminal core is stopped", -32000);
            return;
        });

        // Parse argv / line / defaultShell.
        var argv_owned: [][]u8 = undefined;
        if (json.getArray(p, "argv")) |arr| {
            if (arr.items.len > 0) {
                for (arr.items) |elem| {
                    if (elem != .string or std.mem.indexOfScalar(u8, elem.string, 0) != null) {
                        cli.fail(id_json, "usage", "invalid argv", -32000);
                        return;
                    }
                }
                if (arr.items[0].string.len == 0) {
                    cli.fail(id_json, "usage", "invalid argv", -32000);
                    return;
                }
                argv_owned = self.alloc.alloc([]u8, arr.items.len) catch return;
                var filled: usize = 0;
                for (arr.items, 0..) |elem, i| {
                    argv_owned[i] = self.alloc.dupe(u8, elem.string) catch {
                        for (argv_owned[0..filled]) |s| self.alloc.free(s);
                        self.alloc.free(argv_owned);
                        return;
                    };
                    filled = i + 1;
                }
            } else {
                argv_owned = proc.defaultShell(self.alloc, self.cfg.home) catch return;
            }
        } else if (json.getString(p, "line")) |line| {
            if (std.mem.indexOfScalar(u8, line, 0) != null) {
                cli.fail(id_json, "usage", "invalid line", -32000);
                return;
            }
            argv_owned = self.alloc.alloc([]u8, 3) catch return;
            argv_owned[0] = self.alloc.dupe(u8, "/bin/sh") catch {
                self.alloc.free(argv_owned);
                return;
            };
            argv_owned[1] = self.alloc.dupe(u8, "-c") catch {
                self.alloc.free(argv_owned[0]);
                self.alloc.free(argv_owned);
                return;
            };
            argv_owned[2] = self.alloc.dupe(u8, line) catch {
                self.alloc.free(argv_owned[0]);
                self.alloc.free(argv_owned[1]);
                self.alloc.free(argv_owned);
                return;
            };
        } else {
            argv_owned = proc.defaultShell(self.alloc, self.cfg.home) catch return;
        }
        var argv_freed = false;
        defer if (!argv_freed) {
            for (argv_owned) |s| self.alloc.free(s);
            self.alloc.free(argv_owned);
        };

        var labels: std.StringArrayHashMapUnmanaged([]u8) = .empty;
        var labels_freed = false;
        defer if (!labels_freed) {
            for (labels.keys(), labels.values()) |k, v| {
                self.alloc.free(k);
                self.alloc.free(v);
            }
            labels.deinit(self.alloc);
        };
        if (p.get("labels")) |lv| {
            if (lv != .null) {
                if (!wire.isStringMap(lv)) {
                    cli.fail(id_json, "usage", "labels must be a string map", -32000);
                    return;
                }
                var it = lv.object.iterator();
                while (it.next()) |e| {
                    const kd = self.alloc.dupe(u8, e.key_ptr.*) catch return;
                    const vd = self.alloc.dupe(u8, e.value_ptr.string) catch {
                        self.alloc.free(kd);
                        return;
                    };
                    labels.put(self.alloc, kd, vd) catch {
                        self.alloc.free(kd);
                        self.alloc.free(vd);
                        return;
                    };
                }
            }
        }

        var env_ov: std.StringArrayHashMapUnmanaged([]const u8) = .empty;
        defer env_ov.deinit(self.alloc);
        self.setTerminalDefaults(&env_ov) catch return;
        if (p.get("env")) |ev| {
            if (ev != .null) {
                if (!wire.isStringMap(ev)) {
                    cli.fail(id_json, "usage", "env must be a string map", -32000);
                    return;
                }
                var it = ev.object.iterator();
                while (it.next()) |e| {
                    env_ov.put(self.alloc, e.key_ptr.*, e.value_ptr.string) catch return;
                }
            }
        }

        const size_obj = json.getObject(p, "size");
        const raw_cols = (if (size_obj) |so| json.getInt(so, "cols") else null) orelse json.getInt(p, "cols") orelse 80;
        const raw_rows = (if (size_obj) |so| json.getInt(so, "rows") else null) orelse json.getInt(p, "rows") orelse 24;
        const cols: u16 = @intCast(@max(1, @min(65535, if (raw_cols == 0) 80 else raw_cols)));
        const rows: u16 = @intCast(@max(1, @min(65535, if (raw_rows == 0) 24 else raw_rows)));
        if (!proto.validGrid(cols, rows)) {
            cli.fail(id_json, "usage", "terminal grid too large", -32000);
            return;
        }

        const name_opt: ?[]const u8 = blk: {
            if (json.getString(p, "name")) |n| {
                if (n.len > 0) break :blk n;
            }
            break :blk null;
        };
        if (name_opt) |nm| {
            for (self.terminals.values()) |t| {
                if (!std.mem.eql(u8, t.meta.state, "finished")) {
                    if (t.meta.name) |tn| {
                        if (std.mem.eql(u8, tn, nm)) {
                            var mb: [256]u8 = undefined;
                            const msg = std.fmt.bufPrint(&mb, "name \"{s}\" is already taken", .{nm}) catch "name is already taken";
                            cli.fail(id_json, "name_taken", msg, -32000);
                            return;
                        }
                    }
                }
            }
            for (self.pending_runs.items) |pr| {
                if (pr.provisional.name) |pn| {
                    if (std.mem.eql(u8, pn, nm)) {
                        var mb: [256]u8 = undefined;
                        const msg = std.fmt.bufPrint(&mb, "name \"{s}\" is already taken", .{nm}) catch "name is already taken";
                        cli.fail(id_json, "name_taken", msg, -32000);
                        return;
                    }
                }
            }
        }

        const cwd_str = blk: {
            if (json.getString(p, "cwd")) |c_s| {
                if (c_s.len > 0) break :blk c_s;
            }
            break :blk self.cfg.home;
        };
        const no_parent = json.getBool(p, "no_parent") orelse false;
        const parent_opt: ?[]const u8 = if (no_parent) null else blk: {
            if (json.getString(p, "parent")) |ps| {
                if (ps.len > 0) break :blk ps;
            }
            break :blk null;
        };
        const keep = json.getBool(p, "keep") orelse false;
        const auto_rm = json.getBool(p, "rm") orelse false;

        const address = st.nextAddress() catch |err| {
            cli.fail(id_json, mapStoreErrKind(err), "failed to allocate address", -32000);
            return;
        };
        defer self.alloc.free(address);

        const sock_path = std.fmt.allocPrint(self.alloc, "{s}/{s}.sock", .{ self.cfg.pty_dir, address }) catch return;
        defer self.alloc.free(sock_path);

        var provisional: store_mod.PersistedTerminal = .{
            .address = &.{},
            .state = &.{},
            .cwd = &.{},
            .cols = cols,
            .rows = rows,
            .created_ms = sys.wallMs(),
            .pid = 0,
            .title = &.{},
            .keep = keep,
        };
        var prov_owned = true;
        defer if (prov_owned) provisional.deinit(self.alloc);
        provisional.argv = argv_owned;
        argv_freed = true;
        provisional.labels = labels;
        labels_freed = true;
        provisional.address = self.alloc.dupe(u8, address) catch return;
        if (name_opt) |nm| provisional.name = self.alloc.dupe(u8, nm) catch return;
        provisional.sock_path = self.alloc.dupe(u8, sock_path) catch return;
        provisional.state = self.alloc.dupe(u8, "live") catch return;
        provisional.cwd = self.alloc.dupe(u8, cwd_str) catch return;
        if (parent_opt) |po| provisional.parent = self.alloc.dupe(u8, po) catch return;
        provisional.title = self.alloc.dupe(u8, "") catch return;

        // Pre-register BEFORE spawning holder: fail immediately on SQLITE_FULL / ENOSPC!
        st.upsertTerminal(&provisional) catch |err| {
            cli.fail(id_json, mapStoreErrKind(err), st.lastErrMsg(), -32000);
            return;
        };
        var db_row_owned = true;
        defer if (db_row_owned) {
            self.deleteRow(address) catch {};
        };

        env_ov.put(self.alloc, "HC_TERMINAL_SOCKET", self.cfg.sock_path) catch return;
        env_ov.put(self.alloc, "HC_TERMINAL_ID", address) catch return;

        const argv_slices = self.alloc.alloc([]const u8, provisional.argv.?.len) catch return;
        defer self.alloc.free(argv_slices);
        for (provisional.argv.?, 0..) |s, i| argv_slices[i] = s;

        const spawner = hc.HolderSpawner.start(self.alloc, .{
            .holder_bin = self.cfg.holder_bin,
            .sock_path = sock_path,
            .argv = argv_slices,
            .cols = cols,
            .rows = rows,
            .cwd = cwd_str,
            .terminal = true,
            .ring_bytes = self.cfg.ring_bytes,
            .exit_grace_ms = self.cfg.exit_grace_ms,
            .keep_env_prefix = self.cfg.keep_env_prefix,
            .env_overrides = &env_ov,
        }, hc.DEFAULT_TIMEOUT_MS) catch |err| {
            cli.fail(id_json, "spawn_failed", @errorName(err), -32000);
            return;
        };

        const pr = self.alloc.create(PendingRun) catch {
            spawner.destroy();
            return;
        };
        const run_id = self.next_run_id;
        self.next_run_id += 1;
        pr.* = .{
            .id = run_id,
            .client_id = cli.id,
            .req_id_json = self.alloc.dupe(u8, id_json) catch {
                spawner.destroy();
                self.alloc.destroy(pr);
                return;
            },
            .address = self.alloc.dupe(u8, address) catch {
                spawner.destroy();
                self.alloc.free(pr.req_id_json);
                self.alloc.destroy(pr);
                return;
            },
            .sock_path = self.alloc.dupe(u8, sock_path) catch {
                spawner.destroy();
                self.alloc.free(pr.req_id_json);
                self.alloc.free(pr.address);
                self.alloc.destroy(pr);
                return;
            },
            .provisional = provisional,
            .auto_rm = auto_rm,
            .spawner = spawner,
            .deadline_ms = sys.nowMs() + hc.DEFAULT_TIMEOUT_MS,
        };
        prov_owned = false;
        self.pending_runs.append(self.alloc, pr) catch {
            pr.deinit(self.alloc);
            self.alloc.destroy(pr);
            return;
        };
        db_row_owned = false;
    }

    fn stepPendingRuns(self: *Server, now: i64) void {
        var i: usize = 0;
        while (i < self.pending_runs.items.len) {
            const pr = self.pending_runs.items[i];
            switch (pr.phase) {
                .spawning => {
                    const sp = pr.spawner.?;
                    const res = sp.pollStatus(now) catch {
                        self.failPendingRun(i, "spawn_failed", "internal spawn error");
                        continue;
                    };
                    switch (res) {
                        .pending => {
                            i += 1;
                            continue;
                        },
                        .failed => |*f| {
                            var fm = f.*;
                            defer fm.deinit(self.alloc);
                            self.failPendingRun(i, fm.kind, fm.message);
                            continue;
                        },
                        .ready => |r| {
                            pr.holder_pid = r.holder_pid;
                            pr.start_token = r.start_token;
                            sp.destroy();
                            pr.spawner = null;
                            const rem = @max(@as(i64, 250), pr.deadline_ms - now);
                            const conn = hc.HolderConn.connect(self.alloc, pr.sock_path, pr.holder_pid, false, rem) catch {
                                self.failPendingRun(i, "spawn_failed", "failed to connect to holder");
                                continue;
                            };
                            pr.conn = conn;
                            pr.phase = .connecting;
                            if (conn.phase == .closed) {
                                self.failPendingRun(i, "spawn_failed", conn.fail_reason orelse "holder closed before HELLO");
                                continue;
                            }
                            i += 1;
                        },
                    }
                },
                .connecting => {
                    const conn = pr.conn.?;
                    if ((conn.phase == .connecting or conn.phase == .await_hello) and now >= conn.connect_deadline_ms) {
                        conn.failWith("timed out waiting for HELLO");
                    }
                    if (conn.phase == .closed) {
                        self.failPendingRun(i, "spawn_failed", conn.fail_reason orelse "holder closed before HELLO");
                        continue;
                    }
                    if (conn.phase == .ready) {
                        _ = self.pending_runs.swapRemove(i);
                        self.completePendingRun(pr);
                        continue;
                    }
                    i += 1;
                },
            }
        }
    }

    fn failPendingRun(self: *Server, idx: usize, kind: []const u8, msg: []const u8) void {
        const pr = self.pending_runs.swapRemove(idx);
        defer {
            pr.deinit(self.alloc);
            self.alloc.destroy(pr);
        }
        self.abandonRun(pr);
        if (self.findClientById(pr.client_id)) |cli| {
            cli.fail(pr.req_id_json, kind, msg, -32000);
        }
    }

    fn abandonRun(self: *Server, pr: *PendingRun) void {
        self.deleteRow(pr.address) catch {};
        const conn = pr.conn;
        pr.conn = null;
        self.retireHolder(conn, pr.sock_path, pr.holder_pid, pr.start_token, false);
    }

    /// Records the started terminal, which takes `pr.provisional` over.
    fn registerRun(self: *Server, pr: *PendingRun, info: hc.HolderInfo) !*ManagedTerminal {
        const st = &(self.store orelse return error.CoreStopped);
        pr.provisional.cols = info.cols;
        pr.provisional.rows = info.rows;
        pr.provisional.pid = info.pid;
        try st.upsertTerminal(&pr.provisional);
        try self.terminals.ensureUnusedCapacity(self.alloc, 1);
        const key = try self.alloc.dupe(u8, pr.address);
        errdefer self.alloc.free(key);
        const term = try ManagedTerminal.create(self.alloc, pr.provisional, pr.auto_rm);
        pr.provisional = .{ .address = &.{}, .state = &.{}, .cwd = &.{}, .title = &.{} };
        self.terminals.putAssumeCapacity(key, term);
        return term;
    }

    fn completePendingRun(self: *Server, pr: *PendingRun) void {
        defer {
            pr.deinit(self.alloc);
            self.alloc.destroy(pr);
        }
        const conn = pr.conn.?;
        const term = self.registerRun(pr, conn.info) catch |err| {
            if (self.findClientById(pr.client_id)) |cli| cli.fail(pr.req_id_json, mapStoreErrKind(err), "failed to record the terminal", -32000);
            self.abandonRun(pr);
            return;
        };
        pr.conn = null;

        if (conn.exit_info == null) {
            term.foreground = proc.resolveForeground(self.alloc, term.meta.pid, term.meta.cwd, term.meta.argv) catch null;
        }

        var w = json.Writer.init(self.alloc);
        defer w.deinit();
        term.writeRecordJson(&w) catch {};
        _ = self.bus.emit(.{
            .type_name = "created",
            .terminal = term.meta.address,
            .data_json = w.items(),
            .match_info = term.matchInfo(),
        });
        if (self.findClientById(pr.client_id)) |cli| {
            cli.replyRaw(pr.req_id_json, w.items());
        }
        self.bindHolder(term, conn);
    }

    fn recordTermination(self: *Server, term: *ManagedTerminal, sig: ?i32) !void {
        if (term.meta.reason) |r| {
            if (std.mem.eql(u8, r, "stop_requested")) return;
        }
        const st = &(self.store orelse return error.CoreStopped);
        if (term.meta.keep) {
            try st.recordTermination(term.meta.address, term.meta.pid orelse 0, term.meta.created_ms, sig);
        }
        try term.setReason(if (sig == null) "stop_requested" else "signal_requested");
        term.meta.signal = sig;
    }

    fn startKillLiveHolder(
        self: *Server,
        cli: *wire.HcClient,
        id_json: []const u8,
        term: *ManagedTerminal,
        holder: *hc.HolderConn,
        remove_after: bool,
    ) void {
        self.recordTermination(term, null) catch |err| {
            cli.fail(id_json, mapStoreErrKind(err), "failed to record termination", -32000);
            return;
        };
        term.stop_requested = true;
        _ = holder.sendStop();
        const ps = self.alloc.create(PendingStop) catch return;
        ps.* = .{
            .client_id = cli.id,
            .req_id_json = self.alloc.dupe(u8, id_json) catch {
                self.alloc.destroy(ps);
                return;
            },
            .term_addr = self.alloc.dupe(u8, term.meta.address) catch {
                self.alloc.free(ps.req_id_json);
                self.alloc.destroy(ps);
                return;
            },
            .term_ptr = term,
            .holder_ptr = holder,
            .remove_after = remove_after,
            .deadline_ms = sys.nowMs() + hc.STOP_CLOSE_TIMEOUT_MS,
        };
        self.pending_stops.append(self.alloc, ps) catch {
            ps.deinit(self.alloc);
            self.alloc.destroy(ps);
        };
    }

    fn stepPendingStops(self: *Server, now: i64) void {
        var i: usize = 0;
        while (i < self.pending_stops.items.len) {
            const ps = self.pending_stops.items[i];
            const cur = self.terminals.get(ps.term_addr);
            const still_live = cur != null and cur.? == ps.term_ptr and std.mem.eql(u8, cur.?.meta.state, "live");
            const holder_done = !still_live or cur.?.holder != ps.holder_ptr or ps.holder_ptr.phase == .closed;
            if (!holder_done and now < ps.deadline_ms) {
                i += 1;
                continue;
            }
            _ = self.pending_stops.swapRemove(i);
            defer {
                ps.deinit(self.alloc);
                self.alloc.destroy(ps);
            }

            if (still_live) {
                const term = cur.?;
                if (term.holder == ps.holder_ptr) {
                    const ex = ps.holder_ptr.exit_info;
                    self.finishTerminal(term, holderExit(&term.meta, ex));
                }
            }
            const failure: ?anyerror = failed: {
                if (!ps.remove_after) break :failed null;
                // Finishing removes an auto-rm terminal; the address may be another's by now.
                const t = self.terminals.get(ps.term_addr) orelse break :failed null;
                if (t != ps.term_ptr) break :failed null;
                self.deleteRow(t.meta.address) catch |err| break :failed err;
                self.dropTerminal(t);
                break :failed null;
            };
            if (self.findClientById(ps.client_id)) |cli| {
                if (failure) |err| failRemove(cli, ps.req_id_json, err) else cli.replyRaw(ps.req_id_json, "{}");
            }
        }
    }

    fn rpcKill(self: *Server, cli: *wire.HcClient, id_json: []const u8, target: []const u8, p: std.json.ObjectMap) void {
        const term = self.needTerminal(cli, id_json, target, false) orelse return;
        if (!std.mem.eql(u8, term.meta.state, "live")) {
            cli.replyRaw(id_json, "{}");
            return;
        }
        const h = term.writableHolder() orelse {
            cli.fail(id_json, "unavailable", "terminal is not connected", -32000);
            return;
        };
        if (json.getString(p, "signal")) |sig_name| {
            if (sig_name.len > 0) {
                const signo = sys.signalNumberFromName(sig_name) orelse {
                    var mb: [128]u8 = undefined;
                    const msg = std.fmt.bufPrint(&mb, "unsupported signal \"{s}\"", .{sig_name}) catch "unsupported signal";
                    cli.fail(id_json, "usage", msg, -32000);
                    return;
                };
                self.recordTermination(term, signo) catch |err| {
                    cli.fail(id_json, mapStoreErrKind(err), "failed to record termination", -32000);
                    return;
                };
                _ = h.sendSignal(signo);
                cli.replyRaw(id_json, "{}");
                return;
            }
        }
        self.startKillLiveHolder(cli, id_json, term, h, false);
    }

    fn rpcRm(self: *Server, cli: *wire.HcClient, id_json: []const u8, target: []const u8, p: std.json.ObjectMap) void {
        const term = self.needTerminal(cli, id_json, target, false) orelse return;
        if (std.mem.eql(u8, term.meta.state, "live")) {
            if (!(json.getBool(p, "force") orelse false)) {
                var mb: [128]u8 = undefined;
                const msg = std.fmt.bufPrint(&mb, "terminal {s} is still live", .{term.meta.address}) catch "terminal is still live";
                cli.fail(id_json, "conflict", msg, -32000);
                return;
            }
            const h = term.writableHolder() orelse {
                cli.fail(id_json, "unavailable", "terminal is not connected", -32000);
                return;
            };
            self.startKillLiveHolder(cli, id_json, term, h, true);
            return;
        }
        self.deleteRow(term.meta.address) catch |err| return failRemove(cli, id_json, err);
        self.dropTerminal(term);
        cli.replyRaw(id_json, "{}");
    }

    fn failRemove(cli: *wire.HcClient, id_json: []const u8, err: anyerror) void {
        cli.fail(id_json, mapStoreErrKind(err), "failed to delete the terminal's record", -32000);
    }

    fn rpcAttach(self: *Server, cli: *wire.HcClient, id_json: []const u8, p: std.json.ObjectMap) void {
        const target = json.getString(p, "terminal") orelse "";
        const term = self.needTerminal(cli, id_json, target, false) orelse return;
        const h = term.writableHolder() orelse {
            cli.fail(id_json, "unavailable", "terminal is not connected", -32000);
            return;
        };

        var sync_mode: output_mod.SyncMode = .none;
        var sync_owned = true;
        defer if (sync_owned) sync_mode.deinit(self.alloc);
        if (h.info.snapshot) {
            if (p.get("sync")) |sv| {
                if (sv != .null) {
                    const parsed = (wire.parseSyncParam(self.alloc, sv) catch null) orelse {
                        cli.fail(id_json, "usage", "invalid terminal cursor", -32000);
                        return;
                    };
                    sync_mode = parsed;
                }
            }
        }

        const observe = json.getBool(p, "observe") orelse false;
        const resize_notifications = json.getBool(p, "resize_notifications") orelse false;
        const resumed = json.getBool(p, "resumed") orelse false;
        const raw_hist = json.getInt(p, "history") orelse 0;
        const history: usize = if (raw_hist > 0) @intCast(raw_hist) else 0;
        const req_cols = json.getInt(p, "cols") orelse 0;
        const req_rows = json.getInt(p, "rows") orelse 0;

        if (!observe and req_cols > 0 and req_rows > 0) {
            if (req_cols > 65535 or req_rows > 65535 or !proto.validGrid(@intCast(req_cols), @intCast(req_rows))) {
                cli.fail(id_json, "usage", "terminal grid too large", -32000);
                return;
            }
            if (json.getObject(p, "display")) |dobj| {
                if (wire.encodeDisplayFacts(dobj)) |bytes| _ = h.sendDisplay(&bytes);
            }
            self.resizeTerminal(term, @intCast(req_cols), @intCast(req_rows));
        }

        if (!h.info.snapshot) {
            sync_owned = false;
            self.finishAttach(cli, id_json, term, observe, resize_notifications, history, sync_mode, resumed);
            return;
        }

        if (!h.sendStatus()) {
            cli.fail(id_json, "unavailable", "holder disconnected while attaching", -32000);
            return;
        }

        const pa = self.alloc.create(PendingAttach) catch return;
        pa.* = .{
            .client_id = cli.id,
            .req_id_json = self.alloc.dupe(u8, id_json) catch {
                self.alloc.destroy(pa);
                return;
            },
            .term_addr = self.alloc.dupe(u8, term.meta.address) catch {
                self.alloc.free(pa.req_id_json);
                self.alloc.destroy(pa);
                return;
            },
            .holder_ptr = h,
            .observe = observe,
            .resize_notifications = resize_notifications,
            .history = history,
            .sync_mode = sync_mode,
            .resumed = resumed,
            .deadline_ms = sys.nowMs() + hc.DEFAULT_TIMEOUT_MS,
        };
        sync_owned = false;
        self.pending_attaches.append(self.alloc, pa) catch {
            pa.deinit(self.alloc);
            self.alloc.destroy(pa);
        };
    }

    fn checkAttachBarriers(self: *Server, term: *ManagedTerminal, conn: *hc.HolderConn) void {
        var i: usize = 0;
        while (i < self.pending_attaches.items.len) {
            const pa = self.pending_attaches.items[i];
            if (pa.holder_ptr != conn or pa.stage != .wait_seq or conn.delivered < pa.target_seq) {
                i += 1;
                continue;
            }
            _ = self.pending_attaches.orderedRemove(i);
            if (!pa.cancelled) {
                if (self.findClientById(pa.client_id)) |cli| {
                    if (term.writableHolder() == conn) {
                        self.finishAttach(cli, pa.req_id_json, term, pa.observe, pa.resize_notifications, pa.history, pa.sync_mode, pa.resumed);
                        pa.sync_mode = .none;
                    } else {
                        cli.fail(pa.req_id_json, "unavailable", "terminal changed while attaching", -32000);
                    }
                }
            }
            pa.deinit(self.alloc);
            self.alloc.destroy(pa);
        }
    }

    fn failAttachesForHolder(self: *Server, conn: *hc.HolderConn, kind: []const u8, msg: []const u8) void {
        var i: usize = 0;
        while (i < self.pending_attaches.items.len) {
            const pa = self.pending_attaches.items[i];
            if (pa.holder_ptr == conn) {
                _ = self.pending_attaches.orderedRemove(i);
                if (!pa.cancelled) {
                    if (self.findClientById(pa.client_id)) |cli| cli.fail(pa.req_id_json, kind, msg, -32000);
                }
                pa.deinit(self.alloc);
                self.alloc.destroy(pa);
            } else {
                i += 1;
            }
        }
    }

    fn checkAttachTimeouts(self: *Server, now: i64) void {
        var i: usize = 0;
        while (i < self.pending_attaches.items.len) {
            const pa = self.pending_attaches.items[i];
            if (now < pa.deadline_ms) {
                i += 1;
                continue;
            }
            const stalled_holder = pa.holder_ptr;
            const addr = self.alloc.dupe(u8, pa.term_addr) catch {
                i += 1;
                continue;
            };
            defer self.alloc.free(addr);
            // Trigger holder protocol failure so every attach waiting on this stalled holder releases cleanly.
            self.failAttachesForHolder(stalled_holder, "unavailable", "holder synchronization timed out");
            if (self.terminals.get(addr)) |t| {
                if (t.holder == stalled_holder) {
                    stalled_holder.failWith("synchronization timed out");
                    self.handleHolderClosedUnexpected(t, stalled_holder);
                }
            }
            i = 0;
        }
    }

    fn finishAttach(
        self: *Server,
        cli: *wire.HcClient,
        id_json: []const u8,
        term: *ManagedTerminal,
        observe: bool,
        resize_notifications: bool,
        history: usize,
        sync_mode_in: output_mod.SyncMode,
        resumed: bool,
    ) void {
        var sync_mode = sync_mode_in;
        defer sync_mode.deinit(self.alloc);

        const channel = cli.next_channel;
        cli.next_channel += 1;

        const stream = output_mod.CreditStream.create(
            self.alloc,
            channel,
            term.meta.address,
            observe,
            resize_notifications,
            history,
            sync_mode,
            resumed,
            &term.output,
            cli.frameSink(),
        ) catch {
            cli.fail(id_json, "internal", "failed to create stream", -32000);
            return;
        };
        cli.streams.put(self.alloc, channel, stream) catch {
            stream.destroy();
            return;
        };
        term.streams.append(self.alloc, stream) catch {
            _ = cli.streams.swapRemove(channel);
            stream.destroy();
            return;
        };

        var w = json.Writer.init(self.alloc);
        defer w.deinit();
        w.beginObject() catch return;
        w.field("channel") catch return;
        w.uint(channel) catch return;
        w.field("terminal") catch return;
        term.writeRecordJson(&w) catch return;
        w.field("automatic_input") catch return;
        w.boolean(true) catch return;
        w.field("resize_notifications") catch return;
        w.boolean(resize_notifications) catch return;
        if (sync_mode.isSync()) {
            w.field("epoch") catch return;
            w.string(term.output.epochSlice()) catch return;
        }
        w.endObject() catch return;
        cli.replyRaw(id_json, w.items());

        if (stream.flush(&term.output, &term.vt)) {
            self.detachStream(term, stream);
        }
    }

    fn rpcSubscribe(self: *Server, cli: *wire.HcClient, id_json: []const u8, p: std.json.ObjectMap) void {
        var filter: events_mod.SubscribeFilter = .{};
        var filter_owned = true;
        defer if (filter_owned) filter.deinit(self.alloc);

        if (json.getString(p, "terminal")) |t| {
            if (t.len > 0) {
                const resolved = if (self.resolveTerminal(t)) |m| m.meta.address else t;
                filter.terminal = self.alloc.dupe(u8, resolved) catch return;
            }
        }
        if (json.getString(p, "children_of")) |co| {
            if (co.len > 0) filter.children_of = self.alloc.dupe(u8, co) catch return;
        }
        if (p.get("labels")) |lv| {
            if (wire.isStringMap(lv)) {
                var it = lv.object.iterator();
                while (it.next()) |e| {
                    const kd = self.alloc.dupe(u8, e.key_ptr.*) catch return;
                    const vd = self.alloc.dupe(u8, e.value_ptr.string) catch {
                        self.alloc.free(kd);
                        return;
                    };
                    filter.labels.put(self.alloc, kd, vd) catch {
                        self.alloc.free(kd);
                        self.alloc.free(vd);
                        return;
                    };
                }
            }
        }
        if (json.getArray(p, "docs")) |da| {
            var all_str = true;
            for (da.items) |elem| {
                if (elem != .string) {
                    all_str = false;
                    break;
                }
            }
            if (all_str) {
                const docs = self.alloc.alloc([]u8, da.items.len) catch return;
                var filled: usize = 0;
                for (da.items, 0..) |elem, idx| {
                    docs[idx] = self.alloc.dupe(u8, elem.string) catch {
                        for (docs[0..filled]) |d| self.alloc.free(d);
                        self.alloc.free(docs);
                        return;
                    };
                    filled = idx + 1;
                }
                filter.docs = docs;
            }
        }

        const channel = cli.next_channel;
        cli.next_channel += 1;
        const seq = self.bus.seq;

        // Build snapshot before handing filter ownership to EventSubscription.
        var w = json.Writer.init(self.alloc);
        defer w.deinit();
        w.beginObject() catch return;
        w.field("channel") catch return;
        w.uint(channel) catch return;
        w.field("seq") catch return;
        w.uint(seq) catch return;
        w.field("terminals") catch return;
        writeFilteredTerminalsCb(self, &filter, &w) catch return;
        w.endObject() catch return;

        const sub = self.bus.subscribe(channel, filter, cli.frameSink()) catch return;
        filter_owned = false;
        cli.subs.put(self.alloc, channel, sub) catch {
            self.bus.remove(sub);
            sub.destroy();
            return;
        };
        cli.replyRaw(id_json, w.items());
    }

    // ------------------------------------------------------------------
    // Non-blocking machine.exec
    // ------------------------------------------------------------------

    fn rpcExec(self: *Server, cli: *wire.HcClient, id_json: []const u8, p: std.json.ObjectMap) void {
        const arr = json.getArray(p, "argv") orelse {
            cli.fail(id_json, "usage", "argv is required", -32000);
            return;
        };
        if (arr.items.len == 0) {
            cli.fail(id_json, "usage", "argv is required", -32000);
            return;
        }
        const argv_slices = self.alloc.alloc([]const u8, arr.items.len) catch return;
        defer self.alloc.free(argv_slices);
        for (arr.items, 0..) |elem, idx| {
            if (elem != .string) {
                cli.fail(id_json, "usage", "argv is required", -32000);
                return;
            }
            argv_slices[idx] = elem.string;
        }

        const raw_timeout = json.getInt(p, "timeout") orelse 10;
        const timeout_sec = @max(@as(i64, 1), @min(@as(i64, 60), if (raw_timeout == 0) 10 else raw_timeout));
        const timeout_ms = timeout_sec * 1000;

        _ = sys.mkdirP0700(self.cfg.exec_dir);
        const id_num = self.exec_counter;
        self.exec_counter += 1;
        const sock_path = std.fmt.allocPrint(self.alloc, "{s}/{d}-{d}.sock", .{ self.cfg.exec_dir, c.getpid(), id_num }) catch return;

        var env_ov: std.StringArrayHashMapUnmanaged([]const u8) = .empty;
        defer env_ov.deinit(self.alloc);
        const spawner = hc.HolderSpawner.start(self.alloc, .{
            .holder_bin = self.cfg.holder_bin,
            .sock_path = sock_path,
            .argv = argv_slices,
            .cols = 200,
            .rows = 50,
            .cwd = self.cfg.home,
            .terminal = false,
            .exit_grace_ms = 2000,
            .keep_env_prefix = self.cfg.keep_env_prefix,
            .env_overrides = &env_ov,
        }, @min(timeout_ms, hc.DEFAULT_TIMEOUT_MS)) catch {
            self.alloc.free(sock_path);
            cli.replyRaw(id_json, "{\"code\":null,\"stdout\":\"\",\"stderr\":\"\",\"timed_out\":false}");
            return;
        };

        const pe = self.alloc.create(PendingExec) catch {
            spawner.destroy();
            self.alloc.free(sock_path);
            return;
        };
        pe.* = .{
            .id = id_num,
            .client_id = cli.id,
            .req_id_json = self.alloc.dupe(u8, id_json) catch {
                spawner.destroy();
                self.alloc.free(sock_path);
                self.alloc.destroy(pe);
                return;
            },
            .sock_path = sock_path,
            .spawner = spawner,
            .deadline_ms = sys.nowMs() + timeout_ms,
        };
        self.pending_execs.append(self.alloc, pe) catch {
            pe.deinit(self.alloc);
            self.alloc.destroy(pe);
        };
    }

    fn onExecHolderFrame(pe: *PendingExec, conn: *hc.HolderConn, frame: hc.HolderFrame) void {
        _ = conn;
        switch (frame) {
            .data => |d| {
                if (d.bytes.len == 0 or d.seq < @as(u64, d.bytes.len)) return;
                const chunk_start = d.seq - @as(u64, d.bytes.len);
                if (pe.phase == .running) {
                    var chunk = d.bytes;
                    if (pe.live_first_start == null) {
                        pe.live_first_start = chunk_start;
                    } else if (d.seq <= pe.live_last_seq) {
                        return;
                    } else if (chunk_start < pe.live_last_seq) {
                        chunk = d.bytes[@intCast(pe.live_last_seq - chunk_start)..];
                    }
                    pe.live_last_seq = d.seq;
                    const room = EXEC_MAX_STDOUT_BYTES -| pe.live_out.items.len;
                    if (room > 0) {
                        pe.live_out.appendSlice(pe.conn.?.alloc, chunk[0..@min(chunk.len, room)]) catch {};
                    }
                } else if (pe.phase == .replaying) {
                    const alloc = pe.conn.?.alloc;
                    if (pe.live_first_start == null) {
                        var chunk = d.bytes;
                        if (d.seq <= pe.prefix_last_seq) return;
                        if (chunk_start < pe.prefix_last_seq) chunk = d.bytes[@intCast(pe.prefix_last_seq - chunk_start)..];
                        pe.prefix_last_seq = d.seq;
                        const room = EXEC_MAX_STDOUT_BYTES -| pe.prefix_out.items.len;
                        if (room > 0) pe.prefix_out.appendSlice(alloc, chunk[0..@min(chunk.len, room)]) catch {};
                    } else {
                        const lfs = pe.live_first_start.?;
                        if (chunk_start < lfs) {
                            const end = @min(d.seq, lfs);
                            const from = @max(chunk_start, pe.prefix_last_seq);
                            if (end > from) {
                                const slice = d.bytes[@intCast(from - chunk_start)..@intCast(end - chunk_start)];
                                pe.prefix_last_seq = end;
                                const room = EXEC_MAX_STDOUT_BYTES -| pe.prefix_out.items.len;
                                if (room > 0) pe.prefix_out.appendSlice(alloc, slice[0..@min(slice.len, room)]) catch {};
                            }
                        }
                        if (d.seq > pe.live_last_seq) {
                            const from = @max(chunk_start, pe.live_last_seq);
                            const slice = d.bytes[@intCast(from - chunk_start)..];
                            pe.live_last_seq = d.seq;
                            const room = EXEC_MAX_STDOUT_BYTES -| (pe.prefix_out.items.len + pe.live_out.items.len);
                            if (room > 0) pe.live_out.appendSlice(alloc, slice[0..@min(slice.len, room)]) catch {};
                        }
                    }
                }
            },
            .exited => |ex| {
                if (pe.exit_info == null) pe.exit_info = ex;
            },
            .replay_end => {
                if (pe.phase == .replaying) {
                    pe.phase = .stopping;
                }
            },
            .checkpoint => |ck| pe.conn.?.alloc.free(ck.bytes),
            else => {},
        }
    }

    fn stepPendingExecs(self: *Server, now: i64) void {
        var i: usize = 0;
        while (i < self.pending_execs.items.len) {
            const pe = self.pending_execs.items[i];
            var finished = false;
            // Advance monotonically (.spawning -> .connecting -> .running -> .replaying -> .stopping)
            // to quiescence so immediate exits or closed sockets never stall until a poll timeout.
            while (true) {
                switch (pe.phase) {
                    .spawning => {
                        const sp = pe.spawner.?;
                        const res = sp.pollStatus(now) catch {
                            self.finishPendingExec(i);
                            finished = true;
                            break;
                        };
                        switch (res) {
                            .pending => break,
                            .failed => |*f| {
                                var fm = f.*;
                                fm.deinit(self.alloc);
                                self.finishPendingExec(i);
                                finished = true;
                                break;
                            },
                            .ready => |r| {
                                pe.holder_pid = r.holder_pid;
                                pe.start_token = r.start_token;
                                sp.destroy();
                                pe.spawner = null;
                                const rem = @max(@as(i64, 250), pe.deadline_ms - now);
                                const conn = hc.HolderConn.connect(self.alloc, pe.sock_path, pe.holder_pid, false, rem) catch {
                                    self.finishPendingExec(i);
                                    finished = true;
                                    break;
                                };
                                pe.conn = conn;
                                pe.phase = .connecting;
                                continue;
                            },
                        }
                    },
                    .connecting => {
                        const conn = pe.conn.?;
                        if ((conn.phase == .connecting or conn.phase == .await_hello) and now >= conn.connect_deadline_ms) {
                            conn.closeFd();
                        }
                        if (conn.phase == .closed) {
                            self.finishPendingExec(i);
                            finished = true;
                            break;
                        }
                        if (conn.phase == .ready) {
                            pe.phase = .running;
                            if (conn.info.exited) {
                                pe.exit_info = .{ .exit_code = conn.info.exit_code, .signal = conn.info.signal };
                            }
                            if (conn.in.pending() > 0) {
                                _ = conn.drainFrames(true, pe, onExecHolderFrame);
                            }
                            continue;
                        }
                        break;
                    },
                    .running => {
                        const conn = pe.conn.?;
                        if (pe.exit_info != null or conn.phase == .closed or now >= pe.deadline_ms) {
                            if (pe.exit_info == null and now >= pe.deadline_ms) pe.timed_out = true;
                            const need_replay = conn.phase == .ready and
                                ((pe.live_first_start == null and conn.info.ring_end_seq > conn.info.ring_start_seq) or
                                    (pe.live_first_start != null and pe.live_first_start.? > conn.info.ring_start_seq));
                            if (need_replay) {
                                pe.phase = .replaying;
                                pe.replay_deadline_ms = now + @max(@as(i64, 200), @min(EXEC_REPLAY_TIMEOUT_MS, pe.deadline_ms - now));
                                _ = conn.sendReplay(0);
                                continue;
                            } else {
                                pe.phase = .stopping;
                                pe.stop_deadline_ms = now + hc.STOP_CLOSE_TIMEOUT_MS;
                                if (conn.phase == .ready) _ = conn.sendStop();
                                continue;
                            }
                        }
                        break;
                    },
                    .replaying => {
                        const conn = pe.conn.?;
                        if (conn.phase == .closed or now >= pe.replay_deadline_ms) {
                            pe.phase = .stopping;
                            pe.stop_deadline_ms = now + hc.STOP_CLOSE_TIMEOUT_MS;
                            if (conn.phase == .ready) _ = conn.sendStop();
                            continue;
                        }
                        break;
                    },
                    .stopping => {
                        const conn = pe.conn.?;
                        if (pe.stop_deadline_ms == 0) {
                            pe.stop_deadline_ms = now + hc.STOP_CLOSE_TIMEOUT_MS;
                            if (conn.phase == .ready) _ = conn.sendStop();
                        }
                        if (conn.phase == .closed or now >= pe.stop_deadline_ms) {
                            self.finishPendingExec(i);
                            finished = true;
                            break;
                        }
                        break;
                    },
                }
            }
            if (!finished) i += 1;
        }
    }

    fn finishPendingExec(self: *Server, idx: usize) void {
        const pe = self.pending_execs.swapRemove(idx);
        defer {
            pe.deinit(self.alloc);
            self.alloc.destroy(pe);
        }
        self.retireExec(pe);

        if (self.findClientById(pe.client_id)) |cli| {
            var stdout_buf: std.ArrayList(u8) = .empty;
            defer stdout_buf.deinit(self.alloc);
            stdout_buf.appendSlice(self.alloc, pe.prefix_out.items) catch {};
            const rem = EXEC_MAX_STDOUT_BYTES -| stdout_buf.items.len;
            if (rem > 0) stdout_buf.appendSlice(self.alloc, pe.live_out.items[0..@min(pe.live_out.items.len, rem)]) catch {};

            var w = json.Writer.init(self.alloc);
            defer w.deinit();
            w.beginObject() catch return;
            w.field("code") catch return;
            if (pe.exit_info) |ex| {
                if (ex.signal > 0) w.nullVal() catch return else w.int(ex.exit_code) catch return;
            } else {
                w.nullVal() catch return;
            }
            w.field("stdout") catch return;
            w.string(stdout_buf.items) catch return;
            w.field("stderr") catch return;
            w.string("") catch return;
            w.field("timed_out") catch return;
            w.boolean(pe.timed_out) catch return;
            w.endObject() catch return;
            cli.replyRaw(pe.req_id_json, w.items());
        }
    }

    // ------------------------------------------------------------------
    // Main single-threaded poll() loop
    // ------------------------------------------------------------------

    const FdTag = union(enum) {
        sig_pipe,
        listen,
        client: u64,
        holder: *hc.HolderConn,
        reattach: *hc.HolderConn,
        run_stdout: u64,
        run_stderr: u64,
        run_conn: u64,
        exec_stdout: u64,
        exec_stderr: u64,
        exec_conn: u64,
        retiring: *RetiringHolder,
    };

    fn findTermByHolder(self: *Server, conn: *hc.HolderConn) ?*ManagedTerminal {
        for (self.terminals.values()) |t| {
            if (t.holder == conn) return t;
        }
        return null;
    }

    fn findTermByReattach(self: *Server, conn: *hc.HolderConn) ?*ManagedTerminal {
        for (self.terminals.values()) |t| {
            if (t.reattach_conn == conn) return t;
        }
        return null;
    }

    fn findPendingRunById(self: *const Server, id: u64) ?*PendingRun {
        for (self.pending_runs.items) |item| {
            if (item.id == id) return item;
        }
        return null;
    }

    fn findPendingExecById(self: *const Server, id: u64) ?*PendingExec {
        for (self.pending_execs.items) |item| {
            if (item.id == id) return item;
        }
        return null;
    }

    pub fn runLoop(self: *Server, sig_read_fd: c_int) void {
        var pfds: std.ArrayList(c.pollfd) = .empty;
        defer pfds.deinit(self.alloc);
        var tags: std.ArrayList(FdTag) = .empty;
        defer tags.deinit(self.alloc);

        while (!self.done) {
            // Flush queued client frames once per dirty client before poll().
            self.flushDirtyClients();

            pfds.clearRetainingCapacity();
            tags.clearRetainingCapacity();

            var any_yielded = false;

            if (sig_read_fd >= 0) {
                pfds.append(self.alloc, .{ .fd = sig_read_fd, .events = c.POLL.IN, .revents = 0 }) catch break;
                tags.append(self.alloc, .sig_pipe) catch break;
            }
            if (self.listen_fd >= 0) {
                pfds.append(self.alloc, .{ .fd = self.listen_fd, .events = c.POLL.IN, .revents = 0 }) catch break;
                tags.append(self.alloc, .listen) catch break;
            }

            for (self.clients.items) |cli| {
                if (cli.closed or cli.fd < 0) continue;
                var ev: i16 = if (cli.phase == .closing) 0 else c.POLL.IN;
                if (cli.out.pending() > 0) ev |= c.POLL.OUT;
                pfds.append(self.alloc, .{ .fd = cli.fd, .events = ev, .revents = 0 }) catch break;
                tags.append(self.alloc, .{ .client = cli.id }) catch break;
            }

            for (self.terminals.values()) |term| {
                if (term.holder) |h| {
                    if (h.fd >= 0 and h.phase != .closed) {
                        if (h.yielded) any_yielded = true;
                        var ev: i16 = if (h.yielded) 0 else c.POLL.IN;
                        if (h.out.pending() > 0) ev |= c.POLL.OUT;
                        if (ev != 0) {
                            pfds.append(self.alloc, .{ .fd = h.fd, .events = ev, .revents = 0 }) catch break;
                            tags.append(self.alloc, .{ .holder = h }) catch break;
                        }
                    }
                }
                if (term.reattach_conn) |rc| {
                    if (rc.fd >= 0 and (rc.phase == .connecting or rc.phase == .await_hello)) {
                        const ev: i16 = if (rc.phase == .connecting) c.POLL.OUT else c.POLL.IN;
                        pfds.append(self.alloc, .{ .fd = rc.fd, .events = ev, .revents = 0 }) catch break;
                        tags.append(self.alloc, .{ .reattach = rc }) catch break;
                    }
                }
            }

            for (self.pending_runs.items) |pr| {
                if (pr.spawner) |sp| {
                    if (sp.stdout_fd >= 0) {
                        pfds.append(self.alloc, .{ .fd = sp.stdout_fd, .events = c.POLL.IN, .revents = 0 }) catch break;
                        tags.append(self.alloc, .{ .run_stdout = pr.id }) catch break;
                    }
                    if (sp.stderr_fd >= 0) {
                        pfds.append(self.alloc, .{ .fd = sp.stderr_fd, .events = c.POLL.IN, .revents = 0 }) catch break;
                        tags.append(self.alloc, .{ .run_stderr = pr.id }) catch break;
                    }
                }
                if (pr.conn) |cn| {
                    if (cn.fd >= 0 and (cn.phase == .connecting or cn.phase == .await_hello)) {
                        const ev: i16 = if (cn.phase == .connecting) c.POLL.OUT else c.POLL.IN;
                        pfds.append(self.alloc, .{ .fd = cn.fd, .events = ev, .revents = 0 }) catch break;
                        tags.append(self.alloc, .{ .run_conn = pr.id }) catch break;
                    }
                }
            }

            for (self.pending_execs.items) |pe| {
                if (pe.spawner) |sp| {
                    if (sp.stdout_fd >= 0) {
                        pfds.append(self.alloc, .{ .fd = sp.stdout_fd, .events = c.POLL.IN, .revents = 0 }) catch break;
                        tags.append(self.alloc, .{ .exec_stdout = pe.id }) catch break;
                    }
                    if (sp.stderr_fd >= 0) {
                        pfds.append(self.alloc, .{ .fd = sp.stderr_fd, .events = c.POLL.IN, .revents = 0 }) catch break;
                        tags.append(self.alloc, .{ .exec_stderr = pe.id }) catch break;
                    }
                }
                if (pe.conn) |cn| {
                    if (cn.fd >= 0 and cn.phase != .closed) {
                        var ev: i16 = if (cn.phase == .connecting) c.POLL.OUT else c.POLL.IN;
                        if (cn.out.pending() > 0) ev |= c.POLL.OUT;
                        pfds.append(self.alloc, .{ .fd = cn.fd, .events = ev, .revents = 0 }) catch break;
                        tags.append(self.alloc, .{ .exec_conn = pe.id }) catch break;
                    }
                }
            }

            for (self.retiring.items) |rh| {
                if (!rh.stop.active()) continue;
                pfds.append(self.alloc, .{ .fd = rh.stop.conn.fd, .events = rh.stop.events(), .revents = 0 }) catch break;
                tags.append(self.alloc, .{ .retiring = rh }) catch break;
            }

            const now = sys.nowMs();
            const timeout = if (any_yielded) @as(c_int, 0) else self.computeTimeoutMs(now);
            const rc = c.poll(pfds.items.ptr, @intCast(pfds.items.len), timeout);
            if (rc < 0) {
                if (sys.getErrno() == sys.errInt(.INTR)) continue;
                break;
            }

            // Process yielded holders first (round-robin anti-starvation fair slice).
            if (any_yielded) {
                const count = self.terminals.count();
                if (count > 0) {
                    const rr_start = self.yield_rr_idx % count;
                    self.yield_rr_idx = (rr_start + 1) % count;
                    var processed: usize = 0;
                    var yi: usize = rr_start;
                    while (processed < count and self.terminals.count() > 0) : (processed += 1) {
                        if (yi >= self.terminals.count()) yi = 0;
                        const term = self.terminals.values()[yi];
                        if (term.holder) |h| {
                            if (h.yielded and h.phase == .ready) {
                                var ctx: HolderFrameCtx = .{ .srv = self, .term = term };
                                const destroyed = h.drainFrames(false, &ctx, onHolderFrame);
                                if (yi >= self.terminals.count() or self.terminals.values()[yi] != term) continue;
                                if (!destroyed and term.holder == h and h.phase == .closed) {
                                    self.handleHolderClosedUnexpected(term, h);
                                    if (yi >= self.terminals.count() or self.terminals.values()[yi] != term) continue;
                                }
                            }
                        }
                        yi += 1;
                    }
                }
            }

            for (pfds.items, tags.items) |pfd, tag| {
                if (pfd.revents == 0) continue;
                switch (tag) {
                    .sig_pipe => {
                        var buf: [64]u8 = undefined;
                        var saw_term = false;
                        while (true) {
                            const n = c.read(sig_read_fd, &buf, buf.len);
                            if (n > 0) {
                                for (buf[0..@intCast(n)]) |b| {
                                    if (b == 'T') saw_term = true;
                                }
                                continue;
                            }
                            if (n < 0 and sys.getErrno() == sys.errInt(.INTR)) continue;
                            break;
                        }
                        if (saw_term) self.detach();
                    },
                    .listen => self.acceptClients(),
                    .client => |cid| {
                        if (self.findClientById(cid)) |cli| {
                            if ((pfd.revents & c.POLL.OUT) != 0) {
                                cli.flushWrite();
                                if (!cli.closed and cli.streams_resume_pending) {
                                    self.flushClientStreams(cli);
                                }
                            }
                            if (!cli.closed and (pfd.revents & (c.POLL.IN | c.POLL.HUP | c.POLL.ERR)) != 0) {
                                self.handleClientRead(cli);
                            }
                        }
                    },
                    .holder => |h| {
                        if (self.findTermByHolder(h)) |term| {
                            if ((pfd.revents & c.POLL.OUT) != 0) h.flushWrite();
                            if (h.phase == .closed) {
                                self.handleHolderClosedUnexpected(term, h);
                            } else if ((pfd.revents & (c.POLL.IN | c.POLL.HUP | c.POLL.ERR)) != 0) {
                                const eof = h.readMore();
                                var ctx: HolderFrameCtx = .{ .srv = self, .term = term };
                                const destroyed = h.drainFrames(eof, &ctx, onHolderFrame);
                                if (!destroyed and (eof or h.phase == .closed)) {
                                    self.handleHolderClosedUnexpected(term, h);
                                }
                            }
                        }
                    },
                    .reattach => |rc_conn| {
                        if (self.findTermByReattach(rc_conn) != null) {
                            if (rc_conn.phase == .connecting) {
                                rc_conn.finishConnect();
                            } else if (rc_conn.phase == .await_hello) {
                                const eof = rc_conn.readMore();
                                if (rc_conn.in.pending() >= proto.HEADER_SIZE) {
                                    const avail = rc_conn.in.readable();
                                    const dec = proto.decodeHeader(avail[0..proto.HEADER_SIZE]);
                                    if (dec.length > proto.MAX_PAYLOAD) {
                                        rc_conn.failWith("frame too large");
                                    } else if (avail.len >= proto.HEADER_SIZE + dec.length) {
                                        var dummy: u8 = 0;
                                        rc_conn.dispatchOne(dec.kind, avail[proto.HEADER_SIZE .. proto.HEADER_SIZE + dec.length], &dummy, struct {
                                            fn cb(_: *u8, _: *hc.HolderConn, _: hc.HolderFrame) void {}
                                        }.cb);
                                        if (rc_conn.phase != .closed) rc_conn.in.consume(self.alloc, proto.HEADER_SIZE + dec.length);
                                    }
                                }
                                if (eof and rc_conn.phase == .await_hello) rc_conn.closeFd();
                            }
                        }
                    },
                    .run_stdout => |rid| {
                        if (self.findPendingRunById(rid)) |pr| {
                            if (pr.spawner) |sp| sp.readPipe(false);
                        }
                    },
                    .run_stderr => |rid| {
                        if (self.findPendingRunById(rid)) |pr| {
                            if (pr.spawner) |sp| sp.readPipe(true);
                        }
                    },
                    .run_conn => |rid| {
                        if (self.findPendingRunById(rid)) |pr| {
                            if (pr.conn) |cn| {
                                if (cn.phase == .connecting) {
                                    cn.finishConnect();
                                } else if (cn.phase == .await_hello) {
                                    const eof = cn.readMore();
                                    if (cn.in.pending() >= proto.HEADER_SIZE) {
                                        const avail = cn.in.readable();
                                        const dec = proto.decodeHeader(avail[0..proto.HEADER_SIZE]);
                                        if (dec.length > proto.MAX_PAYLOAD) {
                                            cn.failWith("frame too large");
                                        } else if (avail.len >= proto.HEADER_SIZE + dec.length) {
                                            var dummy: u8 = 0;
                                            cn.dispatchOne(dec.kind, avail[proto.HEADER_SIZE .. proto.HEADER_SIZE + dec.length], &dummy, struct {
                                                fn cb(_: *u8, _: *hc.HolderConn, _: hc.HolderFrame) void {}
                                            }.cb);
                                            if (cn.phase != .closed) cn.in.consume(self.alloc, proto.HEADER_SIZE + dec.length);
                                        }
                                    }
                                    if (eof and cn.phase == .await_hello) cn.closeFd();
                                }
                            }
                        }
                    },
                    // Only stepRetiring takes one off the list.
                    .retiring => |rh| rh.stop.onReady(pfd.revents),
                    .exec_stdout => |eid| {
                        if (self.findPendingExecById(eid)) |pe| {
                            if (pe.spawner) |sp| sp.readPipe(false);
                        }
                    },
                    .exec_stderr => |eid| {
                        if (self.findPendingExecById(eid)) |pe| {
                            if (pe.spawner) |sp| sp.readPipe(true);
                        }
                    },
                    .exec_conn => |eid| {
                        if (self.findPendingExecById(eid)) |pe| {
                            if (pe.conn) |cn| {
                                if (cn.phase == .connecting) {
                                    cn.finishConnect();
                                } else {
                                    if ((pfd.revents & c.POLL.OUT) != 0) cn.flushWrite();
                                    if (cn.phase != .closed and (pfd.revents & (c.POLL.IN | c.POLL.HUP | c.POLL.ERR)) != 0) {
                                        const eof = cn.readMore();
                                        if (cn.phase == .await_hello) {
                                            if (cn.in.pending() >= proto.HEADER_SIZE) {
                                                const avail = cn.in.readable();
                                                const dec = proto.decodeHeader(avail[0..proto.HEADER_SIZE]);
                                                if (dec.length > proto.MAX_PAYLOAD) {
                                                    cn.failWith("frame too large");
                                                } else if (avail.len >= proto.HEADER_SIZE + dec.length) {
                                                    var dummy: u8 = 0;
                                                    cn.dispatchOne(dec.kind, avail[proto.HEADER_SIZE .. proto.HEADER_SIZE + dec.length], &dummy, struct {
                                                        fn cb(_: *u8, _: *hc.HolderConn, _: hc.HolderFrame) void {}
                                                    }.cb);
                                                    if (cn.phase != .closed) cn.in.consume(self.alloc, proto.HEADER_SIZE + dec.length);
                                                }
                                            }
                                            if (eof and cn.phase == .await_hello) cn.closeFd();
                                        } else {
                                            const destroyed = cn.drainFrames(eof, pe, onExecHolderFrame);
                                            if (!destroyed and eof) cn.closeFd();
                                        }
                                    }
                                }
                            }
                        }
                    },
                }
                if (self.done) break;
            }
            if (self.done) break;

            // Step timers & state machines.
            const tnow = sys.nowMs();
            self.stepPendingRuns(tnow);
            self.stepPendingExecs(tnow);
            self.stepPendingStops(tnow);
            self.stepRetiring(tnow);
            self.checkAttachTimeouts(tnow);

            // Catch closed holders (e.g. write errors inside sendInput/sendResize/sendSignal/sendStatus),
            // advance reattach, and check stream exit drain timers without dereferencing removed terminals.
            var ti: usize = 0;
            while (ti < self.terminals.count()) {
                const term = self.terminals.values()[ti];
                if (std.mem.eql(u8, term.meta.state, "live") and !term.reattach_active) {
                    if (term.holder) |h| {
                        if (h.phase == .closed) {
                            self.handleHolderClosedUnexpected(term, h);
                            if (ti >= self.terminals.count() or self.terminals.values()[ti] != term) continue;
                        }
                    }
                }
                if (term.reattach_active) {
                    self.stepReattach(term, tnow);
                    if (ti >= self.terminals.count() or self.terminals.values()[ti] != term) continue;
                }
                var si: usize = 0;
                while (si < term.streams.items.len) {
                    const st = term.streams.items[si];
                    if (st.checkTimer(tnow)) {
                        self.detachStream(term, st);
                    } else {
                        si += 1;
                    }
                }
                ti += 1;
            }

            // Advance stream exit drain timers on unregistered auto_rm terminals.
            var di: usize = 0;
            while (di < self.draining.items.len) {
                const term = self.draining.items[di];
                var si: usize = 0;
                while (si < term.streams.items.len) {
                    const st = term.streams.items[si];
                    if (st.checkTimer(tnow)) {
                        self.detachStream(term, st);
                        if (di >= self.draining.items.len or self.draining.items[di] != term) break;
                    } else {
                        si += 1;
                    }
                }
                if (di < self.draining.items.len and self.draining.items[di] == term) di += 1;
            }

            // Reap closed or handshake-timed-out clients.
            var ci: usize = 0;
            while (ci < self.clients.items.len) {
                const cli = self.clients.items[ci];
                if (cli.phase == .handshake and tnow >= cli.handshake_deadline_ms) cli.closed = true;
                if (cli.closed) {
                    _ = self.clients.swapRemove(ci);
                    self.closeClient(cli);
                    cli.destroy();
                } else {
                    ci += 1;
                }
            }

            // EventBus heartbeats.
            self.bus.tick(tnow);

            // Foreground poller (active only while subscribers > 0 and live terminals exist).
            if (self.cfg.fg_poll_ms > 0 and self.bus.subscriberCount() > 0 and self.hasLiveTerminal()) {
                if (tnow >= self.next_fg_poll_ms) {
                    self.next_fg_poll_ms = tnow + self.cfg.fg_poll_ms;
                    self.pollForegrounds();
                }
            }

            // Batched display metadata flush (title/cwd/cols/rows).
            if (self.meta_flush_at_ms) |at| {
                if (tnow >= at) self.flushDirtyMetadata();
            }

            // Hourly finished-terminal prune.
            if (tnow >= self.next_prune_ms) {
                self.next_prune_ms = tnow + PRUNE_FINISHED_MS;
                _ = self.pruneFinished();
            }

            if (tnow >= self.next_socket_check_ms) {
                self.next_socket_check_ms = tnow + SOCKET_CHECK_MS;
                if (self.socketLost()) {
                    self.diag.report(.socket, "hc.sock is gone or replaced: detaching", .{});
                    self.detach();
                }
            }
            switch (self.ownership) {
                .unmanaged, .owned => {},
                .orphaned_until_ms => |at| if (tnow >= at) {
                    self.diag.report(.socket, "no node owns this daemon any more: detaching", .{});
                    self.detach();
                },
            }
        }
    }

    fn computeTimeoutMs(self: *const Server, now: i64) c_int {
        var soonest: ?i64 = null;
        const consider = struct {
            fn add(s: *?i64, dl: i64) void {
                if (s.* == null or dl < s.*.?) s.* = dl;
            }
        }.add;

        consider(&soonest, self.next_prune_ms);
        consider(&soonest, self.next_socket_check_ms);
        if (self.meta_flush_at_ms) |at| consider(&soonest, at);
        switch (self.ownership) {
            .unmanaged, .owned => {},
            .orphaned_until_ms => |at| consider(&soonest, at),
        }
        for (self.retiring.items) |rh| consider(&soonest, rh.deadline_ms);
        if (self.cfg.fg_poll_ms > 0 and self.bus.subscriberCount() > 0 and self.hasLiveTerminal()) {
            consider(&soonest, self.next_fg_poll_ms);
        }
        if (self.bus.nextHeartbeatDeadline()) |hb| consider(&soonest, hb);

        for (self.clients.items) |cli| {
            if (cli.phase == .handshake) consider(&soonest, cli.handshake_deadline_ms);
        }
        for (self.terminals.values()) |term| {
            if (term.reattach_active) {
                if (term.reattach_conn) |rc| consider(&soonest, rc.connect_deadline_ms) else consider(&soonest, term.reattach_next_at_ms);
            }
            for (term.streams.items) |st| {
                if (st.exit_deadline_ms) |dl| consider(&soonest, dl);
            }
        }
        for (self.draining.items) |term| {
            for (term.streams.items) |st| {
                if (st.exit_deadline_ms) |dl| consider(&soonest, dl);
            }
        }
        for (self.pending_runs.items) |pr| {
            if (pr.spawner) |sp| {
                // If pipes closed but child hasn't been reaped yet, check quickly.
                if (sp.stdout_fd < 0 and sp.stderr_fd < 0 and !sp.reaped) consider(&soonest, now + 10) else consider(&soonest, sp.deadline_ms);
            } else if (pr.conn) |cn| {
                consider(&soonest, cn.connect_deadline_ms);
            }
        }
        for (self.pending_attaches.items) |pa| consider(&soonest, pa.deadline_ms);
        for (self.pending_stops.items) |ps| consider(&soonest, ps.deadline_ms);
        for (self.pending_execs.items) |pe| {
            if (pe.spawner) |sp| {
                if (sp.stdout_fd < 0 and sp.stderr_fd < 0 and !sp.reaped) consider(&soonest, now + 10) else consider(&soonest, sp.deadline_ms);
            } else switch (pe.phase) {
                .connecting => if (pe.conn) |cn| consider(&soonest, cn.connect_deadline_ms),
                .running => consider(&soonest, pe.deadline_ms),
                .replaying => consider(&soonest, pe.replay_deadline_ms),
                .stopping => consider(&soonest, pe.stop_deadline_ms),
                .spawning => consider(&soonest, pe.deadline_ms),
            }
        }

        const dl = soonest orelse return -1;
        const rem = dl - now;
        if (rem <= 0) return 0;
        if (rem > std.math.maxInt(c_int)) return std.math.maxInt(c_int);
        return @intCast(rem);
    }
};

fn mapStoreErrKind(err: anyerror) []const u8 {
    return switch (err) {
        error.SqliteFull => "no_space",
        error.SqliteReadonly => "read_only_fs",
        error.OutOfMemory => "no_memory",
        else => "internal",
    };
}

test "Server batches display metadata, flushes on clean detach barrier, and keeps lifecycle writes immediate" {
    const a = std.testing.allocator;
    var dir_buf: [256]u8 = undefined;
    const dir = try std.fmt.bufPrint(&dir_buf, "/tmp/termcore-srv-meta-{d}-{d}", .{ c.getpid(), sys.nowMs() });
    try std.testing.expect(sys.mkdirP0700(dir));
    defer {
        var rm_buf: [320]u8 = undefined;
        if (sys.bufPrintZ(&rm_buf, "{s}/t.db", .{dir})) |p| _ = c.unlink(p.ptr) else |_| {}
        if (sys.bufPrintZ(&rm_buf, "{s}/t.db-wal", .{dir})) |p| _ = c.unlink(p.ptr) else |_| {}
        if (sys.bufPrintZ(&rm_buf, "{s}/t.db-shm", .{dir})) |p| _ = c.unlink(p.ptr) else |_| {}
        if (sys.bufPrintZ(&rm_buf, "{s}", .{dir})) |p| _ = c.rmdir(p.ptr) else |_| {}
    }

    var db_buf: [300]u8 = undefined;
    const db_path = try std.fmt.bufPrint(&db_buf, "{s}/t.db", .{dir});

    var srv = Server.init(a, .{
        .sock_path = "/tmp/unused-hc.sock",
        .pty_dir = dir,
        .exec_dir = dir,
        .db_path = db_path,
        .holder_bin = "/bin/true",
        .session = "test",
        .home = "/tmp",
        .version = "test",
        .heartbeat_ms = 0,
    });
    srv.bus.snapshot.ctx = &srv;
    srv.store = try store_mod.Store.open(a, db_path);

    const meta: store_mod.PersistedTerminal = .{
        .address = try a.dupe(u8, "t1"),
        .state = try a.dupe(u8, "live"),
        .cwd = try a.dupe(u8, "/initial"),
        .title = try a.dupe(u8, "initial"),
        .cols = 80,
        .rows = 24,
        .created_ms = 555,
        .pid = 999,
        .keep = true,
    };
    try srv.store.?.upsertTerminal(&meta);
    const term = try ManagedTerminal.create(a, meta, false);
    try srv.terminals.put(a, try a.dupe(u8, "t1"), term);

    // High-frequency display metadata updates in memory immediately, marks dirty, and does NOT write DB yet.
    const delta = try term.vt.feed("\x1b]2;batched-title\x07\x1b]7;file://host/batched-cwd\x07");
    srv.recordEffects(term, delta);
    srv.recordGrid(term, 111, 33);

    try std.testing.expect(term.meta_dirty);
    try std.testing.expect(srv.meta_flush_at_ms != null);
    try std.testing.expectEqualStrings("batched-title", term.meta.title);
    try std.testing.expectEqualStrings("/batched-cwd", term.meta.cwd);
    try std.testing.expectEqual(@as(u16, 111), term.meta.cols);
    try std.testing.expectEqual(@as(u16, 33), term.meta.rows);

    // computeTimeoutMs() accounts for meta_flush_at_ms.
    srv.next_prune_ms = sys.nowMs() + 60_000;
    srv.next_socket_check_ms = sys.nowMs() + 60_000;
    const timeout = srv.computeTimeoutMs(sys.nowMs());
    try std.testing.expect(timeout >= 0 and timeout <= META_FLUSH_MS);

    // DB still has old title prior to batch flush.
    {
        var before = (try srv.store.?.getTerminal("t1")).?;
        defer before.deinit(a);
        try std.testing.expectEqualStrings("initial", before.title);
    }

    // Lifecycle write (`recordTermination`) persists reason/signal immediately with
    // synchronous=FULL without touching display columns, so `term.meta_dirty` stays true
    // and the batched display flush still persists title/cwd/cols/rows while keeping reason.
    try srv.recordTermination(term, null);
    try std.testing.expect(term.meta_dirty);
    {
        var after_term = (try srv.store.?.getTerminal("t1")).?;
        defer after_term.deinit(a);
        try std.testing.expectEqualStrings("stop_requested", after_term.reason.?);
        try std.testing.expectEqualStrings("initial", after_term.title);
    }

    srv.flushDirtyMetadata();
    try std.testing.expect(!term.meta_dirty);
    {
        var after_flush = (try srv.store.?.getTerminal("t1")).?;
        defer after_flush.deinit(a);
        try std.testing.expectEqualStrings("batched-title", after_flush.title);
        try std.testing.expectEqualStrings("/batched-cwd", after_flush.cwd);
        try std.testing.expectEqual(@as(u16, 111), after_flush.cols);
        try std.testing.expectEqual(@as(u16, 33), after_flush.rows);
        try std.testing.expectEqualStrings("stop_requested", after_flush.reason.?);
    }

    // Make another dirty display update, then cleanly detach (shutdown with stop_kill_terminals=false):
    // clean detach barrier MUST flush dirty metadata before closing SQLite!
    const delta2 = try term.vt.feed("\x1b]2;detach-title\x07\x1b]7;file://host/detach-cwd\x07");
    srv.recordEffects(term, delta2);
    srv.recordGrid(term, 132, 44);
    try std.testing.expect(term.meta_dirty);

    srv.stop_kill_terminals = false;
    srv.shutdown();

    var reopened = try store_mod.Store.open(a, db_path);
    defer reopened.close();
    var final = (try reopened.getTerminal("t1")).?;
    defer final.deinit(a);
    try std.testing.expectEqualStrings("detach-title", final.title);
    try std.testing.expectEqualStrings("/detach-cwd", final.cwd);
    try std.testing.expectEqual(@as(u16, 132), final.cols);
    try std.testing.expectEqual(@as(u16, 44), final.rows);
    try std.testing.expectEqualStrings("stop_requested", final.reason.?);
}

test "Server.flushClientStreams resumes throttled sibling streams round-robin without starvation" {
    const a = std.testing.allocator;
    var fds: [2]c.fd_t = .{ -1, -1 };
    try std.testing.expectEqual(@as(c_int, 0), c.pipe(&fds));
    defer if (fds[0] >= 0) {
        _ = c.close(fds[0]);
    };
    try std.testing.expect(sys.setNonblock(fds[0]));
    try std.testing.expect(sys.setNonblock(fds[1]));

    var srv = Server.init(a, .{
        .sock_path = "/tmp/unused-rr.sock",
        .pty_dir = "/tmp",
        .exec_dir = "/tmp",
        .db_path = "/tmp/unused-rr.db",
        .holder_bin = "/bin/true",
        .session = "test",
        .home = "/tmp",
        .version = "test",
        .heartbeat_ms = 0,
    });
    defer srv.shutdown();
    srv.bus.snapshot.ctx = &srv;

    const cli = try wire.HcClient.create(a, 1, fds[1]);
    try srv.clients.append(a, cli);

    const makeTerm = struct {
        fn add(s: *Server, alloc: std.mem.Allocator, addr: []const u8) !*ManagedTerminal {
            const m: store_mod.PersistedTerminal = .{
                .address = try alloc.dupe(u8, addr),
                .state = try alloc.dupe(u8, "live"),
                .cwd = try alloc.dupe(u8, "/tmp"),
                .title = try alloc.dupe(u8, ""),
            };
            const t = try ManagedTerminal.create(alloc, m, false);
            try s.terminals.put(alloc, try alloc.dupe(u8, addr), t);
            return t;
        }
    }.add;

    const t1 = try makeTerm(&srv, a, "t1");
    const t2 = try makeTerm(&srv, a, "t2");

    const s1 = try output_mod.CreditStream.create(a, 1, "t1", false, false, 0, .none, true, &t1.output, cli.frameSink());
    try cli.streams.put(a, 1, s1);
    try t1.streams.append(a, s1);

    const s2 = try output_mod.CreditStream.create(a, 2, "t2", false, false, 0, .none, true, &t2.output, cli.frameSink());
    try cli.streams.put(a, 2, s2);
    try t2.streams.append(a, s2);

    // Queue pending data on both terminals while client is throttled.
    const filler = try a.alloc(u8, 64 * 1024);
    defer a.free(filler);
    @memset(filler, 'F');
    while (cli.canWriteStream()) {
        cli.queueFrame(99, output_mod.HcKind.output, filler);
    }
    try std.testing.expect(cli.stream_throttled);

    try t1.output.append("ALPHA");
    try t2.output.append("BETA");
    srv.flushTermStreams(t1);
    srv.flushTermStreams(t2);
    try std.testing.expectEqual(@as(u64, 0), s1.state.live.seq);
    try std.testing.expectEqual(@as(u64, 0), s2.state.live.seq);

    // Drain pipe so client unthrottles; flushClientStreams delivers both siblings and advances stream_rr_idx.
    var rbuf: [65536]u8 = undefined;
    while (cli.stream_throttled) {
        while (c.read(fds[0], &rbuf, rbuf.len) > 0) {}
        cli.flushWrite();
    }
    try std.testing.expect(cli.streams_resume_pending);
    cli.stream_rr_idx = 1; // start at channel 2 (t2), then wrap to channel 1 (t1)
    srv.flushClientStreams(cli);

    try std.testing.expectEqual(@as(u64, 5), s1.state.live.seq);
    try std.testing.expectEqual(@as(u64, 4), s2.state.live.seq);
    try std.testing.expect(!cli.streams_resume_pending);
    try std.testing.expect(!cli.write_dirty);
}
