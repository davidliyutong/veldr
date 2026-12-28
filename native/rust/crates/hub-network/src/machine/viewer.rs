//! The workspace negotiates each viewer and grants a framed channel.
//! Preserve bytes already buffered past the reply and wait for Play
//! before delivering data in either direction.
use super::{empty, Channel, Id, Network, Reply, Result};
use bytes::{BufMut, Bytes, BytesMut};
use net_hublink::{InboundMessage, MuxStreamHandle, StreamSendOptions};
use serde::Deserialize;
use serde_json::json;
use std::{
    collections::{HashMap, VecDeque},
    sync::{
        atomic::{AtomicU32, Ordering},
        Arc, Mutex,
    },
    time::{Duration, Instant},
};
use tokio::{
    io::{self, AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt},
    sync::{mpsc, watch, Notify, OwnedSemaphorePermit, Semaphore},
    time::timeout,
};
use tokio_util::sync::CancellationToken;

const MAX_FRAME: usize = 16 << 20;
const PENDING_MAX_FRAMES: usize = 32;
const PENDING_MAX_BYTES: usize = 64 << 10;
const VIEW_CREDIT: u32 = 256 << 10;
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
    is_user_input: bool,
    payload: Bytes,
    _permit: OwnedSemaphorePermit,
}

struct PendingInput {
    kind: u8,
    is_user_input: bool,
    payload: Bytes,
}

#[derive(Default)]
struct ControlPending {
    resize: Option<(u16, u16)>,
    credit: u32,
}

#[derive(Default)]
struct ControlState {
    pending: Mutex<ControlPending>,
    notify: Notify,
}

impl ControlState {
    fn set_resize(&self, cols: u16, rows: u16) {
        self.pending.lock().unwrap().resize = Some((cols, rows));
        self.notify.notify_one();
    }

    fn add_credit(&self, n: u32) {
        if n == 0 {
            return;
        }
        let mut p = self.pending.lock().unwrap();
        p.credit = p.credit.saturating_add(n);
        drop(p);
        self.notify.notify_one();
    }

    fn take(&self) -> (Option<(u16, u16)>, u32) {
        let mut p = self.pending.lock().unwrap();
        let resize = p.resize.take();
        let credit = std::mem::take(&mut p.credit);
        (resize, credit)
    }

    fn clear(&self) {
        let mut p = self.pending.lock().unwrap();
        p.resize = None;
        p.credit = 0;
    }
}

struct View {
    route: Route,
    state: watch::Sender<Phase>,
    stop: CancellationToken,
    observe: bool,
    automatic: bool,
    tx: mpsc::Sender<Input>,
    budget: Arc<Semaphore>,
    control: Arc<ControlState>,
    pending: VecDeque<PendingInput>,
    pending_bytes: usize,
}

impl View {
    fn push(&self, kind: u8, is_user_input: bool, payload: Bytes) {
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
                is_user_input,
                payload,
                _permit: permit,
            })
            .is_err()
        {
            self.stop.cancel()
        }
    }

    fn enqueue(&mut self, kind: u8, is_user_input: bool, payload: Bytes) {
        match *self.state.borrow() {
            Phase::Pending => {
                let next_bytes = self.pending_bytes.saturating_add(payload.len());
                if self.pending.len() >= PENDING_MAX_FRAMES || next_bytes > PENDING_MAX_BYTES {
                    self.stop.cancel();
                    return;
                }
                self.pending_bytes = next_bytes;
                self.pending.push_back(PendingInput {
                    kind,
                    is_user_input,
                    payload,
                });
            }
            Phase::Live => self.push(kind, is_user_input, payload),
            Phase::Parked => (),
        }
    }

    fn flush_pending(&mut self) {
        self.pending_bytes = 0;
        while let Some(item) = self.pending.pop_front() {
            self.push(item.kind, item.is_user_input, item.payload);
        }
    }

    fn clear_pending(&mut self) {
        self.pending.clear();
        self.pending_bytes = 0;
    }
}

#[derive(Default)]
pub(super) struct Registry {
    next: Id,
    views: HashMap<Id, View>,
    routes: HashMap<Route, Id>,
}

impl Registry {
    pub(super) fn retire(&self) {
        for view in self.views.values() {
            view.stop.cancel();
        }
    }
    pub(crate) fn release(&self, session: Id, stream: Id) {
        for view in self.views.values() {
            if (view.route.0, view.route.1) == (session, stream)
                && *view.state.borrow() != Phase::Parked
            {
                view.stop.cancel();
            }
        }
    }
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub(crate) enum Action {
    Play,
    Park,
    Detach,
    Resize { cols: u16, rows: u16 },
    Focus { focused: bool },
    Facts,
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

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Grant {
    parent: Id,
    source: std::num::NonZeroU32,
    observe: bool,
    automatic: bool,
}

struct Viewer {
    id: Id,
    viewer: Id,
    channel: u32,
    link: MuxStreamHandle,
    phase: watch::Receiver<Phase>,
    rx: mpsc::Receiver<Input>,
    control: Arc<ControlState>,
    stop: CancellationToken,
    net: Network,
}
impl Viewer {
    async fn run(mut self, wire: Channel) -> net_machine::Result<Option<String>> {
        let mut input = wire.input.into_inner();
        let mut output = wire.output.into_inner();
        let channel = self.channel;
        let outstanding = AtomicU32::new(0);
        let mut write_phase = self.phase.clone();
        let control = self.control.clone();
        let writing = async {
            if write_phase
                .wait_for(|state| *state != Phase::Pending)
                .await
                .is_err()
            {
                return Ok::<_, Box<dyn std::error::Error + Send + Sync>>(None);
            }
            let mut last = None;
            loop {
                let notified = control.notify.notified();
                tokio::pin!(notified);
                notified.as_mut().enable();
                let (resize, credit) = control.take();
                if let Some((cols, rows)) = resize {
                    let payload = [cols.to_le_bytes(), rows.to_le_bytes()].concat();
                    send(&mut output, channel, RESIZE, &payload).await?;
                }
                if credit > 0 {
                    let prior = outstanding
                        .try_update(Ordering::Relaxed, Ordering::Relaxed, |v| {
                            Some(v.saturating_sub(credit))
                        })
                        .unwrap();
                    let grant = prior.min(credit);
                    if grant > 0 {
                        send(&mut output, channel, CREDIT, &grant.to_le_bytes()).await?;
                    }
                }
                if resize.is_some() || credit > 0 {
                    continue;
                }
                tokio::select! {
                    biased;
                    () = &mut notified => continue,
                    item = self.rx.recv() => {
                        let Some(item) = item else { break; };
                        match item.kind {
                            DATA | AUTOMATIC => {
                                if item.is_user_input
                                    && last.is_none_or(|t: Instant| {
                                        t.elapsed() >= Duration::from_millis(100)
                                    })
                                {
                                    let _ = self
                                        .net
                                        .peer
                                        .notify(json!({"op":"typed","view":self.id}));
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
                }
            }
            Ok(None)
        };
        let reading = async {
            loop {
                let (id, kind, bytes) = read(&mut input).await?;
                if id != channel {
                    continue;
                }
                match kind {
                    CLOSE => {
                        return Ok((bytes.len() <= 64 << 10)
                            .then(|| String::from_utf8(bytes.to_vec()).ok())
                            .flatten())
                    }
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
            _=self.stop.cancelled()=>Ok(None),
            result=writing=>result,
            result=serving=>result,
        }
    }
}

impl Network {
    pub(super) fn attach_view(
        &self,
        session: Id,
        stream: Id,
        channel: Id,
        viewer: Id,
        grant: Grant,
    ) -> Result<Reply> {
        let hc = self.channel(grant.parent)?;
        let wire = self.take_channel(channel)?;
        if wire.machine != hc.machine || wire.stop.is_cancelled() {
            return Err("invalid_attachment".into());
        }
        let peer = self.peer.current()?;
        let stop = hc.stop.child_token();
        let route = (session, stream, viewer);
        let (tx, rx) = mpsc::channel(256);
        let (state, phase) = watch::channel(Phase::Pending);
        let control = Arc::new(ControlState::default());
        let (id, link) = {
            let mut guard = self.state.lock().unwrap();
            let guard = &mut *guard;
            let s = guard
                .sessions
                .get_mut(&session)
                .ok_or("session_closed")?
                .streams
                .get_mut(&stream)
                .ok_or("stream_closed")?;
            if !s.lease.is_granted() {
                return Err("invalid_grant".into());
            }
            if s.kind != net_hublink::StreamKind::Channel {
                return Err("invalid_view".into());
            }
            if s.control.is_closed() || hc.stop.is_cancelled() {
                return Err("stream_closed".into());
            }
            let registry = &mut guard.machines.viewers;
            if registry.routes.contains_key(&route) || registry.views.len() >= 4096 {
                return Err("viewer_busy".into());
            }
            let id = registry.next.checked_add(1).ok_or("viewer_limit")?;
            registry.next = id;
            s.viewer_frames = true;
            let link = s.control.clone();
            registry.routes.insert(route, id);
            registry.views.insert(
                id,
                View {
                    route,
                    state,
                    stop: stop.clone(),
                    observe: grant.observe,
                    automatic: grant.automatic,
                    tx,
                    budget: Arc::new(Semaphore::new(MAX_FRAME + 128)),
                    control: control.clone(),
                    pending: VecDeque::new(),
                    pending_bytes: 0,
                },
            );
            (id, link)
        };
        let job = Viewer {
            id,
            viewer,
            channel: grant.source.get(),
            link,
            phase,
            rx,
            control,
            stop,
            net: self.clone(),
        };
        let net = self.clone();
        tokio::spawn(async move {
            let exit = job.run(wire).await.unwrap_or(None);
            let _ = net.machines(|m| {
                let registry = &mut m.viewers;
                registry.views.remove(&id);
                if registry.routes.get(&route) == Some(&id) {
                    registry.routes.remove(&route);
                }
                Ok(())
            });
            let _ = peer.notify(json!({"op":"viewClosed","view":id,"exit":exit}));
        });
        Ok(json!(id).into())
    }

    pub(super) fn view_action(&self, id: Id, action: Action, data: Bytes) -> Result<Reply> {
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
            let phase = *view.state.borrow();
            match action {
                Action::Play if phase == Phase::Pending => {
                    view.flush_pending();
                    view.state.send_replace(Phase::Live);
                }
                Action::Park => {
                    if phase == Phase::Pending {
                        view.clear_pending();
                        view.control.clear();
                    }
                    view.state.send_replace(Phase::Parked);
                }
                Action::Detach => {
                    view.clear_pending();
                    view.stop.cancel();
                }
                Action::Resize { cols, rows }
                    if phase != Phase::Parked && !view.observe && cols > 0 && rows > 0 =>
                {
                    view.control.set_resize(cols, rows);
                }
                Action::Focus { focused } if phase != Phase::Parked && !view.observe => {
                    view.enqueue(FOCUS, false, Bytes::from(vec![u8::from(focused)]));
                }
                Action::Facts
                    if phase != Phase::Parked && !view.observe && data.len() <= 64 << 10 =>
                {
                    view.enqueue(FACTS, false, data);
                }
                _ => return Err("invalid_view".into()),
            }
            Ok(empty())
        })
    }

    pub(crate) fn release_viewers(&self, session: Id, stream: Id) {
        self.state
            .lock()
            .unwrap()
            .machines
            .viewers
            .release(session, stream);
    }
    pub(crate) fn viewer_input(&self, session: Id, stream: Id, message: &InboundMessage) -> bool {
        if message.aux != AUX_BYTES {
            return false;
        }
        let mut state = self.state.lock().unwrap();
        let state = &mut *state;
        let Some(binding) = state
            .sessions
            .get(&session)
            .and_then(|s| s.streams.get(&stream))
        else {
            return true;
        };
        if !binding.viewer_frames {
            return false;
        }
        if message.data.len() < 5 {
            return true;
        }
        let viewer = u32::from_le_bytes(message.data[..4].try_into().unwrap());
        let registry = &mut state.machines.viewers;
        let Some(&id) = registry.routes.get(&(session, stream, viewer)) else {
            return true;
        };
        let Some(view) = registry.views.get_mut(&id) else {
            return true;
        };
        if *view.state.borrow() == Phase::Parked {
            return true;
        }
        let kind = message.data[4];
        let payload = message.data.slice(5..);
        match kind {
            CREDIT if payload.len() == 4 => {
                let n = u32::from_le_bytes(payload[..4].try_into().unwrap());
                view.control.add_credit(n);
            }
            DATA | AUTOMATIC if !view.observe => {
                let wire_kind = if kind == AUTOMATIC && view.automatic {
                    AUTOMATIC
                } else {
                    DATA
                };
                view.enqueue(wire_kind, kind == DATA, payload);
            }
            _ => (),
        }
        true
    }
}

fn action_is_terminal(action: &Action) -> bool {
    matches!(action, Action::Detach | Action::Park)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::catalog::{Binding, Command as CatalogCommand, Endpoint};
    use net_hublink::{
        memory_transport_pair, open_l1_only_session, MuxOptions, OpenStreamOptions, Role,
        StreamKind, HUBLINK_API_VERSION, HUBLINK_PROTO_VERSION,
    };
    use net_machine::Mux;
    use net_yamux::YamuxSession;

    struct ViewerFixture {
        net: Network,
        stream_id: Id,
        parent_id: Id,
        wire_id: Id,
        _parent_srv: net_yamux::YamuxStream,
        wire_srv: net_yamux::YamuxStream,
        _ym_server: YamuxSession,
        _inbox: host_rpc::Inbox,
        _ws: host_rpc::Peer,
        calls: host_rpc::Inbox,
        _client: net_hublink::HublinkSession,
        _client_stream: net_hublink::MuxStream,
    }

    async fn setup_viewer_fixture(grant_stream: bool) -> ViewerFixture {
        let (a, b) = memory_transport_pair(Default::default());
        let link = |io, role| {
            open_l1_only_session(
                io,
                MuxOptions::new(role, false),
                HUBLINK_PROTO_VERSION,
                HUBLINK_API_VERSION,
                vec![],
            )
            .unwrap()
        };
        let client = link(a, Role::Initiator);
        let net = Network::new("desktop", || {});
        net.register(
            &mut net.state.lock().unwrap(),
            0,
            link(b, Role::Responder),
            None,
        );
        let (p_a, p_b) = tokio::io::duplex(16384);
        let (peer, inbox) = host_rpc::Peer::connect(p_a);
        let (ws, mut calls) = host_rpc::Peer::connect(p_b);
        net.bind(peer, 1);
        net.restored();

        let binding = || Binding::test("terminals", 1, 1);
        net.state
            .lock()
            .unwrap()
            .catalog(CatalogCommand::Register {
                binding: binding(),
                endpoints: vec![Endpoint::Route {
                    method: "GET".to_string(),
                    path: "/api/v1/term".to_string(),
                }],
            })
            .unwrap();

        let client_stream = client
            .mux
            .open_stream(OpenStreamOptions {
                kind: StreamKind::Channel,
                ..Default::default()
            })
            .unwrap();
        let open = calls.recv().await.unwrap();
        let stream_id = client_stream.id();
        open.request.unwrap().answer(Ok(json!(null).into()));

        if grant_stream {
            net.state
                .lock()
                .unwrap()
                .catalog(CatalogCommand::Grant {
                    binding: binding(),
                    endpoint: Endpoint::Route {
                        method: "GET".to_string(),
                        path: "/api/v1/term".to_string(),
                    },
                    session: 0,
                    stream: stream_id,
                })
                .unwrap();
        }

        // Attach a yamux machine and open parent (hc) + wire (viewer) channels.
        let (ya, yb) = tokio::io::duplex(65536);
        let ym_client = YamuxSession::client(ya, Default::default()).unwrap();
        let ym_server = YamuxSession::server(yb, Default::default()).unwrap();
        let (owner, stop, mut guard) = net.begin_connecting(1).unwrap();
        net.connected(&owner, &stop, 1, Mux::Ssh(ym_client), None, "m".to_string())
            .unwrap();
        guard.disarm();

        let (parent_res, parent_srv) =
            tokio::join!(net.open_channel(1, false), ym_server.accept_stream());
        let parent_id = parent_res.unwrap().value.as_u64().unwrap() as Id;
        let (wire_res, wire_srv) =
            tokio::join!(net.open_channel(1, false), ym_server.accept_stream());
        let wire_id = wire_res.unwrap().value.as_u64().unwrap() as Id;

        ViewerFixture {
            net,
            stream_id,
            parent_id,
            wire_id,
            _parent_srv: parent_srv.unwrap(),
            wire_srv: wire_srv.unwrap(),
            _ym_server: ym_server,
            _inbox: inbox,
            _ws: ws,
            calls,
            _client: client,
            _client_stream: client_stream,
        }
    }

    fn inbound(viewer: Id, kind: u8, payload: &[u8]) -> InboundMessage {
        let mut data = BytesMut::with_capacity(5 + payload.len());
        data.put_u32_le(viewer);
        data.put_u8(kind);
        data.extend_from_slice(payload);
        InboundMessage {
            aux: AUX_BYTES,
            data: data.freeze(),
        }
    }

    #[tokio::test]
    async fn attach_view_enforces_grant_and_defers_viewer_frames() {
        let f = setup_viewer_fixture(false).await;
        let err = f
            .net
            .attach_view(
                0,
                f.stream_id,
                f.wire_id,
                7,
                Grant {
                    parent: f.parent_id,
                    source: std::num::NonZeroU32::new(1).unwrap(),
                    observe: false,
                    automatic: false,
                },
            )
            .err()
            .unwrap();
        assert_eq!(err.code, "invalid_grant");
        assert!(!f.net.state.lock().unwrap().sessions[&0].streams[&f.stream_id].viewer_frames);
        f.net.shutdown();
    }

    #[tokio::test]
    async fn pending_buffers_input_until_play_downgraded_automatic_never_emits_typed_and_parked_survives_release(
    ) {
        let mut f = setup_viewer_fixture(true).await;

        let view_id = f
            .net
            .attach_view(
                0,
                f.stream_id,
                f.wire_id,
                11,
                Grant {
                    parent: f.parent_id,
                    source: std::num::NonZeroU32::new(5).unwrap(),
                    observe: false,
                    automatic: false, // AUTOMATIC downgrades to DATA on wire
                },
            )
            .unwrap()
            .value
            .as_u64()
            .unwrap() as Id;
        assert!(f.net.state.lock().unwrap().sessions[&0].streams[&f.stream_id].viewer_frames);

        // Send inbound AUTOMATIC (downgraded), CREDIT(0), Resize x2, and Focus while still Pending.
        assert!(f
            .net
            .viewer_input(0, f.stream_id, &inbound(11, AUTOMATIC, b"auto")));
        assert!(f
            .net
            .viewer_input(0, f.stream_id, &inbound(11, CREDIT, &0u32.to_le_bytes())));
        f.net
            .view_action(view_id, Action::Resize { cols: 80, rows: 24 }, Bytes::new())
            .unwrap();
        f.net
            .view_action(
                view_id,
                Action::Resize {
                    cols: 120,
                    rows: 40,
                },
                Bytes::new(),
            )
            .unwrap();
        f.net
            .view_action(view_id, Action::Focus { focused: true }, Bytes::new())
            .unwrap();

        // Nothing should reach wire_srv before Action::Play.
        assert!(timeout(Duration::from_millis(30), read(&mut f.wire_srv))
            .await
            .is_err());

        // Play flushes coalesced RESIZE(120, 40), downgraded AUTOMATIC (as DATA), and FOCUS(1),
        // without emitting CREDIT(0) or "typed".
        f.net
            .view_action(view_id, Action::Play, Bytes::new())
            .unwrap();
        let (ch, kind, payload) = timeout(Duration::from_secs(1), read(&mut f.wire_srv))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            (ch, kind, payload.as_ref()),
            (5, RESIZE, &[120, 0, 40, 0][..])
        );
        let (ch, kind, payload) = timeout(Duration::from_secs(1), read(&mut f.wire_srv))
            .await
            .unwrap()
            .unwrap();
        assert_eq!((ch, kind, payload.as_ref()), (5, DATA, b"auto".as_slice()));
        let (ch, kind, payload) = timeout(Duration::from_secs(1), read(&mut f.wire_srv))
            .await
            .unwrap()
            .unwrap();
        assert_eq!((ch, kind, payload.as_ref()), (5, FOCUS, &[1][..]));

        // Downgraded AUTOMATIC must NOT emit "typed".
        assert!(timeout(Duration::from_millis(40), f.calls.recv())
            .await
            .is_err());

        // Genuine user DATA DOES emit "typed".
        assert!(f
            .net
            .viewer_input(0, f.stream_id, &inbound(11, DATA, b"hi")));
        let (ch, kind, payload) = timeout(Duration::from_secs(1), read(&mut f.wire_srv))
            .await
            .unwrap()
            .unwrap();
        assert_eq!((ch, kind, payload.as_ref()), (5, DATA, b"hi".as_slice()));
        let typed = timeout(Duration::from_secs(1), f.calls.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(typed.value, json!({"op": "typed", "view": view_id}));

        // Burst of 500 Resize + 500 Credit calls must coalesce without killing the view.
        for cols in 80..580u16 {
            f.net
                .view_action(view_id, Action::Resize { cols, rows: 30 }, Bytes::new())
                .unwrap();
            assert!(f
                .net
                .viewer_input(0, f.stream_id, &inbound(11, CREDIT, &16u32.to_le_bytes())));
        }
        // Drain until we see the final coalesced resize (579, 30).
        let mut last_resize = None;
        let deadline = tokio::time::Instant::now() + Duration::from_secs(1);
        while tokio::time::Instant::now() < deadline {
            match timeout(Duration::from_millis(50), read(&mut f.wire_srv)).await {
                Ok(Ok((_, RESIZE, p))) if p.len() == 4 => {
                    let cols = u16::from_le_bytes([p[0], p[1]]);
                    let rows = u16::from_le_bytes([p[2], p[3]]);
                    last_resize = Some((cols, rows));
                    if last_resize == Some((579, 30)) {
                        break;
                    }
                }
                _ => break,
            }
        }
        assert_eq!(last_resize, Some((579, 30)));

        // Park the view: Resize/Focus/Facts must now fail with invalid_view,
        // and release_viewers must NOT cancel a parked view.
        f.net
            .view_action(view_id, Action::Park, Bytes::new())
            .unwrap();
        assert_eq!(
            f.net
                .view_action(view_id, Action::Resize { cols: 80, rows: 24 }, Bytes::new())
                .err()
                .unwrap()
                .code,
            "invalid_view"
        );
        assert_eq!(
            f.net
                .view_action(view_id, Action::Focus { focused: false }, Bytes::new())
                .err()
                .unwrap()
                .code,
            "invalid_view"
        );
        assert_eq!(
            f.net
                .view_action(view_id, Action::Facts, Bytes::from_static(b"{}"))
                .err()
                .unwrap()
                .code,
            "invalid_view"
        );

        f.net.release_viewers(0, f.stream_id);
        // Parked view stays registered and alive until explicit Detach.
        {
            let state = f.net.state.lock().unwrap();
            let view = state.machines.viewers.views.get(&view_id).unwrap();
            assert!(!view.stop.is_cancelled());
        }

        // Explicit Detach closes the parked view cleanly.
        f.net
            .view_action(view_id, Action::Detach, Bytes::new())
            .unwrap();
        let closed = timeout(Duration::from_secs(1), f.calls.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            closed.value,
            json!({"op": "viewClosed", "view": view_id, "exit": null})
        );

        f.net.shutdown();
    }
}
