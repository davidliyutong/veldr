//! The service owns the transports and all flow credit. A workspace can
//! authorize a pending connection, but cannot supply its transport identity
//! or turn a relayed request into a local management command.
mod catalog;
mod ingress;
mod machine;
mod rtc;
mod streams;
mod workspace;

use bytes::Bytes;
use host_rpc::{Error, Peer, Reply, Request};
use net_hublink::{
    CancelCode, L0Transport, Multiplexer, MuxOptions, MuxStreamHandle, Role, StreamSendOptions,
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet},
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::sync::oneshot;
use tokio_util::sync::CancellationToken;

type Result<T> = std::result::Result<T, Error>;
type Id = u32;

#[derive(Deserialize)]
#[serde(
    tag = "op",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum Command {
    Desktop {
        max_message: usize,
    },
    Wss {
        listener: Id,
        host: String,
        port: u16,
        path: String,
        cert: String,
        key: String,
        max_connections: usize,
        limits: ingress::Limits,
    },
    #[cfg(unix)]
    Socket {
        listener: Id,
        path: String,
        limit: usize,
    },
    Stop {
        listener: Id,
    },
    Accept {
        session: Id,
        config: ingress::Accept,
    },
    Revoke {
        device: String,
        grace_ms: u64,
    },
    Message {
        session: Id,
    },
    Close {
        session: Id,
        reason: String,
    },
    Ping {
        session: Id,
        timeout_ms: u64,
    },
    Goaway {
        session: Id,
        code: u16,
        reason: String,
        grace_ms: u64,
    },
    Attach {
        discard: bool,
        session: Id,
        stream: Id,
    },
    Send {
        session: Id,
        stream: Id,
        aux: u32,
        fin: bool,
        part: Option<streams::Part>,
    },
    End {
        session: Id,
        stream: Id,
    },
    Cancel {
        session: Id,
        stream: Id,
        code: u8,
        reason: String,
    },
    Pause {
        session: Id,
        stream: Id,
        bypass: bool,
    },
    Resume {
        session: Id,
        stream: Id,
    },
}

struct Stream {
    lease: catalog::Lease,
    kind: net_hublink::StreamKind,
    control: MuxStreamHandle,
    reader: streams::ReaderState,
    assembly: streams::Assembly,
}

struct Session {
    mux: Multiplexer,
    device: Option<String>,
    streams: HashMap<Id, Stream>,
    assembling: Arc<tokio::sync::Semaphore>,
    registration: Option<Registration>,
}

struct Pending {
    wire: L0Transport,
    remote: Option<String>,
    relayed: bool,
    listener: Id,
    stop: CancellationToken,
}

struct Registration {
    listener: Id,
    remote: Option<String>,
    relayed: bool,
    metadata: Value,
}

#[derive(PartialEq)]
enum ListenerIdentity {
    Rtc(String),
    #[cfg(unix)]
    Socket(String),
    Wss {
        digest: String,
        port: u16,
    },
}

enum Listener {
    Wss {
        stop: CancellationToken,
        done: oneshot::Receiver<()>,
    },
    #[cfg(unix)]
    Socket(net_hublink::socket::Binding),
}

#[derive(Default, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct Traffic {
    uploads: u64,
    downloads: u64,
    copies: u64,
    viewer_input: u64,
    viewer_output: u64,
    forward: u64,
    workspace_chunks: u64,
    workspace_chunk_bytes: u64,
    workspace_binary: u64,
    workspace_binary_bytes: u64,
    control: u64,
    control_bytes: u64,
}
impl Traffic {
    fn rpc(&mut self, aux: u32, n: usize, body: bool) {
        let (calls, bytes) = match aux {
            net_hublink::AUX_CHUNK if body => {
                (&mut self.workspace_chunks, &mut self.workspace_chunk_bytes)
            }
            2 => (&mut self.workspace_binary, &mut self.workspace_binary_bytes),
            _ => (&mut self.control, &mut self.control_bytes),
        };
        *calls += 1;
        *bytes += n as u64;
    }
}
#[derive(Clone, Copy, Default)]
enum Workspace {
    #[default]
    Starting,
    Restoring(u32),
    Ready(u32),
    Paused(u64),
}

#[derive(Default)]
struct State {
    directory: catalog::Directory,
    traffic: Traffic,
    next: Id,
    stdio_available: bool,
    desktop_start: Option<Bytes>,
    desktop_closed: bool,
    recoverable: HashMap<Id, ListenerIdentity>,
    claimed: HashMap<Id, ListenerIdentity>,
    workspace: Workspace,
    listeners: HashMap<Id, Listener>,
    pending: HashMap<Id, Pending>,
    sessions: HashMap<Id, Session>,
    frozen: HashSet<String>,
    machines: machine::Machines,
    rtc: HashMap<Id, rtc::Signal>,
}

impl State {
    fn withdraw(&mut self, id: Id) -> Option<oneshot::Receiver<()>> {
        for session in self
            .sessions
            .values()
            .filter(|s| s.registration.as_ref().is_some_and(|r| r.listener == id))
        {
            session.mux.close("unpublished");
        }
        if let Some(Listener::Wss { stop, done }) = self.listeners.remove(&id) {
            stop.cancel();
            return Some(done);
        }
        None
    }
}

pub(super) struct Operation(Action);

enum Action {
    Catalog(catalog::Command),
    Net(Command),
    Machine(machine::Command),
    Loopback(machine::loopback::Command),
    Rtc(rtc::Command),
}

impl Operation {
    pub(super) fn desktop_bootstrap(&self) -> bool {
        matches!(
            self.0,
            Action::Net(
                Command::Desktop { .. }
                    | Command::Message { session: 0 }
                    | Command::Close { session: 0, .. }
            )
        )
    }

    pub(super) fn decode(name: &str, value: Value) -> Result<Self> {
        Ok(Self(match name {
            "catalog" => Action::Catalog(serde_json::from_value(value).map_err(bad_params)?),
            "net" => Action::Net(serde_json::from_value(value).map_err(bad_params)?),
            "loopback" => Action::Loopback(serde_json::from_value(value).map_err(bad_params)?),
            "machine" => Action::Machine(serde_json::from_value(value).map_err(bad_params)?),
            "rtc" => Action::Rtc(serde_json::from_value(value).map_err(bad_params)?),
            _ => return Err("method_not_found".into()),
        }))
    }
}

#[derive(Clone)]
pub(super) struct Network {
    state: Arc<Mutex<State>>,
    peer: workspace::Workspace,
    ready: tokio::sync::watch::Sender<()>,
    service: bool,
}

fn stats(mux: &Multiplexer) -> Value {
    let s = mux.stats();
    let lanes =
        |[control, events, bulk]: [u64; 3]| json!({"control":control,"events":events,"bulk":bulk});
    json!({"openStreams":s.open_streams,"openingStreams":s.opening_streams,"sessionRecvBytes":s.session_recv_bytes,
        "sessionReassemblyBytes":s.session_reassembly_bytes,"peakSessionBytes":s.peak_session_bytes,
        "peakStreamBytes":s.peak_stream_bytes,"maxSessionBytes":s.max_session_bytes,"maxStreamBytes":s.max_stream_bytes,
        "framesSent":lanes(s.frames_sent),"framesRecv":lanes(s.frames_recv)})
}

fn bad_params(_: impl std::fmt::Display) -> Error {
    "bad_params".into()
}
fn closed<T>(_: T) -> Error {
    "stream_closed".into()
}
fn listen_error(e: impl std::fmt::Display) -> Error {
    let reason = e.to_string();
    if reason == "EADDRINUSE" {
        return "EADDRINUSE".into();
    }
    Error {
        code: "listen_failed".into(),
        detail: reason.into(),
    }
}

impl Network {
    pub fn new(role: &str) -> Self {
        Self {
            peer: workspace::Workspace::default(),
            ready: tokio::sync::watch::channel(()).0,
            state: Arc::new(Mutex::new(State {
                stdio_available: role == "desktop",
                ..State::default()
            })),
            service: matches!(role, "desktop" | "serve"),
        }
    }

    pub fn bind(&self, peer: Peer, pid: u32) {
        {
            let mut state = self.state.lock().unwrap();
            state.workspace = Workspace::Restoring(pid);
            // The previous database writer has drained. Handshakes must
            // now use the new owner's committed pairing snapshot.
            state.frozen.clear();
        }
        self.peer.bind(peer);
    }

    pub fn freeze_device(&self, device: &str, grace_ms: u64) {
        let mut state = self.state.lock().unwrap();
        state.frozen.insert(device.to_owned());
        // Take the handles out of admission before the RPC replies.
        // A concurrent signaling close must not preempt GOAWAY.
        let State { sessions, rtc, .. } = &mut *state;
        sessions.retain(|id, session| {
            if session.device.as_deref() != Some(device) {
                return true;
            }
            rtc.remove(id);
            session
                .mux
                .revoke("device_revoked", Duration::from_millis(grace_ms.min(1000)));
            false
        });
    }

    pub fn retire(&self) {
        self.peer.retire();
        let mut state = self.state.lock().unwrap();
        state.workspace = Workspace::Starting;
        state.directory.reset();
        state.rtc.clear();
        let current = std::mem::take(&mut state.claimed);
        state.recoverable.extend(current);
        for pending in state.pending.drain().map(|(_, pending)| pending) {
            pending.stop.cancel();
            pending.wire.sender.close("workspace_replaced");
        }
        for (id, s) in &state.sessions {
            if *id != 0 && s.device.is_none() {
                s.mux.close("pairing_ended");
                continue;
            }
            // Only a native reader with a completed grant can outlive its
            // workspace. In particular, do not strand unopened streams or
            // carry a pending write, subscription or forward into the next one.
            for (key, stream) in &s.streams {
                if !matches!(stream.reader, streams::ReaderState::Download)
                    && !state.machines.live_viewer(*id, *key)
                {
                    stream
                        .control
                        .cancel(CancelCode::Cancelled, "workspace_replaced");
                }
            }
        }
        drop(state);
        self.suspend_machines();
    }

    pub fn restored(&self) {
        self.expire_unclaimed();
        let mut state = self.state.lock().unwrap();
        let Workspace::Restoring(pid) = state.workspace else {
            return;
        };
        state.workspace = Workspace::Ready(pid);
        for (id, _) in std::mem::take(&mut state.recoverable) {
            state.withdraw(id);
        }
        drop(state);
        self.ready.send_replace(());
    }

    pub fn shutdown(&self) {
        let mut state = self.state.lock().unwrap();
        for (_, listener) in state.listeners.drain() {
            match listener {
                Listener::Wss { stop, .. } => stop.cancel(),
                #[cfg(unix)]
                Listener::Socket(binding) => drop(binding),
            }
        }
        for session in state.sessions.values() {
            session.mux.close("service_stopped");
        }
        state.machines.shutdown();
    }

    pub fn desktop_closed(&self) -> bool {
        self.state.lock().unwrap().desktop_closed
    }

    pub fn pause_workspace(&self, generation: u64) {
        let mut state = self.state.lock().unwrap();
        state.workspace = Workspace::Paused(generation);
        if let Some(desktop) = state.sessions.get(&0) {
            let _ = desktop.mux.send_session_message(
                json!({"t":"workspacePaused","generation":generation})
                    .to_string()
                    .as_bytes(),
            );
        }
    }

    pub fn resume_workspace(&self) {
        self.state.lock().unwrap().workspace = Workspace::Starting;
    }

    fn report(&self) -> Value {
        let state = self.state.lock().unwrap();
        let sessions = state
            .sessions
            .values()
            .map(|s| stats(&s.mux))
            .collect::<Vec<_>>();
        let (status, pid) = match state.workspace {
            Workspace::Starting => ("starting", None),
            Workspace::Restoring(pid) => ("starting", Some(pid)),
            Workspace::Ready(pid) => ("ready", Some(pid)),
            Workspace::Paused(_) => ("paused", None),
        };
        json!({"ok":true,"pid":std::process::id(),"workspace":pid,"state":status,
          "bindings":state.directory.count(),"traffic":state.traffic,"sessions":sessions,"machines":state.machines.connected_count()})
    }

    fn reconnect_desktop(&self) -> Result<()> {
        let start = self
            .state
            .lock()
            .unwrap()
            .desktop_start
            .clone()
            .ok_or("invalid_role")?;
        let peer = self.peer.current()?;
        tokio::spawn(async move {
            let _ = peer
                .call("network", json!({"op":"message","session":0}), &start)
                .await;
        });
        Ok(())
    }

    pub(super) fn handle(&self, request: Request, op: Operation, data: Vec<u8>) {
        if !self.service {
            request.answer(Err("service_unavailable".into()));
            return;
        }
        match op.0 {
            Action::Catalog(cmd) => {
                let reply = self.state.lock().unwrap().catalog(cmd);
                request.answer(reply.map(|_| Value::Null.into()));
            }
            Action::Net(cmd) => self.command(cmd, request, data),
            Action::Machine(cmd) => self.machine(request, cmd, data),
            Action::Loopback(cmd) => self.loopback(cmd, request),
            Action::Rtc(cmd) => self.rtc(request, cmd, data),
        }
    }

    fn session(&self, id: Id) -> Result<Multiplexer> {
        self.state
            .lock()
            .unwrap()
            .sessions
            .get(&id)
            .map(|s| s.mux.clone())
            .ok_or("session_closed".into())
    }

    fn stream<T>(
        &self,
        session: Id,
        id: Id,
        op: impl FnOnce(&mut Stream) -> Result<T>,
    ) -> Result<T> {
        let mut state = self.state.lock().unwrap();
        let session = state.sessions.get_mut(&session).ok_or("session_closed")?;
        op(session.streams.get_mut(&id).ok_or("stream_closed")?)
    }

    fn take_desktop(&self, max_message: usize) -> Result<()> {
        let first = std::mem::take(&mut self.state.lock().unwrap().stdio_available);
        if !first {
            return self.reconnect_desktop();
        }
        let mut mux = MuxOptions::new(Role::Responder, true);
        mux.max_frame_bytes = net_hublink::MAX_WIRE_FRAME;
        mux.max_message_bytes = max_message;
        mux.initial_stream_window = 4 << 20;
        mux.bulk_stream_window = 8 << 20;
        mux.single_pipe_bulk_burst = 1;
        mux.max_stream_recv_bytes = max_message;
        mux.max_session_reassembly_bytes = max_message;
        mux.max_session_recv_bytes = max_message.checked_mul(2).ok_or("bad_params")?;
        #[cfg(unix)]
        let stdio = net_hublink::stdio::transport().map_err(listen_error)?;
        #[cfg(windows)]
        let stdio = net_hublink::spawn_byte_stream_transport(
            tokio::io::stdin(),
            tokio::io::stdout(),
            net_hublink::ByteStreamOptions::new(net_hublink::TransportKind::Stdio),
        )
        .map_err(listen_error)?;
        let link = net_hublink::open_l1_only_session(
            stdio,
            mux,
            net_hublink::HUBLINK_PROTO_VERSION,
            net_hublink::HUBLINK_API_VERSION,
            vec![],
        )
        .map_err(closed)?;
        self.register(0, link, None);
        Ok(())
    }

    // Apply nonblocking operations in RPC arrival order. I/O that can wait
    // for the peer must leave the dispatcher free to handle reverse calls.
    fn command(&self, op: Command, request: Request, data: Vec<u8>) {
        use Command::*;
        let result = match op {
            Desktop { max_message } => self.take_desktop(max_message),
            Wss {
                listener,
                host,
                port,
                path,
                cert,
                key,
                max_connections,
                limits,
            } => {
                let options = net_wss::Listen {
                    host,
                    port,
                    path,
                    cert: cert.into_bytes(),
                    key: key.into_bytes(),
                    max_connections,
                    limits: limits.into(),
                };
                let net = self.clone();
                tokio::spawn(async move {
                    request.answer(net.wss(listener, options).await);
                });
                return;
            }
            #[cfg(unix)]
            Socket {
                listener,
                path,
                limit,
            } => {
                request.answer(self.socket(listener, &path, limit));
                return;
            }
            Stop { listener } => {
                let binding = {
                    let mut state = self.state.lock().unwrap();
                    state.claimed.remove(&listener);
                    state.listeners.remove(&listener)
                };
                match binding {
                    Some(Listener::Wss { stop, done }) => {
                        stop.cancel();
                        tokio::spawn(async move {
                            let _ = done.await;
                            request.answer(Ok(Value::Null.into()));
                        });
                        return;
                    }
                    #[cfg(unix)]
                    Some(Listener::Socket(binding)) => drop(binding),
                    None => (),
                }
                Ok(())
            }
            Accept { session, config } => {
                let net = self.clone();
                let wire = net.state.lock().unwrap().pending.remove(&session);
                tokio::spawn(async move {
                    request.answer(net.handshake(session, wire, config, data).await);
                });
                return;
            }
            Revoke { device, grace_ms } => {
                self.freeze_device(&device, grace_ms);
                Ok(())
            }
            Message { session } => self
                .session(session)
                .and_then(|mux| mux.send_session_message(&data).map_err(closed)),
            Close { session, reason } => self.session(session).map(|mux| mux.close(&reason)),
            Goaway {
                session,
                code,
                reason,
                grace_ms,
            } => self
                .session(session)
                .map(|mux| mux.goaway(code, &reason, Duration::from_millis(grace_ms))),
            Ping {
                session,
                timeout_ms,
            } => {
                let mux = self.session(session);
                tokio::spawn(async move {
                    let result = async {
                        let d = mux?
                            .ping(&data, Duration::from_millis(timeout_ms))
                            .await
                            .map_err(closed)?;
                        Ok(json!(d.as_secs_f64() * 1000.0).into())
                    }
                    .await;
                    request.answer(result);
                });
                return;
            }
            Attach {
                session,
                stream,
                discard,
            } => self.stream(session, stream, |s| {
                s.reader.attach(streams::Reader::Workspace { discard })
            }),
            Send {
                session,
                stream,
                aux,
                fin,
                part,
            } => {
                let (handle, message) = match self.assemble(session, stream, aux, fin, part, data) {
                    Ok(Some(message)) => message,
                    Ok(None) => return request.answer(Ok(Value::Null.into())),
                    Err(error) => return request.answer(Err(error)),
                };
                tokio::spawn(async move {
                    let result = async {
                        handle
                            .send(Bytes::from(message.data), StreamSendOptions { fin, aux })
                            .await
                            .map_err(closed)?;
                        Ok(Value::Null.into())
                    }
                    .await;
                    request.answer(result);
                });
                return;
            }
            End { session, stream } => self.stream(session, stream, |s| {
                if !s.assembly.complete() {
                    s.control.cancel(CancelCode::Overflow, "incomplete_message");
                    return Err("incomplete_message".into());
                }
                s.control.end();
                Ok(())
            }),
            Cancel {
                session,
                stream,
                code,
                reason,
            } => self.stream(session, stream, |s| {
                s.control.cancel(CancelCode::from_u8(code), &reason);
                Ok(())
            }),
            Pause {
                session,
                stream,
                bypass,
            } => self.stream(session, stream, |s| {
                s.control
                    .pause(bypass.then(net_hublink::bridge_control_bypass));
                Ok(())
            }),
            Resume { session, stream } => self.stream(session, stream, |s| {
                s.control.resume();
                Ok(())
            }),
        };
        request.answer(result.map(|_| Value::Null.into()));
    }
}
