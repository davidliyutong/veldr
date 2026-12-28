//! One hc connection per viewer. Only the control reply identifying the
//! terminal reaches the plugin before it admits the viewer. Checkpoints,
//! deltas, input and returned credit never leave the two native streams.
use super::{closed, empty, Id, Network, Reply, Result, Socket};
use bytes::{BufMut, Bytes, BytesMut};
use net_hublink::{InboundMessage, MuxStreamHandle, StreamSendOptions};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    sync::{
        atomic::{AtomicU32, Ordering},
        Arc,
    },
    time::{Duration, Instant},
};
use tokio::{
    io::{self, AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, BufReader},
    sync::{mpsc, watch, OwnedSemaphorePermit, Semaphore},
    time::timeout,
};
use tokio_util::sync::CancellationToken;

const MAX_FRAME: usize = 16 << 20;
const VIEW_CREDIT: u32 = 256 << 10;
pub(in crate::network) const AUX_TEXT: u32 = 1;
const AUX_BYTES: u32 = 2;
const DATA: u8 = 0;
const CREDIT: u8 = 1;
const CLOSE: u8 = 2;
const RESIZE: u8 = 3;
const FOCUS: u8 = 4;
const FACTS: u8 = 5;
const AUTOMATIC: u8 = 6;

type Route = (Id, Id, Id);
#[derive(Clone, Copy, PartialEq)]
enum Phase {
    Pending,
    Live,
    Parked,
}

struct Input {
    kind: u8,
    payload: Bytes,
    _permit: OwnedSemaphorePermit,
}

struct View {
    route: Route,
    state: watch::Sender<Phase>,
    stop: CancellationToken,
    observe: bool,
    owner: host_rpc::Peer,
    machine: String,
    terminal: String,
    focused: bool,
    automatic: bool,
    tx: mpsc::Sender<Input>,
    budget: Arc<Semaphore>,
}

impl View {
    fn push(&self, kind: u8, payload: Bytes) {
        let Ok(permit) = self
            .budget
            .clone()
            .try_acquire_many_owned((payload.len() + 128) as u32)
        else {
            self.stop.cancel();
            return;
        };
        if self
            .tx
            .try_send(Input {
                kind,
                payload,
                _permit: permit,
            })
            .is_err()
        {
            self.stop.cancel()
        }
    }
}

#[derive(Default)]
pub(super) struct Registry {
    next: Id,
    views: HashMap<Id, View>,
    routes: HashMap<Route, Id>,
}

impl Registry {
    pub(in crate::network) fn snapshot(&self, session: Id, stream: Id) -> Vec<Value> {
        self.views.iter().filter_map(|(id,v)| {
            if (v.route.0,v.route.1)!=(session,stream) || *v.state.borrow()!=Phase::Live || v.stop.is_cancelled() {return None;}
            Some(json!({"id":id,"viewer":v.route.2,"machine":v.machine,"terminal":v.terminal,"observe":v.observe,"focused":v.focused}))
        }).collect()
    }

    pub(super) fn retire(&self) {
        for view in self.views.values() {
            if *view.state.borrow() != Phase::Live {
                view.stop.cancel();
            }
        }
    }
    pub(in crate::network) fn release(&self, session: Id, stream: Id) {
        for view in self.views.values() {
            if (view.route.0, view.route.1) == (session, stream) {
                view.stop.cancel();
            }
        }
    }
    pub(in crate::network) fn live(&self, session: Id, stream: Id) -> bool {
        self.views.values().any(|v| {
            (v.route.0, v.route.1) == (session, stream) && *v.state.borrow() == Phase::Live
        })
    }
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub(in crate::network) enum Action {
    Play,
    Park,
    Detach,
    Resize { cols: u16, rows: u16 },
    Focus { focused: bool },
    Facts { display: Value },
}

async fn send(
    writer: &mut (impl AsyncWrite + Unpin),
    channel: u32,
    kind: u8,
    data: &[u8],
) -> io::Result<()> {
    let mut header = [0; 9];
    header[..4].copy_from_slice(&channel.to_le_bytes());
    header[4] = kind;
    header[5..].copy_from_slice(&(data.len() as u32).to_le_bytes());
    writer.write_all(&header).await?;
    writer.write_all(data).await
}

async fn read(reader: &mut (impl AsyncRead + Unpin)) -> io::Result<(u32, u8, Bytes)> {
    let channel = reader.read_u32_le().await?;
    let kind = reader.read_u8().await?;
    let len = reader.read_u32_le().await? as usize;
    if len > MAX_FRAME {
        return Err(io::ErrorKind::InvalidData.into());
    }
    let mut data = vec![0; len];
    reader.read_exact(&mut data).await?;
    Ok((channel, kind, data.into()))
}

async fn negotiate(wire: &mut BufReader<Socket>, params: Value) -> crate::Result<Value> {
    wire.write_all(b"{\"op\":\"hc-api\"}\n").await?;
    let grant: Value = serde_json::from_slice(&crate::transport::line(wire).await?)?;
    if grant["ok"] != true {
        return Err("hc unavailable".into());
    }
    let hello =
        json!({"jsonrpc":"2.0","id":0,"method":"hello","params":{"framed":true,"generation":1}});
    wire.write_all(format!("{hello}\n").as_bytes()).await?;
    let hello: Value = serde_json::from_slice(&crate::transport::line(wire).await?)?;
    if hello["result"]["framed"] != true || hello["result"]["generation"] != 1 {
        return Err("unsupported hc".into());
    }
    let attach = json!({"jsonrpc":"2.0","id":1,"method":"terminal.attach","params":params});
    send(wire, 0, DATA, &serde_json::to_vec(&attach)?).await?;
    let (channel, kind, data) = read(wire).await?;
    let reply: Value = serde_json::from_slice(&data)?;
    if channel != 0 || kind != DATA || reply["id"] != 1 {
        return Err("invalid attachment".into());
    }
    Ok(reply)
}

struct Viewer {
    id: Id,
    viewer: Id,
    channel: u32,
    link: MuxStreamHandle,
    phase: watch::Receiver<Phase>,
    rx: mpsc::Receiver<Input>,
    stop: CancellationToken,
    net: Network,
}
impl Viewer {
    async fn run(mut self, wire: BufReader<Socket>) -> crate::Result<Value> {
        let (mut input, mut output) = io::split(wire);
        let channel = self.channel;
        let outstanding = AtomicU32::new(0);
        let writing = async {
            let mut last = None;
            while let Some(item) = self.rx.recv().await {
                match item.kind {
                    CREDIT => {
                        let n = u32::from_le_bytes(item.payload[..4].try_into()?);
                        let prior = outstanding
                            .try_update(Ordering::Relaxed, Ordering::Relaxed, |v| {
                                Some(v.saturating_sub(n))
                            })
                            .unwrap();
                        if prior > 0 {
                            send(&mut output, channel, CREDIT, &prior.min(n).to_le_bytes()).await?;
                        }
                    }
                    DATA | AUTOMATIC => {
                        if item.kind == DATA
                            && last
                                .is_none_or(|t: Instant| t.elapsed() >= Duration::from_millis(100))
                        {
                            let _ = self.net.peer.notify(json!({"op":"typed","view":self.id}));
                            last = Some(Instant::now());
                        }
                        self.net.state.lock().unwrap().traffic.viewer_input +=
                            item.payload.len() as u64;
                        for chunk in item.payload.chunks(1 << 20) {
                            send(&mut output, channel, item.kind, chunk).await?;
                        }
                    }
                    _ => send(&mut output, channel, item.kind, &item.payload).await?,
                }
            }
            Ok::<_, Box<dyn std::error::Error + Send + Sync>>(Value::Null)
        };
        let reading = async {
            loop {
                let (id, kind, bytes) = read(&mut input).await?;
                if id != channel {
                    continue;
                }
                match kind {
                    CLOSE => return Ok(serde_json::from_slice(&bytes).unwrap_or(Value::Null)),
                    DATA | 7..=10 => {
                        let n = bytes.len() as u32;
                        if outstanding.fetch_add(n, Ordering::Relaxed) + n > VIEW_CREDIT {
                            return Err("viewer overflow".into());
                        }
                    }
                    RESIZE if bytes.len() == 4 => (),
                    _ => continue,
                }
                let mut frame = BytesMut::with_capacity(bytes.len() + 5);
                frame.put_u32_le(self.viewer);
                frame.put_u8(kind);
                frame.extend_from_slice(&bytes);
                self.net.state.lock().unwrap().traffic.viewer_output += bytes.len() as u64;
                self.link
                    .send(
                        frame.freeze(),
                        StreamSendOptions {
                            aux: AUX_BYTES,
                            fin: false,
                        },
                    )
                    .await?;
            }
        };

        let serving = async {
            timeout(
                Duration::from_secs(10),
                self.phase.wait_for(|state| *state != Phase::Pending),
            )
            .await??;
            if *self.phase.borrow() == Phase::Live {
                tokio::select! {
                    biased;
                    _=self.phase.changed()=>(),
                    result=reading=>return result,
                }
            }
            // A parked viewer holds the previous grid but gives no credit.
            std::future::pending().await
        };
        tokio::select! {
            biased;
            _=self.stop.cancelled()=>Ok(Value::Null),
            result=writing=>result,
            result=serving=>result,
        }
    }
}

impl Network {
    pub(super) async fn attach_view(
        &self,
        session: Id,
        stream: Id,
        channel: Id,
        viewer: Id,
        machine_key: String,
        params: Value,
    ) -> Result<Reply> {
        let link = self.stream(session, stream, |s| Ok(s.control.clone()))?;
        let hc = self.channel(channel)?;
        let (mux, _) = self.connection(hc.machine)?;
        let peer = self.peer.current()?;
        let terminal = params["terminal"]
            .as_str()
            .ok_or("invalid_terminal")?
            .to_owned();
        let observe = params["observe"] == true;
        let mut wire = BufReader::new(mux.open_stream().await.map_err(closed)?);
        let reply = negotiate(&mut wire, params).await.map_err(closed)?;
        if !reply["error"].is_null() {
            return Ok(json!({"error":reply["error"]}).into());
        }
        let attached = &reply["result"];
        let channel = attached["channel"]
            .as_u64()
            .and_then(|id| u32::try_from(id).ok())
            .filter(|id| *id > 0)
            .ok_or("invalid_attachment")?;
        if link.is_closed() || hc.stop.is_cancelled() {
            return Err("stream_closed".into());
        }
        let stop = hc.stop.child_token();
        let route = (session, stream, viewer);
        let (tx, rx) = mpsc::channel(256);
        let (state, phase) = watch::channel(Phase::Pending);
        let id = self.machines(|m| {
            let registry = &mut m.viewers;
            if registry.routes.contains_key(&route) || registry.views.len() >= 4096 {
                return Err("viewer_busy".into());
            }
            registry.next = registry.next.checked_add(1).ok_or("viewer_limit")?;
            let id = registry.next;
            registry.routes.insert(route, id);
            registry.views.insert(
                id,
                View {
                    route,
                    state,
                    stop: stop.clone(),
                    observe,
                    owner: peer.clone(),
                    machine: machine_key,
                    terminal: attached["terminal"]["address"]
                        .as_str()
                        .map(str::to_owned)
                        .unwrap_or(terminal),
                    focused: false,
                    automatic: attached["automatic_input"] == true,
                    tx,
                    budget: Arc::new(Semaphore::new(MAX_FRAME + 128)),
                },
            );
            Ok(id)
        })?;
        let output = link.clone();
        let job = Viewer {
            id,
            viewer,
            channel,
            link,
            phase,
            rx,
            stop,
            net: self.clone(),
        };
        let net = self.clone();
        tokio::spawn(async move {
            let exit = job.run(wire).await.unwrap_or(Value::Null);
            let owner = net
                .machines(|m| {
                    let registry = &mut m.viewers;
                    let live = registry
                        .views
                        .remove(&id)
                        .filter(|v| *v.state.borrow() == Phase::Live)
                        .map(|v| v.owner);
                    if registry.routes.get(&route) == Some(&id) {
                        registry.routes.remove(&route);
                    }
                    Ok(live)
                })
                .unwrap_or_default();
            let peer = owner.as_ref().unwrap_or(&peer);
            if owner.is_some() && peer.closed() {
                let message = json!({"t":"closed","s":viewer,"reason":exit["reason"].as_str().unwrap_or("lost"),
                    "exit_code":exit["exit_code"],"signal":exit["signal"]});
                let _ = output
                    .send(
                        message.to_string().into(),
                        StreamSendOptions {
                            aux: AUX_TEXT,
                            fin: false,
                        },
                    )
                    .await;
                if !net.has_viewers(session, stream) && net.peer.current().is_err() {
                    output.end();
                }
            } else {
                let _ = peer.notify(json!({"op":"viewClosed","view":id,"exit":exit}));
            }
        });
        Ok(json!({"view":id,"attached":attached}).into())
    }

    pub(super) fn view_action(&self, id: Id, action: Action) -> Result<Reply> {
        let peer = self.peer.current()?;
        self.machines(|m| {
            let views = &mut m.viewers;
            let Some(view) = views.views.get_mut(&id) else {
                return if matches!(action, Action::Play) {
                    Err("viewer_closed".into())
                } else {
                    Ok(empty())
                };
            };
            if action_is_terminal(&action) {
                views.routes.remove(&view.route);
            }
            match action {
                Action::Play if *view.state.borrow() == Phase::Pending => {
                    view.state.send_replace(Phase::Live);
                }
                Action::Play if *view.state.borrow() == Phase::Live && view.owner.closed() => {
                    // Rebinding only replaces the observer of exit and
                    // activity. The output pump and its credit never restart.
                    view.owner = peer;
                }
                Action::Park => {
                    view.state.send_replace(Phase::Parked);
                }
                Action::Detach => view.stop.cancel(),
                Action::Resize { cols, rows } if !view.observe && cols > 0 && rows > 0 => view
                    .push(
                        RESIZE,
                        [cols.to_le_bytes(), rows.to_le_bytes()].concat().into(),
                    ),
                Action::Focus { focused } if !view.observe => {
                    view.focused = focused;
                    view.push(FOCUS, Bytes::from(vec![u8::from(focused)]))
                }
                Action::Facts { display } if !view.observe => {
                    view.push(FACTS, display.to_string().into())
                }
                _ => return Err("invalid_view".into()),
            }
            Ok(empty())
        })
    }

    pub(in crate::network) fn has_viewers(&self, session: Id, stream: Id) -> bool {
        self.state
            .lock()
            .unwrap()
            .machines
            .viewers
            .live(session, stream)
    }
    pub(in crate::network) fn release_viewers(&self, session: Id, stream: Id) {
        self.state
            .lock()
            .unwrap()
            .machines
            .viewers
            .release(session, stream);
    }
    pub(in crate::network) fn viewer_input(
        &self,
        session: Id,
        stream: Id,
        message: &InboundMessage,
    ) -> bool {
        let (viewer, kind, payload) = match message.aux {
            AUX_BYTES if message.data.len() >= 5 => {
                let data = &message.data;
                (
                    u32::from_le_bytes(data[..4].try_into().unwrap()),
                    data[4],
                    data.slice(5..),
                )
            }
            AUX_TEXT if message.data.len() <= 256 => {
                #[derive(Deserialize)]
                struct Ack {
                    t: String,
                    s: u32,
                    n: u32,
                }
                let Ok(ack) = serde_json::from_slice::<Ack>(&message.data) else {
                    return false;
                };
                if ack.t != "ack" {
                    return false;
                }
                (ack.s, CREDIT, Bytes::copy_from_slice(&ack.n.to_le_bytes()))
            }
            _ => return false,
        };
        let state = self.state.lock().unwrap();
        if !state.sessions.contains_key(&session) {
            return true;
        }
        let registry = &state.machines.viewers;
        let Some(view) = registry
            .routes
            .get(&(session, stream, viewer))
            .and_then(|id| registry.views.get(id))
        else {
            return false;
        };
        if *view.state.borrow() != Phase::Live {
            return true;
        }
        match kind {
            CREDIT if message.aux == AUX_TEXT => view.push(kind, payload),
            DATA | AUTOMATIC if !view.observe => view.push(
                if kind == AUTOMATIC && view.automatic {
                    AUTOMATIC
                } else {
                    DATA
                },
                payload,
            ),
            _ => (),
        }
        true
    }
}

fn action_is_terminal(action: &Action) -> bool {
    matches!(action, Action::Detach | Action::Park)
}
