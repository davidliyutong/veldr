// @state terminal-service | Machine namespace | owner exit, core stop or takeover | probe the socket and verify process identity under the lock | disconnect on retirement | Verified daemon owner connection
//! One serialized owner of the built-in terminal daemon. The retiring node
//! only releases ownership. Its successor verifies the daemon before reuse,
//! and waits for the inherited lock before restoring surviving holders.
#![cfg(unix)]
mod daemon;
pub mod environment;
mod peer;
use machine_io::assets::Executable;
pub use peer::connect;
use peer::{probe, Kind, Peer, Probe};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{io, path::PathBuf};
use tokio::{net::UnixStream, sync::Mutex};

pub struct Config {
    pub home: PathBuf,
    pub run: PathBuf,
    pub db: PathBuf,
    pub log: PathBuf,
    pub session: String,
    pub instance: String,
    pub host_id: String,
    pub prefix: String,
    pub version: String,
    pub binary: Executable,
    pub holder: Executable,
    pub legacy: Executable,
}

pub struct Service {
    config: Config,
    state: Mutex<State>,
}
enum State {
    Serving(Option<UnixStream>),
    Retired,
}

#[derive(Deserialize)]
pub struct Request {
    action: String,
    #[serde(default)]
    restart: bool,
    #[serde(default)]
    hc_inventory: Option<String>,
    #[serde(default)]
    core: Option<String>,
}

impl Service {
    pub fn new(config: Config) -> Self {
        Self {
            config,
            state: Mutex::new(State::Serving(None)),
        }
    }

    // Inspect without disturbing the current node. An ambiguous owner
    // prevents a replacement before the running listener has been touched.
    pub async fn preflight(&self) -> io::Result<bool> {
        if matches!(probe(&self.config.run).await?,Probe::Active(peer) if !matches!(peer.kind,Kind::Legacy))
        {
            self.config.available().await?;
            return Ok(true);
        }
        Ok(false)
    }

    pub async fn adopt(&self, handover: bool) -> io::Result<()> {
        let mut state = self.state.lock().await;
        let State::Serving(owner) = &mut *state else {
            return Err(io::ErrorKind::NotConnected.into());
        };
        let observed = probe(&self.config.run).await?;
        match observed {
            Probe::Active(ref p) if matches!(p.kind, Kind::Legacy) => Ok(()),
            Probe::Active(p) if self.config.matches(&p).await => {
                *owner = Some(p.own().await?);
                Ok(())
            }
            observed if handover => self.ensure(owner, observed, false, true).await.map(|_| ()),
            _ => Ok(()),
        }
    }

    pub async fn retire(&self) {
        *self.state.lock().await = State::Retired;
    }

    // After a lost ownership connection only reattach to the same build.
    // Probes never authorize launching a stopped core.
    pub async fn maintain(&self) {
        let Ok(mut state) = self.state.try_lock() else {
            return;
        };
        let State::Serving(Some(owner)) = &mut *state else {
            return;
        };
        if matches!(owner.try_read(&mut [0;1]),Err(e) if e.kind()==io::ErrorKind::WouldBlock) {
            return;
        }
        match probe(&self.config.run).await {
            Ok(Probe::Active(p)) if self.config.matches(&p).await => {
                if let Ok(next) = p.own().await {
                    *owner = next;
                }
            }
            Ok(Probe::Absent(_)) => *state = State::Serving(None),
            _ => (),
        }
    }

    async fn ensure(
        &self,
        owner: &mut Option<UnixStream>,
        observed: Probe,
        restart: bool,
        handover: bool,
    ) -> io::Result<Option<&'static str>> {
        let mut action = "start";
        if let Probe::Active(peer) = observed {
            match peer.kind {
                Kind::Legacy => return Err(io::Error::other("legacy service is active")),
                Kind::InProcess if !handover => {
                    return Err(io::Error::other("prior service still active"))
                }
                Kind::InProcess => (),
                Kind::Standalone { .. } => {
                    if !restart && self.config.matches(&peer).await {
                        *owner = Some(peer.own().await?);
                        return Ok(None);
                    }
                    self.config.detach(&peer).await?;
                    action = "restart";
                }
            }
        }
        owner.take();
        let Some(peer) = self.config.launch(handover).await? else {
            return Ok(None);
        };
        *owner = Some(peer.own().await?);
        Ok(Some(action))
    }

    /// Called with the exclusive node lock and no published listener.
    /// A running herdr-core needs its legacy layout imported before stop.
    pub async fn stop_offline(&self) -> io::Result<Option<bool>> {
        let observed = probe(&self.config.run).await?;
        match &observed {
            Probe::Active(p) if matches!(p.kind, Kind::Legacy) => return Ok(None),
            Probe::Absent(_) if !self.config.has_holders().await? => return Ok(Some(false)),
            _ => (),
        }
        self.stop(&mut None, observed).await?;
        Ok(Some(true))
    }

    async fn stop(&self, owner: &mut Option<UnixStream>, observed: Probe) -> io::Result<()> {
        if let Probe::Active(mut peer) = observed {
            if !peer.current(&self.config.run) {
                return Err(io::ErrorKind::PermissionDenied.into());
            }
            peer.stop().await?;
            self.config.wait_for_release(&peer).await?;
        }
        owner.take();
        self.config.stop_holders().await
    }

    async fn status(&self, peer: Option<&Peer>) -> io::Result<Value> {
        let config = &self.config;
        let (holder, legacy) = tokio::try_join!(
            daemon::facts(config.holder.clone()),
            daemon::facts(config.legacy.clone())
        )?;
        let mut status = json!({"atomic_ensure":true,"session":config.session,"socket":config.run.join("hc.sock"),
            "kind":"internal","running":peer.is_some(),"pty_holder":holder,"herdr_core":legacy});
        if let Some(peer) = peer {
            status["version"] = peer.version.clone().into();
        }
        Ok(status)
    }

    // Legacy installs and running herdr-core sessions
    // stay with the temporary compatibility adapter. It cannot start termcore.
    pub async fn handle(&self, r: Request) -> io::Result<Option<Value>> {
        let mut state = self.state.lock().await;
        let State::Serving(owner) = &mut *state else {
            return Ok(Some(
                json!({"ok":false,"code":"unavailable","error":"node retired"}),
            ));
        };
        if matches!(r.action.as_str(), "install" | "install-embedded") {
            return Ok(None);
        }
        let mut observed = match probe(&self.config.run).await {
            Ok(probe) => probe,
            Err(_) => {
                return Ok(Some(
                    json!({"ok":false,"code":if r.action=="stop"{"stop_failed"}else{"start_failed"},"error":"terminal socket occupied","hc_installed":false}),
                ))
            }
        };
        let peer = match &observed {
            Probe::Active(p) if matches!(p.kind, Kind::Legacy) => return Ok(None),
            Probe::Active(p) => Some(p.as_ref()),
            Probe::Absent(_) => {
                let embedded = self.config.binary.embedded().is_some()
                    && self.config.holder.embedded().is_some();
                if !embedded
                    && r.core.as_deref() != Some("internal")
                    && !self.config.has_holders().await?
                    && (r.core.as_deref() == Some("herdr-core")
                        || self.config.available().await.is_err())
                {
                    return Ok(None);
                }
                None
            }
        };
        if r.action == "status" {
            let mut status = self.status(peer).await?;
            if let Some(document) = &r.hc_inventory {
                let mut counts = match &mut observed {
                    Probe::Active(peer) => match peer.inventory(document).await {
                        Ok((live, version)) if peer.current(&self.config.run) => {
                            json!({"state":"internal","live":live,"layoutVersion":version})
                        }
                        Ok(_) => json!({"state":"unknown","reason":"changed"}),
                        Err(_) => json!({"state":"unknown","reason":"unreachable"}),
                    },
                    Probe::Absent(_) => json!({"state":"unknown","reason":"stopped"}),
                };
                counts["instance"] = self.config.instance.clone().into();
                counts["host"] = self.config.host_id.clone().into();
                status["inventory"] = counts;
            }
            return Ok(Some(json!({"ok":true,"hc":status})));
        }
        let change = match r.action.as_str() {
            "start" | "ensure" | "restart" => {
                self.ensure(
                    owner,
                    observed,
                    r.action == "restart" || (r.action == "ensure" && r.restart),
                    false,
                )
                .await
            }
            "stop" => self.stop(owner, observed).await.map(|_| None),
            _ => {
                return Ok(Some(
                    json!({"ok":false,"error":"invalid terminal operation","code":"bad_params"}),
                ))
            }
        };
        let mut reply = match change {
            Ok(action) => {
                let mut value = json!({"ok":true});
                if r.action == "ensure" {
                    if let Some(action) = action {
                        value["hc_action"] = action.into();
                    }
                }
                value
            }
            Err(e) => {
                let code = match e.raw_os_error() {
                    Some(libc::ENOSPC | libc::EDQUOT) => "no_space",
                    Some(libc::ENOENT) => "not_installed",
                    _ if r.action == "stop" => "stop_failed",
                    _ if e.kind() == io::ErrorKind::InvalidData => "bad_digest",
                    _ => "start_failed",
                };
                json!({"ok":false,"code":code,"error":e.to_string()})
            }
        };
        if r.action == "ensure" {
            reply["hc_installed"] = false.into();
        }
        let after = probe(&self.config.run).await;
        reply["hc"] = self
            .status(match &after {
                Ok(Probe::Active(p)) => Some(p),
                _ => None,
            })
            .await?;
        Ok(Some(reply))
    }
}
