//! The installed executable stays the service manager's main process. Its
//! namespace locks cover the entire lifetime of the writer, including shutdown.
#[cfg(all(test, unix))]
pub(crate) mod rpc;

use crate::{
    network::Network,
    paths,
    startup::{Launcher, Workspace},
    Result,
};
use host_rpc::Peer;
use rusqlite::{Connection, ErrorCode, OpenFlags};
use serde::Deserialize;
use serde_json::Value;
#[cfg(unix)]
use std::os::unix::{
    fs::{MetadataExt, OpenOptionsExt, PermissionsExt},
    process::ExitStatusExt,
};
#[cfg(windows)]
use std::os::windows::fs::{MetadataExt, OpenOptionsExt};
use std::{
    collections::VecDeque,
    fs::OpenOptions,
    path::Path,
    process::Child,
    sync::atomic::{AtomicI32, Ordering},
    sync::Arc,
    time::Duration,
};
use tokio::time::{self, Instant};

static PARENT_GONE: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
static RESTART: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
static SIGNAL: AtomicI32 = AtomicI32::new(0);
#[cfg(unix)]
extern "C" fn signal(number: i32) {
    if number == libc::SIGUSR1 {
        RESTART.store(true, Ordering::Relaxed);
    } else {
        SIGNAL.store(number, Ordering::Relaxed);
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Claim {
    database: String,
    host: String,
    instance: String,
    files: Vec<String>,
}

pub(super) fn restart_workspace() {
    RESTART.store(true, Ordering::Relaxed);
}

fn lock(path: &Path) -> Result<Connection> {
    let mut opts = OpenOptions::new();
    opts.read(true).write(true).create(true).truncate(false);
    #[cfg(unix)]
    opts.mode(0o600)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    #[cfg(windows)]
    opts.custom_flags(0x00200000); // FILE_FLAG_OPEN_REPARSE_POINT
    let file = opts.open(path)?;
    let before = file.metadata()?;
    #[cfg(windows)]
    if !before.is_file() || before.file_attributes() & 0x400 != 0 {
        return Err("invalid hub lock".into());
    }
    #[cfg(unix)]
    if !before.is_file() || before.nlink() != 1 || before.uid() != unsafe { libc::geteuid() } {
        return Err("invalid hub lock".into());
    }
    #[cfg(unix)]
    file.set_permissions(std::fs::Permissions::from_mode(0o600))?;
    // Any close on this inode drops the process's fcntl locks.
    drop(file);
    let db = Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NOFOLLOW,
    )?;
    db.busy_timeout(Duration::ZERO)?;
    db.execute_batch("BEGIN EXCLUSIVE; PRAGMA locking_mode=EXCLUSIVE;")?;
    let after = path.symlink_metadata()?;
    #[cfg(windows)]
    if !after.is_file() || after.file_attributes() & 0x400 != 0 {
        return Err("hub lock replaced".into());
    }
    #[cfg(unix)]
    if before.dev() != after.dev() || before.ino() != after.ino() || !after.is_file() {
        return Err("hub lock replaced".into());
    }
    Ok(db)
}

// Keep the same OS locks through process replacement. A new generation
// earns access only by selecting the very same host and namespace.
struct Lease {
    database: crate::storage::Files,
    files: Vec<String>,
    _locks: Vec<Connection>,
    generation: u64,
}
struct Namespace<'a> {
    slug: &'a str,
    lease: Option<Lease>,
}

impl Namespace<'_> {
    fn database(&self, generation: u64) -> Option<&crate::storage::Files> {
        self.lease
            .as_ref()
            .filter(|l| l.generation == generation)
            .map(|l| &l.database)
    }
    fn claim(&mut self, claim: Claim, generation: u64) -> std::result::Result<(), host_rpc::Error> {
        if self.database(generation).is_some() {
            return Err("already_claimed".into());
        }
        let base = paths::base(self.slug, &claim.instance).map_err(|_| "bad_params")?;
        let dir = base.symlink_metadata().map_err(|_| "io")?;
        #[cfg(windows)]
        if !dir.is_dir() || dir.file_attributes() & 0x400 != 0 {
            return Err("invalid_hub_directory".into());
        }
        #[cfg(unix)]
        if !dir.is_dir() || dir.uid() != unsafe { libc::geteuid() } || dir.mode() & 0o022 != 0 {
            return Err("invalid_hub_directory".into());
        }
        // SQLite NOFOLLOW checks the entire path, including macOS /tmp
        // and homes reached through symlinks. The namespace itself was
        // checked with lstat and must be an owned directory.
        #[cfg(unix)]
        let base = base.canonicalize().map_err(|_| "io")?;
        let mut files = claim.files;
        if files.is_empty() || files.len() > 4098 {
            return Err("bad_params".into());
        }
        files.sort();
        files.dedup();
        if !claim.database.starts_with("hub-")
            || !claim.database.ends_with(".db")
            || !claim
                .database
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || b"-._".contains(&c))
        {
            return Err("bad_params".into());
        }
        if claim.host.is_empty()
            || claim.host == "."
            || claim.host == ".."
            || !claim
                .host
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"-._".contains(&b))
        {
            return Err("bad_params".into());
        }
        let database = crate::storage::Files {
            hub: base.join(&claim.database),
            installations: base.join("hosts").join(claim.host).join("plugins.db"),
        };
        if let Some(lease) = &mut self.lease {
            if lease.database != database || lease.files != files {
                return Err("different_namespace".into());
            }
            lease.generation = generation;
            return Ok(());
        }
        let mut held = Vec::with_capacity(files.len());
        for name in &files {
            let path = base.join(name);
            if !name.starts_with("hub-")
                || !name.ends_with(".lock")
                || !name
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || b"-._".contains(&c))
            {
                return Err("bad_params".into());
            }
            match lock(&path) {
                Ok(db) => held.push(db),
                Err(err) => {
                    let code = err
                        .downcast_ref::<rusqlite::Error>()
                        .and_then(|e| e.sqlite_error_code());
                    if matches!(
                        code,
                        Some(ErrorCode::DatabaseBusy | ErrorCode::DatabaseLocked)
                    ) {
                        return Err(host_rpc::Error {
                            code: "hub_locked".into(),
                            detail: name.as_str().into(),
                        });
                    }
                    eprintln!("claim {}: {err}", path.display());
                    return Err("hub_lock_failed".into());
                }
            }
        }
        self.lease = Some(Lease {
            database,
            files,
            _locks: held,
            generation,
        });
        Ok(())
    }
}

// The wire peer enforces method identity and typed arguments before any
// side effect. The cross-process fixture sends cases from HostControl.
enum Call {
    Claim(Claim),
    Stdout,
    Ready,
    Store(crate::storage::Call),
    Registry(device_registry::Command),
    Network(crate::network::Operation),
}

impl Call {
    fn decode(name: &str, value: Value) -> std::result::Result<Self, host_rpc::Error> {
        let bad = |_| host_rpc::Error::from("bad_params");
        Ok(match name {
            "claim" => Self::Claim(serde_json::from_value(value).map_err(bad)?),
            "ready" if value.is_null() => Self::Ready,
            "stdout" if value.is_null() => Self::Stdout,
            "ready" | "stdout" => return Err("bad_params".into()),
            device_registry::rpc::METHOD => Self::Registry(
                serde_json::from_value(value).map_err(|_| host_rpc::Error::from("invalid"))?,
            ),
            "storage" => Self::Store(serde_json::from_value(value).map_err(bad)?),
            _ => Self::Network(crate::network::Operation::decode(name, value)?),
        })
    }
}

struct Running(Child);
impl Drop for Running {
    fn drop(&mut self) {
        if !matches!(self.0.try_wait(), Ok(Some(_))) {
            let _ = self.0.kill();
            let _ = self.0.wait();
        }
    }
}

struct RestartBudget(VecDeque<Instant>);
impl RestartBudget {
    fn take(&mut self) -> bool {
        let now = Instant::now();
        self.0
            .retain(|time| now.duration_since(*time) < Duration::from_secs(60));
        if self.0.len() >= 3 {
            return false;
        }
        self.0.push_back(now);
        true
    }
}

pub fn serve(first: Workspace, launch: Launcher) -> Result<i32> {
    #[cfg(unix)]
    for number in [libc::SIGINT, libc::SIGTERM, libc::SIGHUP, libc::SIGUSR1] {
        unsafe {
            libc::signal(number, signal as *const () as libc::sighandler_t);
        }
    }
    // The owner can go away even when no extension process is running.
    if launch.watches_parent() {
        std::thread::Builder::new()
            .name("parent-stdio".into())
            .spawn(|| {
                let _ = std::io::copy(&mut std::io::stdin(), &mut std::io::sink());
                PARENT_GONE.store(true, Ordering::Relaxed);
            })?;
    }
    let runtime = crate::service_runtime()?;
    let result = runtime.block_on(supervise(first, Arc::new(launch)));
    // The Windows shell can retain its write handle while waiting for our
    // exit. Do not join the runtime's outstanding blocking stdin reader.
    runtime.shutdown_timeout(Duration::from_millis(250));
    result
}

async fn supervise(first: Workspace, launch: Arc<Launcher>) -> Result<i32> {
    let mut namespace = Namespace {
        slug: launch.image.slug,
        lease: None,
    };
    let network = Network::new(&launch.role, restart_workspace);
    let mut starts = RestartBudget(VecDeque::new());
    let mut next = Some(first);
    let mut generation = 0;
    let mut booted = false;

    let mut tick = time::interval(Duration::from_millis(50));
    loop {
        if next.is_none() {
            if !starts.take() {
                eprintln!("workspace: restart limit reached, explicit restart required");
                network.pause_workspace(generation);
                while !RESTART.swap(false, Ordering::Relaxed) {
                    tick.tick().await;
                    if SIGNAL.load(Ordering::Relaxed) != 0
                        || network.desktop_closed()
                        || PARENT_GONE.load(Ordering::Relaxed)
                    {
                        network.shutdown();
                        return Ok(0);
                    }
                }
                network.resume_workspace();
            }
            generation += 1;
            let launcher = launch.clone();
            match tokio::task::spawn_blocking(move || launcher.restart(generation)).await? {
                Ok(fresh) => next = Some(fresh),
                Err(error) => {
                    eprintln!("workspace: {error}");
                    continue;
                }
            }
        }
        let net = network.clone();
        let mut registry = device_registry::rpc::Service::new(network.devices.clone(), move |id| {
            net.disconnect_device(id)
        });
        let mut storage = crate::storage::Storage::new(crate::storage::Reserved(&[
            device_registry::TABLE,
            device_registry::PENDING_TABLE,
        ]));
        let (child, pipe) = next.take().unwrap();
        let mut child = Running(child);
        #[cfg(unix)]
        let io = {
            pipe.set_read_timeout(None)?;
            pipe.set_nonblocking(true)?;
            tokio::net::UnixStream::from_std(pipe)?
        };
        #[cfg(windows)]
        let io = {
            use std::os::windows::io::OwnedHandle;
            let (read, write) = pipe;
            let input = tokio::fs::File::from_std(OwnedHandle::from(read).into());
            let output = tokio::fs::File::from_std(OwnedHandle::from(write).into());
            tokio::io::join(input, output)
        };
        let (peer, mut messages) = Peer::connect(io);
        network.bind(peer.clone(), child.0.id());
        let mut stopping = false;
        let mut closing = None;
        let mut connected = true;
        #[cfg(unix)]
        let mut early_eof = None;

        let outcome = loop {
            tokio::select! {
                next=messages.recv(),if connected=>match next{
                    Some(message) => {
                        let Some(request) = message.request else { continue };
                        let database=namespace.database(generation);
                        match Call::decode(&request.method, message.value) {
                            Err(err) => request.answer(Err(err)),
                            // Windows uses both child stdio handles for control. Never
                            // mix CLI output into those frames or the desktop mux.
                            Ok(Call::Stdout) if launch.role == "plugin" || launch.watches_parent() => {
                                tokio::spawn(async move {
                                    use tokio::io::AsyncWriteExt;
                                    let output = async {
                                        let mut out = tokio::io::stdout();
                                        out.write_all(&message.bytes).await?;
                                        out.flush().await
                                    }.await;
                                    request.answer(output.map(|_|Value::Null.into()).map_err(|_|"stdout_closed".into()));
                                });
                            }
                            Ok(Call::Stdout) => request.answer(Err("invalid_role".into())),
                            Ok(Call::Claim(claim)) => request.answer(namespace.claim(claim,generation).map(|_| {
                                let path = namespace.database(generation).unwrap().hub.clone();
                                network.devices.bind(move || crate::storage::open(&path, 5000, Default::default())
                                    .map_err(|_| "database_unavailable"));
                                network.saved_machines().into()
                            })),
                            // The shell supplies the namespace over the private desktop
                            // session. That transport must exist before the claim.
                            Ok(Call::Network(op)) if database.is_some() || (launch.role == "desktop" && op.desktop_bootstrap()) => network.handle(request, op, message.bytes),
                            Ok(_) if database.is_none() => request.answer(Err("unclaimed".into())),
                            Ok(Call::Ready) if launch.role != "plugin" => {
                                network.restored();
                                booted = true;
                                request.answer(Ok(Value::Null.into()));
                            }
                            Ok(Call::Ready) => request.answer(Err("invalid_role".into())),
                            Ok(Call::Store(call)) => storage.handle(request, call, message.bytes, database.unwrap()),
                            Ok(Call::Registry(call)) => registry.handle(request, call)?,
                            Ok(Call::Network(_)) => request.answer(Err("invalid_role".into())),
                        }
                    }
                    None=>{
                        connected=false;
                        closing.get_or_insert_with(||Instant::now()+Duration::from_secs(2));
                    }
                },
                _=tick.tick()=>{
                    if let Some(status)=child.0.try_wait()?{break status}
                    #[cfg(windows)]
                    let number=i32::from(PARENT_GONE.load(Ordering::Relaxed));
                    #[cfg(unix)]
                    let number = if PARENT_GONE.load(Ordering::Relaxed) {
                        // The workspace installs its shutdown handlers while
                        // claiming the namespace. Let it report startup errors
                        // or reach ready even if stdin was initially closed.
                        let deadline = *early_eof.get_or_insert_with(|| Instant::now() + Duration::from_secs(2));
                        if booted || Instant::now() >= deadline { libc::SIGTERM } else { 0 }
                    } else {
                        SIGNAL.swap(0, Ordering::Relaxed)
                    };
                    RESTART.store(false,Ordering::Relaxed);
                    if number!=0 ||network.desktop_closed(){stopping=true;}
                    if stopping&&closing.is_none(){
                        #[cfg(windows)]
                        if number!=0 {peer.close();}
                        #[cfg(unix)]
                        if number!=0 {
                            unsafe {libc::kill(child.0.id() as i32,number);}
                        }
                        closing=Some(Instant::now()+Duration::from_secs(2));
                    }
                    if closing.is_some_and(|deadline|Instant::now()>=deadline){let _=child.0.kill();}
                }
            }
        };
        network.retire();
        drop(child);
        storage.drain().await?;
        registry.drain().await?;
        if !booted || stopping || network.desktop_closed() {
            network.shutdown();
            #[cfg(unix)]
            let other = 128 + outcome.signal().unwrap_or(1);
            #[cfg(windows)]
            let other = 1;
            return Ok(outcome.code().unwrap_or(other));
        }
    }
}
