use super::{Id, Network, Result, Session, Stream};
use net_hublink::{CancelCode, HublinkSession, MuxStream, StreamEvent};
use serde_json::json;
use std::sync::Arc;
use tokio::sync::{oneshot, OwnedSemaphorePermit, Semaphore};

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

pub(in crate::network) enum Direction {
    Upload,
    Download,
}

pub(super) enum ReaderState {
    Waiting(oneshot::Sender<Reader>),
    Attached,
    Download,
}

impl ReaderState {
    pub(super) fn attach(&mut self, reader: Reader) -> Result<()> {
        if !matches!(self, Self::Waiting(_)) {
            return Err("already_attached".into());
        }
        let state = match reader {
            Reader::Body(_, Direction::Download) => Self::Download,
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
pub(in crate::network) struct Body {
    pub stream: Option<MuxStream>,
    release: Option<oneshot::Sender<MuxStream>>,
}
impl Drop for Body {
    fn drop(&mut self) {
        if let (Some(stream), Some(release)) = (self.stream.take(), self.release.take()) {
            if let Err(stream) = release.send(stream) {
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

    pub(in crate::network) async fn body(
        &self,
        session: Id,
        key: Id,
        direction: Direction,
    ) -> Result<Body> {
        let (send, recv) = oneshot::channel();
        self.stream(session, key, |s| {
            s.reader.attach(Reader::Body(send, direction))
        })?;
        recv.await.map_err(super::closed)
    }
    pub(super) fn register(
        &self,
        id: Id,
        mut session: HublinkSession,
        registration: Option<super::Registration>,
    ) {
        let mux = session.mux.clone();
        let mut state = self.state.lock().unwrap();
        if session
            .device_id
            .as_ref()
            .is_some_and(|id| state.frozen.contains(id))
        {
            session.close("device_revoked");
            return;
        }
        state.sessions.insert(
            id,
            Session {
                mux: mux.clone(),
                device: session.device_id.clone(),
                streams: Default::default(),
                assembling: Arc::new(Semaphore::new(2 * MAX_MESSAGE)),
                registration,
            },
        );
        drop(state);
        let net = self.clone();
        tokio::spawn(async move {
            let messages = async {
                let reports = Arc::new(Semaphore::new(1));
                while let Some(bytes) = session.session_messages.recv().await {
                    if id == 0 {
                        if let Ok(message) = serde_json::from_slice::<serde_json::Value>(&bytes) {
                            if message["t"] == "workspace" {
                                let detailed = message["details"] == true;
                                let Ok(permit) = reports.clone().try_acquire_owned() else {
                                    let _ = mux.send_session_message(br#"{"t":"workspaceBusy"}"#);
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
                                    let _ = mux.send_session_message(
                                        json!({"t":"workspace","report":report})
                                            .to_string()
                                            .as_bytes(),
                                    );
                                });
                                continue;
                            }
                            let mut state = net.state.lock().unwrap();
                            if message["t"] == "start" && state.desktop_start.is_none() {
                                state.desktop_start = Some(bytes.clone());
                            }
                            if message["t"] == "restartWorkspace" {
                                if matches!(state.workspace, super::Workspace::Paused(generation)
                                    if message["generation"].as_u64() == Some(generation))
                                {
                                    crate::hub::restart_workspace();
                                }
                                continue;
                            }
                            if message["t"] == "stop" {
                                state.desktop_closed = true;
                            }
                        }
                    }
                    let _ = net
                        .peer
                        .call("network", json!({"op":"message","session":id}), &bytes)
                        .await;
                }
            };
            let incoming = async {
                while let Some(stream) = session.incoming_streams.recv().await {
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
                        if net.receive(id, stream, rx).await.is_err() {
                            control.cancel(CancelCode::Cancelled, "workspace_closed");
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
            let _ = net
                .peer
                .call(
                    "network",
                    json!({"op":"close","session":id,"reason":reason}),
                    &[],
                )
                .await;
        });
    }

    async fn receive(
        &self,
        id: Id,
        mut stream: MuxStream,
        mut target: oneshot::Receiver<Reader>,
    ) -> Result<()> {
        let key = stream.id();
        let mut ready = self.ready.subscribe();
        let mut peer = self.peer.current()?;
        let mut open = json!({"op":"open","session":id,"stream":key,"kind":stream.kind(),
            "sendLane":stream.send_lane(),"recvLane":stream.recv_lane(),"stats":super::stats(&self.session(id)?)});
        peer.call("network", open.clone(), stream.open_payload())
            .await?;
        let mut attached = false;
        let mut discard_chunks = false;
        loop {
            let event = if attached {
                tokio::select! {
                    biased;
                    _ = ready.changed(), if stream.kind() == net_hublink::StreamKind::Channel => {
                        if !peer.closed() { continue; }
                        // Restore just the control endpoint. The wire and viewer
                        // pumps remain single-owner. Recheck all new requests
                        // through the replacement workspace's route directory.
                        let current = self.peer.current()?;
                        let snapshot = {
                            let mut state = self.state.lock().unwrap();
                            let revision = state.directory.revision();
                            let views = state.machines.viewer_snapshot(id,key);
                            let saved = state.sessions.get_mut(&id).and_then(|s|s.streams.get_mut(&key)).ok_or("stream_closed")?;
                            if views.is_empty() {return Err("viewers_ended".into());}
                            saved.lease = super::catalog::Lease::Pending(revision);
                            saved.assembly = Assembly::default();
                            views
                        };
                        open["viewers"] = snapshot.into();
                        current.call("network",open.clone(),stream.open_payload()).await?;
                        peer = current;
                        continue;
                    }
                    message = stream.recv() => message,
                }
            } else {
                tokio::select! {
                    choice=&mut target=>match choice {
                        Ok(Reader::Native(send))=>{stream.resume();return send.send(stream).map_err(|_|"stream_closed".into());},
                        Ok(Reader::Body(send,_))=>{
                            let (release,restore)=oneshot::channel();
                            stream.resume();
                            let _=send.send(Body{stream:Some(stream),release:Some(release)});
                            stream=restore.await.map_err(super::closed)?;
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
                    if peer.closed() && self.has_viewers(id, key) {
                        // A client can have a non-idempotent request in flight
                        // even while every recovery slot is exhausted.
                        if m.aux == super::machine::TERMINAL_TEXT && m.data.len() <= 1 << 20 {
                            if let Ok(request) =
                                serde_json::from_slice::<serde_json::Value>(&m.data)
                            {
                                if let Some(rid) = request["rid"].as_u64() {
                                    let reply =
                                        json!({"t":"res","rid":rid,"error":{"kind":"unavailable"}});
                                    stream
                                        .control_handle()
                                        .send(
                                            reply.to_string().into(),
                                            net_hublink::StreamSendOptions {
                                                fin: false,
                                                aux: super::machine::TERMINAL_TEXT,
                                            },
                                        )
                                        .await
                                        .map_err(super::closed)?;
                                }
                            }
                        }
                        continue;
                    }

                    self.state.lock().unwrap().traffic.rpc(
                        m.aux,
                        m.data.len(),
                        stream.kind() == net_hublink::StreamKind::Upload,
                    );
                    let delivered = deliver(&peer, id, key, m.aux, &m.data).await;
                    if delivered.is_err()
                        && peer.closed()
                        && (self.has_viewers(id, key) || discard_chunks)
                    {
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

#[cfg(all(test, unix))]
#[tokio::test]
async fn typescript_large_channel() {
    use super::Command;
    crate::hub::rpc::exercise("native-channel", async |peer, mut messages| {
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
