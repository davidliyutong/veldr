use super::{Id, Network, Result, Session, Stream};
use net_hublink::{CancelCode, HublinkSession, MuxStream, StreamEvent};
use serde_json::json;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc,
};
use tokio::sync::{oneshot, OwnedSemaphorePermit, Semaphore};

// Only NUL-prefixed frames on private stdio belong to supervision.
// All application messages, including desktop settings, remain opaque.
#[derive(serde::Deserialize)]
#[serde(tag = "t", rename_all = "camelCase", deny_unknown_fields)]
enum Supervisor {
    Workspace {
        #[serde(default)]
        details: bool,
    },
    RestartWorkspace {
        generation: u64,
    },
    Stop,
}

#[derive(serde::Serialize)]
#[serde(tag = "t", rename_all = "camelCase")]
pub(super) enum SupervisorEvent {
    RequestStartup,
    Workspace { report: serde_json::Value },
    WorkspaceBusy,
    WorkspacePaused { generation: u64 },
}

impl SupervisorEvent {
    pub(super) fn send(self, mux: &net_hublink::Multiplexer) -> Result<()> {
        let mut frame = vec![0];
        serde_json::to_writer(&mut frame, &self).map_err(super::closed)?;
        mux.send_session_message(&frame).map_err(super::closed)
    }
}

const FRAGMENT: usize = 512 << 10;
const MAX_MESSAGE: usize = 64 << 20;

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Part {
    offset: usize,
    total: usize,
}

pub(super) struct Message {
    pub(super) data: Vec<u8>,
    _credit: OwnedSemaphorePermit,
}
struct Pieces {
    message: Message,
    aux: u32,
    total: usize,
}

#[derive(Default)]
pub(super) struct Assembly(Option<Pieces>);
impl Assembly {
    pub(super) fn complete(&self) -> bool {
        self.0.is_none()
    }

    fn push(
        &mut self,
        budget: &Arc<Semaphore>,
        aux: u32,
        fin: bool,
        part: Option<Part>,
        data: Vec<u8>,
    ) -> Result<Option<Message>> {
        let pending = self.0.take();
        let reserve = |n: usize| {
            budget
                .clone()
                .try_acquire_many_owned(n as u32)
                .map_err(|_| host_rpc::Error::from("message_overflow"))
        };
        let Some(Part { offset, total }) = part else {
            if pending.is_some() {
                return Err("incomplete_message".into());
            }
            return Ok(Some(Message {
                _credit: reserve(data.len())?,
                data,
            }));
        };
        if total > MAX_MESSAGE
            || data.is_empty()
            || offset > total
            || data.len() > total - offset
            || (fin && offset + data.len() != total)
        {
            return Err("invalid_message_part".into());
        }
        let mut pieces = match pending {
            Some(p) if p.aux == aux && p.total == total && p.message.data.len() == offset => p,
            None if offset == 0 => Pieces {
                message: Message {
                    _credit: reserve(total)?,
                    data: Vec::with_capacity(total),
                },
                aux,
                total,
            },
            _ => return Err("invalid_message_part".into()),
        };
        pieces.message.data.extend_from_slice(&data);
        if pieces.message.data.len() == total {
            return Ok(Some(pieces.message));
        }
        self.0 = Some(pieces);
        Ok(None)
    }
}

// Exactly one reader may be selected. Until then receive credit, the
// payload and any trailing FIN all stay in the multiplexer.
pub(super) enum Reader {
    Workspace { discard: bool },
    Native(oneshot::Sender<MuxStream>),
    Body(oneshot::Sender<Body>, Direction),
}

pub(crate) enum Direction {
    Upload,
    LeasedUpload,
    Download,
}

pub(super) enum ReaderState {
    Waiting(oneshot::Sender<Reader>),
    Attached,
    Transfer,
}

impl ReaderState {
    pub(super) fn attach(&mut self, reader: Reader) -> Result<()> {
        if !matches!(self, Self::Waiting(_)) {
            return Err("already_attached".into());
        }
        let state = match reader {
            Reader::Body(_, Direction::Download | Direction::LeasedUpload) => Self::Transfer,
            _ => Self::Attached,
        };
        let Self::Waiting(sender) = std::mem::replace(self, state) else {
            unreachable!()
        };
        sender.send(reader).map_err(super::closed)
    }
}

// Returning from a transfer gives the bridge its original stream back for
// the HTTP response, including an upload's final receipt or early error.
pub(crate) struct Body {
    pub stream: Option<MuxStream>,
    pub completed: bool,
    release: Option<oneshot::Sender<(MuxStream, bool)>>,
}
impl Drop for Body {
    fn drop(&mut self) {
        if let (Some(stream), Some(release)) = (self.stream.take(), self.release.take()) {
            if let Err((stream, _)) = release.send((stream, self.completed)) {
                stream.cancel(CancelCode::Cancelled, "retired");
            }
        }
    }
}

async fn deliver(peer: &host_rpc::Peer, id: Id, key: Id, aux: u32, data: &[u8]) -> Result<()> {
    let mut op = json!({"op":"data","session":id,"stream":key,"aux":aux});
    if data.len() <= FRAGMENT {
        peer.call("network", op, data).await?;
    } else {
        for (i, bytes) in data.chunks(FRAGMENT).enumerate() {
            op["part"] = json!({"offset":i*FRAGMENT,"total":data.len()});
            peer.call("network", op.clone(), bytes).await?;
        }
    }
    Ok(())
}

impl Network {
    pub(super) fn assemble(
        &self,
        session: Id,
        key: Id,
        aux: u32,
        fin: bool,
        part: Option<Part>,
        data: Vec<u8>,
    ) -> Result<Option<(net_hublink::MuxStreamHandle, Message)>> {
        let mut state = self.state.lock().unwrap();
        let record = state.sessions.get_mut(&session).ok_or("session_closed")?;
        let stream = record.streams.get_mut(&key).ok_or("stream_closed")?;
        let Some(message) = stream
            .assembly
            .push(&record.assembling, aux, fin, part, data)?
        else {
            return Ok(None);
        };
        let download = stream.kind == net_hublink::StreamKind::Download;
        let handle = stream.control.clone();
        state.traffic.rpc(aux, message.data.len(), download);
        Ok(Some((handle, message)))
    }

    pub(crate) async fn body(&self, session: Id, key: Id, direction: Direction) -> Result<Body> {
        let (send, recv) = oneshot::channel();
        self.stream(session, key, |s| {
            if !s.lease.is_granted() {
                return Err("invalid_grant".into());
            }
            s.reader.attach(Reader::Body(send, direction))
        })?;
        recv.await.map_err(super::closed)
    }
    fn ready_peer(&self) -> Result<host_rpc::Peer> {
        let state = self.state.lock().unwrap();
        if !matches!(state.workspace, super::Workspace::Ready(_)) {
            return Err("workspace_restarting".into());
        }
        self.peer.current()
    }

    pub(super) fn register(
        &self,
        state: &mut super::State,
        id: Id,
        mut session: HublinkSession,
        registration: Option<super::Registration>,
    ) {
        let mux = session.mux.clone();
        let close_notified = Arc::new(AtomicBool::new(false));
        state.sessions.insert(
            id,
            Session {
                mux: mux.clone(),
                device: session.device_id.clone(),
                streams: Default::default(),
                assembling: Arc::new(Semaphore::new(2 * MAX_MESSAGE)),
                registration,
                close_notified: close_notified.clone(),
            },
        );
        let net = self.clone();
        tokio::spawn(async move {
            let messages = async {
                let reports = Arc::new(Semaphore::new(1));
                while let Some(bytes) = session.session_messages.recv().await {
                    let mut payload = bytes.as_ref();
                    if id == 0 && payload.first() == Some(&0) {
                        payload = &payload[1..];
                        match serde_json::from_slice::<Supervisor>(payload) {
                            Ok(Supervisor::Workspace { details: detailed }) => {
                                let Ok(permit) = reports.clone().try_acquire_owned() else {
                                    let _ = SupervisorEvent::WorkspaceBusy.send(&mux);
                                    continue;
                                };
                                let mux = mux.clone();
                                let net = net.clone();
                                tokio::spawn(async move {
                                    let _permit = permit;
                                    let report = if detailed {
                                        net.detailed_report().await
                                    } else {
                                        net.report()
                                    };
                                    let _ = SupervisorEvent::Workspace { report }.send(&mux);
                                });
                                continue;
                            }
                            Ok(Supervisor::RestartWorkspace { generation }) => {
                                if matches!(net.state.lock().unwrap().workspace, super::Workspace::Paused(current) if generation==current)
                                {
                                    (net.restart)();
                                }
                                continue;
                            }
                            Ok(Supervisor::Stop) => net.state.lock().unwrap().desktop_closed = true,
                            Err(_) => continue,
                        }
                    }
                    // Desktop startup arrives as a session message before
                    // the workspace is ready. A stream always needs a live
                    // router, including a desktop retry during startup.
                    let peer = if id == 0 {
                        net.peer.current()
                    } else {
                        net.ready_peer()
                    };
                    if let Ok(peer) = peer {
                        let _ = peer
                            .call("network", json!({"op":"message","session":id}), payload)
                            .await;
                    }
                }
            };
            let incoming = async {
                while let Some(stream) = session.incoming_streams.recv().await {
                    let Ok(peer) = net.ready_peer() else {
                        stream.cancel(CancelCode::Cancelled, "workspace_restarting");
                        continue;
                    };
                    let key = stream.id();
                    let (tx, rx) = oneshot::channel();
                    let control = stream.control_handle();
                    {
                        let mut state = net.state.lock().unwrap();
                        let revision = state.directory.revision();
                        if let Some(record) = state.sessions.get_mut(&id) {
                            record.streams.insert(
                                key,
                                Stream {
                                    lease: super::catalog::Lease::Pending(revision),
                                    viewer_frames: false,
                                    kind: stream.kind(),
                                    control: control.clone(),
                                    reader: ReaderState::Waiting(tx),
                                    assembly: Assembly::default(),
                                },
                            );
                        } else {
                            stream.cancel(CancelCode::Cancelled, "session_closed");
                            break;
                        }
                    }
                    let net = net.clone();
                    tokio::spawn(async move {
                        if net.receive(id, stream, rx, &peer).await.is_err() {
                            let reason = if peer.closed() || !net.peer.is_current(&peer) {
                                "workspace_restarting"
                            } else {
                                "workspace_closed"
                            };
                            control.cancel(CancelCode::Cancelled, reason);
                        }
                        net.release_viewers(id, key);
                        if let Some(record) = net.state.lock().unwrap().sessions.get_mut(&id) {
                            record.streams.remove(&key);
                        }
                    });
                }
            };
            tokio::select! {
                _=async{tokio::join!(messages,incoming);}=>{},
                _=mux.wait_closed()=>{}
            }
            let reason = mux.wait_closed().await;
            {
                let mut state = net.state.lock().unwrap();
                state.sessions.remove(&id);
                state.rtc.remove(&id);
                if id == 0 {
                    state.desktop_closed = true;
                }
            }
            if !close_notified.swap(true, Ordering::AcqRel) {
                let _ = net
                    .peer
                    .call(
                        "network",
                        json!({"op":"close","session":id,"reason":reason}),
                        &[],
                    )
                    .await;
            }
        });
    }

    async fn receive(
        &self,
        id: Id,
        mut stream: MuxStream,
        mut target: oneshot::Receiver<Reader>,
        peer: &host_rpc::Peer,
    ) -> Result<()> {
        let key = stream.id();
        let open = json!({"op":"open","session":id,"stream":key,"kind":stream.kind(),
            "sendLane":stream.send_lane(),"recvLane":stream.recv_lane(),"stats":super::stats(&self.session(id)?)});
        peer.call("network", open, stream.open_payload()).await?;
        let mut attached = false;
        let mut discard_chunks = false;
        loop {
            let event = if attached {
                stream.recv().await
            } else {
                tokio::select! {
                    choice=&mut target=>match choice {
                        Ok(Reader::Native(send))=>{stream.resume();return send.send(stream).map_err(|_|"stream_closed".into());},
                        Ok(Reader::Body(send,direction))=>{
                            let (release,restore)=oneshot::channel();
                            stream.resume();
                            let _=send.send(Body{stream:Some(stream),completed:false,release:Some(release)});
                            let (restored, completed)=restore.await.map_err(super::closed)?;
                            stream=restored;
                            // Only the granted data pump can outlive the handler.
                            // A committed upload is queried by lease on a fresh
                            // request. Never invent or replay its HTTP response.
                            let workspace_lost = peer.closed() || !self.peer.is_current(peer);
                            if !matches!(direction, Direction::Download) {
                                self.stream(id, key, |record| {
                                    record.reader = ReaderState::Attached;
                                    Ok(())
                                })?;
                                if workspace_lost {
                                    stream.cancel(CancelCode::Cancelled, "workspace_restarting");
                                    return Ok(());
                                }
                            } else if !completed && workspace_lost {
                                stream.cancel(CancelCode::Cancelled, "workspace_restarting");
                                return Ok(());
                            }
                            attached=true;
                            discard_chunks=true;
                            continue
                        }
                        Ok(Reader::Workspace{discard})=>{attached=true;discard_chunks=discard;continue},
                        Err(_)=>return Err("session_closed".into()),
                    },
                    event=stream.wait_terminal_while_unattached()=>event,
                }
            };
            match event {
                Some(StreamEvent::Message(m))
                    if discard_chunks && m.aux == net_hublink::AUX_CHUNK =>
                {
                    continue
                }
                Some(StreamEvent::Message(m)) => {
                    if discard_chunks && peer.closed() {
                        continue;
                    }
                    if self.viewer_input(id, key, &m) {
                        continue;
                    }
                    self.state.lock().unwrap().traffic.rpc(
                        m.aux,
                        m.data.len(),
                        stream.kind() == net_hublink::StreamKind::Upload,
                    );
                    let delivered = deliver(peer, id, key, m.aux, &m.data).await;
                    if delivered.is_err() && peer.closed() && discard_chunks {
                        continue;
                    }
                    delivered?;
                }
                Some(StreamEvent::End) if peer.closed() => {
                    stream.end();
                    break;
                }
                Some(StreamEvent::End) => {
                    peer.call(
                        "network",
                        json!({"op":"end","session":id,"stream":key}),
                        &[],
                    )
                    .await?;
                }
                Some(StreamEvent::Cancelled { code, reason }) => {
                    peer.call("network",json!({"op":"cancel","session":id,"stream":key,"code":code.as_u8(),"reason":reason}),&[]).await?;
                    break;
                }
                None => break,
            }
        }
        Ok(())
    }
}

#[cfg(test)]
#[tokio::test]
async fn desktop_retries_need_a_ready_router_but_startup_does_not() {
    use net_hublink::{
        memory_transport_pair, open_l1_only_session, MuxOptions, OpenStreamOptions, Role,
        StreamKind, HUBLINK_API_VERSION, HUBLINK_PROTO_VERSION,
    };
    use tokio::time::{timeout, Duration};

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
    let (a, b) = tokio::io::duplex(8192);
    let (peer, _inbox) = host_rpc::Peer::connect(a);
    let (_workspace, mut calls) = host_rpc::Peer::connect(b);
    net.bind(peer, 1);

    let connect = || {
        client
            .mux
            .open_stream(OpenStreamOptions {
                kind: StreamKind::Channel,
                ..Default::default()
            })
            .unwrap()
    };
    timeout(Duration::from_secs(5), async {
        client.mux.send_session_message(b"opaque startup").unwrap();
        let startup = calls.recv().await.unwrap();
        assert_eq!(startup.bytes, b"opaque startup");
        startup.request.unwrap().answer(Ok(json!(null).into()));

        let mut early = connect();
        tokio::select! {
            _ = calls.recv() => panic!("stream reached the workspace during startup"),
            event = early.recv() => assert!(matches!(event,
                Some(StreamEvent::Cancelled { reason, .. }) if reason == "workspace_restarting"
            )),
        }
        net.restored();
        let retry = connect();
        let open = calls.recv().await.unwrap();
        assert_eq!(open.value["stream"], retry.id());
        open.request.unwrap().answer(Ok(json!(null).into()));
    })
    .await
    .unwrap();
    net.shutdown();
}

#[cfg(all(test, unix))]
#[tokio::test]
async fn typescript_large_channel() {
    use super::Command;
    host_rpc::exercise("native-channel", async |peer, mut messages| {
        let budget = Arc::new(Semaphore::new(2 * MAX_MESSAGE));
        let mut assembly = Assembly::default();
        let mut finished = false;
        while let Some(message) = messages.recv().await {
            let request = message.request.unwrap();
            assert_eq!(request.method, "net");
            let op: Command = serde_json::from_value(message.value).unwrap();
            match op {
                Command::Desktop { .. } => {
                    peer.call(
                        "network",
                        json!({"op":"open","session":0,"stream":2,"kind":"channel",
                        "sendLane":"events","recvLane":"events","stats":{}}),
                        &[],
                    )
                    .await
                    .unwrap();
                }
                Command::Attach { .. } => (),
                Command::Send {
                    session,
                    stream,
                    aux,
                    fin,
                    part,
                } => {
                    assert!(!finished);
                    let assembled = assembly
                        .push(&budget, aux, fin, part, message.bytes)
                        .unwrap();
                    if let Some(body) = assembled {
                        deliver(&peer, session, stream, aux, &body.data)
                            .await
                            .unwrap();
                        if fin {
                            finished = true;
                            peer.call(
                                "network",
                                json!({"op":"end","session":session,"stream":stream}),
                                &[],
                            )
                            .await
                            .unwrap();
                        }
                    }
                }
                _ => panic!("unexpected channel operation"),
            }
            request.answer(Ok(serde_json::Value::Null.into()));
        }
        finished && assembly.complete() && budget.available_permits() == 2 * MAX_MESSAGE
    })
    .await;
}

#[cfg(test)]
#[tokio::test]
async fn download_body_drop_after_workspace_loss_cancels_unless_completed() {
    use super::catalog::{Binding, Command as CatalogCommand, Endpoint};
    use net_hublink::{
        memory_transport_pair, open_l1_only_session, MuxOptions, OpenStreamOptions, Role,
        StreamKind, StreamSendOptions, HUBLINK_API_VERSION, HUBLINK_PROTO_VERSION,
    };
    use tokio::time::{timeout, Duration};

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
    let mut server = link(b, Role::Responder);
    server.device_id = Some("dev-1".into());
    let net = Network::new("serve", || {});
    net.register(&mut net.state.lock().unwrap(), 1, server, None);

    let register_route = |net: &Network, seq: u64| {
        net.state
            .lock()
            .unwrap()
            .catalog(CatalogCommand::Register {
                binding: Binding::test("files", 1, seq),
                endpoints: vec![Endpoint::Route {
                    method: "GET".into(),
                    path: "/download".into(),
                }],
            })
            .unwrap();
    };
    let grant_stream = |net: &Network, seq: u64, stream_id: Id| {
        net.state
            .lock()
            .unwrap()
            .catalog(CatalogCommand::Grant {
                binding: Binding::test("files", 1, seq),
                endpoint: Endpoint::Route {
                    method: "GET".into(),
                    path: "/download".into(),
                },
                session: 1,
                stream: stream_id,
            })
            .unwrap();
    };

    // Case 1: Download fails (completed == false) after workspace loss -> client receives cancel immediately.
    let (p_a1, p_b1) = tokio::io::duplex(8192);
    let (peer1, _inbox1) = host_rpc::Peer::connect(p_a1);
    let (_ws1, mut calls1) = host_rpc::Peer::connect(p_b1);
    net.bind(peer1.clone(), 1);
    net.restored();
    register_route(&net, 1);

    let mut failed_stream = client
        .mux
        .open_stream(OpenStreamOptions {
            kind: StreamKind::Download,
            ..Default::default()
        })
        .unwrap();
    let open1 = calls1.recv().await.unwrap();
    open1.request.unwrap().answer(Ok(json!(null).into()));
    grant_stream(&net, 1, failed_stream.id());

    let body1 = net
        .body(1, failed_stream.id(), Direction::Download)
        .await
        .unwrap();
    peer1.close();
    net.retire();
    drop(body1); // completed == false

    let ev1 = timeout(Duration::from_secs(2), failed_stream.recv())
        .await
        .unwrap();
    assert!(matches!(
        ev1,
        Some(StreamEvent::Cancelled { reason, .. }) if reason == "workspace_restarting"
    ));

    // Case 2: Download finishes (completed == true with FIN) after workspace loss -> client receives clean End.
    let (p_a2, p_b2) = tokio::io::duplex(8192);
    let (peer2, _inbox2) = host_rpc::Peer::connect(p_a2);
    let (_ws2, mut calls2) = host_rpc::Peer::connect(p_b2);
    net.bind(peer2.clone(), 2);
    net.restored();
    register_route(&net, 2);

    let mut ok_stream = client
        .mux
        .open_stream(OpenStreamOptions {
            kind: StreamKind::Download,
            ..Default::default()
        })
        .unwrap();
    let open2 = calls2.recv().await.unwrap();
    open2.request.unwrap().answer(Ok(json!(null).into()));
    grant_stream(&net, 2, ok_stream.id());

    let mut body2 = net
        .body(1, ok_stream.id(), Direction::Download)
        .await
        .unwrap();
    peer2.close();
    net.retire();
    body2
        .stream
        .as_ref()
        .unwrap()
        .send(
            bytes::Bytes::from_static(b"done"),
            StreamSendOptions { aux: 0, fin: true },
        )
        .await
        .unwrap();
    body2.completed = true;
    drop(body2);
    ok_stream.end();

    let msg = timeout(Duration::from_secs(2), ok_stream.recv())
        .await
        .unwrap();
    assert!(matches!(msg, Some(StreamEvent::Message(m)) if m.data.as_ref() == b"done"));
    let end = timeout(Duration::from_secs(2), ok_stream.recv())
        .await
        .unwrap();
    assert!(matches!(end, Some(StreamEvent::End)));

    net.shutdown();
}
