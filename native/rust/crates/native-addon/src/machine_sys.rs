use crate::error::sys_error;
use machine_sys::{
    argv_of, cwd_of, darwin_is_watchable_fs, environ_of, exec_replace, flock_fd, funlock_fd,
    is_watchable_fs, list_procs, open_dir_at, open_files_of, open_no_links, parent_of, peer_cred,
    pgid_of, probe_watchable_fs, process_group, rename_no_replace, socket_pair, start_of,
    start_token, tpgid_of, unlink_at, DirPool, DirPoolConfig, DirReader, DEFAULT_DIR_POOL_IDLE_MS,
    DEFAULT_DIR_POOL_SIZE, DEFAULT_DIR_POOL_WAIT_MS, DEFAULT_MAX_ENVIRON_BYTES, DEFAULT_MAX_PROCS,
};
use napi::Result;
use napi_derive::napi;
use std::time::Duration;

#[napi(object)]
pub struct NativeOpenNoLinksResult {
    pub fd: i32,
    pub refused_everywhere: bool,
}

#[napi(object)]
pub struct NativePeerCred {
    pub pid: i32,
    pub uid: u32,
}

#[napi(object)]
pub struct NativeProcParent {
    pub ppid: i32,
    pub name: String,
}

#[napi(object)]
pub struct NativeProcEntry {
    pub pid: i32,
    pub ppid: i32,
    pub pgid: i32,
}

#[napi(object)]
pub struct NativeEnvEntry {
    pub key: String,
    pub value: String,
}

#[napi(object)]
pub struct NativeDirEntry {
    pub name: String,
    pub kind: String,
}

#[napi(object)]
pub struct NativeDirBatch {
    pub entries: Vec<NativeDirEntry>,
    pub end: bool,
}

#[napi(object)]
pub struct NativeDirPoolOptions {
    pub size: Option<u32>,
    pub wait_ms: Option<u32>,
    pub idle_ms: Option<u32>,
}

#[napi]
pub fn sys_open_no_links(
    path: String,
    flags: i32,
    mode: Option<u32>,
) -> Result<NativeOpenNoLinksResult> {
    let res = open_no_links(&path, flags, mode.unwrap_or(0o666)).map_err(sys_error)?;
    Ok(NativeOpenNoLinksResult {
        fd: res.fd,
        refused_everywhere: res.refused_everywhere,
    })
}

#[napi]
pub fn sys_open_dir_at(dir_fd: i32, dir_path: String, name: String) -> Result<i32> {
    open_dir_at(dir_fd, &dir_path, &name).map_err(sys_error)
}

#[napi]
pub fn sys_unlink_at(
    dir_fd: i32,
    name: String,
    remove_dir: bool,
    err_path: Option<String>,
) -> Result<()> {
    unlink_at(dir_fd, &name, remove_dir, err_path.as_deref()).map_err(sys_error)
}

#[napi]
pub fn sys_rename_no_replace(from: String, to: String) -> Result<()> {
    rename_no_replace(&from, &to).map_err(sys_error)
}

#[napi]
pub fn sys_flock(fd: i32, shared: bool, nonblocking: bool) -> Result<bool> {
    flock_fd(fd, shared, nonblocking).map_err(sys_error)
}

#[napi]
pub fn sys_funlock(fd: i32) -> Result<()> {
    funlock_fd(fd).map_err(sys_error)
}

#[napi]
pub fn sys_peer_cred(fd: i32) -> Result<NativePeerCred> {
    let c = peer_cred(fd).map_err(sys_error)?;
    Ok(NativePeerCred {
        pid: c.pid,
        uid: c.uid,
    })
}

#[napi]
pub fn sys_socket_pair() -> Result<Vec<i32>> {
    let (a, b) = socket_pair().map_err(sys_error)?;
    Ok(vec![a, b])
}

#[napi]
pub fn sys_exec_replace(argv: Vec<String>, env_entries: Vec<NativeEnvEntry>) -> Result<()> {
    let env: Vec<(String, String)> = env_entries.into_iter().map(|e| (e.key, e.value)).collect();
    Err(sys_error(exec_replace(&argv, &env)))
}

#[napi]
pub fn sys_is_watchable_fs(path: String) -> Result<bool> {
    is_watchable_fs(&path).map_err(sys_error)
}

#[napi]
pub async fn sys_is_watchable_fs_async(path: String, timeout_ms: u32) -> &'static str {
    let timeout = Duration::from_millis(timeout_ms.into());
    probe_watchable_fs(path, timeout).await.as_str()
}

#[napi]
pub fn sys_darwin_is_watchable_fs(path: String) -> bool {
    darwin_is_watchable_fs(&path)
}

#[napi]
pub fn sys_parent_of(pid: i32) -> Option<NativeProcParent> {
    parent_of(pid).map(|p| NativeProcParent {
        ppid: p.ppid,
        name: p.name,
    })
}

#[napi]
pub fn sys_start_of(pid: i32, proc_root: Option<String>) -> Option<f64> {
    start_of(pid, proc_root.as_deref())
}

#[napi]
pub async fn sys_start_of_async(pid: i32, proc_root: Option<String>) -> Option<f64> {
    tokio::task::spawn_blocking(move || start_of(pid, proc_root.as_deref()))
        .await
        .ok()
        .flatten()
}

#[napi]
pub fn sys_start_token(pid: i32) -> Option<String> {
    start_token(pid)
}

#[napi]
pub fn sys_pgid_of(pid: i32) -> Option<i32> {
    pgid_of(pid)
}

#[napi]
pub fn sys_tpgid_of(pid: i32) -> Option<i32> {
    tpgid_of(pid)
}

#[napi]
pub fn sys_process_group(pgid: i32, max: u32) -> Option<Vec<NativeProcEntry>> {
    process_group(pgid, max as usize).map(|v| {
        v.into_iter()
            .map(|p| NativeProcEntry {
                pid: p.pid,
                ppid: p.ppid,
                pgid: p.pgid,
            })
            .collect()
    })
}

#[napi]
pub async fn sys_process_group_async(pgid: i32, max: u32) -> Option<Vec<NativeProcEntry>> {
    tokio::task::spawn_blocking(move || sys_process_group(pgid, max))
        .await
        .ok()
        .flatten()
}

#[napi]
pub async fn sys_list_procs_async(
    proc_root: Option<String>,
    max_procs: Option<u32>,
) -> Vec<NativeProcEntry> {
    let cap = max_procs.map(|m| m as usize).unwrap_or(DEFAULT_MAX_PROCS);
    tokio::task::spawn_blocking(move || {
        list_procs(proc_root.as_deref(), cap)
            .into_iter()
            .map(|p| NativeProcEntry {
                pid: p.pid,
                ppid: p.ppid,
                pgid: p.pgid,
            })
            .collect()
    })
    .await
    .unwrap_or_default()
}

#[napi]
pub fn sys_open_files_of(pid: i32, max_fds: u32, proc_root: Option<String>) -> Option<Vec<String>> {
    open_files_of(pid, max_fds as usize, proc_root.as_deref())
}

#[napi]
pub async fn sys_open_files_of_async(
    pid: i32,
    max_fds: u32,
    proc_root: Option<String>,
) -> Option<Vec<String>> {
    tokio::task::spawn_blocking(move || open_files_of(pid, max_fds as usize, proc_root.as_deref()))
        .await
        .ok()
        .flatten()
}

#[napi]
pub fn sys_cwd_of(pid: i32, proc_root: Option<String>) -> Option<String> {
    cwd_of(pid, proc_root.as_deref())
}

#[napi]
pub fn sys_environ_of(
    pid: i32,
    max_bytes: u32,
    allowlist: Option<Vec<String>>,
    proc_root: Option<String>,
) -> Option<Vec<NativeEnvEntry>> {
    environ_of(
        pid,
        max_bytes as usize,
        allowlist.as_deref(),
        proc_root.as_deref(),
    )
    .map(|v| {
        v.into_iter()
            .map(|(key, value)| NativeEnvEntry { key, value })
            .collect()
    })
}

#[napi]
pub async fn sys_environ_of_async(
    pid: i32,
    max_bytes: u32,
    allowlist: Option<Vec<String>>,
    proc_root: Option<String>,
) -> Option<Vec<NativeEnvEntry>> {
    tokio::task::spawn_blocking(move || sys_environ_of(pid, max_bytes, allowlist, proc_root))
        .await
        .ok()
        .flatten()
}

#[napi]
pub fn sys_argv_of(
    pid: i32,
    max_bytes: Option<u32>,
    proc_root: Option<String>,
) -> Option<Vec<String>> {
    argv_of(
        pid,
        max_bytes
            .map(|m| m as usize)
            .unwrap_or(DEFAULT_MAX_ENVIRON_BYTES),
        proc_root.as_deref(),
    )
}

#[napi]
pub struct NativeDirReader {
    inner: DirReader,
}

#[napi]
impl NativeDirReader {
    #[napi(constructor)]
    pub fn new() -> Self {
        Self {
            inner: DirReader::new(),
        }
    }

    #[napi]
    pub fn supported() -> bool {
        DirReader::supported()
    }

    #[napi]
    pub async fn open(
        &self,
        path: String,
        follow: Option<bool>,
        resolved: Option<bool>,
    ) -> Result<i64> {
        let id = self
            .inner
            .open(path, follow.unwrap_or(false), resolved.unwrap_or(false))
            .await
            .map_err(sys_error)?;
        Ok(id as i64)
    }

    #[napi]
    pub async fn read(&self, id: i64, max: u32, path: String) -> Result<Option<NativeDirBatch>> {
        let batch = self
            .inner
            .read(id as u64, (max as usize).max(1), path)
            .await
            .map_err(sys_error)?;
        Ok(batch.map(|b| NativeDirBatch {
            entries: b
                .entries
                .into_iter()
                .map(|e| NativeDirEntry {
                    name: e.name,
                    kind: e.kind.as_str().to_string(),
                })
                .collect(),
            end: b.end,
        }))
    }

    #[napi]
    pub async fn close_folder(&self, id: i64) {
        self.inner.close_folder(id as u64).await;
    }

    #[napi]
    pub async fn end(&self) {
        self.inner.end().await;
    }
}

impl Default for NativeDirReader {
    fn default() -> Self {
        Self::new()
    }
}

#[napi]
pub struct NativeDirPool {
    inner: DirPool,
}

#[napi]
impl NativeDirPool {
    #[napi(constructor)]
    pub fn new(opts: Option<NativeDirPoolOptions>) -> Self {
        let o = opts.unwrap_or(NativeDirPoolOptions {
            size: None,
            wait_ms: None,
            idle_ms: None,
        });
        Self {
            inner: DirPool::new(DirPoolConfig {
                size: o.size.map(|v| v as usize).unwrap_or(DEFAULT_DIR_POOL_SIZE),
                wait_ms: o
                    .wait_ms
                    .map(|v| v as u64)
                    .unwrap_or(DEFAULT_DIR_POOL_WAIT_MS),
                idle_ms: o
                    .idle_ms
                    .map(|v| v as u64)
                    .unwrap_or(DEFAULT_DIR_POOL_IDLE_MS),
            }),
        }
    }

    #[napi(getter)]
    pub fn readers(&self) -> u32 {
        self.inner.readers() as u32
    }

    #[napi]
    pub async fn list(&self, path: String, max: u32) -> Result<Vec<NativeDirEntry>> {
        let entries = self
            .inner
            .list(path, max as usize)
            .await
            .map_err(sys_error)?;
        Ok(entries
            .into_iter()
            .map(|e| NativeDirEntry {
                name: e.name,
                kind: e.kind.as_str().to_string(),
            })
            .collect())
    }
}

#[napi]
pub fn sys_send_descriptor(socket: i32, fd: i32) -> Result<()> {
    #[cfg(unix)]
    {
        use std::os::fd::{BorrowedFd, OwnedFd};
        let duplicate = |raw: i32| -> Result<OwnedFd> {
            if raw < 0 {
                return Err(napi::Error::from_reason("invalid descriptor"));
            }
            // The synchronous caller retains both handles until this returns.
            unsafe { BorrowedFd::borrow_raw(raw) }
                .try_clone_to_owned()
                .map_err(Into::into)
        };
        machine_sys::rights::send(duplicate(socket)?, duplicate(fd)?).map_err(Into::into)
    }
    #[cfg(not(unix))]
    {
        let _ = (socket, fd);
        Err(napi::Error::from_reason(
            "descriptor transfer requires POSIX",
        ))
    }
}
