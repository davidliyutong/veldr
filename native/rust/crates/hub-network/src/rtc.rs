//! Signaling stays with the publishing workspace. Once admitted, the peer's
//! channels, authenticated L1 session and stream handlers live with the hub.
use super::{
    admission::{Attempt, Origin},
    closed, Id, Listener, Network, Reply, Request, Result,
};
use net_rtc::{
    RtcEvent, RtcHublinkSession, RtcIceCandidate, RtcIceServer, RtcRole, RtcSessionConfig,
    RtcSessionDescription, RtcSignalingHandle,
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{sync::Arc, time::Duration};
use tokio::sync::{mpsc, oneshot, Mutex};

pub(super) const RTC: Id = 3;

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
    ready: Option<(Ready, Attempt)>,
}

impl Signal {
    pub(super) fn close(self, reason: &str) {
        self.peer.close(reason);
    }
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
    pub(super) fn publish_rtc(&self, url: Option<String>) -> Result<Reply> {
        let url = url.filter(|u| !u.is_empty());
        let mut state = self.state.lock().unwrap();
        if matches!(
            state.listeners.get(&RTC),
            Some(Listener::Rtc { url: current, stop })
                if !stop.is_cancelled() && Some(current) == url.as_ref()
        ) {
            return Ok(Value::Null.into());
        }
        state.withdraw(RTC);
        if let Some(url) = url {
            state.listeners.insert(
                RTC,
                Listener::Rtc {
                    url,
                    stop: tokio_util::sync::CancellationToken::new(),
                },
            );
        }
        Ok(Value::Null.into())
    }

    async fn rtc_command(&self, cmd: Command, data: Vec<u8>) -> Result<Reply> {
        if !data.is_empty() {
            return Err("bad_params".into());
        }
        use Command::*;
        match cmd {
            Publish { url } => return self.publish_rtc(url),
            Start { options, remote } => {
                let stop = {
                    let state = self.state.lock().unwrap();
                    let Some(Listener::Rtc { stop, .. }) = state.listeners.get(&RTC) else {
                        return Err("rtc_unavailable".into());
                    };
                    stop.child_token()
                };
                let (attempt, opts) = self.reserve(
                    Origin {
                        listener: RTC,
                        remote,
                        relayed: false,
                        stop: stop.clone(),
                    },
                    false,
                )?;
                let id = attempt.id;
                let owner = self.peer.current()?;
                let rtc =
                    RtcHublinkSession::start_server(options.config()?, opts, self.lookup(&attempt))
                        .await
                        .map_err(closed)?;
                let mut state = self.state.lock().unwrap();
                if stop.is_cancelled() || !self.peer.is_current(&owner) {
                    rtc.signaling.close("unpublished");
                    return Err("rtc_unavailable".into());
                }
                state.rtc.insert(
                    id,
                    Signal {
                        peer: rtc.signaling,
                        events: Arc::new(Mutex::new(rtc.events)),
                        ready: Some((rtc.session_rx, attempt)),
                    },
                );
                return Ok(json!(id).into());
            }
            Wait { session: id } => {
                let (wait, attempt) = {
                    let mut state = self.state.lock().unwrap();
                    state
                        .rtc
                        .get_mut(&id)
                        .ok_or("rtc_closed")?
                        .ready
                        .take()
                        .ok_or("already_attached")?
                };
                let answer = match wait.await {
                    Ok(Ok(session)) => self.admit(attempt, session).await,
                    _ => Err("rtc_handshake_failed".into()),
                };
                if answer.is_err() {
                    self.state.lock().unwrap().rtc.remove(&id);
                }
                return answer;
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
