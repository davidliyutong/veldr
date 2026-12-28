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
pub struct Supervisor {
    pub services: Arc<crate::Services>,
    pub run: PathBuf,
    pub wake: mpsc::Sender<()>,
    pub retiring: watch::Receiver<bool>,
    pub endpoints: watch::Receiver<Option<Endpoint>>,
}

struct Session {
    services: Arc<crate::Services>,
    run: PathBuf,
    wake: mpsc::Sender<()>,
    binding: watch::Receiver<Option<Arc<Binding>>>,
    retiring: watch::Receiver<bool>,
    packages: package_store::Session,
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

impl Session {
    async fn extension(&self) -> Result<(Arc<Binding>, crate::activation::Lease)> {
        let mut current = self.binding.clone();
        let mut retiring = self.retiring.clone();
        timeout(Duration::from_secs(15), async {
            loop {
                let binding = current.borrow_and_update().clone();
                if let Some(binding) = binding {
                    if let Some(lease) = binding.endpoint.activity.acquire() {
                        return Ok((binding, lease));
                    }
                }
                let _ = self.wake.try_send(());
                tokio::select! {
                    _=retiring.wait_for(|state|*state)=>return Err("node retired".into()),
                    result=current.changed()=>result?,
                }
            }
        })
        .await?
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
                let Some(binding) = self.binding.borrow().clone() else {
                    return Ok(());
                };
                let Some(_lease) = binding.endpoint.activity.acquire() else {
                    return Ok(());
                };
                let mut socket = binding
                    .endpoint
                    .attach(json!({"type":"withdraw","session":binding.session,"ids":ids}))
                    .await
                    .map_err(|_| std::io::Error::from(std::io::ErrorKind::ConnectionReset))?;
                if socket.read_u8().await? != 1 {
                    return Err(std::io::ErrorKind::InvalidData.into());
                }
                Ok(())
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
                    json!({"ok":false,"code":code,"error":"inventory rejected"}),
                )
                .await;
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
            let (binding, _lease) = self.extension().await?;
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
                    return service.serve(&self.services, id, &raw, stream).await;
                }
            }
        }
        let (binding, _lease) = self.extension().await?;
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
    let (publish, binding) = watch::channel(None);
    let session = Arc::new(Session {
        packages: supervisor.services.packages.session(),
        services: supervisor.services,
        run: supervisor.run,
        wake: supervisor.wake,
        binding,
        retiring: supervisor.retiring.clone(),
        traffic: Default::default(),
    });
    let mut jobs = JoinSet::new();
    let reverse = bind_extensions(mux, supervisor.endpoints, hello.clone(), publish);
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

async fn bind_extensions(
    mux: &Mux,
    mut endpoints: watch::Receiver<Option<Endpoint>>,
    mut hello: Value,
    publish: watch::Sender<Option<Arc<Binding>>>,
) -> Result<()> {
    loop {
        publish.send_replace(None);
        let current = endpoints.borrow_and_update().clone();
        let Some(endpoint) = current else {
            endpoints.changed().await?;
            continue;
        };
        // Losing an extension while it is binding is a control-plane
        // failure. Do not close independent streams on the same transport.
        let Ok(Ok((binding, mut control))) =
            timeout(Duration::from_secs(10), bind(endpoint, &mut hello)).await
        else {
            tokio::select! {
                result=endpoints.changed()=>result?,
                _=tokio::time::sleep(Duration::from_secs(1))=>{}
            }
            continue;
        };
        let mut jobs = JoinSet::new();
        publish.send_replace(Some(binding.clone()));
        loop {
            tokio::select! {
                changed = endpoints.changed() => { changed?; break; },
                Some(_) = jobs.join_next(), if !jobs.is_empty() => {},
                result = control.next_line(), if jobs.len() < MAX_JOBS => {
                    let Ok(Some(request)) = result else {
                        publish.send_replace(None);
                        endpoints.changed().await?;
                        break;
                    };
                    let Ok(request) = request.parse::<u64>()else{break;};
                    let source = mux.clone();
                    let host = binding.clone();
                    let Some(lease)=host.endpoint.activity.acquire() else {continue;};
                    jobs.spawn(async move {
                        let _lease=lease;
                        let Ok(mut stream) = source.open_stream().await else {return};
                        match host.stream(Some(request)).await {
                            Ok(mut socket) => { let _ = copy_bidirectional(&mut stream,&mut socket).await; }
                            Err(_) => stream.abort()
                        }
                    });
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
