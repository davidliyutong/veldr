//! Noise runs against the last published policy, independently of the
//! workspace. A pairing request still needs a live approval service.
use super::{bad_params, Id, Network, Registration, Reply, Result, State, Workspace};
use device_registry::Identity;
use net_hublink::{
    DeviceLookupResult, Hello, HublinkSession, KeepAliveOptions, MuxOptions, Role,
    ServerSessionOptions, X25519KeyPair,
};
use serde::Deserialize;
use serde_json::json;
use std::{
    collections::HashMap,
    net::SocketAddr,
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio_util::sync::CancellationToken;
type Decision = std::pin::Pin<
    Box<dyn std::future::Future<Output = std::result::Result<DeviceLookupResult, String>> + Send>,
>;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Policy {
    listeners: Vec<Id>,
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

    pub(super) fn disconnect(&mut self, device: &str, reason: &str, grace: Duration) {
        let Self { sessions, rtc, .. } = self;
        sessions.retain(|id, session| {
            if session.device.as_deref() != Some(device) {
                return true;
            }
            rtc.remove(id);
            session.mux.revoke(reason, grace);
            false
        });
    }
}

impl Network {
    pub(super) fn configure(&self, policy: Policy, mut bytes: Vec<u8>) -> Result<()> {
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
        for id in state.listeners.keys().copied().collect::<Vec<_>>() {
            if !policy.listeners.contains(&id) {
                state.withdraw(id);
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
        Ok(())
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
                    if let Some(device) = session.device_id.as_ref().filter(|_| replacement) {
                        state.disconnect(device, "session_replaced", grace);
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
                    if origin.listener != super::rtc::RTC
                        && matches!(state.workspace, Workspace::Ready(_))
                    {
                        self.announce(id, &registration)?;
                    }
                    self.register(&mut state, id, session, Some(registration));
                    return Ok(metadata.into());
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

    pub(super) fn announce(&self, id: Id, r: &Registration) -> Result<()> {
        self.peer.notify(json!({"op":"connected","listener":r.listener,"session":id,"identity":r.metadata,"remote":r.remote,"relayed":r.relayed}))
    }
}
