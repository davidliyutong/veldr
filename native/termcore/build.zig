//! Unified Zig build for the terminal holder (`holder`) and standalone
//! terminal core daemon (`termcore`). Both binaries import Ghostty's pure-Zig
//! `ghostty-vt` module directly from the pinned Ghostty source tree (shared
//! with the browser WASM build), and `termcore` compiles the pinned official
//! SQLite amalgamation (`sqlite3.c`) via `zig cc`.
const std = @import("std");

const Platform = struct {
    name: []const u8,
    triple: []const u8,
    static_link: bool = false,
};

const platforms = [_]Platform{
    .{ .name = "darwin-arm64", .triple = "aarch64-macos.12.0" },
    .{ .name = "darwin-amd64", .triple = "x86_64-macos.12.0" },
    .{ .name = "linux-amd64", .triple = "x86_64-linux-gnu.2.17" },
    .{ .name = "linux-arm64", .triple = "aarch64-linux-gnu.2.17" },
    .{ .name = "linux-amd64-musl", .triple = "x86_64-linux-musl", .static_link = true },
    .{ .name = "linux-arm64-musl", .triple = "aarch64-linux-musl", .static_link = true },
};

const VtFeatures = struct {
    snapshot: bool = true,
    formatter: bool = false,
    selection: bool = false,
};

const UnicodeTables = struct {
    props_output: std.Build.LazyPath,
    symbols_output: std.Build.LazyPath,

    fn init(
        b: *std.Build,
        ghostty_src: []const u8,
        uucode_tables: std.Build.LazyPath,
        uucode_config: std.Build.LazyPath,
    ) UnicodeTables {
        const props_exe = b.addExecutable(.{
            .name = "props-unigen",
            .root_module = b.createModule(.{
                .root_source_file = ghosttyPath(b, ghostty_src, "src/unicode/props_uucode.zig"),
                .target = b.graph.host,
                .strip = false,
                .omit_frame_pointer = false,
                .unwind_tables = .sync,
            }),
            .use_llvm = true,
        });
        const symbols_exe = b.addExecutable(.{
            .name = "symbols-unigen",
            .root_module = b.createModule(.{
                .root_source_file = ghosttyPath(b, ghostty_src, "src/unicode/symbols_uucode.zig"),
                .target = b.graph.host,
                .strip = false,
                .omit_frame_pointer = false,
                .unwind_tables = .sync,
            }),
            .use_llvm = true,
        });

        const host_uucode = b.dependency("uucode", .{
            .target = b.graph.host,
            .tables_path = uucode_tables,
            .build_config_path = uucode_config,
        }).module("uucode");
        props_exe.root_module.addImport("uucode", host_uucode);
        symbols_exe.root_module.addImport("uucode", host_uucode);

        const props_run = b.addRunArtifact(props_exe);
        const symbols_run = b.addRunArtifact(symbols_exe);
        const wf = b.addWriteFiles();
        return .{
            .props_output = wf.addCopyFile(props_run.captureStdOut(.{}), "props.zig"),
            .symbols_output = wf.addCopyFile(symbols_run.captureStdOut(.{}), "symbols.zig"),
        };
    }

    fn addToModule(self: UnicodeTables, mod: *std.Build.Module) void {
        mod.addAnonymousImport("unicode_tables", .{
            .root_source_file = self.props_output,
        });
        mod.addAnonymousImport("symbols_tables", .{
            .root_source_file = self.symbols_output,
        });
    }
};

fn ghosttyPath(b: *std.Build, ghostty_src: []const u8, sub: []const u8) std.Build.LazyPath {
    return .{ .cwd_relative = b.fmt("{s}/{s}", .{ ghostty_src, sub }) };
}

fn createVtModule(
    b: *std.Build,
    ghostty_src: []const u8,
    target: std.Build.ResolvedTarget,
    optimize: std.builtin.OptimizeMode,
    uucode_tables: std.Build.LazyPath,
    uucode_config: std.Build.LazyPath,
    unicode_tables: UnicodeTables,
    features: VtFeatures,
) *std.Build.Module {
    const uucode_mod = b.dependency("uucode", .{
        .target = target,
        .optimize = optimize,
        .tables_path = uucode_tables,
        .build_config_path = uucode_config,
    }).module("uucode");
    const general_options = b.addOptions();
    general_options.addOption(bool, "simd", false);
    general_options.addOption(bool, "wasm_shared", false);

    const Artifact = enum { ghostty, lib };
    const term_opts = b.addOptions();
    term_opts.addOption(Artifact, "artifact", .lib);
    term_opts.addOption(bool, "c_abi", false);
    term_opts.addOption(bool, "oniguruma", false);
    term_opts.addOption(bool, "simd", false);
    term_opts.addOption(bool, "slow_runtime_safety", optimize == .debug);
    term_opts.addOption(bool, "tmux_control_mode", false);
    term_opts.addOption(bool, "snapshot", features.snapshot);
    term_opts.addOption(bool, "formatter", features.formatter);
    term_opts.addOption(bool, "selection", features.selection);
    term_opts.addOption(bool, "search", false);
    term_opts.addOption(bool, "render_state", false);
    term_opts.addOption(bool, "input_encode", false);
    term_opts.addOption(bool, "color", false);
    term_opts.addOption(bool, "grid_introspection", false);
    term_opts.addOption(bool, "glyph_protocol", false);
    term_opts.addOption(bool, "kitty_graphics", false);
    term_opts.addOption([]const u8, "version_string", "1.1.0-dev");
    term_opts.addOption(usize, "version_major", 1);
    term_opts.addOption(usize, "version_minor", 1);
    term_opts.addOption(usize, "version_patch", 0);
    term_opts.addOption(?[]const u8, "version_pre", "dev");
    term_opts.addOption(?[]const u8, "version_build", null);

    const vt_mod = b.createModule(.{
        .root_source_file = ghosttyPath(b, ghostty_src, "src/lib_vt.zig"),
        .target = target,
        .optimize = optimize,
    });
    vt_mod.addOptions("build_options", general_options);
    vt_mod.addOptions("terminal_options", term_opts);
    unicode_tables.addToModule(vt_mod);
    vt_mod.addImport("uucode", uucode_mod);
    return vt_mod;
}

fn addSqlite(b: *std.Build, mod: *std.Build.Module, sqlite_src: []const u8) void {
    const prefix_map = b.fmt("-ffile-prefix-map={s}=/sqlite", .{sqlite_src});
    mod.addIncludePath(.{ .cwd_relative = sqlite_src });
    mod.addCSourceFile(.{
        .file = .{ .cwd_relative = b.fmt("{s}/sqlite3.c", .{sqlite_src}) },
        .flags = &.{
            "-std=c99",
            "-O2",
            "-DNDEBUG",
            "-fno-sanitize=undefined",
            prefix_map,
            "-DSQLITE_THREADSAFE=0",
            "-DSQLITE_OMIT_LOAD_EXTENSION=1",
            "-DSQLITE_OMIT_DEPRECATED=1",
            "-DSQLITE_OMIT_PROGRESS_CALLBACK=1",
            "-DSQLITE_OMIT_SHARED_CACHE=1",
            "-DSQLITE_DEFAULT_WAL_SYNCHRONOUS=1",
            "-DSQLITE_DQS=0",
            "-DSQLITE_USE_URI=0",
            "-DSQLITE_TEMP_STORE=2",
        },
    });
}

fn resolvePlatform(b: *std.Build, p: Platform) std.Build.ResolvedTarget {
    var query = std.Target.Query.parse(.{ .arch_os_abi = p.triple }) catch @panic("invalid platform triple");
    query.cpu_model = .baseline;
    return b.resolveTargetQuery(query);
}

fn addTerminal(b: *std.Build, mod: *std.Build.Module, vt: *std.Build.Module) void {
    const common = b.createModule(.{ .root_source_file = b.path("src/common.zig") });
    common.addImport("ghostty-vt", vt);
    mod.addImport("terminal", common);
}

fn addBinary(
    b: *std.Build,
    name: []const u8,
    root_src: []const u8,
    target: std.Build.ResolvedTarget,
    optimize: std.builtin.OptimizeMode,
    strip: bool,
    static_link: bool,
    ghostty_src: []const u8,
    sqlite_src: ?[]const u8,
    uucode_tables: std.Build.LazyPath,
    uucode_config: std.Build.LazyPath,
    unicode_tables: UnicodeTables,
    features: VtFeatures,
) *std.Build.Step.Compile {
    const vt_mod = createVtModule(b, ghostty_src, target, optimize, uucode_tables, uucode_config, unicode_tables, features);
    const mod = b.createModule(.{
        .root_source_file = b.path(root_src),
        .target = target,
        .optimize = optimize,
        .link_libc = true,
        .strip = strip,
        .omit_frame_pointer = if (target.result.os.tag.isDarwin()) false else strip,
    });
    mod.addImport("ghostty-vt", vt_mod);
    if (sqlite_src) |s| addSqlite(b, mod, s) else addTerminal(b, mod, vt_mod);
    const exe = b.addExecutable(.{
        .name = name,
        .root_module = mod,
        .linkage = if (static_link) .static else null,
    });
    // On Linux std.start raises the soft RLIMIT_STACK to the size PT_GNU_STACK
    // asks for, and the terminals' programs would inherit it. Zero asks for none.
    if (target.result.os.tag == .linux) exe.stack_size = 0;
    return exe;
}

fn platformSelected(filter: ?[]const u8, name: []const u8) bool {
    const csv = filter orelse return true;
    if (csv.len == 0) return true;
    var it = std.mem.splitScalar(u8, csv, ',');
    while (it.next()) |item| {
        if (std.mem.eql(u8, item, name)) return true;
    }
    return false;
}

pub fn build(b: *std.Build) void {
    const ghostty_src = b.option([]const u8, "ghostty-src", "Path to pinned Ghostty source tree") orelse
        @panic("missing required -Dghostty-src=<path>");
    const sqlite_src = b.option([]const u8, "sqlite-src", "Path to pinned SQLite amalgamation directory");
    const optimize = b.option(std.builtin.OptimizeMode, "optimize", "Optimization mode (default: small)") orelse .small;
    const holder = b.option([]const u8, "holder", "Name of the holder module and executable") orelse @panic("missing -Dholder");
    const holder_src = b.fmt("../{s}/src/main.zig", .{holder});
    const only = b.option([]const u8, "only", "Which binary to build") orelse "all";
    const host_only = b.option(bool, "host-only", "Build only for the current host platform") orelse false;
    const targets_filter = b.option([]const u8, "targets", "Comma-separated subset of platforms to build");
    const strip = b.option(bool, "strip", "Strip debug symbols (default: true)") orelse true;

    const uucode_config = ghosttyPath(b, ghostty_src, "src/build/uucode_config.zig");
    const uucode_tables = b.dependency("uucode", .{
        .build_config_path = uucode_config,
    }).namedLazyPath("tables.zig");
    const unicode_tables = UnicodeTables.init(b, ghostty_src, uucode_tables, uucode_config);

    const build_holder = std.mem.eql(u8, only, "all") or std.mem.eql(u8, only, holder);
    const build_core = std.mem.eql(u8, only, "all") or std.mem.eql(u8, only, "termcore");
    if (!build_core and !build_holder) @panic("unknown executable");

    const holder_features: VtFeatures = .{ .snapshot = true };
    const core_features: VtFeatures = .{ .snapshot = true, .formatter = true, .selection = true };

    if (host_only) {
        var host_query = b.graph.host.query;
        if (b.graph.host.result.os.tag == .macos) {
            host_query.os_version_min = .{ .semver = .{ .major = 12, .minor = 0, .patch = 0 } };
        }
        const host_target = b.resolveTargetQuery(host_query);
        const static_host = host_target.result.os.tag == .linux and host_target.result.abi.isMusl();
        if (build_holder) {
            b.installArtifact(addBinary(
                b,
                holder,
                holder_src,
                host_target,
                optimize,
                strip,
                static_host,
                ghostty_src,
                null,
                uucode_tables,
                uucode_config,
                unicode_tables,
                holder_features,
            ));
        }
        if (build_core) {
            const sql = sqlite_src orelse @panic("missing required -Dsqlite-src=<path> for termcore");
            b.installArtifact(addBinary(
                b,
                "termcore",
                "src/core.zig",
                host_target,
                optimize,
                strip,
                static_host,
                ghostty_src,
                sql,
                uucode_tables,
                uucode_config,
                unicode_tables,
                core_features,
            ));
        }
    } else {
        for (platforms) |p| {
            if (!platformSelected(targets_filter, p.name)) continue;
            const target = resolvePlatform(b, p);
            if (build_holder) {
                b.installArtifact(addBinary(
                    b,
                    b.fmt("{s}-{s}", .{ holder, p.name }),
                    holder_src,
                    target,
                    optimize,
                    strip,
                    p.static_link,
                    ghostty_src,
                    null,
                    uucode_tables,
                    uucode_config,
                    unicode_tables,
                    holder_features,
                ));
            }
            if (build_core) {
                const sql = sqlite_src orelse @panic("missing required -Dsqlite-src=<path> for termcore");
                b.installArtifact(addBinary(
                    b,
                    b.fmt("termcore-{s}", .{p.name}),
                    "src/core.zig",
                    target,
                    optimize,
                    strip,
                    p.static_link,
                    ghostty_src,
                    sql,
                    uucode_tables,
                    uucode_config,
                    unicode_tables,
                    core_features,
                ));
            }
        }
    }

    const test_step = b.step("test", "Run Zig unit tests for holder and termcore");
    const host_vt = createVtModule(b, ghostty_src, b.graph.host, .debug, uucode_tables, uucode_config, unicode_tables, core_features);

    const holder_tests_mod = b.createModule(.{
        .root_source_file = b.path(holder_src),
        .target = b.graph.host,
        .optimize = .debug,
        .link_libc = true,
    });
    addTerminal(b, holder_tests_mod, host_vt);
    const holder_tests = b.addTest(.{ .root_module = holder_tests_mod });
    test_step.dependOn(&b.addRunArtifact(holder_tests).step);

    if (sqlite_src) |sql| {
        const core_tests_mod = b.createModule(.{
            .root_source_file = b.path("src/core.zig"),
            .target = b.graph.host,
            .optimize = .debug,
            .link_libc = true,
        });
        core_tests_mod.addImport("ghostty-vt", host_vt);
        addSqlite(b, core_tests_mod, sql);
        const core_tests = b.addTest(.{ .root_module = core_tests_mod });
        test_step.dependOn(&b.addRunArtifact(core_tests).step);
    }
}
