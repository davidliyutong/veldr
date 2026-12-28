use super::{
    bad_params, closed, listen_error, Id, Listener, ListenerIdentity, Network, Pending,
    Registration, Reply, Result,
};
use net_hublink::{
    accept_server_session, DeviceLookupResult, Hello, L0Transport, MuxOptions, Role,
    ServerSessionOptions, X25519KeyPair,
};
use serde::Deserialize;
use serde_json::json;
use std::time::Duration;
use tokio::{sync::oneshot, time::timeout};
use tokio_util::sync::CancellationToken;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Limits {
    max_message: usize,
    high: usize,
    low: usize,
    timeout_ms: u64,
}
impl From<Limits> for net_wss::Limits {
    fn from(l: Limits) -> Self {
        Self {
            max_message: l.max_message,
            high: l.high,
            low: l.low,
            timeout: Duration::from_millis(l.timeout_ms),
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Accept {
    hello: Hello,
    handshake_timeout_ms: Option<u64>,
    max_stream_recv_bytes: usize,
    max_session_recv_bytes: usize,
    max_session_reassembly_bytes: usize,
    max_concurrent_streams: usize,
}

#[derive(Deserialize)]
#[serde(
    tag = "status",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
enum Lookup {
    Ok { device_id: String },
    Revoked,
    Unknown { allow_pairing: bool },
    Drop { reason: String },
}
impl From<Lookup> for DeviceLookupResult {
    fn from(l: Lookup) -> Self {
        match l {
            Lookup::Ok { device_id } => Self::Ok { device_id },
            Lookup::Revoked => Self::Revoked,
            Lookup::Unknown { allow_pairing } => Self::Unknown { allow_pairing },
            Lookup::Drop { reason } => Self::Drop { reason },
        }
    }
}

impl Accept {
    pub(super) fn options(self, data: &mut [u8], single: bool) -> Result<ServerSessionOptions> {
        let config = self;
        let key = X25519KeyPair::from_private_slice(data).map_err(bad_params);
        data.fill(0);
        let mut opts = ServerSessionOptions::new(config.hello, key?);
        if let Some(ms) = config.handshake_timeout_ms {
            opts.handshake_timeout = Duration::from_millis(ms)
        }
        let mut mux = MuxOptions::new(Role::Responder, single);
        mux.max_stream_recv_bytes = config.max_stream_recv_bytes;
        mux.max_session_recv_bytes = config.max_session_recv_bytes;
        mux.max_session_reassembly_bytes = config.max_session_reassembly_bytes;
        mux.max_concurrent_streams = config.max_concurrent_streams;
        opts.mux = Some(mux);
        Ok(opts)
    }
}

pub(super) async fn lookup(
    peer: host_rpc::Peer,
    id: Id,
    public: [u8; 32],
    hello: Hello,
) -> std::result::Result<DeviceLookupResult, String> {
    let reply = peer
        .call(
            "network",
            json!({"op":"lookup","session":id,"hello":hello}),
            &public,
        )
        .await
        .map_err(|e| e.code)?;
    serde_json::from_value::<Lookup>(reply.value)
        .map(Into::into)
        .map_err(|_| "invalid_identity".to_string())
}

impl Network {
    pub(super) fn adopt(&self, listener: Id, identity: &ListenerIdentity) -> Result<Option<Reply>> {
        let mut state = self.state.lock().unwrap();
        let Some(previous) = state.recoverable.remove(&listener) else {
            return Ok(None);
        };
        if &previous != identity {
            state.recoverable.insert(listener, previous);
            return Err("listener_changed".into());
        }
        let port = match &previous {
            #[cfg(unix)]
            ListenerIdentity::Socket(_) => 0,
            ListenerIdentity::Rtc(_) => 0,
            ListenerIdentity::Wss { port, .. } => *port,
        };
        state.claimed.insert(listener, previous);
        let sessions = state
            .sessions
            .iter()
            .filter_map(|(id, session)| {
                let r = session.registration.as_ref()?;
                if r.listener != listener || session.device.is_none() || session.mux.is_closed() {
                    return None;
                }
                Some(json!({"id":id,"identity":r.metadata,"relayed":r.relayed,"remote":r.remote}))
            })
            .collect::<Vec<_>>();
        Ok(Some(json!({"port":port,"sessions":sessions}).into()))
    }
    fn withdraw_changed(
        &self,
        id: Id,
        identity: &ListenerIdentity,
    ) -> Option<oneshot::Receiver<()>> {
        let mut state = self.state.lock().unwrap();
        if state.recoverable.get(&id)? == identity {
            return None;
        }
        state.recoverable.remove(&id);
        state.withdraw(id)
    }

    pub(super) async fn wss(&self, listener: Id, options: net_wss::Listen) -> Result<Reply> {
        let digest = crate::hash(
            &serde_json::to_vec(&(
                &options.host,
                options.port,
                &options.path,
                crate::hash(&options.cert),
                crate::hash(&options.key),
                options.max_connections,
                options.limits.max_message,
                options.limits.high,
                options.limits.low,
                options.limits.timeout,
            ))
            .map_err(bad_params)?,
        );
        let port = match self.state.lock().unwrap().recoverable.get(&listener) {
            Some(ListenerIdentity::Wss { port, .. }) => *port,
            _ => 0,
        };
        let owner = self.peer.current()?;
        let identity = ListenerIdentity::Wss {
            digest: digest.clone(),
            port,
        };
        // A new certificate or a changed bind address cannot authenticate
        // sessions from the previous publication. Release its port first.
        if let Some(done) = self.withdraw_changed(listener, &identity) {
            let _ = done.await;
            if !self.peer.is_current(&owner) {
                return Err("retired".into());
            }
        }
        if let Some(binding) = self.adopt(listener, &identity)? {
            return Ok(binding);
        }
        let mut server = net_wss::listen(options).await.map_err(listen_error)?;
        if !self.peer.is_current(&owner) {
            server.close().await;
            return Err("retired".into());
        }
        let port = server.address.port();
        let stop = server.stop.clone();
        let (finish, done) = oneshot::channel();
        {
            let mut state = self.state.lock().unwrap();
            if state.listeners.contains_key(&listener) {
                return Err("listener_exists".into());
            }
            state
                .claimed
                .insert(listener, ListenerIdentity::Wss { digest, port });
            state.listeners.insert(
                listener,
                Listener::Wss {
                    stop: stop.clone(),
                    done,
                },
            );
        }
        let net = self.clone();
        tokio::spawn(async move {
            loop {
                let incoming = tokio::select! {
                    biased;
                    _=stop.cancelled()=>break,
                    item=server.incoming.recv()=>item,
                };
                let Some(conn) = incoming else { break };
                net.offer(
                    listener,
                    conn.transport,
                    false,
                    Some(conn.remote.to_string()),
                    stop.child_token(),
                );
            }
            server.close().await;
            let _ = finish.send(());
        });
        Ok(json!({ "port":port }).into())
    }

    #[cfg(unix)]
    pub(super) fn socket(&self, listener: Id, path: &str, limit: usize) -> Result<Reply> {
        use net_hublink::socket;
        use std::{path::Path, sync::Arc};
        use tokio::sync::Semaphore;
        let identity = ListenerIdentity::Socket(path.into());
        if let Some(binding) = self.adopt(listener, &identity)? {
            return Ok(binding);
        }
        if !(1..=4096).contains(&limit) {
            return Err("bad_params".into());
        }
        let (binding, mut requests) =
            socket::listen(Path::new(path), limit).map_err(listen_error)?;
        {
            let mut state = self.state.lock().unwrap();
            if state.listeners.contains_key(&listener) {
                return Err("listener_exists".into());
            }
            state.claimed.insert(listener, identity);
            state.listeners.insert(listener, Listener::Socket(binding));
        }
        let net = self.clone();
        tokio::spawn(async move {
            // Management has an independent budget. Pending relay handshakes
            // cannot consume the last place for a local stop or revoke.
            let owners = Arc::new(Semaphore::new(8));
            while let Some(request) = requests.recv().await {
                if !net.state.lock().unwrap().listeners.contains_key(&listener) {
                    break;
                }
                match request {
                    socket::Incoming::Management { message, reply } => {
                        let Ok(permit) = owners.clone().try_acquire_owned() else {
                            continue;
                        };
                        let command = serde_json::from_slice::<serde_json::Value>(&message).ok();
                        let detail = command == Some(json!({"op":"workspace","details":true}));
                        if detail || command == Some(json!({"op":"workspace"})) {
                            let net = net.clone();
                            tokio::spawn(async move {
                                let _permit = permit;
                                let report = if detail {
                                    net.detailed_report().await
                                } else {
                                    net.report()
                                }
                                .to_string();
                                let _ =
                                    timeout(Duration::from_secs(2), reply.send(report.as_bytes()))
                                        .await;
                            });
                            continue;
                        }
                        let Ok(peer) = net.peer.current() else {
                            continue;
                        };
                        tokio::spawn(async move {
                            let _permit = permit;
                            let call = peer.call(
                                "network",
                                json!({"op":"owner","listener":listener}),
                                &message,
                            );
                            if let Ok(Ok(response)) = timeout(Duration::from_secs(30), call).await {
                                let _ = reply.send(&response.bytes).await;
                            }
                        });
                    }
                    socket::Incoming::Session { relayed, socket } => {
                        if let Ok((transport, _)) = socket.attach() {
                            net.offer(listener, transport, relayed, None, CancellationToken::new());
                        }
                    }
                }
            }
        });
        Ok(serde_json::Value::Null.into())
    }

    fn offer(
        &self,
        listener: Id,
        wire: L0Transport,
        relayed: bool,
        remote: Option<String>,
        stop: CancellationToken,
    ) {
        let id = {
            let mut state = self.state.lock().unwrap();
            let Some(id) = state.next.checked_add(1) else {
                wire.sender.close("session_limit");
                return;
            };
            if state.pending.len() >= 128 || !state.claimed.contains_key(&listener) {
                wire.sender.close("busy");
                return;
            }
            state.next = id;
            state.pending.insert(
                id,
                Pending {
                    wire,
                    remote: remote.clone(),
                    relayed,
                    listener,
                    stop: stop.clone(),
                },
            );
            id
        };
        let net = self.clone();
        tokio::spawn(async move {
            let offer=net.peer.call("network",json!({"op":"offer","listener":listener,"session":id,"remote":remote,"relayed":relayed}),&[]);
            let accepted = tokio::select! {
                _=stop.cancelled()=>false,
                response=timeout(Duration::from_secs(30),offer)=>matches!(response,Ok(Ok(_))),
            };
            let mut state = net.state.lock().unwrap();
            if let Some(pending) = state.pending.remove(&id) {
                pending.wire.sender.close("refused");
            }
            if !accepted {
                stop.cancel();
                if let Some(s) = state.sessions.get(&id) {
                    s.mux.close("refused")
                }
            }
        });
    }

    pub(super) async fn handshake(
        &self,
        id: Id,
        wire: Option<Pending>,
        config: Accept,
        mut data: Vec<u8>,
    ) -> Result<Reply> {
        let pending = wire.ok_or("connection_expired")?;
        let opts = config.options(&mut data, pending.wire.sender.is_single_pipe())?;
        let server_key = opts.static_key_pair.public_key;
        let sender = pending.wire.sender.clone();
        let peer = self.peer.current()?;
        let owner = peer.clone();
        let hello = accept_server_session(pending.wire, opts, move |public, hello| {
            lookup(peer, id, public, hello)
        });
        let session = tokio::select! {
            biased;
            _=pending.stop.cancelled()=>{sender.close("retired");return Err("retired".into())}
            result=hello=>result.map_err(closed)?,
        };
        if !self.peer.is_current(&owner)
            || !self
                .state
                .lock()
                .unwrap()
                .claimed
                .contains_key(&pending.listener)
        {
            session.close("retired");
            return Err("retired".into());
        }
        Ok(self.admit(
            id,
            session,
            server_key,
            pending.listener,
            pending.remote,
            pending.relayed,
        ))
    }

    pub(super) fn admit(
        &self,
        id: Id,
        session: net_hublink::HublinkSession,
        server_key: [u8; 32],
        listener: Id,
        remote: Option<String>,
        relayed: bool,
    ) -> Reply {
        let response = json!({
            "serverKey":server_key,"mode":session.mode,"transportKind":session.transport_kind.as_str(),"proto":session.proto,
            "api":session.api,"caps":session.caps,"peerBuild":session.peer_build,"peerStaticPubKey": session.peer_static_pub_key,
            "deviceId":session.device_id,"handshakeHash":session.handshake_hash,"verifyKey":session.verify_key,
        });
        self.register(
            id,
            session,
            Some(Registration {
                listener,
                remote,
                relayed,
                metadata: response.clone(),
            }),
        );
        response.into()
    }
}
