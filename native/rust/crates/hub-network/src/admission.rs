//! Noise runs against the last published policy, independently of the
//! workspace. A pairing request still needs a live approval service.
use super::{bad_params, Id, Listener, Network, Registration, Reply, Result, State, Workspace};
use device_registry::Identity;
use net_hublink::{
    DeviceLookupResult, Hello, HublinkSession, KeepAliveOptions, MuxOptions, Role,
    ServerSessionOptions, X25519KeyPair,
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    net::SocketAddr,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    time::Duration,
};
use tokio::sync::oneshot;
use tokio_util::sync::CancellationToken;
type Decision = std::pin::Pin<
    Box<dyn std::future::Future<Output = std::result::Result<DeviceLookupResult, String>> + Send>,
>;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Policy {
    relay: bool,
    local_pairing: bool,
    network_pairing: bool,
    max_sessions: usize,
    max_pairing_sessions: usize,
    max_handshakes_per_remote: usize,
    replace_confirm_ms: u64,
    grace_ms: u64,
    probe_interval_ms: u64,
    probe_timeout_ms: u64,
    probe_misses: u32,
    hello: Hello,
    handshake_timeout_ms: Option<u64>,
    max_stream_recv_bytes: usize,
    max_session_recv_bytes: usize,
    max_session_reassembly_bytes: usize,
    max_concurrent_streams: usize,
}

pub(super) struct Server {
    policy: Policy,
    key: X25519KeyPair,
}

impl Server {
    fn options(&self, single: bool) -> ServerSessionOptions {
        let p = &self.policy;
        let mut opts = ServerSessionOptions::new(p.hello.clone(), self.key.clone());
        if let Some(ms) = p.handshake_timeout_ms {
            opts.handshake_timeout = Duration::from_millis(ms);
        }
        let mut mux = MuxOptions::new(Role::Responder, single);
        mux.max_stream_recv_bytes = p.max_stream_recv_bytes;
        mux.max_session_recv_bytes = p.max_session_recv_bytes;
        mux.max_session_reassembly_bytes = p.max_session_reassembly_bytes;
        mux.max_concurrent_streams = p.max_concurrent_streams;
        opts.mux = Some(mux);
        opts
    }
}

#[derive(Clone)]
pub(super) struct Origin {
    pub listener: Id,
    pub remote: Option<String>,
    pub relayed: bool,
    pub stop: CancellationToken,
}

impl Origin {
    fn network(&self) -> bool {
        self.listener != super::ingress::LOCAL
    }
    fn pairing(&self, p: &Policy) -> bool {
        if self.network() {
            p.network_pairing
        } else {
            p.local_pairing
        }
    }
    fn valid(&self, server: &Server, key: &[u8; 32]) -> bool {
        !self.stop.is_cancelled()
            && (!self.relayed || server.policy.relay)
            && &server.key.public_key == key
    }
}

#[derive(Default)]
struct Counts {
    local: usize,
    network: usize,
    addresses: HashMap<String, usize>,
}

#[derive(Default)]
pub(super) struct Budget(Arc<Mutex<Counts>>);
pub(super) struct Permit {
    counts: Arc<Mutex<Counts>>,
    network: bool,
    address: Option<String>,
}
impl Budget {
    fn take(&self, origin: &Origin, p: &Policy) -> Result<Permit> {
        let mut counts = self.0.lock().unwrap();
        let network = origin.network();
        if (if network {
            counts.network
        } else {
            counts.local
        }) >= p.max_sessions
        {
            return Err("max_sessions".into());
        }
        let address = origin
            .remote
            .as_deref()
            .filter(|s| network && !s.is_empty())
            .map(|s| {
                s.parse::<SocketAddr>()
                    .map(|a| a.ip().to_string())
                    .unwrap_or_else(|_| s.to_owned())
            });
        if let Some(ip) = &address {
            let n = counts.addresses.entry(ip.clone()).or_default();
            if *n >= p.max_handshakes_per_remote {
                return Err("max_handshakes".into());
            }
            *n += 1;
        }
        if network {
            counts.network += 1;
        } else {
            counts.local += 1;
        }
        Ok(Permit {
            counts: self.0.clone(),
            network,
            address,
        })
    }
}
impl Drop for Permit {
    fn drop(&mut self) {
        let mut counts = self.counts.lock().unwrap();
        if self.network {
            counts.network -= 1;
        } else {
            counts.local -= 1;
        }
        if let Some(ip) = &self.address {
            if let Some(n) = counts.addresses.get_mut(ip) {
                *n -= 1;
                if *n == 0 {
                    counts.addresses.remove(ip);
                }
            }
        }
    }
}

pub(super) struct Attempt {
    pub id: Id,
    pub origin: Origin,
    key: [u8; 32],
    _permit: Permit,
}

impl State {
    fn active(&self) -> impl Iterator<Item = &super::Session> {
        self.sessions
            .values()
            .filter(|s| s.registration.is_some() && !s.mux.is_closed())
    }
    fn replacement(&self, mobile: bool, id: &str) -> bool {
        mobile && self.active().any(|s| s.device.as_deref() == Some(id))
    }
    fn pairing_allowed(&self, origin: &Origin, p: &Policy) -> bool {
        matches!(self.workspace, Workspace::Ready(_))
            && origin.pairing(p)
            && self.active().filter(|s| s.device.is_none()).count() < p.max_pairing_sessions
    }

    pub(super) fn disconnect(
        &mut self,
        device: &str,
        reason: &str,
        grace: Duration,
    ) -> Vec<(Id, Arc<AtomicBool>)> {
        let Self { sessions, rtc, .. } = self;
        let mut closed = Vec::new();
        sessions.retain(|id, session| {
            if session.device.as_deref() != Some(device) {
                return true;
            }
            rtc.remove(id);
            session.mux.revoke(reason, grace);
            closed.push((*id, session.close_notified.clone()));
            false
        });
        closed
    }
}

impl Network {
    pub fn listeners_snapshot(&self) -> Value {
        let state = self.state.lock().unwrap();
        let mut listeners = Vec::new();
        for (&id, listener) in &state.listeners {
            match listener {
                Listener::Wss {
                    options,
                    port,
                    stop,
                    ..
                } if !stop.is_cancelled() => {
                    listeners.push(json!({
                        "listener": id,
                        "kind": "wss",
                        "host": options.host,
                        "port": port,
                    }));
                }
                #[cfg(unix)]
                Listener::Socket { stop, .. } if !stop.is_cancelled() => {
                    listeners.push(json!({
                        "listener": id,
                        "kind": "socket",
                    }));
                }
                Listener::Rtc { stop, .. } if !stop.is_cancelled() => {
                    listeners.push(json!({
                        "listener": id,
                        "kind": "rtc",
                    }));
                }
                _ => {}
            }
        }
        listeners.sort_by_key(|v| v["listener"].as_u64().unwrap_or(0));
        Value::Array(listeners)
    }

    pub(super) fn configure(
        &self,
        policy: Policy,
        listeners: Option<Vec<Id>>,
        mut bytes: Vec<u8>,
    ) -> Result<Vec<oneshot::Receiver<()>>> {
        let key = X25519KeyPair::from_private_slice(&bytes).map_err(bad_params);
        bytes.fill(0);
        let key = key?;
        if !(1..=4096).contains(&policy.max_sessions) || policy.max_handshakes_per_remote == 0 {
            return Err("bad_params".into());
        }
        let mut state = self.state.lock().unwrap();
        let changed = state
            .server
            .as_ref()
            .is_some_and(|s| s.key.public_key != key.public_key);
        let mut dones = Vec::new();
        if let Some(keep) = listeners {
            let mut known: Vec<Id> = state
                .listeners
                .keys()
                .chain(state.listener_gen.keys())
                .copied()
                .collect();
            known.sort_unstable();
            known.dedup();
            for id in known {
                if !keep.contains(&id) {
                    if let Some(done) = state.withdraw(id) {
                        dones.push(done);
                    }
                }
            }
        }
        for s in state.sessions.values() {
            if s.registration
                .as_ref()
                .is_some_and(|r| changed || r.relayed && !policy.relay)
            {
                s.mux.close("unpublished");
            }
        }
        state.server = Some(Server { policy, key });
        Ok(dones)
    }

    pub(super) fn reserve(
        &self,
        origin: Origin,
        single: bool,
    ) -> Result<(Attempt, ServerSessionOptions)> {
        let mut state = self.state.lock().unwrap();
        let server = state.server.as_ref().ok_or("not_published")?;
        if !origin.valid(server, &server.key.public_key) {
            return Err("unpublished".into());
        }
        let permit = state.budget.take(&origin, &server.policy)?;
        let opts = server.options(single);
        state.next = state.next.checked_add(1).ok_or("session_limit")?;
        Ok((
            Attempt {
                id: state.next,
                origin,
                key: opts.static_key_pair.public_key,
                _permit: permit,
            },
            opts,
        ))
    }

    pub(super) fn lookup(
        &self,
        attempt: &Attempt,
    ) -> impl FnOnce([u8; 32], Hello) -> Decision + Send + 'static {
        let net = self.clone();
        let key = attempt.key;
        let origin = attempt.origin.clone();
        move |public, _| {
            Box::pin(async move {
                let admission = net.devices.check(public).await?;
                let state = net.state.lock().unwrap();
                let server = state
                    .server
                    .as_ref()
                    .filter(|s| origin.valid(s, &key))
                    .ok_or("unpublished")?;
                let p = &server.policy;
                let full = state.active().count() >= p.max_sessions;
                Ok(match &admission.identity {
                    Identity::Paired { id, mobile } if !full || state.replacement(*mobile, id) => {
                        DeviceLookupResult::Ok {
                            device_id: id.to_owned(),
                        }
                    }
                    Identity::Revoked => DeviceLookupResult::Revoked,
                    Identity::Unknown if !full || !origin.pairing(p) => {
                        DeviceLookupResult::Unknown {
                            allow_pairing: state.pairing_allowed(&origin, p),
                        }
                    }
                    _ => DeviceLookupResult::Drop {
                        reason: "max_sessions".into(),
                    },
                })
            })
        }
    }

    pub(super) async fn admit(&self, attempt: Attempt, session: HublinkSession) -> Result<Reply> {
        let mux = session.mux.clone();
        self.install(attempt, session)
            .await
            .inspect_err(|e| mux.close(&e.code))
    }

    async fn install(&self, attempt: Attempt, session: HublinkSession) -> Result<Reply> {
        let Attempt {
            id,
            origin,
            key,
            _permit,
        } = attempt;
        let public = session.peer_static_pub_key.ok_or("handshake_failed")?;
        let mut confirmed = false;
        loop {
            // Always acquire the device gate before the session lock. No
            // revocation can fit between checking the key and registration.
            let wait = {
                let admission = self.devices.check(public).await?;
                let mut state = self.state.lock().unwrap();
                let server = state
                    .server
                    .as_ref()
                    .filter(|s| origin.valid(s, &key))
                    .ok_or("unpublished")?;
                if session.mux.is_closed() {
                    return Err("session_closed".into());
                }
                if origin.listener == super::rtc::RTC && !state.rtc.contains_key(&id) {
                    return Err("rtc_closed".into());
                }
                let policy = &server.policy;
                let replacement = match (&admission.identity, &session.device_id) {
                    (Identity::Paired { id, mobile }, Some(device)) if id == device => {
                        state.replacement(*mobile, id)
                    }
                    (_, Some(_)) => return Err("device_revoked".into()),
                    (Identity::Unknown, None) if state.pairing_allowed(&origin, policy) => false,
                    (_, None) => return Err("pairing_ended".into()),
                };
                if replacement && !confirmed {
                    Duration::from_millis(policy.replace_confirm_ms)
                } else {
                    if !replacement && state.active().count() >= policy.max_sessions {
                        return Err("max_sessions".into());
                    }
                    let probe = (policy.probe_interval_ms > 0).then(|| {
                        let mux = session.mux.clone();
                        net_hublink::keep_alive(
                            mux.clone(),
                            KeepAliveOptions {
                                interval: Duration::from_millis(policy.probe_interval_ms),
                                timeout: Duration::from_millis(policy.probe_timeout_ms),
                                misses: policy.probe_misses,
                            },
                            move || mux.close("peer_unresponsive"),
                        )
                    });
                    let grace = Duration::from_millis(policy.grace_ms.min(1000));
                    let replaced =
                        if let Some(device) = session.device_id.as_ref().filter(|_| replacement) {
                            state.disconnect(device, "session_replaced", grace)
                        } else {
                            Vec::new()
                        };
                    return self
                        .commit_admitted(&mut state, id, origin, session, probe, replaced, public);
                }
            };
            // A replay cannot evict a live session. Probe without either
            // lock and then check the original registration again.
            if !net_hublink::probe_peer(&session.mux, wait).await {
                return Err("peer_unresponsive".into());
            }
            confirmed = true;
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn commit_admitted(
        &self,
        state: &mut State,
        id: Id,
        origin: Origin,
        session: HublinkSession,
        probe: Option<net_hublink::KeepAliveHandle>,
        replaced: Vec<(Id, Arc<AtomicBool>)>,
        public: [u8; 32],
    ) -> Result<Reply> {
        for (old_id, notified) in replaced {
            if !notified.swap(true, Ordering::AcqRel) {
                let _ = self.peer.notify(json!({
                    "op": "close",
                    "session": old_id,
                    "reason": "session_replaced",
                }));
            }
        }
        let metadata = json!({
            "mode":session.mode,"transportKind":session.transport_kind.as_str(),"proto":session.proto,
            "api":session.api,"caps":session.caps,"peerBuild":session.peer_build,"peerStaticPubKey":public,
            "deviceId":session.device_id,"handshakeHash":session.handshake_hash,"verifyKey":session.verify_key,
        });
        let registration = Registration {
            listener: origin.listener,
            remote: origin.remote,
            relayed: origin.relayed,
            metadata: metadata.clone(),
            _probe: probe,
        };
        // RTC already has a workspace waiter for the signaling
        // exchange. Its established transport follows normal recovery.
        // If the workspace pipe just died before retire() ran, still
        // retain an authenticated session for restored().
        if origin.listener != super::rtc::RTC
            && matches!(state.workspace, Workspace::Ready(_))
            && self.announce(id, &registration).is_err()
            && session.device_id.is_none()
        {
            return Err("pairing_ended".into());
        }
        self.register(state, id, session, Some(registration));
        Ok(metadata.into())
    }

    pub(super) fn announce(&self, id: Id, r: &Registration) -> Result<()> {
        self.peer.notify(json!({"op":"connected","listener":r.listener,"session":id,"identity":r.metadata,"remote":r.remote,"relayed":r.relayed}))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use net_hublink::{
        memory_transport_pair, open_l1_only_session, MuxOptions, Role, HUBLINK_API_VERSION,
        HUBLINK_PROTO_VERSION,
    };
    use tokio::time::timeout;

    fn sample_policy_json() -> Value {
        json!({
            "relay": true,
            "localPairing": false,
            "networkPairing": false,
            "maxSessions": 8,
            "maxPairingSessions": 1,
            "maxHandshakesPerRemote": 2,
            "replaceConfirmMs": 1000,
            "graceMs": 1000,
            "probeIntervalMs": 0,
            "probeTimeoutMs": 1000,
            "probeMisses": 2,
            "hello": {
                "proto": { "min": 1, "max": 1 },
                "api": { "min": 1, "max": 1 },
                "build": "test",
                "caps": []
            },
            "maxStreamRecvBytes": 1048576,
            "maxSessionRecvBytes": 2097152,
            "maxSessionReassemblyBytes": 1048576,
            "maxConcurrentStreams": 32
        })
    }

    fn l1_pair(device: Option<&str>) -> (HublinkSession, HublinkSession) {
        let (a, b) = memory_transport_pair(Default::default());
        let client = open_l1_only_session(
            a,
            MuxOptions::new(Role::Initiator, false),
            HUBLINK_PROTO_VERSION,
            HUBLINK_API_VERSION,
            vec![],
        )
        .unwrap();
        let mut server = open_l1_only_session(
            b,
            MuxOptions::new(Role::Responder, false),
            HUBLINK_PROTO_VERSION,
            HUBLINK_API_VERSION,
            vec![],
        )
        .unwrap();
        server.device_id = device.map(str::to_owned);
        (client, server)
    }

    #[tokio::test]
    async fn configure_sync_listeners_snapshot_and_empty_rtc_url() {
        let net = Network::new("serve", || {});
        // Policy rejects dead `listeners` field.
        let mut invalid = sample_policy_json();
        invalid["listeners"] = json!([1]);
        assert!(serde_json::from_value::<Policy>(invalid).is_err());

        let policy: Policy = serde_json::from_value(sample_policy_json()).unwrap();
        let key = vec![7u8; 32];

        // Empty RTC URL does not register listener 3.
        net.publish_rtc(Some(String::new())).unwrap();
        assert_eq!(net.listeners_snapshot(), json!([]));

        net.publish_rtc(Some("https://cloud.example".into()))
            .unwrap();
        {
            let (_tx, done) = oneshot::channel();
            let mut state = net.state.lock().unwrap();
            let gen = state.bump_listener_gen(2);
            state.listeners.insert(
                2,
                Listener::Wss {
                    options: Box::new(net_wss::Listen {
                        host: "127.0.0.1".into(),
                        port: 9443,
                        path: "/hublink".into(),
                        cert: vec![],
                        key: vec![],
                        max_connections: 4,
                        limits: net_wss::Limits {
                            max_message: 65536,
                            high: 32768,
                            low: 4096,
                            timeout: Duration::from_secs(1),
                        },
                    }),
                    port: 9443,
                    gen,
                    stop: CancellationToken::new(),
                    done,
                },
            );
        }

        // Configure with listeners: None preserves existing listeners.
        let dones = net.configure(policy, None, key.clone()).unwrap();
        assert!(dones.is_empty());
        assert_eq!(
            net.claim_snapshot(),
            json!({
                "highest": 0,
                "listeners": [
                    { "listener": 2, "kind": "wss", "host": "127.0.0.1", "port": 9443 },
                    { "listener": 3, "kind": "rtc" }
                ]
            })
        );

        // Configure with listeners: Some([2]) withdraws 3 and bumps listener_gen[3].
        let gen3_before = *net.state.lock().unwrap().listener_gen.get(&3).unwrap();
        let policy2: Policy = serde_json::from_value(sample_policy_json()).unwrap();
        let dones = net.configure(policy2, Some(vec![2]), key.clone()).unwrap();
        assert!(dones.is_empty());
        assert_eq!(
            net.listeners_snapshot(),
            json!([{ "listener": 2, "kind": "wss", "host": "127.0.0.1", "port": 9443 }])
        );
        assert!(*net.state.lock().unwrap().listener_gen.get(&3).unwrap() > gen3_before);

        // Configure with listeners: Some([]) withdraws 2 and returns its done receiver.
        let policy3: Policy = serde_json::from_value(sample_policy_json()).unwrap();
        let dones = net.configure(policy3, Some(vec![]), key).unwrap();
        assert_eq!(dones.len(), 1);
        assert_eq!(net.listeners_snapshot(), json!([]));
        net.shutdown();
    }

    #[tokio::test]
    async fn disconnect_and_phone_replacement_notify_close_immediately_without_duplicate() {
        let net = Network::new("serve", || {});
        let (a, b) = tokio::io::duplex(8192);
        let (peer, _inbox) = host_rpc::Peer::connect(a);
        let (_ws, mut calls) = host_rpc::Peer::connect(b);
        net.bind(peer, 1);
        net.restored();

        // 1. Revocation immediately emits close notification without waiting for the 1s grace.
        let (client1, server1) = l1_pair(Some("dev-revoke"));
        {
            let mut state = net.state.lock().unwrap();
            net.register(&mut state, 1, server1, None);
        }
        net.disconnect_device("dev-revoke");
        let close_ev = timeout(Duration::from_millis(200), calls.recv())
            .await
            .expect("close notification must be immediate")
            .unwrap();
        assert!(close_ev.request.is_none());
        assert_eq!(
            close_ev.value,
            json!({"op": "close", "session": 1, "reason": "device_revoked"})
        );
        // End client transport so wait_closed() finishes; no second close may arrive.
        client1.mux.close("done");
        assert!(timeout(Duration::from_millis(100), calls.recv())
            .await
            .is_err());

        // 2. Phone replacement emits close(old) strictly before connected(new) and deduplicates.
        let (client_old, server_old) = l1_pair(Some("dev-phone"));
        let (_client_new, server_new) = l1_pair(Some("dev-phone"));
        {
            let mut state = net.state.lock().unwrap();
            net.register(&mut state, 2, server_old, None);
            let replaced =
                state.disconnect("dev-phone", "session_replaced", Duration::from_secs(1));
            net.commit_admitted(
                &mut state,
                3,
                Origin {
                    listener: 2,
                    remote: Some("127.0.0.1:1234".into()),
                    relayed: false,
                    stop: CancellationToken::new(),
                },
                server_new,
                None,
                replaced,
                [9u8; 32],
            )
            .unwrap();
        }
        let first = timeout(Duration::from_millis(200), calls.recv())
            .await
            .unwrap()
            .unwrap();
        let second = timeout(Duration::from_millis(200), calls.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            first.value,
            json!({"op": "close", "session": 2, "reason": "session_replaced"})
        );
        assert_eq!(second.value["op"], "connected");
        assert_eq!(second.value["session"], 3);

        client_old.mux.close("done");
        assert!(timeout(Duration::from_millis(100), calls.recv())
            .await
            .is_err());
        net.shutdown();
    }

    #[tokio::test]
    async fn commit_retains_paired_session_on_dead_workspace_and_restored_recovers_it() {
        let net = Network::new("serve", || {});
        let (a1, b1) = tokio::io::duplex(8192);
        let (peer1, _inbox1) = host_rpc::Peer::connect(a1);
        let (ws1, _calls1) = host_rpc::Peer::connect(b1);
        net.bind(peer1.clone(), 1);
        net.restored();

        // Simulate workspace death right before retire() runs.
        peer1.close();
        drop(ws1);

        // Paired session survives failed announce and is retained in state.sessions.
        let (_client_paired, server_paired) = l1_pair(Some("dev-keep"));
        {
            let mut state = net.state.lock().unwrap();
            net.commit_admitted(
                &mut state,
                10,
                Origin {
                    listener: 2,
                    remote: Some("127.0.0.1:5000".into()),
                    relayed: false,
                    stop: CancellationToken::new(),
                },
                server_paired,
                None,
                vec![],
                [5u8; 32],
            )
            .unwrap();
            assert!(state.sessions.contains_key(&10));
            assert!(!state.sessions[&10].mux.is_closed());
        }

        // Pairing-only session fails with pairing_ended when workspace peer is dead.
        let (_client_pair, server_pair) = l1_pair(None);
        {
            let mut state = net.state.lock().unwrap();
            let err = net
                .commit_admitted(
                    &mut state,
                    11,
                    Origin {
                        listener: 2,
                        remote: None,
                        relayed: false,
                        stop: CancellationToken::new(),
                    },
                    server_pair,
                    None,
                    vec![],
                    [6u8; 32],
                )
                .unwrap_err();
            assert_eq!(err.code, "pairing_ended");
            assert!(!state.sessions.contains_key(&11));
        }

        // Retire old workspace, bind a new dead peer -> restored() breaks cleanly; then bind live peer -> announces session 10.
        net.retire();
        let (a_dead, _b_dead) = tokio::io::duplex(8192);
        let (dead_peer, _) = host_rpc::Peer::connect(a_dead);
        dead_peer.close();
        net.bind(dead_peer, 2);
        net.restored();

        net.retire();
        let (a2, b2) = tokio::io::duplex(8192);
        let (peer2, _inbox2) = host_rpc::Peer::connect(a2);
        let (_ws2, mut calls2) = host_rpc::Peer::connect(b2);
        net.bind(peer2, 3);
        net.restored();

        let restored_ev = timeout(Duration::from_millis(200), calls2.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(restored_ev.value["op"], "connected");
        assert_eq!(restored_ev.value["session"], 10);
        net.shutdown();
    }
}
