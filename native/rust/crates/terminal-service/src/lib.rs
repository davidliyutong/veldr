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
use std::{future::Future, io, path::PathBuf, time::Duration};
use tokio::{
    net::UnixStream,
    sync::{watch, Mutex, MutexGuard},
    time::timeout,
};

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

const RETIRE_LOCK_TIMEOUT: Duration = Duration::from_millis(250);

pub struct Service {
    config: Config,
    state: Mutex<State>,
    retire_tx: watch::Sender<bool>,
}
enum State {
    Serving(Option<UnixStream>),
    Retired,
}

/// Ensures any lock-holding path (`adopt`, `handle`, `maintain`) transitions
/// `State` to `Retired` and drops `owner` if retirement fired before or during
/// the operation — including on cancellation or task abort.
struct RetireOnDrop<'a> {
    guard: MutexGuard<'a, State>,
    retire_tx: &'a watch::Sender<bool>,
}

impl<'a> RetireOnDrop<'a> {
    fn new(mut guard: MutexGuard<'a, State>, retire_tx: &'a watch::Sender<bool>) -> Self {
        if *retire_tx.borrow() {
            *guard = State::Retired;
        }
        Self { guard, retire_tx }
    }

    fn retired(&self) -> bool {
        *self.retire_tx.borrow() || matches!(*self.guard, State::Retired)
    }

    fn owner_mut(&mut self) -> Option<&mut Option<UnixStream>> {
        if *self.retire_tx.borrow() {
            *self.guard = State::Retired;
            return None;
        }
        match &mut *self.guard {
            State::Serving(owner) => Some(owner),
            State::Retired => None,
        }
    }

    fn set_owner(&mut self, stream: UnixStream) -> bool {
        if *self.retire_tx.borrow() {
            *self.guard = State::Retired;
            drop(stream);
            return false;
        }
        match &mut *self.guard {
            State::Serving(owner) => {
                *owner = Some(stream);
                true
            }
            State::Retired => {
                drop(stream);
                false
            }
        }
    }

    fn clear_owner(&mut self) {
        if *self.retire_tx.borrow() {
            *self.guard = State::Retired;
        } else if let State::Serving(owner) = &mut *self.guard {
            owner.take();
        }
    }
}

impl Drop for RetireOnDrop<'_> {
    fn drop(&mut self) {
        if *self.retire_tx.borrow() {
            *self.guard = State::Retired;
        }
    }
}

fn retired_err() -> io::Error {
    io::ErrorKind::NotConnected.into()
}

fn retired_reply() -> Value {
    json!({"ok":false,"code":"unavailable","error":"node retired"})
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
        let (retire_tx, _) = watch::channel(false);
        Self {
            config,
            state: Mutex::new(State::Serving(None)),
            retire_tx,
        }
    }

    pub fn retire_rx(&self) -> watch::Receiver<bool> {
        self.retire_tx.subscribe()
    }

    async fn race_retire<F: Future>(&self, fut: F) -> Option<F::Output> {
        if *self.retire_tx.borrow() {
            return None;
        }
        let mut rx = self.retire_tx.subscribe();
        tokio::select! {
            biased;
            _ = rx.wait_for(|retired| *retired) => None,
            out = fut => {
                if *self.retire_tx.borrow() {
                    None
                } else {
                    Some(out)
                }
            }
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
        let Some(guard) = self.race_retire(self.state.lock()).await else {
            return Err(retired_err());
        };
        let mut state = RetireOnDrop::new(guard, &self.retire_tx);
        if state.retired() {
            return Err(retired_err());
        }
        let observed = self
            .race_retire(probe(&self.config.run))
            .await
            .ok_or_else(retired_err)??;
        match observed {
            Probe::Active(ref p) if matches!(p.kind, Kind::Legacy) => Ok(()),
            Probe::Active(p) => {
                let matched = self
                    .race_retire(self.config.matches(&p))
                    .await
                    .ok_or_else(retired_err)?;
                if matched {
                    let stream = self.race_retire(p.own()).await.ok_or_else(retired_err)??;
                    if !state.set_owner(stream) {
                        return Err(retired_err());
                    }
                    Ok(())
                } else if handover {
                    self.ensure(&mut state, Probe::Active(p), false, true)
                        .await
                        .map(|_| ())
                } else {
                    Ok(())
                }
            }
            observed if handover => self
                .ensure(&mut state, observed, false, true)
                .await
                .map(|_| ()),
            _ => Ok(()),
        }
    }

    pub async fn retire(&self) {
        self.retire_tx.send_replace(true);
        if let Ok(mut state) = self.state.try_lock() {
            *state = State::Retired;
            return;
        }
        if let Ok(mut state) = timeout(RETIRE_LOCK_TIMEOUT, self.state.lock()).await {
            *state = State::Retired;
        }
    }

    // After a lost ownership connection only reattach to the same build.
    // Probes never authorize launching a stopped core.
    pub async fn maintain(&self) {
        self.maintain_with(
            || probe(&self.config.run),
            |p| async move { self.config.matches(&p).await.then_some(p) },
            |p| p.own(),
        )
        .await;
    }

    async fn maintain_with<P, PFut, M, MFut, O, OFut>(&self, probe_fn: P, matches_fn: M, own_fn: O)
    where
        P: FnOnce() -> PFut,
        PFut: Future<Output = io::Result<Probe>>,
        M: FnOnce(Peer) -> MFut,
        MFut: Future<Output = Option<Peer>>,
        O: FnOnce(Peer) -> OFut,
        OFut: Future<Output = io::Result<UnixStream>>,
    {
        if *self.retire_tx.borrow() {
            return;
        }
        let Ok(guard) = self.state.try_lock() else {
            return;
        };
        let mut state = RetireOnDrop::new(guard, &self.retire_tx);
        let Some(Some(owner)) = state.owner_mut() else {
            return;
        };
        if matches!(owner.try_read(&mut [0;1]),Err(e) if e.kind()==io::ErrorKind::WouldBlock) {
            return;
        }
        let Some(observed) = self.race_retire(probe_fn()).await else {
            return;
        };
        match observed {
            Ok(Probe::Active(p)) => {
                if let Some(Some(p)) = self.race_retire(matches_fn(*p)).await {
                    if let Some(Ok(next)) = self.race_retire(own_fn(p)).await {
                        let _ = state.set_owner(next);
                    }
                }
            }
            Ok(Probe::Absent(_)) => state.clear_owner(),
            _ => (),
        }
    }

    async fn ensure(
        &self,
        state: &mut RetireOnDrop<'_>,
        observed: Probe,
        restart: bool,
        handover: bool,
    ) -> io::Result<Option<&'static str>> {
        if state.retired() {
            return Err(retired_err());
        }
        let mut action = "start";
        if let Probe::Active(peer) = observed {
            match peer.kind {
                Kind::Legacy => return Err(io::Error::other("legacy service is active")),
                Kind::InProcess if !handover => {
                    return Err(io::Error::other("prior service still active"))
                }
                Kind::InProcess => (),
                Kind::Standalone { .. } => {
                    if !restart
                        && self
                            .race_retire(self.config.matches(&peer))
                            .await
                            .ok_or_else(retired_err)?
                    {
                        let stream = self
                            .race_retire(peer.own())
                            .await
                            .ok_or_else(retired_err)??;
                        if !state.set_owner(stream) {
                            return Err(retired_err());
                        }
                        return Ok(None);
                    }
                    self.race_retire(self.config.detach(&peer))
                        .await
                        .ok_or_else(retired_err)??;
                    action = "restart";
                }
            }
        }
        state.clear_owner();
        let Some(peer) = self
            .race_retire(self.config.launch(handover))
            .await
            .ok_or_else(retired_err)??
        else {
            return Ok(None);
        };
        let stream = self
            .race_retire(peer.own())
            .await
            .ok_or_else(retired_err)??;
        if !state.set_owner(stream) {
            return Err(retired_err());
        }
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
        self.stop_inner(None, observed, false).await?;
        Ok(Some(true))
    }

    async fn stop_inner(
        &self,
        state: Option<&mut RetireOnDrop<'_>>,
        observed: Probe,
        interruptible: bool,
    ) -> io::Result<()> {
        if let Probe::Active(mut peer) = observed {
            let current = if interruptible {
                self.race_retire(peer.is_current(&self.config.run))
                    .await
                    .ok_or_else(retired_err)?
            } else {
                peer.is_current(&self.config.run).await
            };
            if !current {
                return Err(io::ErrorKind::PermissionDenied.into());
            }
            if interruptible {
                self.race_retire(peer.stop())
                    .await
                    .ok_or_else(retired_err)??;
                self.race_retire(self.config.wait_for_release(&peer))
                    .await
                    .ok_or_else(retired_err)??;
            } else {
                peer.stop().await?;
                self.config.wait_for_release(&peer).await?;
            }
        }
        if let Some(state) = state {
            state.clear_owner();
        }
        if interruptible {
            self.race_retire(self.config.stop_holders())
                .await
                .ok_or_else(retired_err)??;
            Ok(())
        } else {
            self.config.stop_holders().await
        }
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
        let Some(guard) = self.race_retire(self.state.lock()).await else {
            return Ok(Some(retired_reply()));
        };
        let mut state = RetireOnDrop::new(guard, &self.retire_tx);
        if state.retired() {
            return Ok(Some(retired_reply()));
        }
        if matches!(r.action.as_str(), "install" | "install-embedded") {
            return Ok(None);
        }
        let Some(observed) = self.race_retire(probe(&self.config.run)).await else {
            return Ok(Some(retired_reply()));
        };
        let mut observed = match observed {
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
                if !embedded && r.core.as_deref() != Some("internal") {
                    let Some(has_holders) = self.race_retire(self.config.has_holders()).await
                    else {
                        return Ok(Some(retired_reply()));
                    };
                    if !has_holders? {
                        let legacy_requested = r.core.as_deref() == Some("herdr-core");
                        let unavailable = if legacy_requested {
                            false
                        } else {
                            let Some(avail) = self.race_retire(self.config.available()).await
                            else {
                                return Ok(Some(retired_reply()));
                            };
                            avail.is_err()
                        };
                        if legacy_requested || unavailable {
                            return Ok(None);
                        }
                    }
                }
                None
            }
        };
        if r.action == "status" {
            let Some(status) = self.race_retire(self.status(peer)).await else {
                return Ok(Some(retired_reply()));
            };
            let mut status = status?;
            if let Some(document) = &r.hc_inventory {
                let mut counts = match &mut observed {
                    Probe::Active(peer) => {
                        let Some(inv) = self.race_retire(peer.inventory(document)).await else {
                            return Ok(Some(retired_reply()));
                        };
                        match inv {
                            Ok((live, version)) => {
                                let Some(current) =
                                    self.race_retire(peer.is_current(&self.config.run)).await
                                else {
                                    return Ok(Some(retired_reply()));
                                };
                                if current {
                                    json!({"state":"internal","live":live,"layoutVersion":version})
                                } else {
                                    json!({"state":"unknown","reason":"changed"})
                                }
                            }
                            Err(_) => json!({"state":"unknown","reason":"unreachable"}),
                        }
                    }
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
                    &mut state,
                    observed,
                    r.action == "restart" || (r.action == "ensure" && r.restart),
                    false,
                )
                .await
            }
            "stop" => self
                .stop_inner(Some(&mut state), observed, true)
                .await
                .map(|_| None),
            _ => {
                return Ok(Some(
                    json!({"ok":false,"error":"invalid terminal operation","code":"bad_params"}),
                ))
            }
        };
        if state.retired() {
            return Ok(Some(retired_reply()));
        }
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
        let Some(after) = self.race_retire(probe(&self.config.run)).await else {
            return Ok(Some(retired_reply()));
        };
        let Some(status) = self
            .race_retire(self.status(match &after {
                Ok(Probe::Active(p)) => Some(p),
                _ => None,
            }))
            .await
        else {
            return Ok(Some(retired_reply()));
        };
        reply["hc"] = status?;
        Ok(Some(reply))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use machine_io::assets::Assets;
    use machine_sys::service::SocketId;
    use std::sync::{
        atomic::{AtomicUsize, Ordering},
        Arc,
    };
    use tokio::{
        io::{AsyncReadExt, AsyncWriteExt},
        net::UnixListener,
        sync::Notify,
        time::Instant,
    };

    struct TempDir(PathBuf);
    impl TempDir {
        fn new(prefix: &str) -> Self {
            static COUNTER: AtomicUsize = AtomicUsize::new(0);
            let dir = std::env::temp_dir().join(format!(
                "{prefix}-{}-{}",
                std::process::id(),
                COUNTER.fetch_add(1, Ordering::Relaxed)
            ));
            std::fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }
    }
    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn test_service(dir: &std::path::Path) -> Service {
        let assets = Assets::open(br#"{"files":[]}"#, b"").unwrap();
        Service::new(Config {
            home: dir.to_path_buf(),
            run: dir.to_path_buf(),
            db: dir.join("termcore.db"),
            log: dir.join("termcore.log"),
            session: "test-session".into(),
            instance: "test".into(),
            host_id: "host1".into(),
            prefix: "TEST_".into(),
            version: "internal-1.0.0".into(),
            binary: assets.executable(dir, "termcore", None).unwrap(),
            holder: assets.executable(dir, "test-holder", None).unwrap(),
            legacy: assets.executable(dir, "herdr-core", None).unwrap(),
        })
    }

    fn dummy_socket_id(dir: &std::path::Path) -> (UnixListener, SocketId) {
        let path = dir.join("hc.sock");
        let listener = UnixListener::bind(&path).unwrap();
        let id = SocketId::read(&path).unwrap();
        (listener, id)
    }

    #[tokio::test(flavor = "current_thread")]
    async fn peer_action_requires_the_original_process_and_socket() {
        let dir = TempDir::new("ts-peer-id");
        let (_listener, socket) = dummy_socket_id(&dir.0);
        let (stream, _other) = UnixStream::pair().unwrap();
        let mut peer = Peer::test_dummy(stream, socket);
        let pid = peer.identity.pid;
        assert_eq!(peer.with_current(&dir.0, |p| p).await, None);
        peer.identity.token = machine_sys::start_token(pid).unwrap();
        assert_eq!(peer.with_current(&dir.0, |p| p).await, Some(pid));
        std::fs::remove_file(dir.0.join("hc.sock")).unwrap();
        let (_replacement, _) = dummy_socket_id(&dir.0);
        assert_eq!(peer.with_current(&dir.0, |p| p).await, None);
    }

    #[tokio::test(flavor = "current_thread")]
    async fn retirement_does_not_unlock_an_inflight_install() {
        let dir = TempDir::new("ts-install");
        let svc = test_service(&dir.0);
        let path = dir.0.join("termcore.lock");
        let lock = machine_sys::service::lock_file(&path).unwrap();
        lock.try_lock().unwrap();
        let successor = machine_sys::service::lock_file(&path).unwrap();
        let (started, ready) = tokio::sync::oneshot::channel();
        let (finish, release) = std::sync::mpsc::channel();
        let install = daemon::install_locked(lock, move || {
            started.send(()).unwrap();
            release.recv().unwrap();
            Ok(())
        });
        let retire = async {
            ready.await.unwrap();
            svc.retire().await;
        };
        let (result, ()) = tokio::join!(svc.race_retire(install), retire);
        assert!(result.is_none());
        assert!(matches!(
            successor.try_lock(),
            Err(std::fs::TryLockError::WouldBlock)
        ));
        finish.send(()).unwrap();
        tokio::task::spawn_blocking(move || successor.lock())
            .await
            .unwrap()
            .unwrap();
    }

    #[tokio::test(flavor = "current_thread")]
    async fn retire_races_inflight_maintain_and_prevents_reacquiring_owner() {
        let dir = TempDir::new("ts-maint-race");
        let (_listener, sock_id) = dummy_socket_id(&dir.0);
        let svc = Arc::new(test_service(&dir.0));

        // Seed State::Serving(Some(old_owner)) with 1 readable byte and poll readiness so
        // Tokio's try_read sees it (kqueue readiness is cached on newly created UnixStreams)
        // while keeping old_peer open to detect EOF when old_owner is dropped.
        let (old_owner, mut old_peer) = UnixStream::pair().unwrap();
        old_peer.write_all(b"x").await.unwrap();
        old_owner.readable().await.unwrap();
        *svc.state.lock().await = State::Serving(Some(old_owner));

        let entered_own = Arc::new(Notify::new());
        let entered_own_t = entered_own.clone();
        let svc_t = svc.clone();
        let sock_id_t = sock_id.clone();

        let maintain_task = tokio::spawn(async move {
            svc_t
                .maintain_with(
                    || async move {
                        let (peer_stream, _other) = UnixStream::pair().unwrap();
                        Ok(Probe::Active(Box::new(Peer::test_dummy(
                            peer_stream,
                            sock_id_t,
                        ))))
                    },
                    |p| async move { Some(p) },
                    |_| async move {
                        entered_own_t.notify_one();
                        // Would stall for 5s if not canceled by retire().
                        tokio::time::sleep(Duration::from_secs(5)).await;
                        let (new_owner, _new_peer) = UnixStream::pair().unwrap();
                        Ok(new_owner)
                    },
                )
                .await;
        });

        timeout(Duration::from_secs(1), entered_own.notified())
            .await
            .unwrap();

        let t0 = Instant::now();
        svc.retire().await;
        assert!(t0.elapsed() < Duration::from_millis(200));

        timeout(Duration::from_secs(1), maintain_task)
            .await
            .unwrap()
            .unwrap();

        assert!(matches!(*svc.state.lock().await, State::Retired));
        let mut buf = [0u8; 1];
        assert_eq!(old_peer.read(&mut buf).await.unwrap(), 0);

        // Also verify late completion where retire() fires right before own() returns Ok(new_owner):
        // new_owner must be dropped and state must remain Retired.
        let svc2 = Arc::new(test_service(&dir.0));
        let (old2, _old2_peer) = UnixStream::pair().unwrap();
        drop(_old2_peer);
        old2.readable().await.unwrap();
        *svc2.state.lock().await = State::Serving(Some(old2));
        let (new_owner, mut new_peer) = UnixStream::pair().unwrap();
        let svc2_ref = svc2.clone();
        svc2.maintain_with(
            || async move {
                let (peer_stream, _other) = UnixStream::pair().unwrap();
                Ok(Probe::Active(Box::new(Peer::test_dummy(
                    peer_stream,
                    sock_id,
                ))))
            },
            |p| async move { Some(p) },
            |_| async move {
                svc2_ref.retire_tx.send_replace(true);
                Ok(new_owner)
            },
        )
        .await;
        assert!(matches!(*svc2.state.lock().await, State::Retired));
        assert_eq!(new_peer.read(&mut buf).await.unwrap(), 0);
    }

    #[tokio::test(flavor = "current_thread")]
    async fn aborting_maintain_after_retire_transitions_state_to_retired_and_drops_owner() {
        let dir = TempDir::new("ts-maint-abort");
        let svc = Arc::new(test_service(&dir.0));

        let (old_owner, mut old_peer) = UnixStream::pair().unwrap();
        old_peer.write_all(b"x").await.unwrap();
        old_owner.readable().await.unwrap();
        *svc.state.lock().await = State::Serving(Some(old_owner));

        let in_probe = Arc::new(Notify::new());
        let in_probe_t = in_probe.clone();
        let svc_t = svc.clone();

        let maintain_task = tokio::spawn(async move {
            svc_t
                .maintain_with(
                    || async move {
                        in_probe_t.notify_one();
                        std::future::pending::<io::Result<Probe>>().await
                    },
                    |_| async { None },
                    |_| async { Err(io::Error::other("unreachable")) },
                )
                .await;
        });

        timeout(Duration::from_secs(1), in_probe.notified())
            .await
            .unwrap();

        // Signal retirement and immediately abort maintain_task before it can poll
        // race_retire again (modeling Running::drop aborting maintain right after retire).
        svc.retire_tx.send_replace(true);
        maintain_task.abort();
        let err = maintain_task.await.unwrap_err();
        assert!(err.is_cancelled());

        assert!(matches!(*svc.state.lock().await, State::Retired));
        let mut buf = [0u8; 1];
        assert_eq!(old_peer.read(&mut buf).await.unwrap(), 0);
    }

    #[tokio::test(flavor = "current_thread")]
    async fn retire_cancels_inflight_handle_promptly() {
        let dir = TempDir::new("ts-handle-retire");
        let sock_path = dir.0.join("hc.sock");
        let listener = UnixListener::bind(&sock_path).unwrap();
        let accepted = Arc::new(Notify::new());
        let accepted_t = accepted.clone();
        let server = tokio::spawn(async move {
            let (_stream, _) = listener.accept().await.unwrap();
            accepted_t.notify_one();
            // Hold stream open without replying to hello (would otherwise block probe for 5s).
            std::future::pending::<()>().await;
        });

        let svc = Arc::new(test_service(&dir.0));
        let svc_t = svc.clone();
        let handle_task = tokio::spawn(async move {
            svc_t
                .handle(Request {
                    action: "status".into(),
                    restart: false,
                    hc_inventory: None,
                    core: None,
                })
                .await
        });

        timeout(Duration::from_secs(1), accepted.notified())
            .await
            .unwrap();

        let t0 = Instant::now();
        svc.retire().await;
        assert!(t0.elapsed() < Duration::from_millis(200));

        let reply = timeout(Duration::from_secs(1), handle_task)
            .await
            .unwrap()
            .unwrap()
            .unwrap()
            .unwrap();
        assert_eq!(reply["ok"], false);
        assert_eq!(reply["code"], "unavailable");
        assert!(matches!(*svc.state.lock().await, State::Retired));

        server.abort();
    }
}
