// One listener per namespace. The machine host may be replaced independently
// of the listener. Each admitted connection captures one host generation.
use crate::{
    cache::Cache,
    dial::{self, Node},
    paths, startup, Image, Result,
};
use host_rpc::{Inbox, Peer};
use serde::Deserialize;
use serde_json::json;
use std::{
    collections::VecDeque,
    fs::{self, File, OpenOptions},
    io::{self, Write},
    os::{
        fd::{AsRawFd, OwnedFd},
        unix::{
            fs::{DirBuilderExt, MetadataExt, OpenOptionsExt, PermissionsExt},
            net::UnixStream as Socket,
            process::CommandExt,
        },
    },
    path::{Path, PathBuf},
    process::{self, Child, Stdio},
    sync::atomic::{AtomicBool, Ordering},
    time::{Duration, SystemTime},
};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    net::{UnixListener, UnixStream},
    sync::mpsc,
    task::JoinSet,
    time::{self, timeout, Instant},
};

const HANDSHAKE: Duration = Duration::from_secs(10);
const IDLE: Duration = Duration::from_secs(15);
static STOP: AtomicBool = AtomicBool::new(false);
extern "C" fn stop(_: libc::c_int) {
    STOP.store(true, Ordering::Relaxed)
}

struct Host {
    child: Child,
    control: Peer,
    events: Inbox,
    path: PathBuf,
    sessions: usize,
}

impl Drop for Host {
    fn drop(&mut self) {
        self.control.close();
        if !matches!(self.child.try_wait(), Ok(Some(_))) {
            let _ = self.child.kill();
            let _ = self.child.wait();
        }
        let _ = fs::remove_file(&self.path);
    }
}

struct Service<'a> {
    image: &'a Image<'static>,
    cache: &'a Cache,
    installation: &'a Path,
    build: &'a str,
    instance: &'a str,
    run: PathBuf,
    me: Node,
}

impl Service<'_> {
    // Re-open the immutable source handle, never the replaceable install
    // path. Disk I/O must not block the mux of a surviving connection.
    async fn replace(&self, resume_core: bool) -> Result<Host> {
        let mut source = self.cache.source.try_clone()?;
        let image = *self.image;
        let build = self.build.to_owned();
        tokio::task::spawn_blocking(move || {
            let result = crate::cache::open(&image, &mut source, &build);
            crate::release_pages(image.bytes);
            result
        })
        .await??;
        timeout(HANDSHAKE, async {
            let mut next = self.prepare().await?;
            next.activate(resume_core).await?;
            Ok(next)
        })
        .await?
    }

    async fn prepare(&self) -> Result<Host> {
        let (parent, control) = Socket::pair()?;
        let (mut startup, bootstrap) = Socket::pair()?;
        let fd = bootstrap.as_raw_fd();
        let context = json!({"protocol":1,"role":"machine-host","machine":true,"parent":process::id(),
            "version":self.image.version,"target":self.image.target,"build":self.build,
            "executable":self.cache.core,"installation":self.installation,"argv0":self.installation});
        writeln!(startup, "{context}")?;
        let mut cmd = startup::command(self.cache);
        cmd.args(["machine-host", self.instance])
            .env("CORE_CONTROL_FD", fd.to_string())
            .stdin(Stdio::from(OwnedFd::from(control.try_clone()?)))
            .stdout(Stdio::from(OwnedFd::from(control)));
        unsafe {
            cmd.pre_exec(move || {
                if libc::fcntl(fd, libc::F_SETFD, 0) < 0 {
                    return Err(io::Error::last_os_error());
                }
                Ok(())
            });
        }
        parent.set_nonblocking(true)?;
        let child = cmd.spawn()?;
        drop(cmd);
        drop(bootstrap);
        let path = self.run.join(format!("m{}", child.id()));
        let (control, events) = Peer::connect(UnixStream::from_std(parent)?);
        let mut host = Host {
            child,
            control,
            events,
            path,
            sessions: 0,
        };
        let event = timeout(HANDSHAKE, host.events.recv())
            .await?
            .ok_or("machine host exited before handshake")?;
        if event.request.is_some() || event.value["prepared"] != self.build {
            return Err("machine host identity mismatch".into());
        }
        Ok(host)
    }
}

impl Host {
    async fn activate(&mut self, resume_core: bool) -> Result<()> {
        timeout(
            HANDSHAKE,
            self.control
                .call("start", json!({"resumeCore":resume_core}), &[]),
        )
        .await??;
        Ok(())
    }

    async fn shutdown(&mut self) {
        let _ = self.control.notify(json!("stop"));
        let _ = timeout(Duration::from_secs(2), async {
            while matches!(self.child.try_wait(), Ok(None)) {
                time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await;
    }
}

fn lock(path: &Path) -> Result<File> {
    let f = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)?;
    if !f.metadata()?.is_file() {
        return Err("invalid node lock".into());
    }
    Ok(f)
}

struct Published {
    listener: UnixListener,
    path: PathBuf,
    ino: u64,
    lock: File,
}
impl Drop for Published {
    fn drop(&mut self) {
        if self
            .path
            .symlink_metadata()
            .is_ok_and(|m| m.ino() == self.ino)
        {
            let _ = fs::remove_file(&self.path);
        }
    }
}
impl Published {
    // Reserve and chmod the replacement *before* asking a live node to
    // drain. Any setup error still leaves its listener and leases intact.
    fn stage(dir: &Path, lock: File) -> Result<Self> {
        let path = dir.join(format!(".n{}", process::id()));
        let listener = UnixListener::bind(&path)?;
        let ino = path.symlink_metadata()?.ino();
        let staged = Self {
            listener,
            path,
            ino,
            lock,
        };
        fs::set_permissions(&staged.path, fs::Permissions::from_mode(0o600))?;
        Ok(staged)
    }

    fn publish(mut self, dir: &Path) -> Result<Self> {
        if self.path.symlink_metadata()?.ino() != self.ino {
            return Err("staged listener replaced".into());
        }
        let path = dir.join("node.sock");
        fs::rename(&self.path, &path)?;
        self.path = path;
        Ok(self)
    }
}

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "lowercase")]
enum Hello {
    Serve {
        client: Option<String>,
        ssh_connection: Option<String>,
    },
    Stop,
    Probe,
    #[serde(rename = "restart-host")]
    RestartHost,
    Takeover {
        node: Node,
    },
}
type Request = (BufReader<UnixStream>, Hello);
async fn read_hello(stream: UnixStream, tx: mpsc::Sender<Request>) -> Result<()> {
    let peer = machine_sys::peer_cred(stream.as_raw_fd())?;
    if peer.uid != unsafe { libc::geteuid() } {
        return Err("foreign socket peer".into());
    }
    let mut conn = BufReader::new(stream);
    let mut line = Vec::new();
    (&mut conn)
        .take(1 << 20)
        .read_until(b'\n', &mut line)
        .await?;
    if line.last() != Some(&b'\n') {
        return Err("invalid node hello".into());
    }
    let hello = serde_json::from_slice(&line)?;
    if let Hello::Takeover { node } = &hello {
        if peer.pid <= 0 || node.pid != Some(peer.pid as u32) {
            return Err("takeover caller changed".into());
        }
    }
    let _ = tx.send((conn, hello)).await;
    Ok(())
}

async fn service(s: Service<'_>, takeover: bool) -> Result<i32> {
    let listener_lock = lock(&s.run.join("node.lock"))?;
    let occupied = match listener_lock.try_lock() {
        Ok(()) => false,
        Err(fs::TryLockError::WouldBlock) if takeover => true,
        Err(fs::TryLockError::WouldBlock) => return Ok(0),
        Err(e) => return Err(e.into()),
    };
    let lease = lock(&s.run.join("node.clients.lock"))?;
    lease.try_lock_shared()?;
    let staged = Published::stage(&s.run, listener_lock)?;
    let mut first = s.prepare().await?;
    let resume_core = if occupied {
        // The old node can release hc.sock before we acquire node.lock.
        // Capture its state while it still owns admission, never on a probe.
        let running = timeout(
            HANDSHAKE,
            first.control.call("prepareTakeover", json!(null), &[]),
        )
        .await??
        .value
        .as_bool()
        .ok_or("invalid terminal core state")?;
        if first.control.closed() || first.child.try_wait()?.is_some() {
            return Err("replacement machine host unavailable".into());
        }
        let req = format!("{}\n", json!({"op":"takeover","node":s.me}));
        dial::connect(&s.run.join("node.sock"), req.as_bytes(), HANDSHAKE)?;
        let deadline = Instant::now() + Duration::from_secs(5);
        while let Err(e) = staged.lock.try_lock() {
            if Instant::now() >= deadline {
                return Err(e.into());
            }
            time::sleep(Duration::from_millis(20)).await;
        }
        running
    } else {
        false
    };
    if let Err(error) = first.activate(resume_core).await {
        if !occupied {
            return Err(error);
        }
        // The previous listener has already retired. Recover under its
        // lock without asking the old process to replay the hand-off.
        drop(first);
        first = s.replace(resume_core).await?;
    }
    let mut published = Some(staged.publish(&s.run)?);
    let endpoint = |h: &Host| crate::session::Endpoint {
        path: h.path.clone(),
        pid: h.child.id(),
    };
    let (publish, _) = tokio::sync::watch::channel(Some(endpoint(&first)));
    let mut host = Some(first);
    let mut restarts = VecDeque::new();
    let mut tasks = JoinSet::new();
    let (offers, mut incoming) = crate::transport::Offers::channel();
    let (tx, mut requests) = mpsc::channel::<Request>(64);
    let mut tick = time::interval(Duration::from_millis(100));
    let mut idle = Instant::now() + IDLE;
    let mut drain = None;
    // A shared home can stall indefinitely. Keep one asynchronous probe
    // outside the mux reactor and never pile up a queue of stat calls.
    let uninstalled = async {
        loop {
            time::sleep(Duration::from_secs(1)).await;
            if matches!(tokio::fs::try_exists(s.installation).await, Ok(false)) {
                return;
            }
        }
    };
    tokio::pin!(uninstalled);
    let reply = format!("{}\n", json!({"ok":true,"node":s.me}));
    eprintln!(
        "serving {} (build {}, pid {})",
        s.run.join("node.sock").display(),
        s.me.build,
        process::id()
    );
    enum Event {
        Tick,
        Uninstalled,
        Accepted(UnixStream),
        Upgrade(Box<crate::transport::Offer>),
        Host(Option<host_rpc::Incoming>),
        Command(Request),
    }

    loop {
        let event = tokio::select! {
            _ = tick.tick() => Event::Tick,
            _ = &mut uninstalled, if published.is_some() => Event::Uninstalled,
            accepted = async { published.as_ref().unwrap().listener.accept().await }, if published.is_some() && tasks.len() < 256 => Event::Accepted(accepted?.0),
            Some(_) = tasks.join_next(), if !tasks.is_empty() => continue,
            message = async { host.as_mut().unwrap().events.recv().await }, if host.is_some() => Event::Host(message),
            Some(offer)=incoming.recv(), if published.is_some()&&tasks.len()<256 =>Event::Upgrade(Box::new(offer)),
            Some(request) = requests.recv() => Event::Command(request),
        };
        match event {
            Event::Uninstalled => {
                published.take();
                incoming.close();
                drain = Some(Instant::now() + Duration::from_secs(600));
            }
            Event::Tick => {
                let now = Instant::now();
                if STOP.load(Ordering::Relaxed) || drain.is_some_and(|deadline| now >= deadline) {
                    break;
                }
                if !tasks.is_empty()
                    || !requests.is_empty()
                    || host.as_ref().is_some_and(|h| h.sessions > 0)
                {
                    idle = now + IDLE;
                } else if published.is_none() || now >= idle {
                    break;
                }
            }
            Event::Upgrade(offer) => {
                let endpoints = publish.subscribe();
                let offers = offers.clone();
                tasks.spawn(async move {
                    if let Ok((mux, hello)) = offer.accept().await {
                        let _ = crate::session::relay(&mux, offers, endpoints, hello).await;
                        mux.close();
                    }
                });
            }
            Event::Accepted(socket) => {
                let tx = tx.clone();
                tasks.spawn(async move {
                    let _ = timeout(HANDSHAKE, read_hello(socket, tx)).await;
                });
            }
            Event::Host(Some(event)) => {
                if let Some(call) = event.request {
                    call.answer(Err("method_not_found".into()));
                } else {
                    host.as_mut().unwrap().sessions = event.value["sessions"]
                        .as_u64()
                        .ok_or("invalid machine session count")?
                        as usize;
                }
            }
            Event::Host(None) => {
                publish.send_replace(None);
                drop(host.take());
                if published.is_none() {
                    break;
                }
                loop {
                    let now = Instant::now();
                    restarts.retain(|t| now.duration_since(*t) < Duration::from_secs(60));
                    if restarts.len() >= 3 {
                        eprintln!("machine host restart limit reached");
                        break;
                    }
                    restarts.push_back(now);
                    match s.replace(false).await {
                        Ok(next) => {
                            publish.send_replace(Some(endpoint(&next)));
                            host = Some(next);
                            break;
                        }
                        Err(e) => eprintln!("machine host restart failed: {e}"),
                    }
                }
            }
            Event::Command((mut conn, op)) => {
                if published.is_none() {
                    continue;
                }
                idle = Instant::now() + IDLE;
                match op {
                    Hello::Probe => {
                        let _ = conn.get_mut().write_all(reply.as_bytes()).await;
                    }
                    Hello::Stop => {
                        let _ = conn.get_mut().write_all(reply.as_bytes()).await;
                        break;
                    }
                    Hello::RestartHost => {
                        publish.send_replace(None);
                        if let Some(mut old) = host.take() {
                            old.shutdown().await;
                        }
                        match s.replace(false).await {
                            Ok(next) => {
                                publish.send_replace(Some(endpoint(&next)));
                                host = Some(next);
                                let _ = conn.get_mut().write_all(reply.as_bytes()).await;
                            }
                            Err(e) => {
                                let error = json!({"ok":false,"error":e.to_string()});
                                let _ = conn
                                    .get_mut()
                                    .write_all(format!("{error}\n").as_bytes())
                                    .await;
                            }
                        }
                    }
                    Hello::Takeover { node } => {
                        if node.build != s.me.build && !node.newer(&s.me) {
                            let _ = conn
                                .get_mut()
                                .write_all(b"{\"ok\":false,\"error\":\"newer node running\"}\n")
                                .await;
                            continue;
                        }
                        if let Some(h) = &mut host {
                            if !matches!(
                                timeout(
                                    Duration::from_secs(4),
                                    h.control.call(
                                        "drain",
                                        json!({"next":node, "detach":node.build != s.me.build}),
                                        &[]
                                    )
                                )
                                .await,
                                Ok(Ok(_))
                            ) {
                                // A lost receipt can leave a child in the retired
                                // phase. Keep the listener and replace that child.
                                publish.send_replace(None);
                                h.control.close();
                                let _ = h.child.kill();
                                let _ = conn
                                    .get_mut()
                                    .write_all(
                                        b"{\"ok\":false,\"error\":\"machine handover failed\"}\n",
                                    )
                                    .await;
                                continue;
                            }
                        }
                        published.take();
                        incoming.close();
                        drain = Some(Instant::now() + Duration::from_secs(600));
                        let _ = conn.get_mut().write_all(reply.as_bytes()).await;
                    }
                    Hello::Serve {
                        client,
                        ssh_connection,
                    } => {
                        let endpoints = publish.subscribe();
                        let hello = json!({"type":"session","client":client,"ssh_connection":ssh_connection,"node_generation":s.me.generation});
                        let reply = reply.clone();
                        let offers = offers.clone();
                        tasks.spawn(async move {
                            if let Err(e) =
                                crate::session::serve(conn, endpoints, hello, reply, offers).await
                            {
                                eprintln!("session: {e}");
                            }
                        });
                    }
                }
            }
        }
    }
    drop(published);
    if let Some(mut h) = host {
        h.shutdown().await;
    }
    tasks.shutdown().await;
    Ok(0)
}

pub fn run(
    image: &Image<'static>,
    cache: &Cache,
    exe: &Path,
    build: &str,
    args: &[String],
) -> Result<i32> {
    let mut instance = "";
    let mut takeover = false;
    let mut it = args.iter();
    while let Some(a) = it.next() {
        match a.as_str() {
            "--instance" => instance = it.next().ok_or("missing instance")?,
            "--takeover" => takeover = true,
            _ if a.starts_with("--instance=") => instance = &a[11..],
            _ => {
                eprintln!("unknown node option: {a}");
                return Ok(2);
            }
        }
    }
    if !paths::valid(instance) {
        return Err("invalid instance name".into());
    }
    for sig in [libc::SIGTERM, libc::SIGINT] {
        unsafe {
            libc::signal(sig, stop as *const () as libc::sighandler_t);
        }
    }
    unsafe {
        libc::signal(libc::SIGHUP, libc::SIG_IGN);
    }
    let run = paths::run(image.slug, instance)?;
    fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(&run)?;
    let m = run.symlink_metadata()?;
    if !m.is_dir() || m.uid() != unsafe { libc::geteuid() } || m.mode() & 0o077 != 0 {
        return Err("unsafe node directory".into());
    }
    // A retained transport may belong to a previous listener or to a
    // different machine behind the same SSH alias, even with a shared home.
    let mut generation = [0u8; 16];
    std::io::Read::read_exact(&mut File::open("/dev/urandom")?, &mut generation)?;
    let me = Node {
        generation: Some(hex::encode(generation)),
        build: build[..12].into(),
        version: image.version.into(),
        exe_time: cache
            .core
            .metadata()?
            .modified()?
            .duration_since(SystemTime::UNIX_EPOCH)?
            .as_nanos() as f64,
        pid: Some(process::id()),
    };
    let s = Service {
        image,
        cache,
        installation: exe,
        build,
        instance,
        run,
        me,
    };
    let runtime = crate::service_runtime()?;
    let result = runtime.block_on(service(s, takeover));
    runtime.shutdown_timeout(Duration::from_secs(1));
    result
}

pub fn restart_host(slug: &str, args: &[String]) -> Result<i32> {
    let instance = match args {
        [] => "",
        [flag, value] if flag == "--instance" => value,
        [flag] if flag.starts_with("--instance=") => &flag[11..],
        _ => return Ok(2),
    };
    let socket = paths::run(slug, instance)?.join("node.sock");
    dial::connect(
        &socket,
        b"{\"op\":\"restart-host\"}\n",
        Duration::from_secs(15),
    )?;
    Ok(0)
}
