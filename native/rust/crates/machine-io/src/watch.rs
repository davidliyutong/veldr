//! OS directory watcher with network-FS refusal (`machine-sys::is_watchable_fs`),
//! bounded event buffering, and macOS FSEvents (loaded dynamically from
//! `CoreServices` so cross-compilation needs zero Apple SDK frameworks) with an
//! 80 ms post-attach settle window. On Linux every non-recursive watch of the
//! process shares one inotify instance: a user may hold only a few
//! (`fs.inotify.max_user_instances`, often 128).

use machine_sys::{is_watchable_fs, safe_stack_size, SysError};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::{mpsc, Notify};

/// Default post-attach settle window (ms) closing macOS async FSEventStreamStart race.
pub const DEFAULT_FSEVENTS_SETTLE_MS: u64 = 80;

const EVENT_CHANNEL_CAPACITY: usize = 256;

/// Configuration for [`DirWatch::start`].
#[derive(Debug, Clone)]
pub struct DirWatchOptions {
    /// Reject network/FUSE filesystems via `is_watchable_fs` before attaching.
    pub check_watchable: bool,
    /// Watch subdirectories recursively (default `false`).
    pub recursive: bool,
    /// macOS FSEvents settle window in ms (`None` uses default 80 ms on macOS, 0 elsewhere).
    pub settle_ms: Option<u64>,
}

impl Default for DirWatchOptions {
    fn default() -> Self {
        Self {
            check_watchable: true,
            recursive: false,
            settle_ms: None,
        }
    }
}

/// Event emitted by [`DirWatch::next_event`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DirWatchEvent {
    /// Something changed inside the watched directory (`None` when the specific
    /// entry name is unknown or coalesced).
    Change(Option<String>),
    /// Underlying OS watch reported an error.
    Error(String),
}

struct EventSink {
    tx: Mutex<Option<mpsc::Sender<DirWatchEvent>>>,
    closed: AtomicBool,
    close_notify: Notify,
    saw_event: AtomicBool,
    overflowed: AtomicBool,
}

impl EventSink {
    fn emit(&self, ev: DirWatchEvent) {
        if self.closed.load(Ordering::Acquire) {
            return;
        }
        if matches!(ev, DirWatchEvent::Change(_)) {
            self.saw_event.store(true, Ordering::Release);
        }
        let sender = {
            let guard = self.tx.lock().unwrap();
            guard.clone()
        };
        let Some(tx) = sender else {
            return;
        };
        match tx.try_send(ev) {
            Ok(()) => {}
            Err(mpsc::error::TrySendError::Full(_)) => {
                self.overflowed.store(true, Ordering::Release);
            }
            Err(mpsc::error::TrySendError::Closed(_)) => {
                self.closed.store(true, Ordering::Release);
                self.close_notify.notify_waiters();
            }
        }
    }

    fn emit_settle_if_quiet(&self) {
        if self.closed.load(Ordering::Acquire) || self.saw_event.load(Ordering::Acquire) {
            return;
        }
        let sender = {
            let guard = self.tx.lock().unwrap();
            guard.clone()
        };
        if let Some(tx) = sender {
            let _ = tx.try_send(DirWatchEvent::Change(None));
        }
    }
}

trait WatchBackend: Send {
    fn stop(&mut self);
}

/// Handle to an active directory watcher.
pub struct DirWatch {
    sink: Arc<EventSink>,
    rx: tokio::sync::Mutex<mpsc::Receiver<DirWatchEvent>>,
    backend: Mutex<Option<Box<dyn WatchBackend>>>,
}

impl DirWatch {
    /// Attaches an OS directory watcher to `dir`.
    pub fn start(dir: &str, opts: DirWatchOptions) -> Result<Self, SysError> {
        if dir.is_empty() || dir.contains('\0') {
            return Err(SysError::invalid("watch", Some(dir)));
        }
        if opts.check_watchable && !is_watchable_fs(dir)? {
            return Err(SysError::with_code("ENOTSUP", "watch", Some(dir)));
        }

        let meta = std::fs::metadata(dir).map_err(|e| SysError::from_io(e, "stat", Some(dir)))?;
        if !meta.is_dir() {
            return Err(SysError::with_code("ENOTDIR", "watch", Some(dir)));
        }

        let (tx, rx) = mpsc::channel(EVENT_CHANNEL_CAPACITY);
        let sink = Arc::new(EventSink {
            tx: Mutex::new(Some(tx)),
            closed: AtomicBool::new(false),
            close_notify: Notify::new(),
            saw_event: AtomicBool::new(false),
            overflowed: AtomicBool::new(false),
        });

        let (backend, used_fsevents) =
            start_platform_backend(dir, opts.recursive, Arc::clone(&sink))?;

        let settle_ms = opts.settle_ms.unwrap_or(if used_fsevents {
            DEFAULT_FSEVENTS_SETTLE_MS
        } else {
            0
        });
        if settle_ms > 0 {
            let sink_timer = Arc::clone(&sink);
            std::thread::Builder::new()
                .name("dir-watch-settle".to_string())
                .stack_size(safe_stack_size(256 * 1024))
                .spawn(move || {
                    std::thread::sleep(Duration::from_millis(settle_ms));
                    sink_timer.emit_settle_if_quiet();
                })
                .ok();
        }

        Ok(Self {
            sink,
            rx: tokio::sync::Mutex::new(rx),
            backend: Mutex::new(Some(backend)),
        })
    }

    /// Awaits the next watch event, returning `None` once closed.
    pub async fn next_event(&self) -> Option<DirWatchEvent> {
        let closed_notified = self.sink.close_notify.notified();
        tokio::pin!(closed_notified);
        closed_notified.as_mut().enable();
        if self.sink.closed.load(Ordering::Acquire) {
            return None;
        }
        if self.sink.overflowed.swap(false, Ordering::AcqRel) {
            return Some(DirWatchEvent::Change(None));
        }
        let mut rx = tokio::select! {
            biased;
            _ = &mut closed_notified => return None,
            guard = self.rx.lock() => guard,
        };
        if self.sink.closed.load(Ordering::Acquire) {
            return None;
        }
        tokio::select! {
            biased;
            _ = &mut closed_notified => None,
            ev = rx.recv() => match ev {
                Some(ev) => Some(ev),
                None => {
                    if self.sink.overflowed.swap(false, Ordering::AcqRel)
                        && !self.sink.closed.load(Ordering::Acquire)
                    {
                        Some(DirWatchEvent::Change(None))
                    } else {
                        None
                    }
                }
            }
        }
    }

    /// Stops the underlying OS watch and wakes any pending `next_event()` with `None`.
    pub fn close(&self) {
        self.sink.closed.store(true, Ordering::Release);
        if let Ok(mut tx) = self.sink.tx.lock() {
            tx.take();
        }
        self.sink.close_notify.notify_waiters();
        if let Some(mut b) = self.backend.lock().unwrap().take() {
            b.stop();
        }
    }
}

impl Drop for DirWatch {
    fn drop(&mut self) {
        self.close();
    }
}

fn start_platform_backend(
    dir: &str,
    recursive: bool,
    sink: Arc<EventSink>,
) -> Result<(Box<dyn WatchBackend>, bool), SysError> {
    #[cfg(target_os = "macos")]
    {
        if let Ok(fs_backend) = darwin_fsevents::start(dir, recursive, Arc::clone(&sink)) {
            return Ok((Box::new(fs_backend), true));
        }
    }
    #[cfg(target_os = "linux")]
    {
        if !recursive {
            return Ok((Box::new(shared_inotify::start(dir, sink)?), false));
        }
    }
    let notify_backend = notify_backend::start(dir, recursive, sink)?;
    Ok((Box::new(notify_backend), false))
}

fn rel_event_name(
    event_path: &str,
    raw_root: &str,
    real_root: &str,
    recursive: bool,
) -> Option<Option<String>> {
    let trimmed_raw = raw_root.trim_end_matches('/');
    let trimmed_real = real_root.trim_end_matches('/');
    let rel = if event_path == trimmed_real || event_path == trimmed_raw {
        return Some(None);
    } else if let Some(rest) = event_path.strip_prefix(trimmed_real) {
        rest.strip_prefix('/')?
    } else if let Some(rest) = event_path.strip_prefix(trimmed_raw) {
        rest.strip_prefix('/')?
    } else {
        return Some(None);
    };

    if rel.is_empty() {
        return Some(None);
    }
    if !recursive && rel.contains('/') {
        return None;
    }
    Some(Some(rel.to_string()))
}

// ---------------------------------------------------------------------------
// Generic `notify` backend (recursive Linux inotify, Windows
// ReadDirectoryChangesW, macOS kqueue fallback)
// ---------------------------------------------------------------------------

mod notify_backend {
    use super::*;
    use notify::{Config, EventKind, RecommendedWatcher, RecursiveMode, Watcher};

    pub(super) struct NotifyBackend {
        watcher: Option<RecommendedWatcher>,
    }

    impl WatchBackend for NotifyBackend {
        fn stop(&mut self) {
            self.watcher.take();
        }
    }

    pub(super) fn start(
        dir: &str,
        recursive: bool,
        sink: Arc<EventSink>,
    ) -> Result<NotifyBackend, SysError> {
        let raw_root = dir.to_string();
        let real_root = std::fs::canonicalize(dir)
            .unwrap_or_else(|_| PathBuf::from(dir))
            .to_string_lossy()
            .into_owned();

        let mut watcher = RecommendedWatcher::new(
            move |res: notify::Result<notify::Event>| match res {
                Ok(ev) => {
                    if matches!(ev.kind, EventKind::Access(_)) {
                        return;
                    }
                    if ev.paths.is_empty() {
                        sink.emit(DirWatchEvent::Change(None));
                        return;
                    }
                    let mut emitted = false;
                    for p in &ev.paths {
                        let s = p.to_string_lossy();
                        if let Some(name) = rel_event_name(&s, &raw_root, &real_root, recursive) {
                            sink.emit(DirWatchEvent::Change(name));
                            emitted = true;
                        }
                    }
                    if !emitted && matches!(ev.kind, EventKind::Other) {
                        sink.emit(DirWatchEvent::Change(None));
                    }
                }
                Err(err) => {
                    sink.emit(DirWatchEvent::Error(err.to_string()));
                }
            },
            Config::default(),
        )
        .map_err(|e| map_notify_error(e, dir))?;

        let mode = if recursive {
            RecursiveMode::Recursive
        } else {
            RecursiveMode::NonRecursive
        };
        watcher
            .watch(std::path::Path::new(dir), mode)
            .map_err(|e| map_notify_error(e, dir))?;

        Ok(NotifyBackend {
            watcher: Some(watcher),
        })
    }

    fn map_notify_error(err: notify::Error, dir: &str) -> SysError {
        match err.kind {
            notify::ErrorKind::Io(io_err) => SysError::from_io(io_err, "watch", Some(dir)),
            notify::ErrorKind::PathNotFound => SysError::with_code("ENOENT", "watch", Some(dir)),
            notify::ErrorKind::MaxFilesWatch => SysError::with_code("ENOSPC", "watch", Some(dir)),
            _ => SysError::with_code("EIO", "watch", Some(dir)),
        }
    }
}

// ---------------------------------------------------------------------------
// Shared Linux inotify instance
//
// Not `notify`: it keys its watches by path, while the kernel gives two paths
// of one directory (a symlink, a bind mount) the same watch, so closing one
// subscription there would silence the other.
// ---------------------------------------------------------------------------

#[cfg(target_os = "linux")]
mod shared_inotify {
    use super::*;
    use std::collections::HashMap;
    use std::ffi::{CStr, CString};
    use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
    use std::sync::Weak;

    const MASK: u32 = libc::IN_CREATE
        | libc::IN_DELETE
        | libc::IN_MODIFY
        | libc::IN_ATTRIB
        | libc::IN_MOVED_FROM
        | libc::IN_MOVED_TO
        | libc::IN_DELETE_SELF
        | libc::IN_MOVE_SELF
        | libc::IN_ONLYDIR;
    const READ_BYTES: usize = 64 * 1024;
    const HEADER_BYTES: usize = std::mem::size_of::<libc::inotify_event>();

    struct Subscriber {
        id: u64,
        sink: Arc<EventSink>,
    }

    #[derive(Default)]
    struct Watches {
        next_id: u64,
        by_wd: HashMap<i32, Vec<Subscriber>>,
    }

    struct Instance {
        inotify: OwnedFd,
        /// An eventfd that ends the reader thread.
        wake: OwnedFd,
        watches: Mutex<Watches>,
    }

    /// Held by every subscription; the last one ends the reader thread, which
    /// closes the instance.
    struct Lease {
        instance: Arc<Instance>,
    }

    impl Drop for Lease {
        fn drop(&mut self) {
            let one = 1u64;
            unsafe {
                libc::write(
                    self.instance.wake.as_raw_fd(),
                    (&one as *const u64).cast(),
                    8,
                )
            };
        }
    }

    static CURRENT: Mutex<Weak<Lease>> = Mutex::new(Weak::new());

    pub(super) struct Subscription {
        lease: Option<Arc<Lease>>,
        wd: i32,
        id: u64,
    }

    impl WatchBackend for Subscription {
        fn stop(&mut self) {
            let Some(lease) = self.lease.take() else {
                return;
            };
            let mut watches = lease.instance.watches.lock().unwrap();
            // Absent once the kernel dropped the watch (IN_IGNORED).
            if let Some(subs) = watches.by_wd.get_mut(&self.wd) {
                subs.retain(|s| s.id != self.id);
                if subs.is_empty() {
                    watches.by_wd.remove(&self.wd);
                    unsafe { libc::inotify_rm_watch(lease.instance.inotify.as_raw_fd(), self.wd) };
                }
            }
        }
    }

    impl Drop for Subscription {
        fn drop(&mut self) {
            self.stop();
        }
    }

    pub(super) fn start(dir: &str, sink: Arc<EventSink>) -> Result<Subscription, SysError> {
        let c_dir = CString::new(dir).map_err(|_| SysError::invalid("watch", Some(dir)))?;
        let lease = lease(dir)?;
        // Held from before the kernel can report an event of the watch until
        // its subscriber is known.
        let mut watches = lease.instance.watches.lock().unwrap();
        let fd = lease.instance.inotify.as_raw_fd();
        let wd = unsafe { libc::inotify_add_watch(fd, c_dir.as_ptr(), MASK) };
        if wd < 0 {
            return Err(SysError::last_os_error("watch", Some(dir)));
        }
        let id = watches.next_id;
        watches.next_id += 1;
        let sub = Subscriber { id, sink };
        watches.by_wd.entry(wd).or_default().push(sub);
        drop(watches);
        Ok(Subscription {
            lease: Some(lease),
            wd,
            id,
        })
    }

    fn lease(dir: &str) -> Result<Arc<Lease>, SysError> {
        let mut current = CURRENT.lock().unwrap();
        if let Some(lease) = current.upgrade() {
            return Ok(lease);
        }
        let owned = |fd: i32| {
            if fd < 0 {
                Err(SysError::last_os_error("watch", Some(dir)))
            } else {
                Ok(unsafe { OwnedFd::from_raw_fd(fd) })
            }
        };
        let instance = Arc::new(Instance {
            inotify: owned(unsafe { libc::inotify_init1(libc::IN_CLOEXEC | libc::IN_NONBLOCK) })?,
            wake: owned(unsafe { libc::eventfd(0, libc::EFD_CLOEXEC | libc::EFD_NONBLOCK) })?,
            watches: Mutex::new(Watches::default()),
        });
        let reader = Arc::clone(&instance);
        std::thread::Builder::new()
            .name("dir-watch".to_string())
            .stack_size(safe_stack_size(256 * 1024))
            .spawn(move || read_events(&reader))
            .map_err(|e| SysError::from_io(e, "spawn", Some(dir)))?;
        let lease = Arc::new(Lease { instance });
        *current = Arc::downgrade(&lease);
        Ok(lease)
    }

    fn read_events(instance: &Instance) {
        let mut buf = vec![0u8; READ_BYTES];
        let pollfd = |fd: &OwnedFd| libc::pollfd {
            fd: fd.as_raw_fd(),
            events: libc::POLLIN,
            revents: 0,
        };
        let mut fds = [pollfd(&instance.inotify), pollfd(&instance.wake)];
        loop {
            // Its failures (EINTR) are the read's to tell.
            unsafe { libc::poll(fds.as_mut_ptr(), 2, -1) };
            if fds[1].revents != 0 {
                return;
            }
            let fd = instance.inotify.as_raw_fd();
            let n = unsafe { libc::read(fd, buf.as_mut_ptr().cast(), buf.len()) };
            if n > 0 {
                dispatch(instance, &buf[..n as usize]);
                continue;
            }
            let err = std::io::Error::last_os_error();
            if n < 0 && matches!(err.raw_os_error(), Some(libc::EINTR | libc::EAGAIN)) {
                continue;
            }
            // Every owner closes its watch on an error, which ends the instance.
            let watches = instance.watches.lock().unwrap();
            for sub in watches.by_wd.values().flatten() {
                sub.sink.emit(DirWatchEvent::Error(err.to_string()));
            }
            return;
        }
    }

    fn dispatch(instance: &Instance, mut buf: &[u8]) {
        let mut watches = instance.watches.lock().unwrap();
        while buf.len() >= HEADER_BYTES {
            let ev: libc::inotify_event = unsafe { std::ptr::read_unaligned(buf.as_ptr().cast()) };
            let end = (HEADER_BYTES + ev.len as usize).min(buf.len());
            let name = CStr::from_bytes_until_nul(&buf[HEADER_BYTES..end])
                .ok()
                .filter(|name| !name.is_empty())
                .map(|name| name.to_string_lossy().into_owned());
            buf = &buf[end..];
            if ev.mask & libc::IN_Q_OVERFLOW != 0 {
                for sub in watches.by_wd.values().flatten() {
                    sub.sink.emit(DirWatchEvent::Change(None));
                }
                continue;
            }
            for sub in watches.by_wd.get(&ev.wd).into_iter().flatten() {
                sub.sink.emit(DirWatchEvent::Change(name.clone()));
            }
            // The directory is gone or its file system unmounted.
            if ev.mask & libc::IN_IGNORED != 0 {
                watches.by_wd.remove(&ev.wd);
            }
        }
    }
}

// ---------------------------------------------------------------------------
// macOS dynamic FSEvents backend (zero link-time Apple framework dependency)
// ---------------------------------------------------------------------------

#[cfg(target_os = "macos")]
mod darwin_fsevents {
    use super::*;
    use std::ffi::{c_char, c_void, CStr};
    use std::sync::OnceLock;

    const CF_STRING_ENCODING_UTF8: u32 = 0x0800_0100;
    const FSEVENT_STREAM_EVENT_ID_SINCE_NOW: u64 = 0xFFFF_FFFF_FFFF_FFFF;
    const FSEVENT_FLAG_MUST_SCAN_SUBDIRS: u32 = 0x0000_0001;
    const FSEVENT_FLAG_USER_DROPPED: u32 = 0x0000_0002;
    const FSEVENT_FLAG_KERNEL_DROPPED: u32 = 0x0000_0004;
    const FSEVENT_FLAG_NO_DEFER: u32 = 0x0000_0002;
    const FSEVENT_FLAG_FILE_EVENTS: u32 = 0x0000_0010;
    const FSEVENT_FLAG_ROOT_CHANGED: u32 = 0x0000_0020;
    const FSEVENT_COALESCE_MASK: u32 = FSEVENT_FLAG_ROOT_CHANGED
        | FSEVENT_FLAG_MUST_SCAN_SUBDIRS
        | FSEVENT_FLAG_USER_DROPPED
        | FSEVENT_FLAG_KERNEL_DROPPED;

    #[repr(C)]
    struct FSEventStreamContext {
        version: isize,
        info: *mut c_void,
        retain: Option<unsafe extern "C" fn(*const c_void) -> *const c_void>,
        release: Option<unsafe extern "C" fn(*const c_void)>,
        copy_description: Option<unsafe extern "C" fn(*const c_void) -> *const c_void>,
    }

    type FSEventCallback = unsafe extern "C" fn(
        stream_ref: *mut c_void,
        client_callback_info: *mut c_void,
        num_events: usize,
        event_paths: *mut c_void,
        event_flags: *const u32,
        event_ids: *const u64,
    );

    struct FSEventsApi {
        cf_string_create:
            unsafe extern "C" fn(*const c_void, *const u8, isize, u32, u8) -> *const c_void,
        cf_array_create: unsafe extern "C" fn(
            *const c_void,
            *const *const c_void,
            isize,
            *const c_void,
        ) -> *const c_void,
        cf_release: unsafe extern "C" fn(*const c_void),
        cf_type_array_callbacks: *const c_void,
        stream_create: unsafe extern "C" fn(
            *const c_void,
            FSEventCallback,
            *mut FSEventStreamContext,
            *const c_void,
            u64,
            f64,
            u32,
        ) -> *mut c_void,
        stream_set_dispatch_queue: unsafe extern "C" fn(*mut c_void, *mut c_void),
        stream_start: unsafe extern "C" fn(*mut c_void) -> u8,
        stream_stop: unsafe extern "C" fn(*mut c_void),
        stream_invalidate: unsafe extern "C" fn(*mut c_void),
        stream_release: unsafe extern "C" fn(*mut c_void),
        dispatch_queue_create: unsafe extern "C" fn(*const c_char, *const c_void) -> *mut c_void,
        dispatch_sync_f:
            unsafe extern "C" fn(*mut c_void, *mut c_void, unsafe extern "C" fn(*mut c_void)),
        dispatch_release: unsafe extern "C" fn(*mut c_void),
    }

    unsafe impl Send for FSEventsApi {}
    unsafe impl Sync for FSEventsApi {}

    unsafe fn sym<T: Copy>(handle: *mut c_void, name: &CStr) -> Option<T> {
        let ptr = libc::dlsym(handle, name.as_ptr());
        if ptr.is_null() {
            return None;
        }
        Some(std::mem::transmute_copy(&ptr))
    }

    fn load_api() -> Option<&'static FSEventsApi> {
        static API: OnceLock<Option<FSEventsApi>> = OnceLock::new();
        API.get_or_init(|| unsafe {
            let cs = libc::dlopen(
                c"/System/Library/Frameworks/CoreServices.framework/CoreServices".as_ptr(),
                libc::RTLD_LAZY | libc::RTLD_LOCAL,
            );
            if cs.is_null() {
                return None;
            }
            let cf = libc::dlopen(
                c"/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation".as_ptr(),
                libc::RTLD_LAZY | libc::RTLD_LOCAL,
            );
            let cf_handle = if cf.is_null() { cs } else { cf };
            let callbacks = libc::dlsym(cf_handle, c"kCFTypeArrayCallBacks".as_ptr());
            if callbacks.is_null() {
                return None;
            }
            Some(FSEventsApi {
                cf_string_create: sym(cf_handle, c"CFStringCreateWithBytes")?,
                cf_array_create: sym(cf_handle, c"CFArrayCreate")?,
                cf_release: sym(cf_handle, c"CFRelease")?,
                cf_type_array_callbacks: callbacks,
                stream_create: sym(cs, c"FSEventStreamCreate")?,
                stream_set_dispatch_queue: sym(cs, c"FSEventStreamSetDispatchQueue")?,
                stream_start: sym(cs, c"FSEventStreamStart")?,
                stream_stop: sym(cs, c"FSEventStreamStop")?,
                stream_invalidate: sym(cs, c"FSEventStreamInvalidate")?,
                stream_release: sym(cs, c"FSEventStreamRelease")?,
                dispatch_queue_create: sym(libc::RTLD_DEFAULT, c"dispatch_queue_create")?,
                dispatch_sync_f: sym(libc::RTLD_DEFAULT, c"dispatch_sync_f")?,
                dispatch_release: sym(libc::RTLD_DEFAULT, c"dispatch_release")?,
            })
        })
        .as_ref()
    }

    struct CallbackCtx {
        sink: Arc<EventSink>,
        raw_root: String,
        real_root: String,
        recursive: bool,
    }

    unsafe extern "C" fn fsevents_callback(
        _stream_ref: *mut c_void,
        client_info: *mut c_void,
        num_events: usize,
        event_paths: *mut c_void,
        event_flags: *const u32,
        _event_ids: *const u64,
    ) {
        if client_info.is_null() || event_paths.is_null() {
            return;
        }
        let ctx = &*(client_info as *const CallbackCtx);
        if ctx.sink.closed.load(Ordering::Acquire) {
            return;
        }
        let paths = event_paths as *const *const c_char;
        for i in 0..num_events {
            let flag = if event_flags.is_null() {
                0
            } else {
                *event_flags.add(i)
            };
            if (flag & FSEVENT_COALESCE_MASK) != 0 {
                ctx.sink.emit(DirWatchEvent::Change(None));
                continue;
            }
            let c_ptr = *paths.add(i);
            if c_ptr.is_null() {
                continue;
            }
            let path = CStr::from_ptr(c_ptr).to_string_lossy();
            if let Some(name) = rel_event_name(&path, &ctx.raw_root, &ctx.real_root, ctx.recursive)
            {
                ctx.sink.emit(DirWatchEvent::Change(name));
            }
        }
    }

    unsafe extern "C" fn barrier_noop(_: *mut c_void) {}

    pub(super) struct DarwinFSEventsBackend {
        api: &'static FSEventsApi,
        stream: *mut c_void,
        queue: *mut c_void,
        ctx_ptr: *mut CallbackCtx,
    }

    unsafe impl Send for DarwinFSEventsBackend {}

    impl WatchBackend for DarwinFSEventsBackend {
        fn stop(&mut self) {
            if !self.stream.is_null() {
                unsafe {
                    (self.api.stream_stop)(self.stream);
                    (self.api.stream_invalidate)(self.stream);
                    (self.api.stream_release)(self.stream);
                }
                self.stream = std::ptr::null_mut();
            }
            if !self.queue.is_null() {
                // Drain any in-flight callback before freeing `CallbackCtx`.
                unsafe {
                    (self.api.dispatch_sync_f)(self.queue, std::ptr::null_mut(), barrier_noop);
                    (self.api.dispatch_release)(self.queue);
                }
                self.queue = std::ptr::null_mut();
            }
            if !self.ctx_ptr.is_null() {
                unsafe {
                    drop(Box::from_raw(self.ctx_ptr));
                }
                self.ctx_ptr = std::ptr::null_mut();
            }
        }
    }

    impl Drop for DarwinFSEventsBackend {
        fn drop(&mut self) {
            self.stop();
        }
    }

    pub(super) fn start(
        dir: &str,
        recursive: bool,
        sink: Arc<EventSink>,
    ) -> Result<DarwinFSEventsBackend, SysError> {
        let api = load_api().ok_or_else(|| SysError::unsupported("fsevents", Some(dir)))?;
        let real_root = std::fs::canonicalize(dir)
            .map_err(|e| SysError::from_io(e, "realpath", Some(dir)))?
            .to_string_lossy()
            .into_owned();

        let ctx = Box::new(CallbackCtx {
            sink,
            raw_root: dir.to_string(),
            real_root: real_root.clone(),
            recursive,
        });
        let ctx_ptr = Box::into_raw(ctx);

        unsafe {
            let cf_str = (api.cf_string_create)(
                std::ptr::null(),
                real_root.as_ptr(),
                real_root.len() as isize,
                CF_STRING_ENCODING_UTF8,
                0,
            );
            if cf_str.is_null() {
                drop(Box::from_raw(ctx_ptr));
                return Err(SysError::with_code("ENOMEM", "fsevents", Some(dir)));
            }
            let cf_arr = (api.cf_array_create)(
                std::ptr::null(),
                &cf_str as *const *const c_void,
                1,
                api.cf_type_array_callbacks,
            );
            (api.cf_release)(cf_str);
            if cf_arr.is_null() {
                drop(Box::from_raw(ctx_ptr));
                return Err(SysError::with_code("ENOMEM", "fsevents", Some(dir)));
            }

            let mut fs_ctx = FSEventStreamContext {
                version: 0,
                info: ctx_ptr.cast(),
                retain: None,
                release: None,
                copy_description: None,
            };
            let stream = (api.stream_create)(
                std::ptr::null(),
                fsevents_callback,
                &mut fs_ctx,
                cf_arr,
                FSEVENT_STREAM_EVENT_ID_SINCE_NOW,
                0.01,
                FSEVENT_FLAG_FILE_EVENTS | FSEVENT_FLAG_NO_DEFER,
            );
            (api.cf_release)(cf_arr);
            if stream.is_null() {
                drop(Box::from_raw(ctx_ptr));
                return Err(SysError::with_code("EIO", "fsevents", Some(dir)));
            }

            let queue =
                (api.dispatch_queue_create)(c"machine-io.fsevents".as_ptr(), std::ptr::null());
            if queue.is_null() {
                (api.stream_release)(stream);
                drop(Box::from_raw(ctx_ptr));
                return Err(SysError::with_code("ENOMEM", "fsevents", Some(dir)));
            }
            (api.stream_set_dispatch_queue)(stream, queue);
            if (api.stream_start)(stream) == 0 {
                (api.stream_invalidate)(stream);
                (api.stream_release)(stream);
                (api.dispatch_sync_f)(queue, std::ptr::null_mut(), barrier_noop);
                (api.dispatch_release)(queue);
                drop(Box::from_raw(ctx_ptr));
                return Err(SysError::with_code("EIO", "fsevents", Some(dir)));
            }

            Ok(DarwinFSEventsBackend {
                api,
                stream,
                queue,
                ctx_ptr,
            })
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "machine-io-watch-{tag}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos()
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[tokio::test]
    async fn watches_file_write_and_closes_cleanly() {
        let dir = temp_dir("basic");
        let file = dir.join("note.txt");
        fs::write(&file, b"v1").unwrap();

        let watch = DirWatch::start(
            dir.to_str().unwrap(),
            DirWatchOptions {
                check_watchable: true,
                recursive: false,
                settle_ms: Some(50),
            },
        )
        .unwrap();

        // Trigger a real filesystem modification.
        tokio::time::sleep(Duration::from_millis(20)).await;
        fs::write(&file, b"v2-longer").unwrap();

        let ev = tokio::time::timeout(Duration::from_secs(3), watch.next_event())
            .await
            .expect("watch event timeout");
        assert!(matches!(ev, Some(DirWatchEvent::Change(_))));

        watch.close();
        assert!(watch.next_event().await.is_none());
        fs::remove_dir_all(&dir).unwrap();
    }

    /// inotify instances of this process.
    #[cfg(target_os = "linux")]
    fn inotify_instances() -> usize {
        fs::read_dir("/proc/self/fd")
            .unwrap()
            .filter_map(|fd| fs::read_link(fd.ok()?.path()).ok())
            .filter(|link| link.to_string_lossy().contains("inotify"))
            .count()
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn watches_share_one_inotify_instance_and_release_it() {
        async fn change(watch: &DirWatch) -> Option<String> {
            match tokio::time::timeout(Duration::from_secs(5), watch.next_event()).await {
                Ok(Some(DirWatchEvent::Change(name))) => name,
                other => panic!("no change: {other:?}"),
            }
        }
        let start = |dir: &std::path::Path| {
            DirWatch::start(dir.to_str().unwrap(), DirWatchOptions::default()).unwrap()
        };
        let root = temp_dir("shared");
        let dirs: Vec<PathBuf> = (0..20).map(|i| root.join(format!("d{i}"))).collect();
        let watches: Vec<DirWatch> = dirs
            .iter()
            .map(|dir| {
                fs::create_dir(dir).unwrap();
                start(dir)
            })
            .collect();
        assert_eq!(inotify_instances(), 1);

        // Each change reaches the watch of its own directory only.
        for (i, dir) in dirs.iter().enumerate() {
            fs::create_dir(dir.join(format!("n{i}"))).unwrap();
        }
        for (i, watch) in watches.iter().enumerate() {
            assert_eq!(change(watch).await, Some(format!("n{i}")));
        }

        // Two names of one directory are one kernel watch, which stays until
        // both subscriptions are closed.
        let link = root.join("link");
        std::os::unix::fs::symlink(&dirs[0], &link).unwrap();
        let through_link = start(&link);
        watches[0].close();
        fs::create_dir(dirs[0].join("later")).unwrap();
        assert_eq!(change(&through_link).await, Some("later".to_string()));

        // A directory made again at a removed one's path is watched anew.
        fs::remove_dir_all(&dirs[1]).unwrap();
        change(&watches[1]).await;
        fs::create_dir(&dirs[1]).unwrap();
        let again = start(&dirs[1]);
        fs::create_dir(dirs[1].join("fresh")).unwrap();
        assert_eq!(change(&again).await, Some("fresh".to_string()));

        drop((watches, through_link, again));
        for _ in 0..500 {
            if inotify_instances() == 0 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert_eq!(inotify_instances(), 0);
        fs::remove_dir_all(&root).unwrap();
    }

    #[tokio::test]
    async fn close_wakes_parked_next_event() {
        let dir = temp_dir("close-parked");
        let watch = DirWatch::start(
            dir.to_str().unwrap(),
            DirWatchOptions {
                settle_ms: Some(0),
                ..DirWatchOptions::default()
            },
        )
        .unwrap();

        // FSEvents may report the directory's creation. Poll past any such
        // changes, then close as soon as the reader parks on the empty queue.
        let read = async {
            while let Some(event) = watch.next_event().await {
                assert!(matches!(event, DirWatchEvent::Change(_)), "{event:?}");
            }
        };
        let (result, ()) = tokio::join!(
            biased;
            tokio::time::timeout(Duration::from_secs(2), read),
            async { watch.close() }
        );
        result.expect("close() must wake parked next_event()");
        fs::remove_dir_all(&dir).unwrap();
    }
}
