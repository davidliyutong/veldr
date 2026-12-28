//! Domain-agnostic OS process inspection and Unix-socket peer credentials.
//!
//! Zero plugin or AI-agent business logic lives here: callers pass explicit
//! limits and environment-variable allowlists.

use crate::error::SysError;

/// Default maximum `/proc` entries inspected in a process-table scan.
pub const DEFAULT_MAX_PROCS: usize = 1 << 16;
/// Default maximum open file descriptors inspected for a single process.
pub const DEFAULT_MAX_FDS: usize = 4096;
/// Default maximum bytes read for process arguments / environment.
pub const DEFAULT_MAX_ENVIRON_BYTES: usize = 1 << 20;

/// Credentials of the peer process connected on a Unix domain socket.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PeerCred {
    pub pid: i32,
    pub uid: u32,
}

/// Parent PID and kernel command name (`comm`) of a process.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProcParent {
    pub ppid: i32,
    pub name: String,
}

/// Minimal process-table row.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ProcEntry {
    pub pid: i32,
    pub ppid: i32,
    pub pgid: i32,
}

/// Process command-line arguments and (optionally allowlist-filtered)
/// environment entries.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ProcArgsEnv {
    pub argv: Vec<String>,
    pub env: Vec<(String, String)>,
}

/// Returns the PID and UID of the peer connected to Unix domain socket `fd`.
#[cfg(target_os = "linux")]
pub fn peer_cred(fd: i32) -> Result<PeerCred, SysError> {
    if fd < 0 {
        return Err(SysError::from_errno(libc::EBADF, "getsockopt", None));
    }
    let mut cred: libc::ucred = unsafe { std::mem::zeroed() };
    let mut len = std::mem::size_of::<libc::ucred>() as libc::socklen_t;
    let rc = unsafe {
        libc::getsockopt(
            fd,
            libc::SOL_SOCKET,
            libc::SO_PEERCRED,
            (&mut cred as *mut libc::ucred).cast(),
            &mut len,
        )
    };
    if rc != 0 {
        return Err(SysError::last_os_error("getsockopt", None));
    }
    Ok(PeerCred {
        pid: cred.pid,
        uid: cred.uid,
    })
}

#[cfg(target_os = "macos")]
pub fn peer_cred(fd: i32) -> Result<PeerCred, SysError> {
    if fd < 0 {
        return Err(SysError::from_errno(libc::EBADF, "getsockopt", None));
    }
    let mut cred: libc::xucred = unsafe { std::mem::zeroed() };
    let mut cred_len = std::mem::size_of::<libc::xucred>() as libc::socklen_t;
    let rc = unsafe {
        libc::getsockopt(
            fd,
            libc::SOL_LOCAL,
            libc::LOCAL_PEERCRED,
            (&mut cred as *mut libc::xucred).cast(),
            &mut cred_len,
        )
    };
    if rc != 0 {
        return Err(SysError::last_os_error("getsockopt", None));
    }
    let mut pid: libc::pid_t = 0;
    let mut pid_len = std::mem::size_of::<libc::pid_t>() as libc::socklen_t;
    let rc2 = unsafe {
        libc::getsockopt(
            fd,
            libc::SOL_LOCAL,
            libc::LOCAL_PEERPID,
            (&mut pid as *mut libc::pid_t).cast(),
            &mut pid_len,
        )
    };
    if rc2 != 0 {
        return Err(SysError::last_os_error("getsockopt", None));
    }
    Ok(PeerCred {
        pid,
        uid: cred.cr_uid,
    })
}

#[cfg(not(any(target_os = "linux", target_os = "macos")))]
pub fn peer_cred(_fd: i32) -> Result<PeerCred, SysError> {
    Err(SysError::unsupported("getsockopt", None))
}

/// Creates a connected pair of close-on-exec Unix stream sockets (Linux).
#[cfg(target_os = "linux")]
pub fn socket_pair() -> Result<(i32, i32), SysError> {
    let mut sv = [-1i32; 2];
    let rc = unsafe {
        libc::socketpair(
            libc::AF_UNIX,
            libc::SOCK_STREAM | libc::SOCK_CLOEXEC,
            0,
            sv.as_mut_ptr(),
        )
    };
    if rc != 0 {
        return Err(SysError::last_os_error("socketpair", None));
    }
    Ok((sv[0], sv[1]))
}

#[cfg(not(target_os = "linux"))]
pub fn socket_pair() -> Result<(i32, i32), SysError> {
    Err(SysError::unsupported("socketpair", None))
}

// ---------------------------------------------------------------------------
// macOS compile-time kernel / libproc structures
// ---------------------------------------------------------------------------

#[cfg(target_os = "macos")]
mod darwin {
    use super::*;
    use std::ffi::CStr;
    use std::mem::{offset_of, size_of};

    /// Compile-time 64-bit XNU `struct kinfo_proc` (`<sys/sysctl.h>`).
    #[repr(C)]
    #[derive(Clone, Copy)]
    pub(super) struct KinfoProc {
        pub p_starttime: libc::timeval,
        _pad1: [u8; 24],
        pub p_pid: libc::pid_t,
        _pad2: [u8; 199],
        pub p_comm: [libc::c_char; 17],
        _pad3: [u8; 300],
        pub e_ppid: libc::pid_t,
        pub e_pgid: libc::pid_t,
        _pad4: [u8; 8],
        pub e_tpgid: libc::pid_t,
        _pad5: [u8; 68],
    }

    const _: () = {
        assert!(size_of::<KinfoProc>() == 648);
        assert!(offset_of!(KinfoProc, p_starttime) == 0);
        assert!(offset_of!(KinfoProc, p_pid) == 40);
        assert!(offset_of!(KinfoProc, p_comm) == 243);
        assert!(offset_of!(KinfoProc, e_ppid) == 560);
        assert!(offset_of!(KinfoProc, e_pgid) == 564);
        assert!(offset_of!(KinfoProc, e_tpgid) == 576);
    };

    /// Compile-time `<sys/proc_info.h>` `struct proc_fileinfo`.
    #[repr(C)]
    #[derive(Clone, Copy)]
    struct ProcFileInfo {
        fi_openflags: u32,
        fi_status: u32,
        fi_offset: libc::off_t,
        fi_type: i32,
        fi_guardflags: u32,
    }

    /// Compile-time `<sys/proc_info.h>` `struct vnode_fdinfowithpath`.
    #[repr(C)]
    struct VnodeFdInfoWithPath {
        pfi: ProcFileInfo,
        pvip: libc::vnode_info_path,
    }

    const _: () = {
        assert!(size_of::<ProcFileInfo>() == 24);
        assert!(size_of::<VnodeFdInfoWithPath>() == 1200);
    };

    const PROC_PIDFDVNODEPATHINFO: libc::c_int = 2;

    pub(super) fn kinfo(pid: i32) -> Option<KinfoProc> {
        if pid <= 0 {
            return None;
        }
        let mut mib = [libc::CTL_KERN, libc::KERN_PROC, libc::KERN_PROC_PID, pid];
        let mut out: KinfoProc = unsafe { std::mem::zeroed() };
        let mut size = size_of::<KinfoProc>();
        let rc = unsafe {
            libc::sysctl(
                mib.as_mut_ptr(),
                mib.len() as libc::c_uint,
                (&mut out as *mut KinfoProc).cast(),
                &mut size,
                std::ptr::null_mut(),
                0,
            )
        };
        if rc != 0 || size < size_of::<KinfoProc>() || out.p_pid != pid {
            return None;
        }
        Some(out)
    }

    pub(super) fn comm_string(comm: &[libc::c_char; 17]) -> String {
        let bytes: &[u8] =
            unsafe { std::slice::from_raw_parts(comm.as_ptr().cast::<u8>(), comm.len()) };
        let end = bytes.iter().position(|&b| b == 0).unwrap_or(bytes.len());
        String::from_utf8_lossy(&bytes[..end]).into_owned()
    }

    pub(super) fn path_from_vnode(vip: &libc::vnode_info_path) -> Option<String> {
        let ptr = vip.vip_path.as_ptr().cast::<libc::c_char>();
        let raw = unsafe { std::slice::from_raw_parts(ptr.cast::<u8>(), 1024) };
        let end = raw.iter().position(|&b| b == 0).unwrap_or(raw.len());
        if end == 0 || raw[0] != b'/' {
            return None;
        }
        Some(String::from_utf8_lossy(&raw[..end]).into_owned())
    }

    pub(super) fn sysctl_procs(mib: &mut [libc::c_int], max: usize) -> Option<Vec<ProcEntry>> {
        if max == 0 {
            return Some(Vec::new());
        }
        let elem = size_of::<KinfoProc>();
        for _ in 0..3 {
            let mut size: usize = 0;
            if unsafe {
                libc::sysctl(
                    mib.as_mut_ptr(),
                    mib.len() as libc::c_uint,
                    std::ptr::null_mut(),
                    &mut size,
                    std::ptr::null_mut(),
                    0,
                )
            } != 0
            {
                return None;
            }
            if size == 0 {
                return Some(Vec::new());
            }
            // XNU fails with ENOMEM if the buffer is smaller than the full list,
            // so size from the kernel's total count and truncate to `max` after.
            let count = ((size / elem) + 32).clamp(1, DEFAULT_MAX_PROCS);
            let mut buf: Vec<KinfoProc> = vec![unsafe { std::mem::zeroed() }; count];
            let mut out_size = count * elem;
            if unsafe {
                libc::sysctl(
                    mib.as_mut_ptr(),
                    mib.len() as libc::c_uint,
                    buf.as_mut_ptr().cast(),
                    &mut out_size,
                    std::ptr::null_mut(),
                    0,
                )
            } != 0
            {
                let err = std::io::Error::last_os_error().raw_os_error();
                if err == Some(libc::ENOMEM) {
                    continue;
                }
                return None;
            }
            let got = (out_size / elem).min(count).min(max);
            let mut procs = Vec::with_capacity(got);
            for k in &buf[..got] {
                procs.push(ProcEntry {
                    pid: k.p_pid,
                    ppid: k.e_ppid,
                    pgid: k.e_pgid,
                });
            }
            return Some(procs);
        }
        None
    }

    pub(super) fn open_files(pid: i32, max_fds: usize) -> Option<Vec<String>> {
        if pid <= 0 {
            return None;
        }
        if max_fds == 0 {
            return Some(Vec::new());
        }
        let need =
            unsafe { libc::proc_pidinfo(pid, libc::PROC_PIDLISTFDS, 0, std::ptr::null_mut(), 0) };
        if need <= 0 {
            return None;
        }
        let elem = size_of::<libc::proc_fdinfo>();
        let count = ((need as usize / elem) + 16).min(max_fds);
        let mut fds: Vec<libc::proc_fdinfo> = vec![unsafe { std::mem::zeroed() }; count];
        let got = unsafe {
            libc::proc_pidinfo(
                pid,
                libc::PROC_PIDLISTFDS,
                0,
                fds.as_mut_ptr().cast(),
                (count * elem) as libc::c_int,
            )
        };
        if got <= 0 {
            return None;
        }
        let n = (got as usize / elem).min(count);
        let mut info: VnodeFdInfoWithPath = unsafe { std::mem::zeroed() };
        let info_size = size_of::<VnodeFdInfoWithPath>() as libc::c_int;
        let mut out = Vec::new();
        for fd_info in &fds[..n] {
            if out.len() >= max_fds {
                break;
            }
            if fd_info.proc_fdtype != libc::PROX_FDTYPE_VNODE as u32 {
                continue;
            }
            let r = unsafe {
                libc::proc_pidfdinfo(
                    pid,
                    fd_info.proc_fd,
                    PROC_PIDFDVNODEPATHINFO,
                    (&mut info as *mut VnodeFdInfoWithPath).cast(),
                    info_size,
                )
            };
            if r != info_size {
                continue;
            }
            if let Some(p) = path_from_vnode(&info.pvip) {
                out.push(p);
            }
        }
        Some(out)
    }

    pub(super) fn cwd(pid: i32) -> Option<String> {
        if pid <= 0 {
            return None;
        }
        let mut info: libc::proc_vnodepathinfo = unsafe { std::mem::zeroed() };
        let info_size = size_of::<libc::proc_vnodepathinfo>() as libc::c_int;
        let r = unsafe {
            libc::proc_pidinfo(
                pid,
                libc::PROC_PIDVNODEPATHINFO,
                0,
                (&mut info as *mut libc::proc_vnodepathinfo).cast(),
                info_size,
            )
        };
        if r != info_size {
            return None;
        }
        path_from_vnode(&info.pvi_cdir)
    }

    pub(super) fn procargs2(
        pid: i32,
        max_bytes: usize,
        env_allowlist: Option<&[String]>,
    ) -> Option<ProcArgsEnv> {
        if pid <= 0 {
            return None;
        }
        let mut mib = [libc::CTL_KERN, libc::KERN_PROCARGS2, pid];
        // XNU copies `KERN_PROCARGS2` from the top of the user stack, so passing
        // a buffer smaller than the process's actual `size` yields NULs/stack
        // tail instead of `exec_path` + `argv`. Fetch using kernel `size` (up to
        // `DEFAULT_MAX_ENVIRON_BYTES`, retrying on `ENOMEM`), then enforce
        // `max_bytes` on the parsed output.
        let mut size: usize = 0;
        if unsafe {
            libc::sysctl(
                mib.as_mut_ptr(),
                mib.len() as libc::c_uint,
                std::ptr::null_mut(),
                &mut size,
                std::ptr::null_mut(),
                0,
            )
        } != 0
        {
            return None;
        }
        let mut fetch_cap = size.clamp(4, DEFAULT_MAX_ENVIRON_BYTES);
        let mut buf: Vec<u8> = Vec::new();
        let mut out_size = 0usize;
        let mut ok = false;
        for _ in 0..3 {
            buf.resize(fetch_cap, 0);
            out_size = fetch_cap;
            if unsafe {
                libc::sysctl(
                    mib.as_mut_ptr(),
                    mib.len() as libc::c_uint,
                    buf.as_mut_ptr().cast(),
                    &mut out_size,
                    std::ptr::null_mut(),
                    0,
                )
            } == 0
            {
                ok = true;
                break;
            }
            let err = std::io::Error::last_os_error().raw_os_error();
            if err == Some(libc::ENOMEM) && fetch_cap < DEFAULT_MAX_ENVIRON_BYTES {
                fetch_cap = fetch_cap.saturating_mul(2).min(DEFAULT_MAX_ENVIRON_BYTES);
                continue;
            }
            return None;
        }
        if !ok {
            return None;
        }
        let b = &buf[..out_size.min(buf.len())];
        if b.len() < 4 {
            return None;
        }
        let argc = i32::from_ne_bytes([b[0], b[1], b[2], b[3]]);
        if argc < 0 {
            return None;
        }
        let mut i = 4usize;
        let next_str = |cursor: &mut usize| -> Option<String> {
            let start = *cursor;
            if start >= b.len() {
                return None;
            }
            let rel = b[start..].iter().position(|&c| c == 0)?;
            let slice = &b[start..start + rel];
            *cursor = start + rel + 1;
            Some(String::from_utf8_lossy(slice).into_owned())
        };

        // Executable path, followed by NUL alignment padding.
        let _exec_path = next_str(&mut i)?;
        while i < b.len() && b[i] == 0 {
            i += 1;
        }

        let mut argv_bytes = 0usize;
        let mut argv_full = max_bytes == 0;
        let mut argv = Vec::with_capacity(if max_bytes == 0 {
            0
        } else {
            (argc as usize).min(4096)
        });
        for _ in 0..argc {
            let arg = next_str(&mut i)?;
            if !argv_full {
                let next_bytes = argv_bytes.saturating_add(arg.len() + 1);
                if next_bytes > max_bytes && !argv.is_empty() {
                    argv_full = true;
                } else {
                    argv_bytes = next_bytes;
                    argv.push(arg);
                }
            }
        }

        let mut env = Vec::new();
        if max_bytes > 0 {
            let mut env_bytes = 0usize;
            while let Some(entry) = next_str(&mut i) {
                if entry.is_empty() {
                    break;
                }
                if let Some(eq) = entry.find('=') {
                    if eq > 0 {
                        let k = &entry[..eq];
                        let allowed = match env_allowlist {
                            Some(list) => list.iter().any(|want| want == k),
                            None => true,
                        };
                        if allowed {
                            let next_bytes = env_bytes.saturating_add(entry.len() + 1);
                            if next_bytes > max_bytes {
                                break;
                            }
                            env_bytes = next_bytes;
                            env.push((k.to_string(), entry[eq + 1..].to_string()));
                        }
                    }
                }
            }
        }
        // Keep CStr referenced only if needed in future; silence unused import warning.
        let _ = CStr::from_bytes_with_nul;
        Some(ProcArgsEnv { argv, env })
    }
}

// ---------------------------------------------------------------------------
// Linux /proc helpers (also usable on fake proc roots in tests)
// ---------------------------------------------------------------------------

#[cfg(unix)]
mod procfs {
    use super::*;
    use std::fs::{self, File};
    use std::io::Read;
    use std::path::Path;
    use std::sync::atomic::{AtomicU64, Ordering};
    #[cfg(target_os = "linux")]
    use std::sync::OnceLock;

    const CLOCK_TICKS: u64 = 100;
    const STAT_READ_MAX: usize = 4 << 20;

    #[allow(dead_code)]
    pub(super) struct ParsedStat {
        pub comm: String,
        pub ppid: i32,
        pub pgid: i32,
        pub tpgid: i32,
        pub start_ticks: u64,
    }

    fn read_bounded(path: &Path, max_bytes: usize) -> Option<Vec<u8>> {
        let mut f = File::open(path).ok()?;
        let mut out = Vec::new();
        let mut chunk = [0u8; 8192];
        while out.len() < max_bytes {
            let want = (max_bytes - out.len()).min(chunk.len());
            match f.read(&mut chunk[..want]) {
                Ok(0) => break,
                Ok(n) => out.extend_from_slice(&chunk[..n]),
                Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(_) => return None,
            }
        }
        Some(out)
    }

    pub(super) fn parse_stat(raw: &[u8]) -> Option<ParsedStat> {
        let open = raw.iter().position(|&b| b == b'(')?;
        let close = raw.iter().rposition(|&b| b == b')')?;
        if close < open {
            return None;
        }
        let comm = String::from_utf8_lossy(&raw[open + 1..close]).into_owned();
        let rest = std::str::from_utf8(&raw[close + 1..]).ok()?;
        let mut fields = rest.split_ascii_whitespace();
        let _state = fields.next()?; // field 3
        let ppid: i32 = fields.next()?.parse().ok()?; // field 4
        let pgid: i32 = fields.next()?.parse().ok()?; // field 5
        let _session = fields.next()?; // field 6
        let _tty_nr = fields.next()?; // field 7
        let tpgid: i32 = fields.next()?.parse().ok()?; // field 8
                                                       // Skip fields 9..=21 (13 fields) to reach field 22 (starttime).
        for _ in 0..13 {
            fields.next()?;
        }
        let start_ticks: u64 = fields.next()?.parse().ok()?;
        Some(ParsedStat {
            comm,
            ppid,
            pgid,
            tpgid,
            start_ticks,
        })
    }

    pub(super) fn read_pid_stat(root: &str, pid: i32) -> Option<ParsedStat> {
        if pid <= 0 {
            return None;
        }
        let p = Path::new(root).join(pid.to_string()).join("stat");
        let raw = read_bounded(&p, 4096)?;
        parse_stat(&raw)
    }

    pub(super) fn boot_time_ms(root: &str) -> Option<u64> {
        static BOOT_TIME_MS: AtomicU64 = AtomicU64::new(0);
        if root == "/proc" {
            let cached = BOOT_TIME_MS.load(Ordering::Relaxed);
            if cached != 0 {
                return Some(cached);
            }
        }
        let p = Path::new(root).join("stat");
        let raw = read_bounded(&p, STAT_READ_MAX)?;
        let text = String::from_utf8_lossy(&raw);
        for line in text.lines() {
            if let Some(val) = line.strip_prefix("btime ") {
                let sec: u64 = val.trim().parse().ok()?;
                if sec > 0 {
                    let ms = sec.checked_mul(1000)?;
                    if root == "/proc" {
                        BOOT_TIME_MS.store(ms, Ordering::Relaxed);
                    }
                    return Some(ms);
                }
            }
        }
        None
    }

    pub(super) fn start_ms(root: &str, pid: i32) -> Option<f64> {
        let st = read_pid_stat(root, pid)?;
        let boot = boot_time_ms(root)?;
        let ms = (boot as f64)
            + ((st.start_ticks / CLOCK_TICKS) * 1000) as f64
            + (((st.start_ticks % CLOCK_TICKS) * 1000) as f64 / CLOCK_TICKS as f64);
        Some(ms)
    }

    #[cfg(target_os = "linux")]
    pub(super) fn start_token_linux(pid: i32) -> Option<String> {
        static BOOT_ID: OnceLock<Option<String>> = OnceLock::new();
        let st = read_pid_stat("/proc", pid)?;
        let boot_id = BOOT_ID.get_or_init(|| {
            fs::read_to_string("/proc/sys/kernel/random/boot_id")
                .ok()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
        });
        let bid = boot_id.as_deref()?;
        Some(format!("{bid}:{}", st.start_ticks))
    }

    pub(super) fn list_procs(root: &str, max_procs: usize) -> Vec<ProcEntry> {
        let cap = max_procs.min(DEFAULT_MAX_PROCS);
        if cap == 0 {
            return Vec::new();
        }
        let max_scan = DEFAULT_MAX_PROCS.saturating_add(4096);
        let Ok(rd) = fs::read_dir(root) else {
            return Vec::new();
        };
        let mut out = Vec::new();
        for (scanned, entry) in rd.enumerate() {
            if scanned >= max_scan || out.len() >= cap {
                break;
            }
            let Ok(ent) = entry else { continue };
            let name = ent.file_name();
            let Some(s) = name.to_str() else { continue };
            if s.is_empty() || s.starts_with('0') || !s.bytes().all(|b| b.is_ascii_digit()) {
                continue;
            }
            let Ok(pid) = s.parse::<i32>() else { continue };
            if let Some(st) = read_pid_stat(root, pid) {
                out.push(ProcEntry {
                    pid,
                    ppid: st.ppid,
                    pgid: st.pgid,
                });
            }
        }
        out
    }

    pub(super) fn open_files(root: &str, pid: i32, max_fds: usize) -> Option<Vec<String>> {
        if pid <= 0 {
            return None;
        }
        let cap = max_fds.min(DEFAULT_MAX_FDS);
        let dir = Path::new(root).join(pid.to_string()).join("fd");
        let rd = fs::read_dir(&dir).ok()?;
        let mut out = Vec::new();
        for (seen, entry) in rd.enumerate() {
            if seen >= cap || out.len() >= cap {
                break;
            }
            let Ok(ent) = entry else { continue };
            if let Ok(target) = fs::read_link(ent.path()) {
                if let Some(s) = target.to_str() {
                    if s.starts_with('/') {
                        out.push(normalize_posix(s));
                    }
                }
            }
        }
        Some(out)
    }

    pub(super) fn cwd(root: &str, pid: i32) -> Option<String> {
        if pid <= 0 {
            return None;
        }
        let link = Path::new(root).join(pid.to_string()).join("cwd");
        let target = fs::read_link(link).ok()?;
        let s = target.to_str()?;
        s.starts_with('/').then(|| s.to_string())
    }

    pub(super) fn args_and_env(
        root: &str,
        pid: i32,
        max_bytes: usize,
        env_allowlist: Option<&[String]>,
    ) -> Option<ProcArgsEnv> {
        if pid <= 0 {
            return None;
        }
        let base = Path::new(root).join(pid.to_string());
        let argv = read_bounded(&base.join("cmdline"), max_bytes).map(|raw| {
            let trimmed = match raw.last() {
                Some(0) => &raw[..raw.len() - 1],
                _ => &raw[..],
            };
            if trimmed.is_empty() {
                Vec::new()
            } else {
                trimmed
                    .split(|&b| b == 0)
                    .map(|s| String::from_utf8_lossy(s).into_owned())
                    .collect()
            }
        });
        let env = read_bounded(&base.join("environ"), max_bytes).map(|raw| {
            let mut pairs = Vec::new();
            for part in raw.split(|&b| b == 0) {
                if part.is_empty() {
                    continue;
                }
                let s = String::from_utf8_lossy(part);
                if let Some(eq) = s.find('=') {
                    if eq > 0 {
                        let k = &s[..eq];
                        let allowed = match env_allowlist {
                            Some(list) => list.iter().any(|want| want == k),
                            None => true,
                        };
                        if allowed {
                            pairs.push((k.to_string(), s[eq + 1..].to_string()));
                        }
                    }
                }
            }
            pairs
        });
        if argv.is_none() && env.is_none() {
            return None;
        }
        Some(ProcArgsEnv {
            argv: argv.unwrap_or_default(),
            env: env.unwrap_or_default(),
        })
    }

    pub(super) fn environ_only(
        root: &str,
        pid: i32,
        max_bytes: usize,
        env_allowlist: Option<&[String]>,
    ) -> Option<Vec<(String, String)>> {
        if pid <= 0 {
            return None;
        }
        let p = Path::new(root).join(pid.to_string()).join("environ");
        let raw = read_bounded(&p, max_bytes)?;
        let mut pairs = Vec::new();
        for part in raw.split(|&b| b == 0) {
            if part.is_empty() {
                continue;
            }
            let s = String::from_utf8_lossy(part);
            if let Some(eq) = s.find('=') {
                if eq > 0 {
                    let k = &s[..eq];
                    let allowed = match env_allowlist {
                        Some(list) => list.iter().any(|want| want == k),
                        None => true,
                    };
                    if allowed {
                        pairs.push((k.to_string(), s[eq + 1..].to_string()));
                    }
                }
            }
        }
        Some(pairs)
    }

    pub(super) fn argv_only(root: &str, pid: i32, max_bytes: usize) -> Option<Vec<String>> {
        if pid <= 0 {
            return None;
        }
        let p = Path::new(root).join(pid.to_string()).join("cmdline");
        let raw = read_bounded(&p, max_bytes)?;
        let trimmed = match raw.last() {
            Some(0) => &raw[..raw.len() - 1],
            _ => &raw[..],
        };
        if trimmed.is_empty() {
            return Some(Vec::new());
        }
        Some(
            trimmed
                .split(|&b| b == 0)
                .map(|s| String::from_utf8_lossy(s).into_owned())
                .collect(),
        )
    }
}

#[cfg(unix)]
fn normalize_posix(p: &str) -> String {
    let is_abs = p.starts_with('/');
    let mut stack: Vec<&str> = Vec::new();
    for seg in p.split('/') {
        match seg {
            "" | "." => {}
            ".." => {
                if !stack.is_empty() && *stack.last().unwrap() != ".." {
                    stack.pop();
                } else if !is_abs {
                    stack.push("..");
                }
            }
            other => stack.push(other),
        }
    }
    if is_abs {
        if stack.is_empty() {
            "/".to_string()
        } else {
            format!("/{}", stack.join("/"))
        }
    } else if stack.is_empty() {
        ".".to_string()
    } else {
        stack.join("/")
    }
}

// ---------------------------------------------------------------------------
// Cross-platform public API
// ---------------------------------------------------------------------------

/// Returns `pid`'s parent PID and command name, or `None` when gone.
pub fn parent_of(pid: i32) -> Option<ProcParent> {
    if pid <= 0 {
        return None;
    }
    #[cfg(target_os = "macos")]
    {
        let k = darwin::kinfo(pid)?;
        Some(ProcParent {
            ppid: k.e_ppid,
            name: darwin::comm_string(&k.p_comm),
        })
    }
    #[cfg(target_os = "linux")]
    {
        let st = procfs::read_pid_stat("/proc", pid)?;
        Some(ProcParent {
            ppid: st.ppid,
            name: st.comm,
        })
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    {
        let _ = pid;
        None
    }
}

/// Returns `pid`'s start time in milliseconds since Unix epoch, or `None`.
pub fn start_of(pid: i32, proc_root: Option<&str>) -> Option<f64> {
    if pid <= 0 {
        return None;
    }
    #[cfg(unix)]
    if let Some(root) = proc_root {
        return procfs::start_ms(root, pid);
    }
    #[cfg(target_os = "macos")]
    {
        let k = darwin::kinfo(pid)?;
        Some((k.p_starttime.tv_sec as f64) * 1000.0 + (k.p_starttime.tv_usec as f64) / 1000.0)
    }
    #[cfg(target_os = "linux")]
    {
        procfs::start_ms("/proc", pid)
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    {
        let _ = (pid, proc_root);
        None
    }
}

/// Returns an opaque process-identity token tied to `pid`'s start time
/// (survives `exec`, changes on PID reuse), or `None` when gone.
pub fn start_token(pid: i32) -> Option<String> {
    if pid <= 0 {
        return None;
    }
    #[cfg(target_os = "macos")]
    {
        let k = darwin::kinfo(pid)?;
        Some(format!(
            "{}.{}",
            k.p_starttime.tv_sec, k.p_starttime.tv_usec
        ))
    }
    #[cfg(target_os = "linux")]
    {
        procfs::start_token_linux(pid)
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    {
        let _ = pid;
        None
    }
}

/// Returns `pid`'s process group ID, or `None` when gone.
pub fn pgid_of(pid: i32) -> Option<i32> {
    if pid <= 0 {
        return None;
    }
    #[cfg(target_os = "macos")]
    {
        Some(darwin::kinfo(pid)?.e_pgid)
    }
    #[cfg(target_os = "linux")]
    {
        Some(procfs::read_pid_stat("/proc", pid)?.pgid)
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    {
        let _ = pid;
        None
    }
}

/// Returns the foreground process group ID of `pid`'s controlling terminal, or
/// `None` when gone or detached.
pub fn tpgid_of(pid: i32) -> Option<i32> {
    if pid <= 0 {
        return None;
    }
    #[cfg(target_os = "macos")]
    {
        let v = darwin::kinfo(pid)?.e_tpgid;
        (v > 0).then_some(v)
    }
    #[cfg(target_os = "linux")]
    {
        let v = procfs::read_pid_stat("/proc", pid)?.tpgid;
        (v > 0).then_some(v)
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    {
        let _ = pid;
        None
    }
}

/// Returns processes belonging to process group `pgid` (up to `max`).
pub fn process_group(pgid: i32, max: usize) -> Option<Vec<ProcEntry>> {
    #[cfg(target_os = "macos")]
    {
        let mut mib = [libc::CTL_KERN, libc::KERN_PROC, libc::KERN_PROC_PGRP, pgid];
        darwin::sysctl_procs(&mut mib, max.min(DEFAULT_MAX_PROCS))
    }
    #[cfg(target_os = "linux")]
    {
        let all = procfs::list_procs("/proc", DEFAULT_MAX_PROCS);
        Some(
            all.into_iter()
                .filter(|p| p.pgid == pgid)
                .take(max)
                .collect(),
        )
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    {
        let _ = (pgid, max);
        None
    }
}

/// Lists OS processes (bounded by `max_procs`, capped at `DEFAULT_MAX_PROCS`).
/// When `proc_root` is provided on Unix, reads `/proc`-style files from that
/// directory (useful for Linux hosts and synthetic procfs tests).
pub fn list_procs(proc_root: Option<&str>, max_procs: usize) -> Vec<ProcEntry> {
    let cap = max_procs.min(DEFAULT_MAX_PROCS);
    #[cfg(unix)]
    if let Some(root) = proc_root {
        return procfs::list_procs(root, cap);
    }
    #[cfg(target_os = "linux")]
    {
        procfs::list_procs("/proc", cap)
    }
    #[cfg(target_os = "macos")]
    {
        let mut mib = [libc::CTL_KERN, libc::KERN_PROC, libc::KERN_PROC_ALL, 0];
        darwin::sysctl_procs(&mut mib, cap).unwrap_or_default()
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    {
        let _ = (proc_root, cap);
        Vec::new()
    }
}

/// Returns absolute paths of open vnode/file descriptors held by `pid` (capped
/// at `max_fds`, max `DEFAULT_MAX_FDS`), or `None` when unreadable.
pub fn open_files_of(pid: i32, max_fds: usize, proc_root: Option<&str>) -> Option<Vec<String>> {
    let cap = max_fds.min(DEFAULT_MAX_FDS);
    #[cfg(unix)]
    if let Some(root) = proc_root {
        return procfs::open_files(root, pid, cap);
    }
    #[cfg(target_os = "macos")]
    {
        darwin::open_files(pid, cap).map(|v| v.into_iter().map(|p| normalize_posix(&p)).collect())
    }
    #[cfg(target_os = "linux")]
    {
        procfs::open_files("/proc", pid, cap)
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    {
        let _ = (pid, cap, proc_root);
        None
    }
}

/// Returns `pid`'s current working directory, or `None` when unreadable.
pub fn cwd_of(pid: i32, proc_root: Option<&str>) -> Option<String> {
    #[cfg(unix)]
    if let Some(root) = proc_root {
        return procfs::cwd(root, pid);
    }
    #[cfg(target_os = "macos")]
    {
        darwin::cwd(pid)
    }
    #[cfg(target_os = "linux")]
    {
        procfs::cwd("/proc", pid)
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    {
        let _ = (pid, proc_root);
        None
    }
}

/// Returns `pid`'s argv and (optionally allowlist-filtered) environment.
pub fn proc_args_and_env(
    pid: i32,
    max_bytes: usize,
    env_allowlist: Option<&[String]>,
    proc_root: Option<&str>,
) -> Option<ProcArgsEnv> {
    let cap = max_bytes.min(DEFAULT_MAX_ENVIRON_BYTES);
    #[cfg(unix)]
    if let Some(root) = proc_root {
        return procfs::args_and_env(root, pid, cap, env_allowlist);
    }
    #[cfg(target_os = "macos")]
    {
        darwin::procargs2(pid, cap, env_allowlist)
    }
    #[cfg(target_os = "linux")]
    {
        procfs::args_and_env("/proc", pid, cap, env_allowlist)
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    {
        let _ = (pid, cap, env_allowlist, proc_root);
        None
    }
}

/// Returns `pid`'s environment variables (optionally filtered to
/// `env_allowlist`), or `None` when unreadable.
pub fn environ_of(
    pid: i32,
    max_bytes: usize,
    env_allowlist: Option<&[String]>,
    proc_root: Option<&str>,
) -> Option<Vec<(String, String)>> {
    let cap = max_bytes.min(DEFAULT_MAX_ENVIRON_BYTES);
    #[cfg(unix)]
    if let Some(root) = proc_root {
        return procfs::environ_only(root, pid, cap, env_allowlist);
    }
    #[cfg(target_os = "macos")]
    {
        Some(darwin::procargs2(pid, cap, env_allowlist)?.env)
    }
    #[cfg(target_os = "linux")]
    {
        procfs::environ_only("/proc", pid, cap, env_allowlist)
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    {
        let _ = (pid, cap, env_allowlist, proc_root);
        None
    }
}

/// Returns `pid`'s command-line arguments, or `None` when unreadable.
pub fn argv_of(pid: i32, max_bytes: usize, proc_root: Option<&str>) -> Option<Vec<String>> {
    let cap = max_bytes.min(DEFAULT_MAX_ENVIRON_BYTES);
    #[cfg(unix)]
    if let Some(root) = proc_root {
        return procfs::argv_only(root, pid, cap);
    }
    #[cfg(target_os = "macos")]
    {
        Some(darwin::procargs2(pid, cap, None)?.argv)
    }
    #[cfg(target_os = "linux")]
    {
        procfs::argv_only("/proc", pid, cap)
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    {
        let _ = (pid, cap, proc_root);
        None
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::os::fd::AsRawFd;
    use std::os::unix::net::UnixStream;

    #[test]
    fn peer_cred_and_self_proc() {
        let (a, _b) = UnixStream::pair().unwrap();
        let cred = peer_cred(a.as_raw_fd()).unwrap();
        assert_eq!(cred.pid, std::process::id() as i32);
        assert_eq!(cred.uid, unsafe { libc::geteuid() });

        let me = parent_of(std::process::id() as i32).unwrap();
        assert!(!me.name.is_empty());
        assert_eq!(me.ppid, unsafe { libc::getppid() });
        assert!(parent_of(4_194_304 + 12345).is_none());

        let tok = start_token(std::process::id() as i32).unwrap();
        assert_eq!(start_token(std::process::id() as i32).unwrap(), tok);
        assert!(start_token(0).is_none());

        assert!(pgid_of(std::process::id() as i32).is_some());
        assert!(cwd_of(std::process::id() as i32, None).is_some());

        // Regression test (#5): small max_bytes on macOS KERN_PROCARGS2 must
        // still return argv, and open_files(pid, 0) must return Some([]).
        let self_pid = std::process::id() as i32;
        let argv_small = argv_of(self_pid, 4096, None).expect("argv_of with 4096 max_bytes");
        assert!(!argv_small.is_empty());
        assert_eq!(argv_of(self_pid, 0, None), Some(Vec::new()));
        assert_eq!(environ_of(self_pid, 0, None, None), Some(Vec::new()));
        assert_eq!(open_files_of(self_pid, 0, None), Some(Vec::new()));

        // Regression test (#109): on macOS, `environ_of` with `max_bytes` smaller
        // than `argv` must still advance past all `argc` entries and read `envp`.
        #[cfg(target_os = "macos")]
        {
            if let Ok(home) = std::env::var("HOME") {
                let entry_len = "HOME=".len() + home.len() + 1;
                let argv0_len = argv_small[0].len();
                let small_cap = entry_len.min(argv0_len.saturating_sub(1)).max(entry_len);
                let allow = vec!["HOME".to_string()];
                let env = environ_of(self_pid, small_cap, Some(&allow), None)
                    .expect("environ_of with max_bytes < argv len");
                assert_eq!(env, vec![("HOME".to_string(), home)]);
            }
        }

        // Regression test (#7): small `max_procs` must still return results (not ENOMEM/0).
        let five = list_procs(None, 5);
        assert!(!five.is_empty() && five.len() <= 5);

        // Regression test (#7): fake /proc with many non-numeric entries and small max_procs.
        let fake_proc =
            std::env::temp_dir().join(format!("machine-sys-fakeproc-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&fake_proc);
        std::fs::create_dir_all(&fake_proc).unwrap();
        for i in 0..80 {
            std::fs::write(fake_proc.join(format!("non_numeric_{i:02}")), b"").unwrap();
        }
        for pid in [101, 202, 303] {
            let pdir = fake_proc.join(pid.to_string());
            std::fs::create_dir_all(&pdir).unwrap();
            std::fs::write(
                pdir.join("stat"),
                format!("{pid} (cmd) S 1 {pid} 1 0 {pid} 0 0 0 0 0 0 0 0 0 20 0 1 0 12345 0 0\n"),
            )
            .unwrap();
        }
        let two = list_procs(Some(fake_proc.to_str().unwrap()), 2);
        assert_eq!(two.len(), 2);
        std::fs::remove_dir_all(&fake_proc).unwrap();
    }

    #[test]
    fn normalize_posix_paths() {
        assert_eq!(normalize_posix("/a/b/../c//d/."), "/a/c/d");
        assert_eq!(normalize_posix("/"), "/");
    }

    #[test]
    fn boot_time_ms_never_caches_synthetic_roots_or_zero() {
        let base = std::env::temp_dir().join(format!("machine-sys-btime-{}", std::process::id()));
        let root_a = base.join("a");
        let root_b = base.join("b");
        let root_zero = base.join("zero");
        let _ = std::fs::remove_dir_all(&base);
        for d in [&root_a, &root_b, &root_zero] {
            std::fs::create_dir_all(d.join("42")).unwrap();
            std::fs::write(
                d.join("42").join("stat"),
                "42 (app) S 1 42 42 0 42 0 0 0 0 0 0 0 0 0 20 0 1 0 250 0 0\n",
            )
            .unwrap();
        }
        std::fs::write(root_a.join("stat"), "cpu 0 0 0 0\nbtime 1700000000\n").unwrap();
        std::fs::write(root_b.join("stat"), "cpu 0 0 0 0\nbtime 1700000500\n").unwrap();
        std::fs::write(root_zero.join("stat"), "cpu 0 0 0 0\nbtime 0\n").unwrap();

        let a_ms = start_of(42, Some(root_a.to_str().unwrap())).unwrap();
        let b_ms = start_of(42, Some(root_b.to_str().unwrap())).unwrap();
        assert_eq!(a_ms, 1_700_000_000_000.0 + 2500.0);
        assert_eq!(b_ms, 1_700_000_500_000.0 + 2500.0);
        assert!(start_of(42, Some(root_zero.to_str().unwrap())).is_none());

        // Modifying a synthetic root's btime must take effect immediately (no global cache).
        std::fs::write(root_a.join("stat"), "cpu 0 0 0 0\nbtime 1700001000\n").unwrap();
        let a_updated = start_of(42, Some(root_a.to_str().unwrap())).unwrap();
        assert_eq!(a_updated, 1_700_001_000_000.0 + 2500.0);

        std::fs::remove_dir_all(&base).unwrap();
    }
}
