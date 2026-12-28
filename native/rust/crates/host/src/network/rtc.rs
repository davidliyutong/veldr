//! Signaling stays with the publishing workspace. Once admitted, the peer's
//! channels, authenticated L1 session and stream handlers live with the hub.
use super::{
    closed,
    ingress::{lookup, Accept},
    Id, ListenerIdentity, Network, Reply, Request, Result,
};
use net_rtc::{
    RtcEvent, RtcHublinkSession, RtcIceCandidate, RtcIceServer, RtcRole, RtcSessionConfig,
    RtcSessionDescription, RtcSignalingHandle,
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{sync::Arc, time::Duration};
use tokio::sync::{mpsc, oneshot, Mutex};

const RTC: Id = 3;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Options {
    role: RtcRole,
    #[serde(default)]
    ice_servers: Vec<RtcIceServer>,
    high_water_mark: Option<usize>,
    low_water_mark: Option<usize>,
    max_message_size: Option<u32>,
    max_message_cap: Option<u32>,
    include_loopback: Option<bool>,
    failed_grace_ms: Option<u32>,
}

impl Options {
    fn config(self) -> Result<RtcSessionConfig> {
        if self.role != RtcRole::Answerer {
            return Err("bad_params".into());
        }
        let mut config = RtcSessionConfig::new(self.role);
        config.ice_servers = self.ice_servers;
        // SCTP fragments all three channels on one association. Limit the
        // bulk data already inside SCTP so a terminal reply can pass it.
        config.high_water_mark = self.high_water_mark.unwrap_or(128 << 10);
        config.low_water_mark = self.low_water_mark.unwrap_or(config.high_water_mark / 4);
        config.max_message_size = self.max_message_size;
        config.max_message_cap = self.max_message_cap.unwrap_or(config.max_message_cap);
        config.include_loopback = self.include_loopback.unwrap_or_default();
        if let Some(ms) = self.failed_grace_ms {
            config.failed_grace = Duration::from_millis(ms.into())
        }
        Ok(config)
    }
}

type Ready = oneshot::Receiver<std::result::Result<net_hublink::HublinkSession, net_rtc::RtcError>>;
pub(super) struct Signal {
    peer: RtcSignalingHandle,
    events: Arc<Mutex<mpsc::UnboundedReceiver<RtcEvent>>>,
    ready: Option<Ready>,
    remote: Option<String>,
    key: [u8; 32],
}

#[derive(Deserialize)]
#[serde(
    tag = "op",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub(super) enum Command {
    Publish {
        url: Option<String>,
    },
    Start {
        options: Options,
        config: Accept,
        remote: Option<String>,
    },
    Event {
        session: Id,
    },
    Wait {
        session: Id,
    },
    Answer {
        session: Id,
    },
    Remote {
        session: Id,
        description: RtcSessionDescription,
    },
    Ice {
        session: Id,
        candidate: RtcIceCandidate,
    },
    Close {
        session: Id,
        reason: String,
    },
}

impl Network {
    pub(super) fn rtc(&self, mut request: Request, command: Command, data: Vec<u8>) {
        let net = self.clone();
        tokio::spawn(async move {
            let result = tokio::select! {
                biased;
                _=request.cancelled()=>Err("cancelled".into()),
                result=net.rtc_command(command,data)=>result,
            };
            request.answer(result)
        });
    }
    fn rtc_handle(&self, id: Id) -> Result<RtcSignalingHandle> {
        self.state
            .lock()
            .unwrap()
            .rtc
            .get(&id)
            .map(|s| s.peer.clone())
            .ok_or("rtc_closed".into())
    }
    fn publish_rtc(&self, url: Option<String>) -> Result<Reply> {
        let identity = url.map(|s| ListenerIdentity::Rtc(crate::hash(s.as_bytes())));
        if let Some(identity) = identity.as_ref() {
            if let Ok(Some(binding)) = self.adopt(RTC, identity) {
                return Ok(binding);
            }
        }
        let mut state = self.state.lock().unwrap();
        if state.claimed.get(&RTC) != identity.as_ref() || state.recoverable.contains_key(&RTC) {
            for signal in state.rtc.drain().map(|(_, s)| s) {
                signal.peer.close("unpublished");
            }
            for session in state
                .sessions
                .values()
                .filter(|s| s.registration.as_ref().is_some_and(|r| r.listener == RTC))
            {
                session.mux.close("unpublished")
            }
            state.recoverable.remove(&RTC);
            if let Some(identity) = identity {
                state.claimed.insert(RTC, identity);
            } else {
                state.claimed.remove(&RTC);
            }
        }
        Ok(Value::Null.into())
    }

    async fn rtc_command(&self, cmd: Command, mut data: Vec<u8>) -> Result<Reply> {
        use Command::*;
        match cmd {
            Publish { url } => return self.publish_rtc(url),
            Start {
                options,
                config,
                remote,
            } => {
                let opts = config.options(&mut data, false)?;
                let key = opts.static_key_pair.public_key;
                let id = {
                    let mut state = self.state.lock().unwrap();
                    if !state.claimed.contains_key(&RTC) || state.rtc.len() >= 128 {
                        return Err("rtc_unavailable".into());
                    }
                    state.next = state.next.checked_add(1).ok_or("session_limit")?;
                    state.next
                };
                let peer = self.peer.current()?;
                let rtc = RtcHublinkSession::start_server(
                    options.config()?,
                    opts,
                    move |public, hello| lookup(peer, id, public, hello),
                )
                .await
                .map_err(closed)?;
                let mut state = self.state.lock().unwrap();
                if !state.claimed.contains_key(&RTC) || state.rtc.len() >= 128 {
                    return Err("rtc_unavailable".into());
                }
                state.rtc.insert(
                    id,
                    Signal {
                        peer: rtc.signaling,
                        events: Arc::new(Mutex::new(rtc.events)),
                        ready: Some(rtc.session_rx),
                        remote,
                        key,
                    },
                );
                return Ok(json!(id).into());
            }
            Wait { session: id } => {
                let (wait, key, remote) = {
                    let mut state = self.state.lock().unwrap();
                    let s = state.rtc.get_mut(&id).ok_or("rtc_closed")?;
                    (
                        s.ready.take().ok_or("already_attached")?,
                        s.key,
                        s.remote.clone(),
                    )
                };
                match wait.await {
                    Ok(Ok(session)) if self.state.lock().unwrap().rtc.contains_key(&id) => {
                        return Ok(self.admit(id, session, key, RTC, remote, false))
                    }
                    _ => {
                        self.state.lock().unwrap().rtc.remove(&id);
                        return Err("rtc_handshake_failed".into());
                    }
                }
            }
            Event { session } => {
                let events = self
                    .state
                    .lock()
                    .unwrap()
                    .rtc
                    .get(&session)
                    .ok_or("rtc_closed")?
                    .events
                    .clone();
                let mut receiver = events.try_lock().map_err(|_| "reader_busy")?;
                let event = receiver.recv().await;
                let mut value = json!(event);
                if let Some(obj) = value.as_object_mut() {
                    if let Some(index) = obj.remove("sdpMlineIndex") {
                        obj.insert("sdpMLineIndex".to_owned(), index);
                    }
                }
                return Ok(value.into());
            }
            Answer { session } => {
                return Ok(json!(self
                    .rtc_handle(session)?
                    .create_answer()
                    .await
                    .map_err(closed)?)
                .into())
            }
            Remote {
                session,
                description,
            } => self
                .rtc_handle(session)?
                .set_remote_description(description)
                .await
                .map_err(closed)?,
            Ice { session, candidate } => self
                .rtc_handle(session)?
                .add_ice_candidate(candidate)
                .await
                .map_err(closed)?,
            Close { session, reason } => {
                if let Some(s) = self.state.lock().unwrap().rtc.remove(&session) {
                    s.peer.close(&reason);
                }
            }
        }
        Ok(Value::Null.into())
    }
}
