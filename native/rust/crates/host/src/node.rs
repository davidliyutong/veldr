// One listener per namespace. The machine host may be replaced independently
// of the listener. Each admitted connection captures one host generation.
use crate::{
    cache::Cache,
    dial::{self, Node},
    paths, startup, Image, Result,
};
use host_rpc::{Inbox, Peer};
use machine_services::{activation::Activity, transport};
use machine_sys::service::{lock_file, PublishedSocket};
use serde::Deserialize;
use serde_json::json;
use std::{
    collections::VecDeque,
    fs::{self, File},
    os::{
        fd::AsRawFd,
        unix::fs::{DirBuilderExt, MetadataExt},
    },
    path::{Path, PathBuf},
    process::{self, Child},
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
    activity: Activity,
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
    fn namespace(&self) -> Result<machine_services::Namespace<'_>> {
        Ok(machine_services::Namespace {
            factory: self.factory()?,
            build: self.build,
            slug: self.image.slug,
            version: self.image.version,
            target: self.image.target,
            instance: self.instance,
            host_id: paths::host_id(),
            home: paths::home()?,
            base: paths::base(self.image.slug, self.instance)?,
            host: paths::host_dir(self.image.slug, self.instance)?,
            run: self.run.clone(),
            executable: self.cache.core.clone(),
            installation: self.installation.to_owned(),
            record: self.image.record,
            payload: self.image.bytes,
        })
    }
    // Re-open the immutable source handle, never the replaceable install
    // path. Disk I/O must not block the mux of a surviving connection.
    fn factory(&self) -> Result<machine_services::CommandFactory> {
        let source = self.cache.source.try_clone()?;
        let image = *self.image;
        let build = self.build.to_owned();
        Ok(std::sync::Arc::new(move || {
            let cache = crate::cache::open(&image, &mut source.try_clone()?, &build)?;
            crate::release_pages(image.bytes);
            Ok(startup::command(&cache))
        }))
    }
    async fn replace(&self, launcher: &machine_services::Launcher) -> Result<Host> {
        let (child, parent) = launcher.extension().await?;
        let path = self.run.join(format!("m{}", child.id()));
        let (control, events) = Peer::connect(parent);
        let mut host = Host {
            child,
            control,
            events,
            path,
            activity: Activity::default(),
        };
        let event = timeout(HANDSHAKE, host.events.recv())
            .await?
            .ok_or("machine host exited before handshake")?;
        if event.request.is_some() || event.value["ready"] != self.build {
            return Err("machine host identity mismatch".into());
        }
        Ok(host)
    }
}

impl Host {
    async fn idle(&self) -> bool {
        matches!(timeout(Duration::from_secs(2),self.control.call("idle",json!(null),&[])).await,Ok(Ok(reply)) if reply.value==true)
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
    let listener_lock = lock_file(&s.run.join("node.lock"))?;
    let occupied = match listener_lock.try_lock() {
        Ok(()) => false,
        Err(fs::TryLockError::WouldBlock) if takeover => true,
        Err(fs::TryLockError::WouldBlock) => return Ok(0),
        Err(e) => return Err(e.into()),
    };
    let lease = lock_file(&s.run.join("node.clients.lock"))?;
    lease.try_lock_shared()?;
    let (mut socket, listener) = PublishedSocket::stage(&s.run)?;
    let listener = UnixListener::from_std(listener)?;
    let services = machine_services::Services::open(s.namespace()?)?;
    let handover = occupied && services.preflight().await?;
    if occupied {
        let req = format!("{}\n", json!({"op":"takeover","node":s.me}));
        dial::connect(&s.run.join("node.sock"), req.as_bytes(), HANDSHAKE)?;
        let deadline = Instant::now() + Duration::from_secs(5);
        while let Err(e) = listener_lock.try_lock() {
            if Instant::now() >= deadline {
                return Err(e.into());
            }
            time::sleep(Duration::from_millis(20)).await;
        }
    }
    let mut host: Option<Host> = None;
    let endpoint = |h: &Host| machine_services::session::Endpoint {
        path: h.path.clone(),
        pid: h.child.id(),
        activity: h.activity.clone(),
    };
    let (publish, _) = tokio::sync::watch::channel(None);
    let (wake, mut demand) = mpsc::channel(1);
    let (retire, _) = tokio::sync::watch::channel(false);
    let supervisor = || machine_services::session::Supervisor {
        services: services.clone(),
        run: s.run.clone(),
        wake: wake.clone(),
        endpoints: publish.subscribe(),
        retiring: retire.subscribe(),
    };
    let running = services.activate(supervisor(), handover).await?;
    socket.publish("node.sock")?;
    let mut published = Some((listener, socket, running, listener_lock));
    let mut restarts = VecDeque::new();
    let mut paused = false;
    let mut tasks = JoinSet::new();
    let (offers, mut incoming) = transport::Offers::channel();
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
        Wake,
        Uninstalled,
        Accepted(UnixStream),
        Upgrade(Box<transport::Offer>),
        Host(Option<host_rpc::Incoming>),
        Command(Request),
    }

    loop {
        let event = tokio::select! {
            _ = tick.tick() => Event::Tick,
            Some(()) = demand.recv() => Event::Wake,
            _ = &mut uninstalled, if published.is_some() => Event::Uninstalled,
            accepted = async { published.as_ref().unwrap().0.accept().await }, if published.is_some() && tasks.len() < 256 => Event::Accepted(accepted?.0),
            Some(_) = tasks.join_next(), if !tasks.is_empty() => continue,
            message = async { host.as_mut().unwrap().events.recv().await }, if host.is_some() => Event::Host(message),
            Some(offer)=incoming.recv(), if published.is_some()&&tasks.len()<256 =>Event::Upgrade(Box::new(offer)),
            Some(request) = requests.recv() => Event::Command(request),
        };
        match event {
            Event::Uninstalled => {
                retire.send_replace(true);
                services.retire().await;
                published.take();
                incoming.close();
                drain = Some(Instant::now() + Duration::from_secs(600));
            }
            Event::Tick => {
                let now = Instant::now();
                if STOP.load(Ordering::Relaxed) || drain.is_some_and(|deadline| now >= deadline) {
                    break;
                }
                if let Some(active) = host
                    .as_ref()
                    .filter(|h| published.is_some() && h.activity.idle())
                {
                    if active.idle().await && active.activity.retire_if_idle() {
                        publish.send_replace(None);
                        if let Some(mut retiring) = host.take() {
                            retiring.shutdown().await;
                        }
                    } else {
                        active.activity.postpone();
                    }
                }
                if !tasks.is_empty()
                    || !requests.is_empty()
                    || host.as_ref().is_some_and(|h| h.activity.busy())
                {
                    idle = now + IDLE;
                } else if published.is_none() || now >= idle {
                    break;
                }
            }
            Event::Upgrade(offer) => {
                let endpoints = supervisor();
                let offers = offers.clone();
                tasks.spawn(async move {
                    if let Ok((mux, hello)) = offer.accept().await {
                        let _ =
                            machine_services::session::relay(&mux, offers, endpoints, hello).await;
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
                }
            }
            Event::Wake if paused || host.is_some() || published.is_none() => continue,
            Event::Wake | Event::Host(None) => {
                let mut automatic = host.is_some();
                publish.send_replace(None);
                drop(host.take());
                // A retired extension cannot take down native transfers
                // still draining on the old mux.
                if published.is_none() {
                    continue;
                }
                loop {
                    let now = Instant::now();
                    restarts.retain(|t| now.duration_since(*t) < Duration::from_secs(60));
                    if restarts.len() >= 3 {
                        paused = true;
                        eprintln!("machine host restart limit reached");
                        break;
                    }
                    if automatic {
                        restarts.push_back(now);
                    }
                    match s.replace(&services.launcher).await {
                        Ok(next) => {
                            publish.send_replace(Some(endpoint(&next)));
                            host = Some(next);
                            break;
                        }
                        Err(e) => {
                            automatic = true;
                            eprintln!("machine host restart failed: {e}");
                        }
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
                        paused = false;
                        restarts.clear();
                        publish.send_replace(None);
                        if let Some(mut old) = host.take() {
                            old.shutdown().await;
                        }
                        match s.replace(&services.launcher).await {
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
                        // Service ownership passes between native nodes only.
                        // A loaded extension can notify its plugins, but neither
                        // node waits for that process to acknowledge the switch.
                        retire.send_replace(true);
                        services.retire().await;
                        if let Some(active) = &host {
                            let _ = active.control.notify(json!({"retire":node}));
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
                        let endpoints = supervisor();
                        let hello = json!({"type":"session","client":client,"ssh_connection":ssh_connection,"node_generation":s.me.generation});
                        let reply = reply.clone();
                        let offers = offers.clone();
                        tasks.spawn(async move {
                            if let Err(e) = machine_services::session::serve(
                                conn, endpoints, hello, reply, offers,
                            )
                            .await
                            {
                                eprintln!("session: {e}");
                            }
                        });
                    }
                }
            }
        }
    }
    services.retire().await;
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
    options: machine_services::admin::Options<'_>,
) -> Result<Option<i32>> {
    let instance = options.instance;
    if !paths::valid(instance) {
        return Err("invalid instance name".into());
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
    let result = match options.mode {
        machine_services::admin::Mode::Serve { takeover } => {
            for sig in [libc::SIGTERM, libc::SIGINT] {
                unsafe {
                    libc::signal(sig, stop as *const () as libc::sighandler_t);
                }
            }
            unsafe {
                libc::signal(libc::SIGHUP, libc::SIG_IGN);
            }
            runtime.block_on(service(s, takeover)).map(Some)
        }
        machine_services::admin::Mode::Stop(command) => {
            runtime.block_on(command.run(s.namespace()?, |socket| {
                dial::connect(socket, b"{\"op\":\"stop\"}\n", HANDSHAKE)?;
                Ok(())
            }))
        }
    };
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
