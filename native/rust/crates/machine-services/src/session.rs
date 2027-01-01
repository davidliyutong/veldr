// A host can only attach to streams of its own process generation.
// Keep the mux and already admitted native streams alive across replacement.
use crate::transport::{line, Mux, Offers, Stream};
use crate::Result;
use net_yamux::{Config, YamuxSession};
use serde_json::{json, Value};
use std::{
    os::fd::AsRawFd,
    path::PathBuf,
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc,
    },
    time::Duration,
};
use tokio::{
    io::{copy_bidirectional, AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    net::UnixStream,
    sync::{mpsc, watch},
    task::JoinSet,
    time::timeout,
};

#[derive(Clone)]
pub struct Endpoint {
    pub path: PathBuf,
    pub pid: u32,
    pub activity: crate::activation::Activity,
}

#[derive(Clone)]
pub enum EndpointState {
    Absent,
    Ready(Endpoint),
    Paused,
}

impl Endpoint {
    pub(super) async fn attach(&self, metadata: Value) -> Result<UnixStream> {
        let mut socket = UnixStream::connect(&self.path).await?;
        let cred = machine_sys::peer_cred(socket.as_raw_fd())?;
        if cred.pid != self.pid as i32 || cred.uid != unsafe { libc::geteuid() } {
            return Err("machine host changed".into());
        }
        socket.write_all(format!("{metadata}\n").as_bytes()).await?;
        Ok(socket)
    }
}

// Only the routing envelope is decoded. Serde skips inline plugin params.
// Forward the original bytes so no JSON values are normalized on the way.
#[derive(serde::Deserialize)]
struct Route {
    op: String,
    action: Option<String>,
    #[serde(default)]
    traffic: bool,
    #[serde(default)]
    transport_upgrade: Value,
    transfer: Option<String>,
    plugin: Option<String>,
    digest: Option<String>,
    params_length: Option<u64>,
}

struct Binding {
    endpoint: Endpoint,
    session: u64,
}

#[derive(Clone)]
enum BindingState {
    Absent,
    Ready(Arc<Binding>),
    Paused,
}

#[derive(Clone)]
pub struct Supervisor {
    pub services: Arc<crate::Services>,
    pub run: PathBuf,
    pub wake: mpsc::Sender<()>,
    pub retiring: watch::Receiver<bool>,
    pub endpoints: watch::Receiver<EndpointState>,
}

struct Session {
    services: Arc<crate::Services>,
    run: PathBuf,
    wake: mpsc::Sender<()>,
    binding: watch::Receiver<BindingState>,
    retiring: watch::Receiver<bool>,
    packages: package_store::Session,
    installed: tokio::sync::Mutex<Option<(u64, Vec<Value>)>>,
    traffic: crate::transfer::Traffic,
}

impl Binding {
    async fn stream(&self, request: Option<u64>) -> Result<UnixStream> {
        let mut meta = json!({"type":"stream","session":self.session});
        if let Some(id) = request {
            meta["request"] = id.into()
        }
        self.endpoint.attach(meta).await
    }
}

async fn acquire_binding(
    binding: &watch::Receiver<BindingState>,
    wake: &mpsc::Sender<()>,
    retiring: &watch::Receiver<bool>,
) -> Result<(Arc<Binding>, crate::activation::Lease)> {
    let mut current = binding.clone();
    let mut retiring = retiring.clone();
    timeout(Duration::from_secs(15), async {
        loop {
            if *retiring.borrow() {
                return Err("node retired".into());
            }
            match current.borrow_and_update().clone() {
                BindingState::Ready(binding) => {
                    if let Some(lease) = binding.endpoint.activity.acquire() {
                        return Ok((binding, lease));
                    }
                }
                BindingState::Paused => return Err("extension_paused".into()),
                BindingState::Absent => (),
            }
            let _ = wake.try_send(());
            tokio::select! {
                _ = retiring.wait_for(|state| *state) => return Err("node retired".into()),
                result = current.changed() => result?,
            }
        }
    })
    .await?
}

fn is_disconnected_io(err: &std::io::Error) -> bool {
    matches!(
        err.kind(),
        std::io::ErrorKind::NotFound
            | std::io::ErrorKind::ConnectionRefused
            | std::io::ErrorKind::ConnectionReset
            | std::io::ErrorKind::ConnectionAborted
            | std::io::ErrorKind::BrokenPipe
            | std::io::ErrorKind::UnexpectedEof
            | std::io::ErrorKind::NotConnected
    )
}

fn is_host_disconnected(err: &(dyn std::error::Error + Send + Sync + 'static)) -> bool {
    err.downcast_ref::<std::io::Error>()
        .is_some_and(is_disconnected_io)
        || err.to_string() == "machine host changed"
}

async fn withdraw_plugins(binding: &Binding, ids: Vec<String>) -> std::io::Result<()> {
    let Some(_lease) = binding.endpoint.activity.acquire() else {
        return Ok(());
    };
    let mut socket = match binding
        .endpoint
        .attach(json!({"type":"withdraw","session":binding.session,"ids":ids}))
        .await
    {
        Ok(socket) => socket,
        Err(err) if is_host_disconnected(err.as_ref()) => return Ok(()),
        Err(_) => return Err(std::io::ErrorKind::ConnectionReset.into()),
    };
    match socket.read_u8().await {
        Ok(1) => Ok(()),
        Ok(_) => Err(std::io::ErrorKind::InvalidData.into()),
        Err(err) => Err(err),
    }
}

impl Session {
    async fn select_services(&self, binding: &Binding) -> Result<()> {
        let selection = self.packages.services().await;
        let mut programs = selection.programs;
        let mut last = self.installed.lock().await;
        programs.retain(|p| {
            !self
                .services
                .endpoints
                .contains_key(p["module"]["id"].as_str().unwrap_or_default())
        });
        if last
            .as_ref()
            .is_some_and(|(id, previous)| *id == binding.session && previous == &programs)
        {
            return Ok(());
        }
        if !programs.is_empty() {
            let mut socket = binding
                .endpoint
                .attach(json!({"type":"services","session":binding.session,"programs":programs}))
                .await?;
            match timeout(Duration::from_secs(15), socket.read_u8()).await?? {
                1 => {}
                // Leave successful bindings usable. The next request can
                // retry after another session releases a conflicting socket.
                2 => return Ok(()),
                _ => return Err("machine services rejected".into()),
            }
        }
        *last = Some((binding.session, programs));
        Ok(())
    }

    async fn extension(&self) -> Result<(Arc<Binding>, crate::activation::Lease)> {
        acquire_binding(&self.binding, &self.wake, &self.retiring).await
    }
    async fn acquire_extension(
        &self,
        stream: &mut Stream,
    ) -> Result<Option<(Arc<Binding>, crate::activation::Lease)>> {
        match self.extension().await {
            Ok(bound) => Ok(Some(bound)),
            Err(err) if err.to_string() == "extension_paused" => {
                respond(
                    stream,
                    json!({"ok":false,"code":"extension_paused","error":"extension_paused"}),
                )
                .await?;
                Ok(None)
            }
            Err(err) => Err(err),
        }
    }
    async fn dispatch(
        &self,
        stream: &mut Stream,
        source: &Mux,
        hello: &Value,
        offers: &Offers,
    ) -> Result<()> {
        let raw = zeroize::Zeroizing::new(timeout(Duration::from_secs(30), line(stream)).await??);
        let header: Route = serde_json::from_slice(&raw)?;
        if *self.retiring.borrow() && header.op != "node.probe" {
            return respond(
                stream,
                json!({"ok":false,"code":"unavailable","error":"node retired"}),
            )
            .await;
        }
        match header.op.as_str() {
            "fs.read" | "fs.write" | "fs.stat" | "fs.list" => {
                if matches!(header.op.as_str(), "fs.read" | "fs.write") {
                    self.traffic.admit(0);
                }
                if header.op == "fs.write" {
                    stream.get_ref().bulk_window();
                }
                self.services
                    .files
                    .serve(&raw, stream, &self.traffic.uploads, &self.traffic.downloads)
                    .await?;
                return Ok(());
            }
            "hello" => {
                let mut reply = json!({"ok":true,"info":self.services.info});
                if let Some(ssh) = hello["ssh_connection"].as_str().filter(|s| !s.is_empty()) {
                    reply["ssh"] = ssh.into();
                }
                return respond(stream, reply).await;
            }
            "hc" => {
                let request = serde_json::from_slice(&raw)?;
                if let Some(reply) = self.services.terminal.handle(request).await? {
                    return respond(stream, reply).await;
                }
            }
            "term.env" => {
                let mut body = zeroize::Zeroizing::new(Vec::new());
                if let Some(size) = header.params_length.filter(|&size| size > 0) {
                    if size > terminal_service::environment::MAX as u64 {
                        return Err("oversized environment".into());
                    }
                    body.resize(size as usize, 0);
                    timeout(Duration::from_secs(10), stream.read_exact(&mut body)).await??;
                }
                let reply = self.services.env.handle(
                    &self.services.executable,
                    header.action.as_deref().unwrap_or(""),
                    &raw,
                    (!body.is_empty()).then_some(&body[..]),
                );
                return respond(stream, reply).await;
            }
            "node.probe" => {
                let mut reply = json!({"ok":true,"node_generation":hello["node_generation"]});
                if header.traffic {
                    reply["traffic"] = json!(&self.traffic);
                }
                stream.write_all(format!("{reply}\n").as_bytes()).await?;
                stream.shutdown().await?;
                return Ok(());
            }
            "transport.upgrade" => {
                return offers
                    .propose(&header.transport_upgrade, source, hello, stream)
                    .await
            }
            "hc-api" => {
                let mut socket = match terminal_service::connect(&self.run).await {
                    Ok(socket) => socket,
                    Err(e) => {
                        let reply = json!({"ok":false,"error":format!("socket {}: {e}",self.run.join("hc.sock").display())});
                        stream.write_all(format!("{reply}\n").as_bytes()).await?;
                        stream.shutdown().await?;
                        return Ok(());
                    }
                };
                stream.write_all(b"{\"ok\":true}\n").await?;
                return self.traffic.terminal(stream, &mut socket).await;
            }
            _ => (),
        }
        if header.op == "plugin.sync" {
            let retire = |ids: Vec<String>| async move {
                let BindingState::Ready(binding) = self.binding.borrow().clone() else {
                    return Ok(());
                };
                *self.installed.lock().await = None;
                withdraw_plugins(&binding, ids).await
            };
            if let Err(e) = timeout(
                Duration::from_secs(90),
                self.packages
                    .sync(stream, header.params_length.unwrap_or_default(), retire),
            )
            .await?
            {
                let code = if e.kind() == std::io::ErrorKind::WouldBlock {
                    "busy"
                } else {
                    "bad_params"
                };
                return respond(
                    stream,
                    json!({"ok":false,"code":code,"error":format!("plugin_sync_{:?}", e.kind())}),
                )
                .await;
            }
            let binding = self.binding.borrow().clone();
            if let BindingState::Ready(binding) = binding {
                self.select_services(&binding).await?;
            }
            return Ok(());
        }
        if let ("plugin", Some(digest)) = (header.op.as_str(), header.digest.as_deref()) {
            if header.transfer.is_some() {
                return Err("invalid transfer request".into());
            }
            let grant = match self
                .packages
                .grant(
                    header.plugin.as_deref().unwrap_or(""),
                    digest,
                    header.action.as_deref().unwrap_or(""),
                )
                .await
            {
                Ok(grant) => grant,
                Err(e) => {
                    let code = if e.kind() == std::io::ErrorKind::NotFound {
                        "plugin_not_installed"
                    } else {
                        "bad_params"
                    };
                    return respond(stream, json!({"ok":false,"code":code,"error":code})).await;
                }
            };
            let Some((binding, _lease)) = self.acquire_extension(stream).await? else {
                return Ok(());
            };
            let mut socket = binding
                .endpoint
                .attach(json!({"type":"stream","session":binding.session,"program":grant.program}))
                .await?;
            socket.write_all(&raw).await?;
            timeout(
                Duration::from_secs(75),
                copy_bidirectional(stream, &mut socket),
            )
            .await??;
            return Ok(());
        }
        if header.op == "plugin" {
            if let Some(id) = header.plugin.as_deref() {
                if let Some(service) = self.services.endpoints.get(id) {
                    let Some(program) = self
                        .packages
                        .services()
                        .await
                        .programs
                        .into_iter()
                        .find(|p| p["module"]["id"] == id)
                    else {
                        return respond(stream,json!({"ok":false,"code":"plugin_not_installed","error":"plugin_not_installed"})).await;
                    };
                    let digest = program["module"]["digest"]
                        .as_str()
                        .ok_or("missing service digest")?;
                    let mut private = serde_json::to_vec(&program)?;
                    private.push(b'\n');
                    private.extend_from_slice(&raw);
                    return service
                        .serve(&self.services, id, digest, &private, &raw, stream)
                        .await;
                }
            }
        }
        let Some((binding, _lease)) = self.acquire_extension(stream).await? else {
            return Ok(());
        };
        self.select_services(&binding).await?;
        let transfer = match header.op.as_str() {
            "plugin" if header.transfer.is_some() => match header.transfer.as_deref() {
                Some(kind @ ("file" | "loopback")) => Some(kind),
                _ => return Err("unknown transfer".into()),
            },
            _ => None,
        };
        if let Some(kind) = transfer {
            let mut host = binding
                .endpoint
                .attach(json!({
                    "type":"stream","session":binding.session,"transfer":kind
                }))
                .await?;
            host.write_all(&raw).await?;
            if let Some(len) = header.params_length {
                if header.op != "plugin" || len > 64 << 20 {
                    return Err("invalid transfer params".into());
                }
                // Forward only the declared control body. Never consume a
                // pipelined data frame from the mux's buffered reader.
                let mut params = (&mut *stream).take(len);
                if timeout(
                    Duration::from_secs(30),
                    tokio::io::copy(&mut params, &mut host),
                )
                .await??
                    != len
                {
                    return Err("incomplete transfer params".into());
                }
            }
            self.traffic.admit(header.params_length.unwrap_or(0));
            return match kind {
                "file" => crate::transfer::file(host, stream, &self.traffic).await,
                _ => crate::transfer::forward(host, stream, &self.traffic).await,
            };
        }
        let mut socket = binding.stream(None).await?;
        socket.write_all(&raw).await?;
        copy_bidirectional(stream, &mut socket).await?;
        Ok(())
    }
}

async fn respond(stream: &mut Stream, reply: Value) -> Result<()> {
    stream.write_all(format!("{reply}\n").as_bytes()).await?;
    stream.shutdown().await?;
    Ok(())
}

static SEQ: AtomicU64 = AtomicU64::new(1);

async fn bind(
    endpoint: Endpoint,
    hello: &mut Value,
) -> Result<(Arc<Binding>, tokio::io::Lines<BufReader<UnixStream>>)> {
    let session = SEQ.fetch_add(1, Ordering::Relaxed);
    hello["session"] = session.into();
    let mut control = BufReader::new(endpoint.attach(hello.clone()).await?).lines();
    if control.next_line().await?.as_deref() != Some("ready") {
        return Err("machine binding failed".into());
    }
    Ok((Arc::new(Binding { endpoint, session }), control))
}

const MAX_JOBS: usize = 512;

async fn notify(mux: &Mux, op: &str) -> Result<()> {
    let mut stream = BufReader::new(mux.open_stream().await?);
    stream
        .write_all(format!("{}\n", json!({"op": op})).as_bytes())
        .await?;
    let reply: Value = serde_json::from_slice(&line(&mut stream).await?)?;
    stream.shutdown().await?;
    if reply["ok"] != true {
        return Err("notification refused".into());
    }
    Ok(())
}

pub async fn relay(
    mux: &Mux,
    offers: Offers,
    supervisor: Supervisor,
    mut hello: Value,
) -> Result<()> {
    hello["transport"] = if matches!(mux, Mux::Quic(_)) {
        "quic"
    } else {
        "yamux"
    }
    .into();
    let initial = match *supervisor.endpoints.borrow() {
        EndpointState::Paused => BindingState::Paused,
        _ => BindingState::Absent,
    };
    let (publish, binding) = watch::channel(initial);
    let session = Arc::new(Session {
        packages: supervisor.services.packages.session(),
        installed: tokio::sync::Mutex::new(None),
        services: supervisor.services,
        run: supervisor.run,
        wake: supervisor.wake,
        binding,
        retiring: supervisor.retiring.clone(),
        traffic: Default::default(),
    });
    let mut jobs = JoinSet::new();
    let reverse = bind_extensions(
        mux,
        supervisor.endpoints,
        hello.clone(),
        publish,
        Some(&session),
    );
    tokio::pin!(reverse);
    let mut retiring = supervisor.retiring;
    let mut notified = false;
    loop {
        tokio::select! {
            _=mux.closed()=>return Ok(()),
            result=&mut reverse=>return result,
            _=retiring.wait_for(|retired| *retired), if !notified=>{
                notified=true;
                let source=mux.clone();
                jobs.spawn(async move {
                    let _=timeout(Duration::from_secs(15),notify(&source, "node.drain")).await;
                });
            }
            Some(_)=jobs.join_next(),if !jobs.is_empty()=>{},
            result=mux.accept_stream(),if jobs.len()<MAX_JOBS=>{
                let stream=result?;
                let host=session.clone();
                let offers=offers.clone();
                let initial=hello.clone();
                let source=mux.clone();
                jobs.spawn(async move {
                    let mut stream=BufReader::new(stream);
                    if host.dispatch(&mut stream,&source,&initial,&offers).await.is_err() {stream.get_mut().abort();}
                });
            }
        }
    }
}

const REBIND_BACKOFF_MIN: Duration = Duration::from_millis(100);
const REBIND_BACKOFF_MAX: Duration = Duration::from_secs(1);

fn set_binding(publish: &watch::Sender<BindingState>, next: BindingState) {
    publish.send_if_modified(|current| match (&*current, &next) {
        (BindingState::Absent, BindingState::Absent)
        | (BindingState::Paused, BindingState::Paused) => false,
        _ => {
            *current = next;
            true
        }
    });
}

async fn bind_extensions(
    mux: &Mux,
    mut endpoints: watch::Receiver<EndpointState>,
    mut hello: Value,
    publish: watch::Sender<BindingState>,
    owner: Option<&Session>,
) -> Result<()> {
    let mut backoff = REBIND_BACKOFF_MIN;
    loop {
        let current = endpoints.borrow_and_update().clone();
        let endpoint = match current {
            EndpointState::Ready(endpoint) => {
                set_binding(&publish, BindingState::Absent);
                endpoint
            }
            EndpointState::Paused => {
                backoff = REBIND_BACKOFF_MIN;
                set_binding(&publish, BindingState::Paused);
                endpoints.changed().await?;
                continue;
            }
            EndpointState::Absent => {
                backoff = REBIND_BACKOFF_MIN;
                set_binding(&publish, BindingState::Absent);
                endpoints.changed().await?;
                continue;
            }
        };
        // Losing an extension while it is binding is a control-plane
        // failure. Do not close independent streams on the same transport.
        let bound = tokio::select! {
            changed = endpoints.changed() => {
                changed?;
                backoff = REBIND_BACKOFF_MIN;
                continue;
            }
            result = timeout(Duration::from_secs(10), bind(endpoint, &mut hello)) => result,
        };
        let Ok(Ok((binding, mut control))) = bound else {
            tokio::select! {
                result = endpoints.changed() => {
                    result?;
                    backoff = REBIND_BACKOFF_MIN;
                }
                _ = tokio::time::sleep(backoff) => {
                    backoff = backoff.saturating_mul(2).min(REBIND_BACKOFF_MAX);
                }
            }
            continue;
        };
        let bound_at = tokio::time::Instant::now();
        let mut jobs = JoinSet::new();
        set_binding(&publish, BindingState::Ready(binding.clone()));
        if let Some(s) = owner {
            let _ = s.select_services(&binding).await;
        }
        let mut rebind = false;
        loop {
            tokio::select! {
                changed = endpoints.changed() => {
                    changed?;
                    backoff = REBIND_BACKOFF_MIN;
                    break;
                }
                Some(_) = jobs.join_next(), if !jobs.is_empty() => {}
                result = control.next_line(), if jobs.len() < MAX_JOBS => {
                    let Ok(Some(request)) = result else {
                        set_binding(&publish, BindingState::Absent);
                        rebind = true;
                        break;
                    };
                    let Ok(request) = request.parse::<u64>() else {
                        set_binding(&publish, BindingState::Absent);
                        rebind = true;
                        break;
                    };
                    let source = mux.clone();
                    let host = binding.clone();
                    let Some(lease) = host.endpoint.activity.acquire() else { continue; };
                    jobs.spawn(async move {
                        let _lease = lease;
                        let Ok(mut stream) = source.open_stream().await else { return };
                        match host.stream(Some(request)).await {
                            Ok(mut socket) => { let _ = copy_bidirectional(&mut stream, &mut socket).await; }
                            Err(_) => stream.abort(),
                        }
                    });
                }
            }
        }
        drop(control);
        drop(jobs);
        if rebind {
            if bound_at.elapsed() >= Duration::from_secs(1) {
                backoff = REBIND_BACKOFF_MIN;
            }
            tokio::select! {
                result = endpoints.changed() => {
                    result?;
                    backoff = REBIND_BACKOFF_MIN;
                }
                _ = tokio::time::sleep(backoff) => {
                    backoff = backoff.saturating_mul(2).min(REBIND_BACKOFF_MAX);
                }
            }
        }
    }
}

pub async fn serve(
    mut conn: BufReader<UnixStream>,
    supervisor: Supervisor,
    hello: Value,
    reply: String,
    offers: Offers,
) -> Result<()> {
    conn.write_all(reply.as_bytes()).await?;
    let mux = Mux::Ssh(YamuxSession::server(conn, Config::default())?);
    let result = relay(&mux, offers, supervisor, hello).await;
    mux.close();
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicUsize;
    use tokio::{net::UnixListener, sync::Notify, time::Instant};

    struct TempDir(PathBuf);
    impl TempDir {
        fn new(prefix: &str) -> Self {
            static COUNTER: AtomicUsize = AtomicUsize::new(0);
            let dir = std::env::temp_dir().join(format!(
                "{prefix}-{}-{}",
                std::process::id(),
                COUNTER.fetch_add(1, Ordering::Relaxed)
            ));
            std::fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }
    }
    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[tokio::test]
    async fn extension_fails_fast_when_paused() {
        let (_a, b) = tokio::io::duplex(1024);
        let mux = Mux::Ssh(YamuxSession::server(b, Config::default()).unwrap());
        let (ep_tx, ep_rx) = watch::channel(EndpointState::Absent);
        let (pub_tx, pub_rx) = watch::channel(BindingState::Absent);
        let (wake, mut demand) = mpsc::channel(1);
        let (_retire_tx, retire_rx) = watch::channel(false);

        let mux_clone = mux.clone();
        let binder = tokio::spawn(async move {
            let _ =
                bind_extensions(&mux_clone, ep_rx, json!({"type":"session"}), pub_tx, None).await;
        });

        let pause_task = tokio::spawn(async move {
            demand.recv().await.unwrap();
            ep_tx.send_replace(EndpointState::Paused);
        });

        let start = Instant::now();
        let err = acquire_binding(&pub_rx, &wake, &retire_rx)
            .await
            .err()
            .expect("must fail when paused");
        pause_task.await.unwrap();
        assert_eq!(err.to_string(), "extension_paused");
        assert!(start.elapsed() < Duration::from_secs(1));

        // Subsequent calls fail immediately without waiting or waking.
        let start = Instant::now();
        let err = acquire_binding(&pub_rx, &wake, &retire_rx)
            .await
            .err()
            .expect("must fail immediately when already paused");
        assert_eq!(err.to_string(), "extension_paused");
        assert!(start.elapsed() < Duration::from_millis(100));

        binder.abort();
        mux.close();
    }

    #[tokio::test]
    async fn bind_extensions_recovers_after_control_eof_while_host_stays_live() {
        let dir = TempDir::new("ms-rebind");
        let sock_path = dir.0.join("m.sock");
        let listener = UnixListener::bind(&sock_path).unwrap();
        let close_first = Arc::new(Notify::new());
        let close_first_server = close_first.clone();
        let second_bound = Arc::new(Notify::new());
        let second_bound_server = second_bound.clone();

        let host_task = tokio::spawn(async move {
            // Connection 1: complete handshake, then drop control socket when signaled.
            let (mut s1, _) = listener.accept().await.unwrap();
            let mut r1 = BufReader::new(&mut s1);
            let mut line = String::new();
            r1.read_line(&mut line).await.unwrap();
            s1.write_all(b"ready\n").await.unwrap();
            close_first_server.notified().await;
            drop(s1);

            // Connection 2: host is still live on the same socket and accepts rebind.
            let (mut s2, _) = listener.accept().await.unwrap();
            let mut r2 = BufReader::new(&mut s2);
            line.clear();
            r2.read_line(&mut line).await.unwrap();
            s2.write_all(b"ready\n").await.unwrap();
            second_bound_server.notify_one();
            // Keep connection 2 open until test aborts host_task.
            let mut buf = [0u8; 16];
            let _ = s2.read(&mut buf).await;
        });

        let (_a, b) = tokio::io::duplex(1024);
        let mux = Mux::Ssh(YamuxSession::server(b, Config::default()).unwrap());
        let endpoint = Endpoint {
            path: sock_path,
            pid: std::process::id(),
            activity: crate::activation::Activity::default(),
        };
        let (_ep_tx, ep_rx) = watch::channel(EndpointState::Ready(endpoint));
        let (pub_tx, mut pub_rx) = watch::channel(BindingState::Absent);

        let mux_clone = mux.clone();
        let binder = tokio::spawn(async move {
            let _ =
                bind_extensions(&mux_clone, ep_rx, json!({"type":"session"}), pub_tx, None).await;
        });

        // Wait for first binding.
        let first_session = timeout(Duration::from_secs(2), async {
            loop {
                if let BindingState::Ready(b) = pub_rx.borrow_and_update().clone() {
                    return b.session;
                }
                pub_rx.changed().await.unwrap();
            }
        })
        .await
        .unwrap();

        // Trigger control EOF without changing `_ep_tx` (host stays live!).
        close_first.notify_one();

        // Must automatically rebind with a new session id.
        let second_session = timeout(Duration::from_secs(2), async {
            loop {
                pub_rx.changed().await.unwrap();
                if let BindingState::Ready(b) = pub_rx.borrow_and_update().clone() {
                    if b.session != first_session {
                        return b.session;
                    }
                }
            }
        })
        .await
        .unwrap();
        assert_ne!(first_session, second_session);
        timeout(Duration::from_secs(1), second_bound.notified())
            .await
            .unwrap();

        binder.abort();
        host_task.abort();
        mux.close();
    }

    #[tokio::test]
    async fn withdraw_plugins_requires_ack_from_an_attached_host() {
        let dir = TempDir::new("ms-withdraw");

        // 1. Missing socket (crashed/exited host) -> Ok(())
        let missing = Binding {
            endpoint: Endpoint {
                path: dir.0.join("gone.sock"),
                pid: std::process::id(),
                activity: crate::activation::Activity::default(),
            },
            session: 1,
        };
        withdraw_plugins(&missing, vec!["p1".into()]).await.unwrap();

        // 2. An attached host closing without an acknowledgement cannot authorize a new selection.
        let eof_path = dir.0.join("eof.sock");
        let eof_listener = UnixListener::bind(&eof_path).unwrap();
        let eof_server = tokio::spawn(async move {
            let (s, _) = eof_listener.accept().await.unwrap();
            BufReader::new(s)
                .read_line(&mut String::new())
                .await
                .unwrap();
        });
        let eof_binding = Binding {
            endpoint: Endpoint {
                path: eof_path,
                pid: std::process::id(),
                activity: crate::activation::Activity::default(),
            },
            session: 2,
        };
        withdraw_plugins(&eof_binding, vec!["p1".into()])
            .await
            .unwrap_err();
        eof_server.await.unwrap();

        // 3. Live host replies [1] -> Ok(()), live host replies [0] -> InvalidData
        let live_path = dir.0.join("live.sock");
        let live_listener = UnixListener::bind(&live_path).unwrap();
        let live_server = tokio::spawn(async move {
            let (mut s1, _) = live_listener.accept().await.unwrap();
            let mut line = String::new();
            BufReader::new(&mut s1).read_line(&mut line).await.unwrap();
            s1.write_all(&[1]).await.unwrap();

            let (mut s2, _) = live_listener.accept().await.unwrap();
            line.clear();
            BufReader::new(&mut s2).read_line(&mut line).await.unwrap();
            s2.write_all(&[0]).await.unwrap();
        });
        let live_binding = Binding {
            endpoint: Endpoint {
                path: live_path,
                pid: std::process::id(),
                activity: crate::activation::Activity::default(),
            },
            session: 3,
        };
        withdraw_plugins(&live_binding, vec!["p1".into()])
            .await
            .unwrap();
        let err = withdraw_plugins(&live_binding, vec!["p2".into()])
            .await
            .unwrap_err();
        assert_eq!(err.kind(), std::io::ErrorKind::InvalidData);
        live_server.await.unwrap();
    }
}
