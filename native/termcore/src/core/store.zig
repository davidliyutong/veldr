// @state terminal-records | Instance and host | holder exit or adoption | reconcile holder sockets and exit records | retain allocation watermark and recoverable records | Terminal database and live holders
//! Persistent SQLite WAL store for `termcore` (`<base>/termcore-<hostid>.db`).
//! Strictly matches the v1 schema (`meta`, `docs`, `terminals`, `user_version=1`)
//! and durability invariants of `backend/machine/termcore/store.ts` so older and
//! newer generations adopt the same database in place.
const std = @import("std");
const c = std.c;
const json = @import("../common/json.zig");
const sys = @import("../common/sys.zig");

const sqlite3 = opaque {};
const sqlite3_stmt = opaque {};

const SQLITE_OK: c_int = 0;
const SQLITE_ROW: c_int = 100;
const SQLITE_DONE: c_int = 101;
const SQLITE_OPEN_READWRITE: c_int = 0x00000002;
const SQLITE_OPEN_CREATE: c_int = 0x00000004;
const SQLITE_NULL: c_int = 5;
const SQLITE_TRANSIENT: isize = -1;

extern "c" fn sqlite3_open_v2(filename: [*:0]const u8, ppDb: *?*sqlite3, flags: c_int, zVfs: ?[*:0]const u8) c_int;
extern "c" fn sqlite3_close(db: ?*sqlite3) c_int;
extern "c" fn sqlite3_exec(db: *sqlite3, sql: [*:0]const u8, cb: ?*const anyopaque, arg: ?*anyopaque, errmsg: ?*?[*:0]u8) c_int;
extern "c" fn sqlite3_free(ptr: ?*anyopaque) void;
extern "c" fn sqlite3_prepare_v2(db: *sqlite3, zSql: [*]const u8, nByte: c_int, ppStmt: *?*sqlite3_stmt, pzTail: ?*?[*]const u8) c_int;
extern "c" fn sqlite3_finalize(stmt: ?*sqlite3_stmt) c_int;
extern "c" fn sqlite3_reset(stmt: *sqlite3_stmt) c_int;
extern "c" fn sqlite3_clear_bindings(stmt: *sqlite3_stmt) c_int;
extern "c" fn sqlite3_step(stmt: *sqlite3_stmt) c_int;
extern "c" fn sqlite3_bind_text(stmt: *sqlite3_stmt, idx: c_int, val: [*]const u8, n: c_int, destructor: isize) c_int;
extern "c" fn sqlite3_bind_int64(stmt: *sqlite3_stmt, idx: c_int, val: i64) c_int;
extern "c" fn sqlite3_bind_null(stmt: *sqlite3_stmt, idx: c_int) c_int;
extern "c" fn sqlite3_column_type(stmt: *sqlite3_stmt, iCol: c_int) c_int;
extern "c" fn sqlite3_column_int64(stmt: *sqlite3_stmt, iCol: c_int) i64;
extern "c" fn sqlite3_column_text(stmt: *sqlite3_stmt, iCol: c_int) ?[*]const u8;
extern "c" fn sqlite3_column_bytes(stmt: *sqlite3_stmt, iCol: c_int) c_int;
extern "c" fn sqlite3_changes(db: *sqlite3) c_int;
extern "c" fn sqlite3_busy_timeout(db: *sqlite3, ms: c_int) c_int;
extern "c" fn sqlite3_errcode(db: *sqlite3) c_int;
extern "c" fn sqlite3_errmsg(db: *sqlite3) [*:0]const u8;

const SCHEMA_V1: [*:0]const u8 =
    \\CREATE TABLE IF NOT EXISTS meta (
    \\  key TEXT PRIMARY KEY,
    \\  value TEXT NOT NULL
    \\);
    \\CREATE TABLE IF NOT EXISTS docs (
    \\  name TEXT PRIMARY KEY,
    \\  value TEXT NOT NULL,
    \\  version INTEGER NOT NULL DEFAULT 1,
    \\  updated_ms INTEGER NOT NULL
    \\);
    \\CREATE TABLE IF NOT EXISTS terminals (
    \\  address TEXT PRIMARY KEY,
    \\  name TEXT,
    \\  sock_path TEXT,
    \\  state TEXT NOT NULL,
    \\  argv_json TEXT,
    \\  cwd TEXT,
    \\  cols INTEGER,
    \\  rows INTEGER,
    \\  created_ms INTEGER,
    \\  finished_ms INTEGER,
    \\  pid INTEGER,
    \\  parent TEXT,
    \\  labels_json TEXT,
    \\  title TEXT,
    \\  keep INTEGER,
    \\  reason TEXT,
    \\  exit_code INTEGER,
    \\  signal INTEGER
    \\);
;

const TERMINAL_SELECT =
    \\SELECT t.address, t.name, t.sock_path, t.state, t.argv_json, t.cwd,
    \\       t.cols, t.rows, t.created_ms, t.finished_ms, t.pid, t.parent,
    \\       t.labels_json, t.title, t.keep, t.reason, t.exit_code, t.signal,
    \\       EXISTS(
    \\         SELECT 1 FROM meta WHERE key='restored_shell:'||t.address
    \\         AND value=t.pid||':'||t.created_ms
    \\       ) AS restored_shell
    \\FROM terminals t
;

pub const PersistedTerminal = struct {
    restored_shell: bool = false,
    address: []u8,
    name: ?[]u8 = null,
    sock_path: ?[]u8 = null,
    state: []u8,
    argv: ?[][]u8 = null,
    cwd: []u8,
    cols: u16 = 80,
    rows: u16 = 24,
    created_ms: i64 = 0,
    finished_ms: ?i64 = null,
    pid: ?i32 = null,
    parent: ?[]u8 = null,
    labels: std.StringArrayHashMapUnmanaged([]u8) = .empty,
    title: []u8,
    keep: bool = false,
    reason: ?[]u8 = null,
    exit_code: ?i32 = null,
    signal: ?i32 = null,

    pub fn deinit(self: *PersistedTerminal, alloc: std.mem.Allocator) void {
        alloc.free(self.address);
        if (self.name) |v| alloc.free(v);
        if (self.sock_path) |v| alloc.free(v);
        alloc.free(self.state);
        if (self.argv) |arr| {
            for (arr) |s| alloc.free(s);
            alloc.free(arr);
        }
        alloc.free(self.cwd);
        if (self.parent) |v| alloc.free(v);
        for (self.labels.keys(), self.labels.values()) |k, v| {
            alloc.free(k);
            alloc.free(v);
        }
        self.labels.deinit(alloc);
        alloc.free(self.title);
        if (self.reason) |v| alloc.free(v);
        self.* = undefined;
    }

    pub fn clone(self: *const PersistedTerminal, alloc: std.mem.Allocator) !PersistedTerminal {
        var out: PersistedTerminal = .{
            .restored_shell = self.restored_shell,
            .address = try alloc.dupe(u8, self.address),
            .name = null,
            .sock_path = null,
            .state = try alloc.dupe(u8, self.state),
            .argv = null,
            .cwd = try alloc.dupe(u8, self.cwd),
            .cols = self.cols,
            .rows = self.rows,
            .created_ms = self.created_ms,
            .finished_ms = self.finished_ms,
            .pid = self.pid,
            .parent = null,
            .labels = .empty,
            .title = try alloc.dupe(u8, self.title),
            .keep = self.keep,
            .reason = null,
            .exit_code = self.exit_code,
            .signal = self.signal,
        };
        errdefer out.deinit(alloc);
        if (self.name) |v| out.name = try alloc.dupe(u8, v);
        if (self.sock_path) |v| out.sock_path = try alloc.dupe(u8, v);
        if (self.parent) |v| out.parent = try alloc.dupe(u8, v);
        if (self.reason) |v| out.reason = try alloc.dupe(u8, v);
        if (self.argv) |arr| {
            const copy = try alloc.alloc([]u8, arr.len);
            var filled: usize = 0;
            errdefer {
                for (copy[0..filled]) |s| alloc.free(s);
                alloc.free(copy);
            }
            for (arr, 0..) |s, idx| {
                copy[idx] = try alloc.dupe(u8, s);
                filled = idx + 1;
            }
            out.argv = copy;
        }
        for (self.labels.keys(), self.labels.values()) |k, v| {
            const kd = try alloc.dupe(u8, k);
            errdefer alloc.free(kd);
            const vd = try alloc.dupe(u8, v);
            errdefer alloc.free(vd);
            try out.labels.put(alloc, kd, vd);
        }
        return out;
    }
};

pub const StoredDoc = struct {
    name: []u8,
    version: i64,
    value_json: []u8,

    pub fn deinit(self: *StoredDoc, alloc: std.mem.Allocator) void {
        alloc.free(self.name);
        alloc.free(self.value_json);
        self.* = undefined;
    }
};

pub const SetDocResult = union(enum) {
    ok: i64,
    conflict: i64,
};

pub const StoreError = error{
    SqliteError,
    SqliteFull,
    SqliteReadonly,
    UnsupportedSchemaVersion,
    InvalidWatermark,
    IdentityChanged,
    SymlinkRejected,
    OutOfMemory,
};

pub const DisplayUpdate = struct {
    address: []const u8,
    title: []const u8,
    cwd: []const u8,
    cols: u16,
    rows: u16,
};

pub const Store = struct {
    alloc: std.mem.Allocator,
    db: *sqlite3,
    path: [:0]u8,
    stmt_update_display: ?*sqlite3_stmt = null,
    stmt_upsert: ?*sqlite3_stmt = null,
    stmt_delete: ?*sqlite3_stmt = null,
    stmt_delete_marker: ?*sqlite3_stmt = null,

    pub fn open(alloc: std.mem.Allocator, db_path: []const u8) StoreError!Store {
        if (std.mem.lastIndexOfScalar(u8, db_path, '/')) |slash| {
            if (slash > 0) {
                const parent = db_path[0..slash];
                if (!sys.mkdirP0700(parent)) {
                    return mapErrno(sys.getErrno());
                }
                var parent_buf: [sys.PATH_MAX]u8 = undefined;
                const parent_z = sys.bufPrintZ(&parent_buf, "{s}", .{parent}) catch return error.SqliteError;
                var pst: sys.Stat = undefined;
                if (!sys.lstatPath(parent_z.ptr, &pst) or !sys.isDirMode(pst.mode) or pst.uid != c.geteuid()) {
                    return error.SymlinkRejected;
                }
                _ = c.chmod(parent_z.ptr, 0o700);
            }
        }
        const path_z = try alloc.dupeSentinel(u8, db_path, 0);
        errdefer alloc.free(path_z);

        // Verify any existing DB and sidecar files (-wal, -shm, -journal) are owned regular files, never symlinks.
        try verifyOwnedRegularOrAbsent(path_z);
        var side_buf: [sys.PATH_MAX]u8 = undefined;
        if (sys.bufPrintZ(&side_buf, "{s}-wal", .{db_path})) |wal| try verifyOwnedRegularOrAbsent(wal) else |_| {}
        if (sys.bufPrintZ(&side_buf, "{s}-shm", .{db_path})) |shm| try verifyOwnedRegularOrAbsent(shm) else |_| {}
        if (sys.bufPrintZ(&side_buf, "{s}-journal", .{db_path})) |jrn| try verifyOwnedRegularOrAbsent(jrn) else |_| {}

        var raw_db: ?*sqlite3 = null;
        const old_umask = c.umask(0o077);
        const rc = sqlite3_open_v2(path_z.ptr, &raw_db, SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE, null);
        _ = c.umask(old_umask);
        if (rc != SQLITE_OK or raw_db == null) {
            if (raw_db) |d| _ = sqlite3_close(d);
            return mapSqliteRc(rc);
        }
        const db = raw_db.?;
        errdefer _ = sqlite3_close(db);

        _ = sqlite3_busy_timeout(db, 5000);
        _ = c.chmod(path_z.ptr, 0o600);

        var self: Store = .{ .alloc = alloc, .db = db, .path = path_z };
        try self.execSql("PRAGMA foreign_keys=ON;");
        try self.execSql("PRAGMA synchronous=NORMAL;");
        try self.execSql("PRAGMA auto_vacuum=INCREMENTAL;");
        try self.execSqlRetryBusy("PRAGMA journal_mode=WAL;", 5000);

        if (sys.bufPrintZ(&side_buf, "{s}-wal", .{db_path})) |wal| _ = c.chmod(wal.ptr, 0o600) else |_| {}
        if (sys.bufPrintZ(&side_buf, "{s}-shm", .{db_path})) |shm| _ = c.chmod(shm.ptr, 0o600) else |_| {}
        if (sys.bufPrintZ(&side_buf, "{s}-journal", .{db_path})) |jrn| _ = c.chmod(jrn.ptr, 0o600) else |_| {}

        // Schema migration matching `backend/shared/store/store.ts` (user_version = 1).
        const ver = try self.queryInt64("PRAGMA user_version;") orelse 0;
        if (ver > 1) return error.UnsupportedSchemaVersion;
        if (ver == 0) {
            try self.execSql("BEGIN IMMEDIATE;");
            errdefer self.execSql("ROLLBACK;") catch {};
            const cur = try self.queryInt64("PRAGMA user_version;") orelse 0;
            if (cur > 1) return error.UnsupportedSchemaVersion;
            if (cur == 0) {
                try self.execSql(SCHEMA_V1);
                try self.execSql("PRAGMA user_version = 1;");
            }
            try self.execSql("COMMIT;");
        }
        return self;
    }

    pub fn close(self: *Store) void {
        if (self.stmt_update_display) |s| _ = sqlite3_finalize(s);
        if (self.stmt_upsert) |s| _ = sqlite3_finalize(s);
        if (self.stmt_delete) |s| _ = sqlite3_finalize(s);
        if (self.stmt_delete_marker) |s| _ = sqlite3_finalize(s);
        _ = sqlite3_close(self.db);
        self.alloc.free(self.path);
        self.* = undefined;
    }

    fn getStmtUpdateDisplay(self: *Store) StoreError!*sqlite3_stmt {
        if (self.stmt_update_display) |s| return s;
        const s = try self.prepare(
            "UPDATE terminals SET title = ?1, cwd = ?2, cols = ?3, rows = ?4 WHERE address = ?5 AND state = 'live'",
        );
        self.stmt_update_display = s;
        return s;
    }

    fn getStmtUpsert(self: *Store) StoreError!*sqlite3_stmt {
        if (self.stmt_upsert) |s| return s;
        const s = try self.prepare(
            \\INSERT INTO terminals (
            \\  address, name, sock_path, state, argv_json, cwd, cols, rows,
            \\  created_ms, finished_ms, pid, parent, labels_json, title, keep,
            \\  reason, exit_code, signal
            \\) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            \\ON CONFLICT(address) DO UPDATE SET
            \\  name = excluded.name,
            \\  sock_path = excluded.sock_path,
            \\  state = excluded.state,
            \\  argv_json = excluded.argv_json,
            \\  cwd = excluded.cwd,
            \\  cols = excluded.cols,
            \\  rows = excluded.rows,
            \\  created_ms = excluded.created_ms,
            \\  finished_ms = excluded.finished_ms,
            \\  pid = excluded.pid,
            \\  parent = excluded.parent,
            \\  labels_json = excluded.labels_json,
            \\  title = excluded.title,
            \\  keep = excluded.keep,
            \\  reason = excluded.reason,
            \\  exit_code = excluded.exit_code,
            \\  signal = excluded.signal
        );
        self.stmt_upsert = s;
        return s;
    }

    fn getStmtDelete(self: *Store) StoreError!*sqlite3_stmt {
        if (self.stmt_delete) |s| return s;
        const s = try self.prepare("DELETE FROM terminals WHERE address = ?");
        self.stmt_delete = s;
        return s;
    }

    fn getStmtDeleteMarker(self: *Store) StoreError!*sqlite3_stmt {
        if (self.stmt_delete_marker) |s| return s;
        const s = try self.prepare("DELETE FROM meta WHERE key = ?");
        self.stmt_delete_marker = s;
        return s;
    }

    /// Batches high-frequency live display metadata (`title`, `cwd`, `cols`, `rows`)
    /// into a single transaction using a cached prepared statement. Only updates rows
    /// with `state = 'live'`, never touching lifecycle columns.
    pub fn flushDisplayBatch(self: *Store, entries: []const DisplayUpdate) StoreError!void {
        if (entries.len == 0) return;
        const stmt = try self.getStmtUpdateDisplay();
        try self.execSql("BEGIN IMMEDIATE;");
        errdefer self.execSql("ROLLBACK;") catch {};

        for (entries) |e| {
            defer {
                _ = sqlite3_reset(stmt);
                _ = sqlite3_clear_bindings(stmt);
            }
            try bindText(stmt, 1, e.title);
            try bindText(stmt, 2, e.cwd);
            try bindInt64(stmt, 3, e.cols);
            try bindInt64(stmt, 4, e.rows);
            try bindText(stmt, 5, e.address);
            const rc = sqlite3_step(stmt);
            if (rc != SQLITE_DONE) return mapSqliteRc(rc);
        }
        try self.execSql("COMMIT;");
    }

    pub fn setMaxPages(self: *Store, max_pages: u64) StoreError!void {
        var buf: [64]u8 = undefined;
        const sql = sys.bufPrintZ(&buf, "PRAGMA max_page_count = {d};", .{max_pages}) catch return error.SqliteError;
        try self.execSql(sql.ptr);
    }

    pub fn lastErrMsg(self: *const Store) []const u8 {
        return std.mem.span(sqlite3_errmsg(self.db));
    }

    fn execSql(self: *Store, sql: [*:0]const u8) StoreError!void {
        var errmsg: ?[*:0]u8 = null;
        const rc = sqlite3_exec(self.db, sql, null, null, &errmsg);
        if (errmsg) |p| sqlite3_free(p);
        if (rc != SQLITE_OK) return mapSqliteRc(rc);
    }

    fn execSqlRetryBusy(self: *Store, sql: [*:0]const u8, budget_ms: i64) StoreError!void {
        const deadline = sys.nowMs() + budget_ms;
        while (true) {
            var errmsg: ?[*:0]u8 = null;
            const rc = sqlite3_exec(self.db, sql, null, null, &errmsg);
            if (errmsg) |p| sqlite3_free(p);
            if (rc == SQLITE_OK) return;
            const primary = rc & 0xff;
            if ((primary == 5 or primary == 6) and sys.nowMs() < deadline) { // SQLITE_BUSY / SQLITE_LOCKED
                sys.sleepMs(25);
                continue;
            }
            return mapSqliteRc(rc);
        }
    }

    fn prepare(self: *Store, sql: []const u8) StoreError!*sqlite3_stmt {
        var stmt: ?*sqlite3_stmt = null;
        const rc = sqlite3_prepare_v2(self.db, sql.ptr, @intCast(sql.len), &stmt, null);
        if (rc != SQLITE_OK or stmt == null) return mapSqliteRc(rc);
        return stmt.?;
    }

    fn queryInt64(self: *Store, sql: []const u8) StoreError!?i64 {
        const stmt = try self.prepare(sql);
        defer _ = sqlite3_finalize(stmt);
        const rc = sqlite3_step(stmt);
        if (rc == SQLITE_ROW) return sqlite3_column_int64(stmt, 0);
        if (rc == SQLITE_DONE) return null;
        return mapSqliteRc(rc);
    }

    fn getMeta(self: *Store, key: []const u8) StoreError!?[]u8 {
        const stmt = try self.prepare("SELECT value FROM meta WHERE key = ?");
        defer _ = sqlite3_finalize(stmt);
        try bindText(stmt, 1, key);
        const rc = sqlite3_step(stmt);
        if (rc == SQLITE_ROW) return try colTextAlloc(self.alloc, stmt, 0);
        if (rc == SQLITE_DONE) return null;
        return mapSqliteRc(rc);
    }

    fn setMeta(self: *Store, key: []const u8, value: []const u8) StoreError!void {
        const stmt = try self.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)");
        defer _ = sqlite3_finalize(stmt);
        try bindText(stmt, 1, key);
        try bindText(stmt, 2, value);
        const rc = sqlite3_step(stmt);
        if (rc != SQLITE_DONE) return mapSqliteRc(rc);
    }

    pub fn getCoreId(self: *Store) StoreError![]u8 {
        try self.execSql("BEGIN IMMEDIATE;");
        errdefer self.execSql("ROLLBACK;") catch {};
        if (try self.getMeta("core_id")) |existing| {
            if (existing.len > 0) {
                try self.execSql("COMMIT;");
                return existing;
            }
            self.alloc.free(existing);
        }
        var raw: [8]u8 = undefined;
        fillRandomBytes(&raw);
        var hex_buf: [16]u8 = undefined;
        const hex = std.fmt.bufPrint(&hex_buf, "{x:0>2}{x:0>2}{x:0>2}{x:0>2}{x:0>2}{x:0>2}{x:0>2}{x:0>2}", .{
            raw[0], raw[1], raw[2], raw[3], raw[4], raw[5], raw[6], raw[7],
        }) catch unreachable;
        try self.setMeta("core_id", hex);
        try self.execSql("COMMIT;");
        return try self.alloc.dupe(u8, hex);
    }

    fn watermark(self: *Store) StoreError!u64 {
        const val = try self.getMeta("next_addr") orelse return 0;
        defer self.alloc.free(val);
        const n = std.fmt.parseInt(u64, val, 10) catch return error.InvalidWatermark;
        var canon_buf: [32]u8 = undefined;
        const canon = std.fmt.bufPrint(&canon_buf, "{d}", .{n}) catch return error.InvalidWatermark;
        if (!std.mem.eql(u8, canon, val)) return error.InvalidWatermark;
        return n;
    }

    pub fn nextAddress(self: *Store) StoreError![]u8 {
        try self.execSql("BEGIN IMMEDIATE;");
        errdefer self.execSql("ROLLBACK;") catch {};
        const next = (try self.watermark()) + 1;
        var buf: [32]u8 = undefined;
        const s = std.fmt.bufPrint(&buf, "{d}", .{next}) catch return error.InvalidWatermark;
        try self.setMeta("next_addr", s);
        try self.execSql("COMMIT;");
        return try std.fmt.allocPrint(self.alloc, "t{d}", .{next});
    }

    pub fn ensureNextAddressAbove(self: *Store, addr: []const u8) StoreError!void {
        if (addr.len < 2 or addr[0] != 't') return;
        const seen = std.fmt.parseInt(u64, addr[1..], 10) catch return;
        if (seen == 0) return;
        try self.execSql("BEGIN IMMEDIATE;");
        errdefer self.execSql("ROLLBACK;") catch {};
        if (seen > try self.watermark()) {
            var buf: [32]u8 = undefined;
            const s = std.fmt.bufPrint(&buf, "{d}", .{seen}) catch return error.InvalidWatermark;
            try self.setMeta("next_addr", s);
        }
        try self.execSql("COMMIT;");
    }

    pub fn getDoc(self: *Store, name: []const u8) StoreError!StoredDoc {
        const stmt = try self.prepare("SELECT value, version FROM docs WHERE name = ?");
        defer _ = sqlite3_finalize(stmt);
        try bindText(stmt, 1, name);
        const rc = sqlite3_step(stmt);
        if (rc == SQLITE_DONE) {
            return .{
                .name = try self.alloc.dupe(u8, name),
                .version = 0,
                .value_json = try self.alloc.dupe(u8, "null"),
            };
        }
        if (rc != SQLITE_ROW) return mapSqliteRc(rc);
        const raw = try colTextAlloc(self.alloc, stmt, 0) orelse try self.alloc.dupe(u8, "null");
        errdefer self.alloc.free(raw);
        const ver = sqlite3_column_int64(stmt, 1);

        // If stored text is valid JSON keep verbatim; otherwise encode as JSON string (matching store.ts).
        var value_json: []u8 = undefined;
        if (json.parse(self.alloc, raw)) |parsed| {
            parsed.deinit();
            value_json = raw;
        } else |_| {
            var w = json.Writer.init(self.alloc);
            defer w.deinit();
            try w.string(raw);
            self.alloc.free(raw);
            value_json = try w.toOwnedSlice();
        }
        return .{
            .name = try self.alloc.dupe(u8, name),
            .version = ver,
            .value_json = value_json,
        };
    }

    pub fn documentVersion(self: *Store, name: []const u8) StoreError!i64 {
        const stmt = try self.prepare("SELECT version FROM docs WHERE name = ?");
        defer _ = sqlite3_finalize(stmt);
        try bindText(stmt, 1, name);
        const rc = sqlite3_step(stmt);
        if (rc == SQLITE_DONE) return 0;
        if (rc != SQLITE_ROW) return mapSqliteRc(rc);
        return sqlite3_column_int64(stmt, 0);
    }

    pub fn setDoc(self: *Store, name: []const u8, value_json: []const u8, expected_version: ?i64) StoreError!SetDocResult {
        try self.execSql("BEGIN IMMEDIATE;");
        errdefer self.execSql("ROLLBACK;") catch {};

        const cur = try self.documentVersion(name);
        if (expected_version) |exp| {
            if (exp != cur) {
                try self.execSql("COMMIT;");
                return .{ .conflict = cur };
            }
        }
        const next = cur + 1;
        {
            const ins = try self.prepare(
                \\INSERT INTO docs (name, value, version, updated_ms)
                \\VALUES (?, ?, ?, ?)
                \\ON CONFLICT(name) DO UPDATE SET
                \\  value = excluded.value,
                \\  version = excluded.version,
                \\  updated_ms = excluded.updated_ms
            );
            defer _ = sqlite3_finalize(ins);
            try bindText(ins, 1, name);
            try bindText(ins, 2, value_json);
            try bindInt64(ins, 3, next);
            try bindInt64(ins, 4, sys.wallMs());
            const rc = sqlite3_step(ins);
            if (rc != SQLITE_DONE) return mapSqliteRc(rc);
        }
        try self.execSql("COMMIT;");
        return .{ .ok = next };
    }

    pub fn pruneReplacementMarkers(self: *Store) StoreError!void {
        try self.execSql(
            \\DELETE FROM meta WHERE key GLOB 'restored_shell:*' AND NOT EXISTS(
            \\  SELECT 1 FROM terminals t WHERE t.address=substr(meta.key,length('restored_shell:')+1)
            \\  AND t.state='live' AND meta.value=t.pid||':'||t.created_ms
            \\)
        );
    }

    pub fn listTerminals(self: *Store) StoreError![]PersistedTerminal {
        const sql = TERMINAL_SELECT ++ " ORDER BY t.created_ms ASC, t.address ASC";
        const stmt = try self.prepare(sql);
        defer _ = sqlite3_finalize(stmt);

        var list: std.ArrayList(PersistedTerminal) = .empty;
        errdefer {
            for (list.items) |*item| item.deinit(self.alloc);
            list.deinit(self.alloc);
        }
        while (true) {
            const rc = sqlite3_step(stmt);
            if (rc == SQLITE_DONE) break;
            if (rc != SQLITE_ROW) return mapSqliteRc(rc);
            try list.append(self.alloc, try self.readTerminalRow(stmt));
        }
        return try list.toOwnedSlice(self.alloc);
    }

    pub fn getTerminal(self: *Store, address: []const u8) StoreError!?PersistedTerminal {
        const sql = TERMINAL_SELECT ++ " WHERE t.address = ?";
        const stmt = try self.prepare(sql);
        defer _ = sqlite3_finalize(stmt);
        try bindText(stmt, 1, address);
        const rc = sqlite3_step(stmt);
        if (rc == SQLITE_DONE) return null;
        if (rc != SQLITE_ROW) return mapSqliteRc(rc);
        return try self.readTerminalRow(stmt);
    }

    /// Durable (`PRAGMA synchronous=FULL`) termination intent recording matching `store.ts`.
    pub fn recordTermination(self: *Store, address: []const u8, pid: i32, created_ms: i64, signal: ?i32) StoreError!void {
        try self.execSql("PRAGMA synchronous=FULL;");
        defer self.execSql("PRAGMA synchronous=NORMAL;") catch {};

        try self.execSql("BEGIN IMMEDIATE;");
        errdefer self.execSql("ROLLBACK;") catch {};

        const stmt = try self.prepare(
            "UPDATE terminals SET reason=?,signal=? WHERE address=? AND state='live' AND pid=? AND created_ms=?",
        );
        defer _ = sqlite3_finalize(stmt);
        try bindText(stmt, 1, if (signal == null) "stop_requested" else "signal_requested");
        if (signal) |sig| try bindInt64(stmt, 2, sig) else try bindNull(stmt, 2);
        try bindText(stmt, 3, address);
        try bindInt64(stmt, 4, pid);
        try bindInt64(stmt, 5, created_ms);
        const rc = sqlite3_step(stmt);
        if (rc != SQLITE_DONE) return mapSqliteRc(rc);
        if (sqlite3_changes(self.db) != 1) return error.IdentityChanged;

        try self.execSql("COMMIT;");
    }

    pub fn saveReplacement(self: *Store, rec: *const PersistedTerminal) StoreError!void {
        try self.execSql("BEGIN IMMEDIATE;");
        errdefer self.execSql("ROLLBACK;") catch {};
        try self.upsertTerminalInner(rec);
        var key_buf: [128]u8 = undefined;
        var val_buf: [64]u8 = undefined;
        const key = std.fmt.bufPrint(&key_buf, "restored_shell:{s}", .{rec.address}) catch return error.SqliteError;
        const val = std.fmt.bufPrint(&val_buf, "{d}:{d}", .{ rec.pid orelse 0, rec.created_ms }) catch return error.SqliteError;
        try self.setMeta(key, val);
        try self.execSql("COMMIT;");
    }

    pub fn upsertTerminal(self: *Store, rec: *const PersistedTerminal) StoreError!void {
        try self.upsertTerminalInner(rec);
    }

    fn upsertTerminalInner(self: *Store, rec: *const PersistedTerminal) StoreError!void {
        var argv_w = json.Writer.init(self.alloc);
        defer argv_w.deinit();
        var has_argv = false;
        if (rec.argv) |arr| {
            has_argv = true;
            try argv_w.beginArray();
            for (arr) |s| try argv_w.string(s);
            try argv_w.endArray();
        }

        var labels_w = json.Writer.init(self.alloc);
        defer labels_w.deinit();
        try labels_w.beginObject();
        for (rec.labels.keys(), rec.labels.values()) |k, v| {
            try labels_w.field(k);
            try labels_w.string(v);
        }
        try labels_w.endObject();

        const stmt = try self.getStmtUpsert();
        defer {
            _ = sqlite3_reset(stmt);
            _ = sqlite3_clear_bindings(stmt);
        }

        try bindText(stmt, 1, rec.address);
        try bindOptText(stmt, 2, rec.name);
        try bindOptText(stmt, 3, rec.sock_path);
        try bindText(stmt, 4, rec.state);
        if (has_argv) try bindText(stmt, 5, argv_w.items()) else try bindNull(stmt, 5);
        try bindText(stmt, 6, rec.cwd);
        try bindInt64(stmt, 7, rec.cols);
        try bindInt64(stmt, 8, rec.rows);
        try bindInt64(stmt, 9, rec.created_ms);
        try bindOptInt64(stmt, 10, rec.finished_ms);
        try bindOptInt64(stmt, 11, if (rec.pid) |p| @as(i64, p) else null);
        try bindOptText(stmt, 12, rec.parent);
        try bindText(stmt, 13, labels_w.items());
        try bindText(stmt, 14, rec.title);
        try bindInt64(stmt, 15, if (rec.keep) 1 else 0);
        try bindOptText(stmt, 16, rec.reason);
        try bindOptInt64(stmt, 17, if (rec.exit_code) |ec| @as(i64, ec) else null);
        try bindOptInt64(stmt, 18, if (rec.signal) |sig| @as(i64, sig) else null);

        const rc = sqlite3_step(stmt);
        if (rc != SQLITE_DONE) return mapSqliteRc(rc);
    }

    pub fn deleteTerminal(self: *Store, address: []const u8) StoreError!bool {
        const del = try self.getStmtDelete();
        const dm = try self.getStmtDeleteMarker();
        try self.execSql("BEGIN IMMEDIATE;");
        errdefer self.execSql("ROLLBACK;") catch {};

        var deleted = false;
        {
            defer {
                _ = sqlite3_reset(del);
                _ = sqlite3_clear_bindings(del);
            }
            try bindText(del, 1, address);
            const rc = sqlite3_step(del);
            if (rc != SQLITE_DONE) return mapSqliteRc(rc);
            deleted = sqlite3_changes(self.db) > 0;
        }
        {
            var key_buf: [128]u8 = undefined;
            if (std.fmt.bufPrint(&key_buf, "restored_shell:{s}", .{address})) |key| {
                defer {
                    _ = sqlite3_reset(dm);
                    _ = sqlite3_clear_bindings(dm);
                }
                try bindText(dm, 1, key);
                _ = sqlite3_step(dm);
            } else |_| {}
        }
        try self.execSql("COMMIT;");
        return deleted;
    }

    fn readTerminalRow(self: *Store, stmt: *sqlite3_stmt) StoreError!PersistedTerminal {
        const alloc = self.alloc;
        const address = try colTextAlloc(alloc, stmt, 0) orelse try alloc.dupe(u8, "");
        errdefer alloc.free(address);
        const state = try colTextAlloc(alloc, stmt, 3) orelse try alloc.dupe(u8, "finished");
        errdefer alloc.free(state);
        const cwd = try colTextAlloc(alloc, stmt, 5) orelse try alloc.dupe(u8, "");
        errdefer alloc.free(cwd);
        const title = try colTextAlloc(alloc, stmt, 13) orelse try alloc.dupe(u8, "");
        errdefer alloc.free(title);

        const cols_raw = colOptInt64(stmt, 6) orelse 80;
        const rows_raw = colOptInt64(stmt, 7) orelse 24;
        const restored_flag = sqlite3_column_int64(stmt, 18) != 0 and std.mem.eql(u8, state, "live");

        var rec: PersistedTerminal = .{
            .restored_shell = restored_flag,
            .address = address,
            .name = try colTextAlloc(alloc, stmt, 1),
            .sock_path = try colTextAlloc(alloc, stmt, 2),
            .state = state,
            .argv = null,
            .cwd = cwd,
            .cols = if (cols_raw > 0 and cols_raw <= 65535) @intCast(cols_raw) else 80,
            .rows = if (rows_raw > 0 and rows_raw <= 65535) @intCast(rows_raw) else 24,
            .created_ms = colOptInt64(stmt, 8) orelse 0,
            .finished_ms = colOptInt64(stmt, 9),
            .pid = if (colOptInt64(stmt, 10)) |p| std.math.cast(i32, p) else null,
            .parent = try colTextAlloc(alloc, stmt, 11),
            .labels = .empty,
            .title = title,
            .keep = (colOptInt64(stmt, 14) orelse 0) == 1,
            .reason = try colTextAlloc(alloc, stmt, 15),
            .exit_code = if (colOptInt64(stmt, 16)) |ec| std.math.cast(i32, ec) else null,
            .signal = if (colOptInt64(stmt, 17)) |sig| std.math.cast(i32, sig) else null,
        };
        errdefer rec.deinit(alloc);

        if (try colTextAlloc(alloc, stmt, 4)) |argv_json| {
            defer alloc.free(argv_json);
            rec.argv = try parseStringArray(alloc, argv_json);
        }
        if (try colTextAlloc(alloc, stmt, 12)) |labels_json| {
            defer alloc.free(labels_json);
            try parseLabelsMap(alloc, labels_json, &rec.labels);
        }
        return rec;
    }
};

pub fn stripLocalPrefix(target: []const u8, core_id: []const u8, session: []const u8) ?[]const u8 {
    const slash = std.mem.indexOfScalar(u8, target, '/') orelse return target;
    const prefix = target[0..slash];
    const rest = target[slash + 1 ..];
    if (rest.len == 0 or std.mem.indexOfScalar(u8, rest, '/') != null) return null;
    if (std.mem.eql(u8, prefix, core_id) or std.mem.eql(u8, prefix, session)) return rest;
    return null;
}

fn verifyOwnedRegularOrAbsent(path_z: [:0]const u8) StoreError!void {
    var st: sys.Stat = undefined;
    if (sys.lstatPath(path_z.ptr, &st)) {
        if (!sys.isRegMode(st.mode) or st.uid != c.geteuid()) return error.SymlinkRejected;
    }
}

fn mapSqliteRc(rc: c_int) StoreError {
    const primary = rc & 0xff;
    return switch (primary) {
        13 => error.SqliteFull, // SQLITE_FULL
        8 => error.SqliteReadonly, // SQLITE_READONLY
        7 => error.OutOfMemory, // SQLITE_NOMEM
        else => error.SqliteError,
    };
}

fn mapErrno(e: c_int) StoreError {
    if (e == sys.errInt(.NOSPC) or e == sys.errInt(.DQUOT)) return error.SqliteFull;
    if (e == sys.errInt(.ROFS)) return error.SqliteReadonly;
    if (e == sys.errInt(.NOMEM)) return error.OutOfMemory;
    return error.SqliteError;
}

fn bindText(stmt: *sqlite3_stmt, idx: c_int, s: []const u8) StoreError!void {
    const ptr: [*]const u8 = if (s.len > 0) s.ptr else "";
    const rc = sqlite3_bind_text(stmt, idx, ptr, @intCast(s.len), SQLITE_TRANSIENT);
    if (rc != SQLITE_OK) return mapSqliteRc(rc);
}

fn bindOptText(stmt: *sqlite3_stmt, idx: c_int, s: ?[]const u8) StoreError!void {
    if (s) |v| return bindText(stmt, idx, v);
    return bindNull(stmt, idx);
}

fn bindInt64(stmt: *sqlite3_stmt, idx: c_int, v: i64) StoreError!void {
    const rc = sqlite3_bind_int64(stmt, idx, v);
    if (rc != SQLITE_OK) return mapSqliteRc(rc);
}

fn bindOptInt64(stmt: *sqlite3_stmt, idx: c_int, v: ?i64) StoreError!void {
    if (v) |n| return bindInt64(stmt, idx, n);
    return bindNull(stmt, idx);
}

fn bindNull(stmt: *sqlite3_stmt, idx: c_int) StoreError!void {
    const rc = sqlite3_bind_null(stmt, idx);
    if (rc != SQLITE_OK) return mapSqliteRc(rc);
}

fn colTextAlloc(alloc: std.mem.Allocator, stmt: *sqlite3_stmt, col: c_int) !?[]u8 {
    if (sqlite3_column_type(stmt, col) == SQLITE_NULL) return null;
    const ptr = sqlite3_column_text(stmt, col) orelse return try alloc.dupe(u8, "");
    const len: usize = @intCast(@max(0, sqlite3_column_bytes(stmt, col)));
    return try alloc.dupe(u8, ptr[0..len]);
}

fn colOptInt64(stmt: *sqlite3_stmt, col: c_int) ?i64 {
    if (sqlite3_column_type(stmt, col) == SQLITE_NULL) return null;
    return sqlite3_column_int64(stmt, col);
}

fn parseStringArray(alloc: std.mem.Allocator, raw: []const u8) !?[][]u8 {
    var parsed = json.parse(alloc, raw) catch return null;
    defer parsed.deinit();
    const arr = switch (parsed.value) {
        .array => |a| a,
        else => return null,
    };
    for (arr.items) |elem| {
        if (elem != .string) return null;
    }
    const out = try alloc.alloc([]u8, arr.items.len);
    var filled: usize = 0;
    errdefer {
        for (out[0..filled]) |s| alloc.free(s);
        alloc.free(out);
    }
    for (arr.items, 0..) |elem, i| {
        out[i] = try alloc.dupe(u8, elem.string);
        filled = i + 1;
    }
    return out;
}

fn parseLabelsMap(alloc: std.mem.Allocator, raw: []const u8, out: *std.StringArrayHashMapUnmanaged([]u8)) !void {
    var parsed = json.parse(alloc, raw) catch return;
    defer parsed.deinit();
    const obj = switch (parsed.value) {
        .object => |o| o,
        else => return,
    };
    var it = obj.iterator();
    while (it.next()) |entry| {
        if (entry.value_ptr.* != .string) continue;
        const k = try alloc.dupe(u8, entry.key_ptr.*);
        errdefer alloc.free(k);
        const v = try alloc.dupe(u8, entry.value_ptr.string);
        errdefer alloc.free(v);
        if (out.fetchSwapRemove(k)) |old| {
            alloc.free(old.key);
            alloc.free(old.value);
        }
        try out.put(alloc, k, v);
    }
}

pub fn fillRandomBytes(out: []u8) void {
    const fd = c.open("/dev/urandom", .{ .ACCMODE = .RDONLY, .CLOEXEC = true });
    if (fd >= 0) {
        defer _ = c.close(fd);
        var got: usize = 0;
        while (got < out.len) {
            const n = c.read(fd, out.ptr + got, out.len - got);
            if (n <= 0) break;
            got += @intCast(n);
        }
        if (got == out.len) return;
    }
    var prng = std.Random.DefaultPrng.init(@bitCast(sys.wallMs() ^ (@as(i64, c.getpid()) << 20)));
    prng.fill(out);
}

test "Store schema v1, watermark, docs CAS, terminals, recordTermination, saveReplacement" {
    const a = std.testing.allocator;
    var tmp_buf: [256]u8 = undefined;
    const dir = try std.fmt.bufPrint(&tmp_buf, "/tmp/termcore-store-test-{d}-{d}", .{ c.getpid(), sys.nowMs() });
    try std.testing.expect(sys.mkdirP0700(dir));
    defer {
        var rm_buf: [320]u8 = undefined;
        if (sys.bufPrintZ(&rm_buf, "{s}/test.db", .{dir})) |p| _ = c.unlink(p.ptr) else |_| {}
        if (sys.bufPrintZ(&rm_buf, "{s}/test.db-wal", .{dir})) |p| _ = c.unlink(p.ptr) else |_| {}
        if (sys.bufPrintZ(&rm_buf, "{s}/test.db-shm", .{dir})) |p| _ = c.unlink(p.ptr) else |_| {}
        if (sys.bufPrintZ(&rm_buf, "{s}", .{dir})) |p| _ = c.rmdir(p.ptr) else |_| {}
    }

    var path_buf: [300]u8 = undefined;
    const db_path = try std.fmt.bufPrint(&path_buf, "{s}/test.db", .{dir});

    var s = try Store.open(a, db_path);
    defer s.close();

    try std.testing.expectEqual(@as(?i64, 2), try s.queryInt64("PRAGMA auto_vacuum;"));

    const cid = try s.getCoreId();
    defer a.free(cid);
    try std.testing.expectEqual(@as(usize, 16), cid.len);

    const a1 = try s.nextAddress();
    defer a.free(a1);
    try std.testing.expectEqualStrings("t1", a1);
    try s.ensureNextAddressAbove("t10");
    const a2 = try s.nextAddress();
    defer a.free(a2);
    try std.testing.expectEqualStrings("t11", a2);

    // Doc CAS
    var d0 = try s.getDoc("layout");
    defer d0.deinit(a);
    try std.testing.expectEqual(@as(i64, 0), d0.version);
    try std.testing.expectEqualStrings("null", d0.value_json);

    const r1 = try s.setDoc("layout", "{\"a\":1}", 0);
    try std.testing.expectEqual(SetDocResult{ .ok = 1 }, r1);
    const r_conflict = try s.setDoc("layout", "{\"a\":2}", 0);
    try std.testing.expectEqual(SetDocResult{ .conflict = 1 }, r_conflict);

    // Terminal upsert + recordTermination + saveReplacement
    var rec: PersistedTerminal = .{
        .address = try a.dupe(u8, "t1"),
        .state = try a.dupe(u8, "live"),
        .cwd = try a.dupe(u8, "/tmp"),
        .title = try a.dupe(u8, "shell"),
        .created_ms = 12345,
        .pid = 777,
        .keep = true,
    };
    defer rec.deinit(a);
    try s.upsertTerminal(&rec);
    try s.recordTermination("t1", 777, 12345, null);

    var loaded = (try s.getTerminal("t1")).?;
    defer loaded.deinit(a);
    try std.testing.expectEqualStrings("stop_requested", loaded.reason.?);
    try std.testing.expect(!loaded.restored_shell);

    try s.saveReplacement(&rec);
    var loaded2 = (try s.getTerminal("t1")).?;
    defer loaded2.deinit(a);
    try std.testing.expect(loaded2.restored_shell);

    try std.testing.expect(try s.deleteTerminal("t1"));
    try std.testing.expect((try s.getTerminal("t1")) == null);

    // SQLITE_FULL via PRAGMA max_page_count maps to error.SqliteFull.
    try s.setMaxPages(4);
    const big_title = try a.alloc(u8, 32 * 1024);
    defer a.free(big_title);
    @memset(big_title, 'X');
    const big_rec: PersistedTerminal = .{
        .address = @constCast("t99"),
        .state = @constCast("live"),
        .cwd = @constCast("/tmp"),
        .title = big_title,
    };
    try std.testing.expectError(error.SqliteFull, s.upsertTerminal(&big_rec));
}

test "Store flushDisplayBatch updates only live rows, caches statements across trigger schema changes, and preserves lifecycle fields" {
    const a = std.testing.allocator;
    var tmp_buf: [256]u8 = undefined;
    const dir = try std.fmt.bufPrint(&tmp_buf, "/tmp/termcore-batch-test-{d}-{d}", .{ c.getpid(), sys.nowMs() });
    try std.testing.expect(sys.mkdirP0700(dir));
    defer {
        var rm_buf: [320]u8 = undefined;
        if (sys.bufPrintZ(&rm_buf, "{s}/test.db", .{dir})) |p| _ = c.unlink(p.ptr) else |_| {}
        if (sys.bufPrintZ(&rm_buf, "{s}/test.db-wal", .{dir})) |p| _ = c.unlink(p.ptr) else |_| {}
        if (sys.bufPrintZ(&rm_buf, "{s}/test.db-shm", .{dir})) |p| _ = c.unlink(p.ptr) else |_| {}
        if (sys.bufPrintZ(&rm_buf, "{s}", .{dir})) |p| _ = c.rmdir(p.ptr) else |_| {}
    }

    var path_buf: [300]u8 = undefined;
    const db_path = try std.fmt.bufPrint(&path_buf, "{s}/test.db", .{dir});

    var s = try Store.open(a, db_path);
    defer s.close();

    var t1: PersistedTerminal = .{
        .address = try a.dupe(u8, "t1"),
        .state = try a.dupe(u8, "live"),
        .cwd = try a.dupe(u8, "/a"),
        .title = try a.dupe(u8, "old1"),
        .cols = 80,
        .rows = 24,
        .created_ms = 100,
        .pid = 11,
        .keep = true,
    };
    defer t1.deinit(a);
    var t2: PersistedTerminal = .{
        .address = try a.dupe(u8, "t2"),
        .state = try a.dupe(u8, "live"),
        .cwd = try a.dupe(u8, "/b"),
        .title = try a.dupe(u8, "old2"),
        .cols = 80,
        .rows = 24,
        .created_ms = 200,
        .pid = 22,
        .keep = false,
    };
    defer t2.deinit(a);
    var t3: PersistedTerminal = .{
        .address = try a.dupe(u8, "t3"),
        .state = try a.dupe(u8, "finished"),
        .cwd = try a.dupe(u8, "/done"),
        .title = try a.dupe(u8, "final"),
        .cols = 80,
        .rows = 24,
        .created_ms = 300,
        .finished_ms = 350,
        .reason = try a.dupe(u8, "exited"),
        .exit_code = 0,
    };
    defer t3.deinit(a);

    try s.upsertTerminal(&t1);
    try s.upsertTerminal(&t2);
    try s.upsertTerminal(&t3);
    try std.testing.expect(s.stmt_upsert != null);

    try s.flushDisplayBatch(&.{
        .{ .address = "t1", .title = "vim", .cwd = "/src", .cols = 120, .rows = 40 },
        .{ .address = "t2", .title = "cargo", .cwd = "/work", .cols = 100, .rows = 30 },
        .{ .address = "t3", .title = "SHOULD_NOT_WRITE", .cwd = "/bad", .cols = 10, .rows = 10 },
    });
    try std.testing.expect(s.stmt_update_display != null);

    var r1 = (try s.getTerminal("t1")).?;
    defer r1.deinit(a);
    try std.testing.expectEqualStrings("vim", r1.title);
    try std.testing.expectEqualStrings("/src", r1.cwd);
    try std.testing.expectEqual(@as(u16, 120), r1.cols);
    try std.testing.expectEqual(@as(u16, 40), r1.rows);
    try std.testing.expect(r1.keep);
    try std.testing.expectEqual(@as(?i32, 11), r1.pid);

    var r2 = (try s.getTerminal("t2")).?;
    defer r2.deinit(a);
    try std.testing.expectEqualStrings("cargo", r2.title);
    try std.testing.expectEqualStrings("/work", r2.cwd);

    // Finished terminal MUST NOT be touched by flushDisplayBatch.
    var r3 = (try s.getTerminal("t3")).?;
    defer r3.deinit(a);
    try std.testing.expectEqualStrings("final", r3.title);
    try std.testing.expectEqualStrings("/done", r3.cwd);
    try std.testing.expectEqual(@as(u16, 80), r3.cols);

    // Cached prepared statements recompile cleanly across external trigger creation/removal.
    try s.execSql("CREATE TRIGGER block_upd BEFORE UPDATE ON terminals BEGIN SELECT RAISE(ABORT, 'blocked'); END;");
    try std.testing.expectError(error.SqliteError, s.flushDisplayBatch(&.{
        .{ .address = "t1", .title = "blocked", .cwd = "/x", .cols = 90, .rows = 25 },
    }));
    try s.execSql("DROP TRIGGER block_upd;");
    try s.flushDisplayBatch(&.{
        .{ .address = "t1", .title = "recovered", .cwd = "/ok", .cols = 95, .rows = 28 },
    });
    var r1b = (try s.getTerminal("t1")).?;
    defer r1b.deinit(a);
    try std.testing.expectEqualStrings("recovered", r1b.title);
    try std.testing.expectEqualStrings("/ok", r1b.cwd);
    try std.testing.expectEqual(@as(u16, 95), r1b.cols);

    try std.testing.expect(try s.deleteTerminal("t2"));
    try std.testing.expect(s.stmt_delete != null);
    try std.testing.expect((try s.getTerminal("t2")) == null);
}
