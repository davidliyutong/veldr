// A host can only attach to streams of its own process generation.
// Keep the mux and already admitted native streams alive across replacement.
use crate::transport::{line, Mux, Offers, Stream};
use crate::Result;
use net_yamux::{Config, YamuxSession};
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet},
    os::fd::AsRawFd,
    path::PathBuf,
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Mutex,
    },
    time::Duration,
};
use tokio::{
    io::{copy_bidirectional, AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    net::UnixStream,
    sync::watch,
    task::JoinSet,
    time::timeout,
};

#[derive(Clone)]
pub struct Endpoint {
    pub path: PathBuf,
    pub pid: u32,
}

impl Endpoint {
    async fn attach(&self, metadata: Value) -> Result<UnixStream> {
        let mut socket = UnixStream::connect(&self.path).await?;
        let cred = machine_sys::peer_cred(socket.as_raw_fd())?;
        if cred.pid != self.pid as i32 || cred.uid != unsafe { libc::geteuid() } {
            return Err("machine host changed".into());
        }
        socket.write_all(format!("{metadata}\n").as_bytes()).await?;
        Ok(socket)
    }
}

struct Confirmed {
    owner: String,
    modules: HashMap<String, String>,
    body: Vec<u8>,
}

#[derive(Default)]
struct Catalog {
    confirmed: Option<Arc<Confirmed>>,
    staging: Option<HashSet<String>>,
}

fn final_receipt(ack: &Value) -> bool {
    ack["ok"] == true
        && ack["plugin"].as_array().is_some_and(Vec::is_empty)
        && ack.get("plugin_native").is_none()
}

struct Binding {
    endpoint: Endpoint,
    session: u64,
    catalog: Mutex<Catalog>,
    traffic: Arc<crate::transfer::Traffic>,
}

impl Binding {
    async fn stream(&self, request: Option<u64>) -> Result<UnixStream> {
        let mut meta = json!({"type":"stream","session":self.session});
        if let Some(id) = request {
            meta["request"] = id.into()
        }
        self.endpoint.attach(meta).await
    }

    async fn sync(&self, header: &Value, head: &[u8], stream: &mut Stream) -> Result<()> {
        let size = header["params_length"]
            .as_u64()
            .filter(|n| (1..=2 << 20).contains(n))
            .ok_or("invalid inventory length")?;
        let mut body = vec![0; size as usize];
        stream.read_exact(&mut body).await?;
        let catalog: Value = serde_json::from_slice(&body)?;
        let owner = catalog["owner"].as_str().ok_or("missing owner")?.to_owned();
        let entries = catalog["entries"]
            .as_array()
            .filter(|v| v.len() <= 512)
            .ok_or("invalid inventory")?;
        let mut next = HashMap::new();
        for entry in entries {
            let id = entry["id"].as_str().ok_or("missing module id")?;
            let digest = entry["digest"]
                .as_str()
                .filter(|d| d.len() == 64 && d.bytes().all(|b| b.is_ascii_hexdigit()))
                .ok_or("invalid release digest")?;
            if next.insert(id.to_owned(), digest.to_owned()).is_some() {
                return Err("duplicate module".into());
            }
        }
        {
            let mut catalog = self.catalog.lock().unwrap();
            if let Some(old) = &catalog.confirmed {
                if old.owner != owner {
                    return Err("inventory owner changed".into());
                }
                // Updating an unrelated module cannot suspend live calls.
                let retiring = old
                    .modules
                    .iter()
                    .filter(|(id, d)| next.get(*id) != Some(*d))
                    .map(|(id, _)| id.clone())
                    .collect();
                catalog.staging = Some(retiring);
            }
        }
        let mut host = BufReader::new(self.stream(None).await?);
        host.write_all(head).await?;
        host.write_all(&body).await?;
        // Only the host which verified and installed the bytes can confirm
        // the selection. Publish before forwarding its final receipt.
        let (mut incoming, mut outgoing) = tokio::io::split(stream);
        let (mut replies, mut uploads) = tokio::io::split(&mut host);
        let send = async {
            tokio::io::copy(&mut incoming, &mut uploads).await?;
            uploads.shutdown().await?;
            std::future::pending::<Result<()>>().await
        };
        let receive = async {
            let mut replies = BufReader::new(&mut replies);
            loop {
                let raw = line(&mut replies).await?;
                let ack: Value = serde_json::from_slice(&raw)?;
                let success = ack["ok"] == true;
                if final_receipt(&ack) {
                    {
                        let mut active = self.catalog.lock().unwrap();
                        active.confirmed = Some(Arc::new(Confirmed {
                            owner,
                            modules: next,
                            body,
                        }));
                        active.staging = None;
                    }
                    outgoing.write_all(&raw).await?;
                    return Ok(());
                }
                outgoing.write_all(&raw).await?;
                if !success {
                    return Ok(());
                }
            }
        };
        tokio::select! { result=send=>result, result=receive=>result }
    }

    // A replacement must establish fresh session-local workers and check
    // cached bytes again. Missing bytes require a new sync from the Hub.
    // No uploaded bytes, RPC calls or write decisions are replayed here.
    async fn confirm(&self, selected: Arc<Confirmed>) -> Result<()> {
        let mut host = BufReader::new(self.stream(None).await?);
        let header = json!({"op":"plugin.sync", "params_length":selected.body.len()});
        host.write_all(format!("{header}\n").as_bytes()).await?;
        host.write_all(&selected.body).await?;
        let receipt = serde_json::from_slice(&line(&mut host).await?)?;
        if !final_receipt(&receipt) {
            return Err("machine inventory needs fresh sync".into());
        }
        self.catalog.lock().unwrap().confirmed = Some(selected);
        Ok(())
    }

    async fn dispatch(
        &self,
        stream: &mut Stream,
        source: &Mux,
        hello: &Value,
        offers: &Offers,
    ) -> Result<()> {
        let raw = timeout(Duration::from_secs(30), line(stream)).await??;
        let header: Value = serde_json::from_slice(&raw)?;
        match header["op"].as_str() {
            Some("node.probe") => {
                let mut reply = json!({"ok":true,"node_generation":hello["node_generation"]});
                if header["traffic"] == true {
                    reply["traffic"] = json!(&*self.traffic);
                }
                stream.write_all(format!("{reply}\n").as_bytes()).await?;
                stream.shutdown().await?;
                return Ok(());
            }
            Some("transport.upgrade") => {
                return offers
                    .propose(&header["transport_upgrade"], source, hello, stream)
                    .await
            }
            Some("hc-api") => {
                let path = self.endpoint.path.with_file_name("hc.sock");
                let mut socket = match timeout(Duration::from_secs(5), UnixStream::connect(&path))
                    .await?
                {
                    Ok(socket) => socket,
                    Err(e) => {
                        let reply =
                            json!({"ok":false,"error":format!("socket {}: {e}",path.display())});
                        stream.write_all(format!("{reply}\n").as_bytes()).await?;
                        stream.shutdown().await?;
                        return Ok(());
                    }
                };
                if machine_sys::peer_cred(socket.as_raw_fd())?.uid != unsafe { libc::geteuid() } {
                    return Err("foreign core".into());
                }
                stream.write_all(b"{\"ok\":true}\n").await?;
                return self.traffic.terminal(stream, &mut socket).await;
            }
            Some("plugin.sync") => {
                {
                    let mut current = self.catalog.lock().unwrap();
                    if current.staging.is_some() {
                        return Err("concurrent inventory".into());
                    }
                    current.staging = Some(HashSet::new());
                }
                let result =
                    timeout(Duration::from_secs(90), self.sync(&header, &raw, stream)).await;
                self.catalog.lock().unwrap().staging = None;
                result??;
                stream.shutdown().await?;
                return Ok(());
            }
            Some("plugin") if header.get("digest").is_some() => {
                let admitted = {
                    let active = self.catalog.lock().unwrap();
                    header["plugin"]
                        .as_str()
                        .filter(|id| {
                            !active
                                .staging
                                .as_ref()
                                .is_some_and(|retiring| retiring.contains(*id))
                        })
                        .and_then(|id| active.confirmed.as_ref()?.modules.get(id))
                        .is_some_and(|d| Some(d.as_str()) == header["digest"].as_str())
                };
                if !admitted {
                    stream
                        .write_all(b"{\"ok\":false,\"code\":\"plugin_not_installed\"}\n")
                        .await?;
                    stream.shutdown().await?;
                    return Ok(());
                }
            }
            _ => (),
        }
        let transfer = match header["op"].as_str() {
            Some("fs.read" | "fs.write") => Some("file"),
            Some("plugin") if header.get("transfer").is_some() => {
                if header.get("digest").is_some() {
                    return Err("invalid transfer request".into());
                }
                match header["transfer"].as_str() {
                    Some(kind @ ("file" | "loopback")) => Some(kind),
                    _ => return Err("unknown transfer".into()),
                }
            }
            _ => None,
        };
        if let Some(kind) = transfer {
            let mut host = self
                .endpoint
                .attach(json!({
                    "type":"stream","session":self.session,"transfer":kind
                }))
                .await?;
            host.write_all(&raw).await?;
            if let Some(len) = header.get("params_length") {
                let len = len
                    .as_u64()
                    .filter(|&n| header["op"] == "plugin" && n <= 64 << 20)
                    .ok_or("invalid transfer params")?;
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
            self.traffic
                .admit(header["params_length"].as_u64().unwrap_or(0));
            return match kind {
                "file" => crate::transfer::file(host, stream, &self.traffic).await,
                _ => crate::transfer::forward(host, stream, &self.traffic).await,
            };
        }
        let mut socket = self.stream(None).await?;
        socket.write_all(&raw).await?;
        copy_bidirectional(stream, &mut socket).await?;
        Ok(())
    }
}

static SEQ: AtomicU64 = AtomicU64::new(1);

async fn bind(
    endpoint: Endpoint,
    hello: &mut Value,
    traffic: Arc<crate::transfer::Traffic>,
) -> Result<(Arc<Binding>, tokio::io::Lines<BufReader<UnixStream>>)> {
    let session = SEQ.fetch_add(1, Ordering::Relaxed);
    hello["session"] = session.into();
    let mut control = BufReader::new(endpoint.attach(hello.clone()).await?).lines();
    if control.next_line().await?.as_deref() != Some("ready") {
        return Err("machine binding failed".into());
    }
    Ok((
        Arc::new(Binding {
            endpoint,
            session,
            catalog: Mutex::default(),
            traffic,
        }),
        control,
    ))
}

const MAX_JOBS: usize = 512;

async fn request_inventory(mux: &Mux) -> Result<()> {
    let mut stream = BufReader::new(mux.open_stream().await?);
    stream.write_all(b"{\"op\":\"plugin.refresh\"}\n").await?;
    let reply: Value = serde_json::from_slice(&line(&mut stream).await?)?;
    stream.shutdown().await?;
    if reply["ok"] != true {
        return Err("inventory refresh refused".into());
    }
    Ok(())
}

pub async fn relay(
    mux: &Mux,
    offers: Offers,
    mut endpoints: watch::Receiver<Option<Endpoint>>,
    mut hello: Value,
) -> Result<()> {
    hello["transport"] = if matches!(mux, Mux::Quic(_)) {
        "quic"
    } else {
        "yamux"
    }
    .into();
    let mut jobs = JoinSet::new();
    let mut selected = None;
    let traffic = Arc::new(crate::transfer::Traffic::default());
    let ended = mux.closed();
    tokio::pin!(ended);
    loop {
        let current = endpoints.borrow_and_update().clone();
        let Some(endpoint) = current else {
            tokio::select! {
                _ = &mut ended => return Ok(()),
                changed = endpoints.changed() => changed?,
                stream = mux.accept_stream() => stream?.abort(),
                Some(_) = jobs.join_next(), if !jobs.is_empty() => {},
            }
            continue;
        };
        let (binding, mut control) = timeout(
            Duration::from_secs(10),
            bind(endpoint, &mut hello, traffic.clone()),
        )
        .await??;
        if let Some(previous) = selected.take() {
            if !matches!(
                timeout(Duration::from_secs(10), binding.confirm(previous)).await,
                Ok(Ok(()))
            ) {
                let source = mux.clone();
                let mut generation = endpoints.clone();
                let waiting = binding.clone();
                jobs.spawn(async move {
                    // Only the Hub can supply missing bytes. The refresh
                    // invalidates admission, never repeats a business call.
                    let retry = async {
                        while waiting.catalog.lock().unwrap().confirmed.is_none() {
                            if matches!(
                                timeout(Duration::from_secs(10), request_inventory(&source)).await,
                                Ok(Ok(()))
                            ) {
                                break;
                            }
                            tokio::time::sleep(Duration::from_secs(5)).await;
                        }
                    };
                    tokio::select! { _ = retry => {}, _ = generation.changed() => {} }
                });
            }
        }
        loop {
            tokio::select! {
                _ = &mut ended => return Ok(()),
                changed = endpoints.changed() => { changed?; break; },
                Some(_) = jobs.join_next(), if !jobs.is_empty() => {},
                result = control.next_line(), if jobs.len() < MAX_JOBS => {
                    let Ok(Some(request)) = result else {
                        // A dead child loses its own bindings only. Keep admitted
                        // native data jobs and the parent connection alive.
                        tokio::select! {
                            _ = &mut ended => return Ok(()),
                            changed = endpoints.changed() => changed?,
                        }
                        break;
                    };
                    let request = request.parse::<u64>()?;
                    let source = mux.clone();
                    let host = binding.clone();
                    jobs.spawn(async move {
                        let Ok(mut stream) = source.open_stream().await else {return};
                        match host.stream(Some(request)).await {
                            Ok(mut socket) => { let _ = copy_bidirectional(&mut stream,&mut socket).await; }
                            Err(_) => stream.abort()
                        }
                    });
                }
                result = mux.accept_stream(), if jobs.len() < MAX_JOBS => {
                    let stream = result?;
                    let host = binding.clone();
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
        selected = binding.catalog.lock().unwrap().confirmed.clone();
    }
}

pub async fn serve(
    mut conn: BufReader<UnixStream>,
    endpoints: watch::Receiver<Option<Endpoint>>,
    hello: Value,
    reply: String,
    offers: Offers,
) -> Result<()> {
    conn.write_all(reply.as_bytes()).await?;
    let mux = Mux::Ssh(YamuxSession::server(conn, Config::default())?);
    let result = relay(&mux, offers, endpoints, hello).await;
    mux.close();
    result
}
