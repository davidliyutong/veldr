//! Hub-side machine connections. Only read the agentproto reply line before
//! the workspace chooses an application reader or a native handoff. Bytes
//! read ahead by BufReader stay with the same receive half during handoff.
use super::{bad_params, closed, streams, Id, Network, Reply, Request, Result};
use net_machine::{MachineStream, Mux};
mod http;
pub(super) mod loopback;
mod viewer;
use net_quic::{parse_spki_sha256, DialConfig, QuicIdentity, QuicSession};
use net_yamux::YamuxSession;
use serde::Deserialize;
use serde_json::{json, Value};
use std::{collections::HashMap, sync::Arc, time::Duration};
use tokio::{
    io::{self, AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader, ReadHalf, WriteHalf},
    sync::{oneshot, Mutex},
    time::timeout,
};
use tokio_util::sync::CancellationToken;

type Socket = Box<dyn MachineStream>;
type Input = BufReader<ReadHalf<Socket>>;
type Output = WriteHalf<Socket>;

struct Channel {
    machine: Id,
    input: Mutex<Input>,
    output: Mutex<Output>,
    stop: CancellationToken,
}

struct Connected {
    identity: String,
    adopted: bool,
    draining: bool,
    mux: Mux,
    stop: CancellationToken,
}
enum Dial {
    Ready(Connected),
    Negotiating(QuicIdentity),
    Connecting(Arc<CancellationToken>),
}

struct DialGuard {
    net: Network,
    machine: Id,
    stop: Arc<CancellationToken>,
    armed: bool,
}

impl DialGuard {
    fn disarm(&mut self) {
        self.armed = false;
    }
}

impl Drop for DialGuard {
    fn drop(&mut self) {
        if !self.armed {
            return;
        }
        let _ = self.net.machines(|m| {
            if matches!(
                m.dials.get(&self.machine),
                Some(Dial::Connecting(s)) if Arc::ptr_eq(s, &self.stop)
            ) {
                m.dials.remove(&self.machine);
            }
            Ok(())
        });
        self.stop.cancel();
    }
}

#[derive(Default)]
pub(super) struct Machines {
    next: Id,
    highest: Id,
    dials: HashMap<Id, Dial>,
    streams: HashMap<Id, Arc<Channel>>,
    viewers: viewer::Registry,
    loopbacks: HashMap<Id, loopback::Grant>,
    expire_cancel: CancellationToken,
}

#[derive(Deserialize)]
#[serde(
    tag = "op",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub(super) enum Command {
    TryAdopt {
        identity: String,
    },
    Drain {
        machine: Id,
    },
    Start {
        identity: String,
        machine: Id,
        executable: String,
        args: Vec<String>,
        env: HashMap<String, String>,
        cwd: Option<String>,
    },
    Identity {
        machine: Id,
    },
    Dial {
        identity: String,
        machine: Id,
        addr: String,
        peer_spki_sha256: String,
        token: String,
        timeout_ms: u64,
    },
    Close {
        machine: Id,
    },
    Open {
        machine: Id,
    },
    Accept {
        machine: Id,
    },
    Ping {
        machine: Id,
        timeout_ms: u64,
    },
    Line {
        channel: Id,
        max: usize,
    },
    Read {
        channel: Id,
        exact: Option<usize>,
    },
    Write {
        channel: Id,
    },
    Finish {
        channel: Id,
    },
    Reset {
        channel: Id,
    },
    AttachView {
        session: Id,
        stream: Id,
        channel: Id,
        viewer: Id,
        grant: viewer::Grant,
    },
    ControlView {
        view: Id,
        action: viewer::Action,
    },
    Upload {
        session: Id,
        stream: Id,
        channel: Id,
        limit: u64,
        declared: Option<u64>,
        leased: bool,
    },
    Download {
        session: Id,
        stream: Id,
        channel: Id,
        length: Option<u64>,
    },
    Copy {
        channel: Id,
        destination: Id,
        length: u64,
        limit: u64,
    },
    Forward {
        session: Id,
        stream: Id,
        channel: Id,
    },
}

impl Machines {
    pub(super) fn withdraw_forwards(&mut self, serial: u64) {
        self.loopbacks.retain(|_, g| g.serial != serial);
    }
    pub(super) fn shutdown(&mut self) {
        self.expire_cancel.cancel();
        self.loopbacks.clear();
        self.viewers.retire();
        for (_, dial) in self.dials.drain() {
            match dial {
                Dial::Ready(c) => {
                    c.stop.cancel();
                    c.mux.close();
                }
                Dial::Connecting(stop) => stop.cancel(),
                Dial::Negotiating(_) => (),
            }
        }
    }
    pub(super) fn routes(&self) -> Vec<(Id, Mux)> {
        self.dials
            .iter()
            .filter_map(|(&id, dial)| match dial {
                Dial::Ready(c) if c.adopted => Some((id, c.mux.clone())),
                _ => None,
            })
            .take(32)
            .collect()
    }
    pub(super) fn connected_count(&self) -> usize {
        self.dials
            .values()
            .filter(|d| matches!(d, Dial::Ready(_)))
            .count()
    }
}

fn empty() -> Reply {
    Value::Null.into()
}

impl Network {
    // An explicit local diagnostic may inspect existing transports only.
    // Never hold the state lock or wait for a node on the control reader.
    pub(super) async fn detailed_report(&self) -> Value {
        let mut report = self.report();
        let routes = self.state.lock().unwrap().machines.routes();
        let mut jobs = tokio::task::JoinSet::new();
        for (id, mux) in routes {
            jobs.spawn(async move {
                let transport = match mux {
                    Mux::Quic(_) => "quic",
                    Mux::Ssh(_) => "yamux",
                };
                let probe = async {
                    let mut input = BufReader::new(mux.open_stream().await?);
                    input
                        .write_all(b"{\"op\":\"node.probe\",\"traffic\":true}\n")
                        .await?;
                    let raw = net_machine::line(&mut input).await?;
                    let value: Value = serde_json::from_slice(&raw)?;
                    net_machine::Result::Ok(value["traffic"].clone())
                };
                let counters = timeout(Duration::from_secs(1), probe)
                    .await
                    .ok()
                    .and_then(|r| r.ok());
                json!({"id":id,"transport":transport,"traffic":counters})
            });
        }
        let mut nodes = vec![];
        while let Some(Ok(node)) = jobs.join_next().await {
            nodes.push(node);
        }
        report["nodes"] = Value::Array(nodes);
        report
    }

    pub(super) fn suspend_machines(&self) {
        self.suspend_machines_with_expiry(Duration::from_secs(60));
    }

    fn suspend_machines_with_expiry(&self, delay: Duration) {
        let scheduled = self
            .machines(|m| {
                m.dials.retain(|_, dial| match dial {
                    Dial::Ready(current) => {
                        current.adopted = false;
                        true
                    }
                    Dial::Connecting(stop) => {
                        stop.cancel();
                        false
                    }
                    Dial::Negotiating(_) => false,
                });
                // Retire business channels, not the underlying machine sessions.
                // A granted transfer owns the halves it already took.
                m.loopbacks.clear();
                m.streams.clear();
                m.viewers.retire();
                m.expire_cancel.cancel();
                m.expire_cancel = CancellationToken::new();
                let detached = m
                    .dials
                    .iter()
                    .filter_map(|(id, d)| matches!(d, Dial::Ready(c) if !c.adopted).then_some(*id))
                    .collect::<Vec<_>>();
                Ok((detached, m.expire_cancel.clone()))
            })
            .ok();
        if let Some((detached, cancel)) = scheduled {
            self.spawn_unclaimed_expiry(detached, cancel, delay);
        }
    }

    pub(crate) fn expire_unclaimed(&self) {
        self.expire_unclaimed_after(Duration::from_secs(60));
    }

    fn expire_unclaimed_after(&self, delay: Duration) {
        let scheduled = self
            .machines(|m| {
                m.expire_cancel.cancel();
                m.expire_cancel = CancellationToken::new();
                let detached = m
                    .dials
                    .iter()
                    .filter_map(|(id, d)| matches!(d, Dial::Ready(c) if !c.adopted).then_some(*id))
                    .collect::<Vec<_>>();
                Ok((detached, m.expire_cancel.clone()))
            })
            .ok();
        if let Some((detached, cancel)) = scheduled {
            self.spawn_unclaimed_expiry(detached, cancel, delay);
        }
    }

    fn spawn_unclaimed_expiry(
        &self,
        detached: Vec<Id>,
        cancel: CancellationToken,
        delay: Duration,
    ) {
        if detached.is_empty() {
            return;
        }
        let Ok(handle) = tokio::runtime::Handle::try_current() else {
            return;
        };
        let net = self.clone();
        handle.spawn(async move {
            tokio::select! {
                biased;
                _ = cancel.cancelled() => return,
                _ = tokio::time::sleep(delay) => {}
            }
            for machine in detached {
                let remove = matches!(
                    net.state.lock().unwrap().machines.dials.get(&machine),
                    Some(Dial::Ready(c)) if !c.adopted
                );
                if remove {
                    net.retire_machine(machine);
                }
            }
        });
    }

    pub fn saved_machines(&self) -> Value {
        let state = self.state.lock().unwrap();
        json!({"highest": state.machines.highest})
    }

    fn try_adopt(&self, identity: &str) -> Result<Reply> {
        if identity.is_empty() {
            return Ok(json!({"status": "none"}).into());
        }
        self.machines(|m| {
            let mut matched = None;
            for (&id, dial) in &m.dials {
                if let Dial::Ready(c) = dial {
                    if !c.adopted && !c.draining && c.identity == identity {
                        if matched.is_some() {
                            return Ok(json!({"status": "ambiguous"}).into());
                        }
                        matched = Some(id);
                    }
                }
            }
            let Some(id) = matched else {
                return Ok(json!({"status": "none"}).into());
            };
            let Some(Dial::Ready(current)) = m.dials.get_mut(&id) else {
                unreachable!()
            };
            current.adopted = true;
            let kind = match current.mux {
                Mux::Ssh(_) => "yamux",
                Mux::Quic(_) => "quic",
            };
            Ok(json!({"status": "adopted", "machine": id, "kind": kind}).into())
        })
    }

    fn drain_machine(&self, machine: Id) -> Result<Reply> {
        self.machines(|m| {
            if let Some(Dial::Ready(current)) = m.dials.get_mut(&machine) {
                if current.adopted {
                    current.draining = true;
                }
            }
            Ok(empty())
        })
    }

    fn begin_connecting(
        &self,
        machine: Id,
    ) -> Result<(host_rpc::Peer, Arc<CancellationToken>, DialGuard)> {
        let owner = self.peer.current()?;
        let stop = Arc::new(CancellationToken::new());
        self.machines(|m| {
            m.highest = m.highest.max(machine);
            if !self.peer.is_current(&owner) {
                return Err("cancelled".into());
            }
            if m.dials.contains_key(&machine) {
                return Err("duplicate_machine".into());
            }
            m.dials.insert(machine, Dial::Connecting(stop.clone()));
            Ok(())
        })?;
        let guard = DialGuard {
            net: self.clone(),
            machine,
            stop: stop.clone(),
            armed: true,
        };
        Ok((owner, stop, guard))
    }

    fn begin_quic_dial(
        &self,
        machine: Id,
    ) -> Result<(
        host_rpc::Peer,
        Arc<CancellationToken>,
        QuicIdentity,
        DialGuard,
    )> {
        let owner = self.peer.current()?;
        let stop = Arc::new(CancellationToken::new());
        let key = self.machines(|m| {
            if !self.peer.is_current(&owner) {
                return Err("cancelled".into());
            }
            if !matches!(m.dials.get(&machine), Some(Dial::Negotiating(_))) {
                return Err("connection_closed".into());
            }
            let Some(Dial::Negotiating(key)) =
                m.dials.insert(machine, Dial::Connecting(stop.clone()))
            else {
                unreachable!()
            };
            Ok(key)
        })?;
        let guard = DialGuard {
            net: self.clone(),
            machine,
            stop: stop.clone(),
            armed: true,
        };
        Ok((owner, stop, key, guard))
    }

    // Apply nonblocking machine control operations in RPC arrival order so
    // viewer lifecycle and dial/close transitions cannot overtake each other.
    pub(super) fn machine(&self, mut request: Request, command: Command, bytes: Vec<u8>) {
        use Command::*;
        match command {
            TryAdopt { identity } => request.answer(self.try_adopt(&identity)),
            Drain { machine } => request.answer(self.drain_machine(machine)),
            Close { machine } => {
                self.retire_machine(machine);
                request.answer(Ok(empty()));
            }
            Reset { channel } => {
                let reply = self.machines(|m| {
                    if let Some(s) = m.streams.remove(&channel) {
                        s.stop.cancel();
                    }
                    Ok(empty())
                });
                request.answer(reply);
            }
            AttachView {
                session,
                stream,
                channel,
                viewer,
                grant,
            } => request.answer(self.attach_view(session, stream, channel, viewer, grant)),
            ControlView { view, action } => {
                request.answer(self.view_action(view, action, bytes::Bytes::from(bytes)));
            }
            Start {
                identity,
                machine,
                executable,
                args,
                env,
                cwd,
            } => {
                let (owner, stop, mut guard) = match self.begin_connecting(machine) {
                    Ok(started) => started,
                    Err(err) => {
                        request.answer(Err(err));
                        return;
                    }
                };
                let net = self.clone();
                tokio::spawn(async move {
                    let result = tokio::select! {
                        biased;
                        _ = request.cancelled() => Err("cancelled".into()),
                        result = net.start_machine(
                            &owner,
                            &stop,
                            machine,
                            identity,
                            executable,
                            args,
                            env,
                            cwd,
                        ) => result,
                    };
                    if result.is_ok() {
                        guard.disarm();
                    }
                    request.answer(result);
                });
            }
            Identity { machine } => {
                let (owner, stop, mut guard) = match self.begin_connecting(machine) {
                    Ok(started) => started,
                    Err(err) => {
                        request.answer(Err(err));
                        return;
                    }
                };
                let net = self.clone();
                tokio::spawn(async move {
                    let result = tokio::select! {
                        biased;
                        _ = request.cancelled() => Err("cancelled".into()),
                        result = net.prepare_identity(&owner, &stop, machine) => result,
                    };
                    if result.is_ok() {
                        guard.disarm();
                    }
                    request.answer(result);
                });
            }
            Dial {
                identity,
                machine,
                addr,
                peer_spki_sha256,
                token,
                timeout_ms,
            } => {
                let (owner, stop, key, mut guard) = match self.begin_quic_dial(machine) {
                    Ok(started) => started,
                    Err(err) => {
                        request.answer(Err(err));
                        return;
                    }
                };
                let net = self.clone();
                tokio::spawn(async move {
                    let result = tokio::select! {
                        biased;
                        _ = request.cancelled() => Err("cancelled".into()),
                        result = net.dial_quic(
                            &owner,
                            &stop,
                            machine,
                            key,
                            identity,
                            addr,
                            peer_spki_sha256,
                            token,
                            timeout_ms,
                        ) => result,
                    };
                    if result.is_ok() {
                        guard.disarm();
                    }
                    request.answer(result);
                });
            }
            other => {
                let net = self.clone();
                tokio::spawn(async move {
                    let detached = matches!(
                        other,
                        Command::Download { .. } | Command::Upload { leased: true, .. }
                    );
                    let result = tokio::select! {
                        biased;
                        _ = async {
                            if detached {
                                request.cancelled_explicitly().await
                            } else {
                                request.cancelled().await
                            }
                        } => Err("cancelled".into()),
                        result = net.machine_command(other, bytes) => result,
                    };
                    request.answer(result);
                });
            }
        }
    }

    fn machines<T>(&self, f: impl FnOnce(&mut Machines) -> Result<T>) -> Result<T> {
        f(&mut self.state.lock().unwrap().machines)
    }

    fn connection(&self, machine: Id) -> Result<(Mux, CancellationToken)> {
        self.machines(|m| match m.dials.get(&machine) {
            Some(Dial::Ready(s)) if s.adopted => Ok((s.mux.clone(), s.stop.clone())),
            _ => Err("connection_closed".into()),
        })
    }

    fn retire_machine(&self, machine: Id) {
        let _ = self.machines(|m| {
            match m.dials.remove(&machine) {
                Some(Dial::Ready(connected)) => {
                    connected.stop.cancel();
                    connected.mux.close();
                }
                Some(Dial::Connecting(dial)) => dial.cancel(),
                _ => (),
            }
            m.streams.retain(|_, s| s.machine != machine);
            Ok(())
        });
    }

    fn connected(
        &self,
        owner: &host_rpc::Peer,
        expected: &Arc<CancellationToken>,
        machine: Id,
        mux: Mux,
        process: Option<net_process::Running>,
        identity: String,
    ) -> Result<Reply> {
        let stop = CancellationToken::new();
        let inserted = self.machines(|m| {
            let valid = self.peer.is_current(owner)
                && !expected.is_cancelled()
                && matches!(
                    m.dials.get(&machine),
                    Some(Dial::Connecting(s)) if Arc::ptr_eq(s, expected)
                );
            if !valid {
                return Err("cancelled".into());
            }
            m.dials.insert(
                machine,
                Dial::Ready(Connected {
                    mux: mux.clone(),
                    identity,
                    adopted: true,
                    draining: false,
                    stop,
                }),
            );
            Ok(())
        });
        if let Err(err) = inserted {
            mux.close();
            if let Some(child) = process {
                child.stop();
            }
            return Err(err);
        }
        let net = self.clone();
        tokio::spawn(async move {
            let (status, tail) = if let Some(child) = process {
                let exited = async {
                    let code = tokio::select! {
                        n=child.exited()=>n,
                        _=mux.closed()=>{
                            if let Ok(code)=timeout(Duration::from_secs(1),child.exited()).await{code}
                            else{child.stop();child.exited().await}
                        }
                    };
                    (code, child.stderr_tail())
                };
                let diagnostics = async {
                    while let Some(text) = child.diagnostic().await {
                        let _ = net
                            .peer
                            .notify(json!({"op":"diagnostic","machine":machine,"text":text}));
                    }
                };
                tokio::join!(exited, diagnostics).0
            } else {
                mux.closed().await;
                (0, String::new())
            };
            net.retire_machine(machine);
            let _ = net.peer.notify(
                json!({"op":"machineClosed","machine":machine,"status":status,"tail":tail}),
            );
        });
        Ok(empty())
    }

    #[allow(clippy::too_many_arguments)]
    async fn start_machine(
        &self,
        owner: &host_rpc::Peer,
        stop: &Arc<CancellationToken>,
        machine: Id,
        identity: String,
        executable: String,
        args: Vec<String>,
        env: HashMap<String, String>,
        cwd: Option<String>,
    ) -> Result<Reply> {
        if stop.is_cancelled() || !self.peer.is_current(owner) {
            return Err("cancelled".into());
        }
        let options = net_process::Options {
            executable,
            args,
            cwd,
            env: Some(env),
            grace: Duration::from_secs(3),
        };
        let (pipes, process) = net_process::spawn(options).map_err(super::listen_error)?;
        let mux = YamuxSession::client(io::join(pipes.input, pipes.output), Default::default())
            .map_err(closed)?;
        self.connected(owner, stop, machine, Mux::Ssh(mux), Some(process), identity)
    }

    async fn prepare_identity(
        &self,
        owner: &host_rpc::Peer,
        stop: &Arc<CancellationToken>,
        machine: Id,
    ) -> Result<Reply> {
        if stop.is_cancelled() || !self.peer.is_current(owner) {
            return Err("cancelled".into());
        }
        let identity = QuicIdentity::generate().map_err(closed)?;
        let pin = identity.spki_sha256_hex().to_string();
        self.machines(|m| {
            let valid = self.peer.is_current(owner)
                && !stop.is_cancelled()
                && matches!(
                    m.dials.get(&machine),
                    Some(Dial::Connecting(s)) if Arc::ptr_eq(s, stop)
                );
            if !valid {
                return Err("cancelled".into());
            }
            m.dials.insert(machine, Dial::Negotiating(identity));
            Ok(json!(pin).into())
        })
    }

    #[allow(clippy::too_many_arguments)]
    async fn dial_quic(
        &self,
        owner: &host_rpc::Peer,
        stop: &Arc<CancellationToken>,
        machine: Id,
        key: QuicIdentity,
        identity: String,
        addr: String,
        peer_spki_sha256: String,
        token: String,
        timeout_ms: u64,
    ) -> Result<Reply> {
        if stop.is_cancelled() || !self.peer.is_current(owner) {
            return Err("cancelled".into());
        }
        let pin = parse_spki_sha256(&peer_spki_sha256).map_err(bad_params)?;
        let dial = async {
            let address = tokio::net::lookup_host(addr)
                .await
                .map_err(closed)?
                .next()
                .ok_or("invalid_address")?;
            let mut cfg = DialConfig::new(address, key, pin, token.into_bytes());
            cfg.timeout = Duration::from_millis(timeout_ms);
            QuicSession::dial(cfg).await.map_err(closed)
        };
        tokio::select! {
            biased;
            _ = stop.cancelled() => Err("cancelled".into()),
            result = timeout(Duration::from_millis(timeout_ms), dial) => {
                self.connected(owner, stop, machine, Mux::Quic(result.map_err(closed)??), None, identity)
            }
        }
    }

    async fn open_channel(&self, machine: Id, incoming: bool) -> Result<Reply> {
        let (mux, stop) = self.connection(machine)?;
        let wire = if incoming {
            mux.accept_stream().await
        } else {
            mux.open_stream().await
        }
        .map_err(closed)?;
        self.machines(|machines| {
            if stop.is_cancelled() || machines.streams.len() >= 16384 {
                return Err("connection_closed".into());
            }
            let id = machines.next.checked_add(1).ok_or("stream_limit")?;
            machines.next = id;
            let (read, write) = io::split(wire);
            machines.streams.insert(
                id,
                Arc::new(Channel {
                    machine,
                    input: Mutex::new(BufReader::new(read)),
                    output: Mutex::new(write),
                    stop: stop.child_token(),
                }),
            );
            Ok(json!(id).into())
        })
    }

    fn channel(&self, id: Id) -> Result<Arc<Channel>> {
        self.machines(|m| m.streams.get(&id).cloned().ok_or("stream_closed".into()))
    }
    fn take_channel(&self, id: Id) -> Result<Channel> {
        let entry = self.machines(|m| m.streams.remove(&id).ok_or("stream_closed".into()))?;
        Arc::try_unwrap(entry).map_err(|s| {
            s.stop.cancel();
            "reader_busy".into()
        })
    }

    pub(super) async fn take_stream(
        &self,
        session: Id,
        stream: Id,
    ) -> Result<net_hublink::MuxStream> {
        let (send, recv) = oneshot::channel();
        self.stream(session, stream, |s| {
            if !s.lease.is_granted() {
                return Err("invalid_grant".into());
            }
            s.reader.attach(streams::Reader::Native(send))
        })?;
        recv.await.map_err(closed)
    }

    async fn forward(&self, session: Id, stream: Id, channel: Id) -> Result<Reply> {
        if !self
            .state
            .lock()
            .unwrap()
            .sessions
            .get(&session)
            .is_some_and(|s| s.device.is_some())
        {
            return Err("unauthenticated".into());
        }
        let target = self.take_channel(channel)?;
        let link = self.take_stream(session, stream).await?;
        if link.kind() != net_hublink::StreamKind::Forward {
            link.cancel(net_hublink::CancelCode::Refused, "invalid forward");
            return Err("invalid_forward".into());
        }
        struct Relay(net_hublink::MuxStreamHandle, CancellationToken, bool);
        impl Drop for Relay {
            fn drop(&mut self) {
                if !self.2 {
                    self.1.cancel();
                    self.0
                        .cancel(net_hublink::CancelCode::Cancelled, "authorization_retired");
                }
            }
        }
        let mut guard = Relay(link.control_handle(), target.stop.clone(), false);
        let (input, output) = io::split(link.into_io());
        let config = net_splice::SpliceConfig::with_cancel(target.stop).with_half_close_timeout_ms(
            Some(net_yamux::DEFAULT_STREAM_CLOSE_TIMEOUT.as_millis() as u32),
        );
        let report = net_splice::splice_split(
            input,
            output,
            target.input.into_inner(),
            target.output.into_inner(),
            config,
        )
        .await;
        guard.2 = true;
        self.state.lock().unwrap().traffic.forward +=
            report.metrics.a_to_b_bytes + report.metrics.b_to_a_bytes;
        Ok(
            json!({"sent":report.metrics.a_to_b_bytes,"received":report.metrics.b_to_a_bytes})
                .into(),
        )
    }

    async fn copy(&self, channel: Id, destination: Id, length: u64, limit: u64) -> Result<Reply> {
        if channel == destination || length > limit {
            return Err("bad_params".into());
        }
        let src = self.take_channel(channel)?;
        let dst = self.take_channel(destination)?;
        let mut input = src.input.into_inner();
        let mut output = dst.output.into_inner();
        let mut receipt = dst.input.into_inner();
        let mut sent = 0;
        let transfer = async {
            let mut buffer = vec![0; (128 << 10) + 4];
            let mut last = std::time::Instant::now();
            while sent < length {
                let n = (length - sent).min((buffer.len() - 4) as u64) as usize;
                input
                    .read_exact(&mut buffer[4..4 + n])
                    .await
                    .map_err(closed)?;
                buffer[..4].copy_from_slice(&(n as u32).to_be_bytes());
                output.write_all(&buffer[..4 + n]).await.map_err(closed)?;
                sent += n as u64;
                self.state.lock().unwrap().traffic.copies += n as u64;
                if sent == length || last.elapsed() >= Duration::from_millis(100) {
                    self.progress(channel, sent, false)?;
                    last = std::time::Instant::now();
                }
            }
            self.progress(channel, sent, true)?;
            output.write_u32(0).await.map_err(closed)?;
            Ok::<_, host_rpc::Error>(())
        };
        // The destination may reject a write while the source is still
        // blocked. Never issue a completion marker after that rejection.
        let line = net_machine::line(&mut receipt);
        tokio::pin!(line);
        let bytes = tokio::select! {
            biased;
            result=&mut line=>result,
            result=transfer=>{result?;line.await}
        }
        .map_err(closed)?;
        let _ = output.shutdown().await;
        Ok(Reply {
            value: json!(sent),
            bytes,
        })
    }

    fn progress(&self, channel: Id, sent: u64, done: bool) -> Result<()> {
        self.peer
            .notify(json!({"op":"progress","channel":channel,"sent":sent,"done":done}))
    }

    async fn machine_command(&self, op: Command, data: Vec<u8>) -> Result<Reply> {
        use Command::*;
        match op {
            TryAdopt { .. }
            | Drain { .. }
            | Start { .. }
            | Identity { .. }
            | Dial { .. }
            | Close { .. }
            | Reset { .. }
            | AttachView { .. }
            | ControlView { .. } => unreachable!(),
            Open { machine } => self.open_channel(machine, false).await,
            Accept { machine } => self.open_channel(machine, true).await,
            Ping {
                machine,
                timeout_ms,
            } => {
                let (Mux::Ssh(mux), _) = self.connection(machine)? else {
                    return Err("unsupported".into());
                };
                let d = mux
                    .ping_with_timeout(Duration::from_millis(timeout_ms))
                    .await
                    .map_err(closed)?;
                Ok(json!(d.as_secs_f64() * 1000.0).into())
            }
            Read { channel, .. } | Line { channel, .. } => {
                let s = self.channel(channel)?;
                let read = async {
                    let mut input = s.input.lock().await;
                    let bytes = if let Line { max, .. } = op {
                        let mut bytes = Vec::new();
                        let n = (&mut *input)
                            .take((max.min(1 << 20) + 1) as u64)
                            .read_until(b'\n', &mut bytes)
                            .await
                            .map_err(closed)?;
                        if n == 0 || bytes.pop() != Some(b'\n') {
                            return Err("invalid_reply".into());
                        }
                        bytes
                    } else if let Read { exact: Some(n), .. } = op {
                        if n == 0 || n > 256 << 10 {
                            return Err("invalid_length".into());
                        }
                        let mut bytes = vec![0; n];
                        input.read_exact(&mut bytes).await.map_err(closed)?;
                        bytes
                    } else {
                        let mut bytes = vec![0; 64 << 10];
                        let n = input.read(&mut bytes).await.map_err(closed)?;
                        bytes.truncate(n);
                        bytes
                    };
                    Ok(Reply {
                        value: Value::Null,
                        bytes,
                    })
                };
                tokio::select! {biased;_=s.stop.cancelled()=>Err("stream_closed".into()),result=read=>result}
            }
            Write { channel } | Finish { channel } => {
                let s = self.channel(channel)?;
                let write = async {
                    let mut output = s.output.lock().await;
                    if matches!(op, Finish { .. }) {
                        output.shutdown().await.map_err(closed)?
                    } else {
                        output.write_all(&data).await.map_err(closed)?
                    }
                    Ok(empty())
                };
                tokio::select! {biased;_=s.stop.cancelled()=>Err("stream_closed".into()),result=write=>result}
            }
            Upload {
                session,
                stream,
                channel,
                limit,
                declared,
                leased,
            } => {
                self.upload(session, stream, channel, limit, declared, leased)
                    .await
            }
            Download {
                session,
                stream,
                channel,
                length,
            } => self.download(session, stream, channel, length).await,
            Copy {
                channel,
                destination,
                length,
                limit,
            } => self.copy(channel, destination, length, limit).await,
            Forward {
                session,
                stream,
                channel,
            } => self.forward(session, stream, channel).await,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_network() -> (Network, host_rpc::Peer, host_rpc::Inbox) {
        let net = Network::new("desktop", || {});
        let (a, b) = tokio::io::duplex(8192);
        let (peer, _inbox) = host_rpc::Peer::connect(a);
        let (ws, calls) = host_rpc::Peer::connect(b);
        net.bind(peer, 1);
        net.restored();
        (net, ws, calls)
    }

    fn yamux_pair() -> (Mux, YamuxSession) {
        let (a, b) = tokio::io::duplex(65536);
        let client = YamuxSession::client(a, Default::default()).unwrap();
        let server = YamuxSession::server(b, Default::default()).unwrap();
        (Mux::Ssh(client), server)
    }

    fn attach_ready(net: &Network, id: Id, identity: &str) -> YamuxSession {
        let (owner, stop, mut guard) = net.begin_connecting(id).unwrap();
        let (mux, server) = yamux_pair();
        net.connected(&owner, &stop, id, mux, None, identity.to_string())
            .unwrap();
        guard.disarm();
        server
    }

    #[tokio::test]
    async fn try_adopt_handles_unique_draining_ambiguous_and_saved_machines() {
        let (net, _ws, _calls) = test_network();
        let _s1 = attach_ready(&net, 1, "ssh:alpha");
        let _s2 = attach_ready(&net, 2, "ssh:alpha");
        let _s3 = attach_ready(&net, 3, "ssh:beta");
        let _s4 = attach_ready(&net, 4, "ssh:beta");

        assert_eq!(net.saved_machines(), json!({"highest": 4}));

        // Mark machine 1 draining; leave 3 & 4 both non-draining with same identity.
        net.drain_machine(1).unwrap();
        // Live adopted machines cannot be adopted until suspended.
        assert_eq!(
            net.try_adopt("ssh:alpha").unwrap().value,
            json!({"status": "none"})
        );
        assert_eq!(net.try_adopt("").unwrap().value, json!({"status": "none"}));

        net.suspend_machines_with_expiry(Duration::from_secs(60));
        // Machine 1 is draining so only machine 2 matches "ssh:alpha".
        assert_eq!(
            net.try_adopt("ssh:alpha").unwrap().value,
            json!({"status": "adopted", "machine": 2, "kind": "yamux"})
        );
        // Second tryAdopt on the same identity returns none (machine 2 is already adopted).
        assert_eq!(
            net.try_adopt("ssh:alpha").unwrap().value,
            json!({"status": "none"})
        );
        // Two non-draining connections share "ssh:beta" -> ambiguous, neither adopted.
        assert_eq!(
            net.try_adopt("ssh:beta").unwrap().value,
            json!({"status": "ambiguous"})
        );
        {
            let state = net.state.lock().unwrap();
            assert!(matches!(
                state.machines.dials.get(&3),
                Some(Dial::Ready(c)) if !c.adopted
            ));
            assert!(matches!(
                state.machines.dials.get(&4),
                Some(Dial::Ready(c)) if !c.adopted
            ));
        }

        net.shutdown();
    }

    #[tokio::test]
    async fn dial_guard_and_connected_enforce_owner_and_cancellation() {
        let (net, _ws, _calls) = test_network();

        // 1. Dropping an armed DialGuard cleans up Dial::Connecting and cancels stop.
        let stop_copy = {
            let (_owner, stop, _guard) = net.begin_connecting(10).unwrap();
            assert!(net.state.lock().unwrap().machines.dials.contains_key(&10));
            stop
        };
        assert!(stop_copy.is_cancelled());
        assert!(!net.state.lock().unwrap().machines.dials.contains_key(&10));

        // 2. connected() rejects a stale workspace owner and closes the mux.
        let (old_owner, stop, guard) = net.begin_connecting(11).unwrap();
        net.peer.retire();
        let (a, b) = tokio::io::duplex(8192);
        let (new_peer, _inbox) = host_rpc::Peer::connect(a);
        let (_new_ws, _new_calls) = host_rpc::Peer::connect(b);
        net.bind(new_peer, 2);
        let (mux, server) = yamux_pair();
        let err = net
            .connected(&old_owner, &stop, 11, mux, None, "id".to_string())
            .err()
            .unwrap();
        assert_eq!(err.code, "cancelled");
        drop(guard);
        assert!(!net.state.lock().unwrap().machines.dials.contains_key(&11));
        timeout(Duration::from_secs(1), server.closed())
            .await
            .unwrap();

        // 3. shutdown() cancels active Dial::Connecting tokens.
        let (_owner, stop, guard) = net.begin_connecting(12).unwrap();
        net.shutdown();
        assert!(stop.is_cancelled());
        drop(guard);
    }

    #[tokio::test]
    async fn suspend_machines_expires_unclaimed_without_restored() {
        let (net, _ws, _calls) = test_network();
        let server_unclaimed = attach_ready(&net, 20, "unclaimed");
        let server_adopted = attach_ready(&net, 21, "adopted");

        // Simulate workspace crash that never reaches restored() (e.g. Paused).
        net.peer.retire();
        net.suspend_machines_with_expiry(Duration::from_millis(40));

        // Adopt machine 21 before expiry; leave machine 20 unclaimed.
        assert_eq!(
            net.try_adopt("adopted").unwrap().value,
            json!({"status": "adopted", "machine": 21, "kind": "yamux"})
        );

        timeout(Duration::from_secs(1), server_unclaimed.closed())
            .await
            .unwrap();
        assert!(!net.state.lock().unwrap().machines.dials.contains_key(&20));
        assert!(matches!(
            net.state.lock().unwrap().machines.dials.get(&21),
            Some(Dial::Ready(c)) if c.adopted
        ));
        assert!(!server_adopted.is_closed());

        net.shutdown();
    }
}
