//! The workspace negotiates each viewer and grants a framed channel.
//! Preserve bytes already buffered past the reply and wait for Play
//! before delivering data in either direction.
use super::{empty, Channel, Id, Network, Reply, Result};
use bytes::{BufMut, Bytes, BytesMut};
use net_hublink::{InboundMessage, MuxStreamHandle, StreamSendOptions};
use serde::Deserialize;
use serde_json::json;
use std::{
    collections::HashMap,
    sync::{
        atomic::{AtomicU32, Ordering},
        Arc,
    },
    time::{Duration, Instant},
};
use tokio::{
    io::{self, AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt},
    sync::{mpsc, watch, OwnedSemaphorePermit, Semaphore},
    time::timeout,
};
use tokio_util::sync::CancellationToken;

const MAX_FRAME: usize = 16 << 20;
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
    payload: Bytes,
    _permit: OwnedSemaphorePermit,
}

struct View {
    route: Route,
    state: watch::Sender<Phase>,
    stop: CancellationToken,
    observe: bool,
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
    pub(super) fn retire(&self) {
        for view in self.views.values() {
            view.stop.cancel();
        }
    }
    pub(crate) fn release(&self, session: Id, stream: Id) {
        for view in self.views.values() {
            if (view.route.0, view.route.1) == (session, stream) {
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
    stop: CancellationToken,
    net: Network,
}
impl Viewer {
    async fn run(mut self, wire: Channel) -> net_machine::Result<Option<String>> {
        let mut input = wire.input.into_inner();
        let mut output = wire.output.into_inner();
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
            Ok::<_, Box<dyn std::error::Error + Send + Sync>>(None)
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
        let link = self.stream(session, stream, |s| {
            if s.kind != net_hublink::StreamKind::Channel {
                return Err("invalid_view".into());
            }
            s.viewer_frames = true;
            Ok(s.control.clone())
        })?;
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
                    observe: grant.observe,
                    automatic: grant.automatic,
                    tx,
                    budget: Arc::new(Semaphore::new(MAX_FRAME + 128)),
                },
            );
            Ok(id)
        })?;
        let job = Viewer {
            id,
            viewer,
            channel: grant.source.get(),
            link,
            phase,
            rx,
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
            match action {
                Action::Play if *view.state.borrow() == Phase::Pending => {
                    view.state.send_replace(Phase::Live);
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
                    view.push(FOCUS, Bytes::from(vec![u8::from(focused)]))
                }
                Action::Facts if !view.observe && data.len() <= 64 << 10 => view.push(FACTS, data),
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
        let state = self.state.lock().unwrap();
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
        let registry = &state.machines.viewers;
        let Some(view) = registry
            .routes
            .get(&(session, stream, viewer))
            .and_then(|id| registry.views.get(id))
        else {
            return true;
        };
        if *view.state.borrow() != Phase::Live {
            return true;
        }
        let kind = message.data[4];
        let payload = message.data.slice(5..);
        match kind {
            CREDIT if payload.len() == 4 => view.push(kind, payload),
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
