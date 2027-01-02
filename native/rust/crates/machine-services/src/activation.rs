//! Stable, same-user Unix listeners wake an extension host without exposing
//! its private endpoint. Registration comes only from that host's startup.
use crate::{
    session::{Endpoint, EndpointState, Supervisor},
    Result,
};
use machine_sys::service::{uid, Identity, PublishedSocket};
use serde_json::json;
use std::{
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::{
    io::{copy_bidirectional, AsyncReadExt},
    net::{UnixListener, UnixStream},
    sync::{mpsc, watch},
    task::JoinSet,
    time::{timeout, Instant},
};

struct State {
    active: usize,
    last: Instant,
    retired: bool,
}
#[derive(Clone)]
pub struct Activity(Arc<Mutex<State>>);
impl Default for Activity {
    fn default() -> Self {
        Self(Arc::new(Mutex::new(State {
            active: 0,
            last: Instant::now(),
            retired: false,
        })))
    }
}
pub struct Lease(Arc<Mutex<State>>);
impl Drop for Lease {
    fn drop(&mut self) {
        let mut state = self.0.lock().unwrap();
        state.active -= 1;
        state.last = Instant::now();
    }
}
impl Activity {
    pub fn acquire(&self) -> Option<Lease> {
        let mut state = self.0.lock().unwrap();
        if state.retired {
            return None;
        }
        state.active += 1;
        Some(Lease(self.0.clone()))
    }
    pub fn busy(&self) -> bool {
        self.0.lock().unwrap().active != 0
    }
    pub fn idle(&self) -> bool {
        self.idle_for(Duration::from_secs(60))
    }
    pub fn idle_for(&self, limit: Duration) -> bool {
        let s = self.0.lock().unwrap();
        s.active == 0 && !s.retired && s.last.elapsed() >= limit
    }
    pub fn retire_if_idle(&self) -> bool {
        self.retire_if_idle_for(Duration::from_secs(60))
    }
    pub fn retire_if_idle_for(&self, limit: Duration) -> bool {
        let mut s = self.0.lock().unwrap();
        if s.active != 0 || s.retired || s.last.elapsed() < limit {
            return false;
        }
        s.retired = true;
        true
    }
    pub fn retire_if_unused(&self) -> bool {
        let mut s = self.0.lock().unwrap();
        if s.active != 0 || s.retired {
            return false;
        }
        s.retired = true;
        true
    }
    pub fn postpone(&self) {
        self.0.lock().unwrap().last = Instant::now();
    }
}

pub struct Listeners {
    _sockets: Vec<PublishedSocket>,
    tasks: JoinSet<()>,
}
impl Listeners {
    pub fn publish(supervisor: Supervisor, names: &[String]) -> Result<Self> {
        let mut listeners = Self {
            _sockets: Vec::new(),
            tasks: JoinSet::new(),
        };
        for name in names {
            if !name.ends_with(".sock")
                || name.contains('/')
                || matches!(name.as_str(), "node.sock" | "hc.sock" | "env.sock")
            {
                return Err("invalid service socket".into());
            }
            let (mut socket, listener) = PublishedSocket::stage(&supervisor.run)?;
            let listener = UnixListener::from_std(listener)?;
            socket.publish(name)?;
            listeners._sockets.push(socket);
            listeners
                .tasks
                .spawn(listen(listener, supervisor.clone(), name.clone()));
        }
        Ok(listeners)
    }
}

async fn listen(listener: UnixListener, supervisor: Supervisor, name: String) {
    let mut jobs = JoinSet::new();
    loop {
        tokio::select! {
            Some(_)=jobs.join_next(), if !jobs.is_empty()=>{},
            result=listener.accept(), if jobs.len()<64=>{
                let Ok((socket,_))=result else{tokio::time::sleep(Duration::from_secs(1)).await;continue;};
                let service=supervisor.clone();
                let name=name.clone();
                jobs.spawn(async move{let _=route(socket,service,name).await;});
            }
        }
    }
}

async fn route(socket: UnixStream, supervisor: Supervisor, name: String) -> Result<()> {
    route_with(
        socket,
        supervisor.endpoints,
        supervisor.wake,
        supervisor.retiring,
        name,
    )
    .await
}

async fn route_with(
    mut socket: UnixStream,
    mut endpoints: watch::Receiver<EndpointState>,
    wake: mpsc::Sender<()>,
    mut retiring: watch::Receiver<bool>,
    name: String,
) -> Result<()> {
    let caller = Identity::peer(&socket)?;
    let acquire = async {
        loop {
            if *retiring.borrow() {
                return Err("node retired".into());
            }
            match endpoints.borrow_and_update().clone() {
                EndpointState::Ready(endpoint) => {
                    if let Some(lease) = endpoint.activity.acquire() {
                        return Ok::<(Endpoint, Lease), Box<dyn std::error::Error + Send + Sync>>(
                            (endpoint, lease),
                        );
                    }
                }
                EndpointState::Paused => return Err("extension_paused".into()),
                EndpointState::Absent => (),
            }
            let _ = wake.try_send(());
            tokio::select! {
                _ = retiring.wait_for(|state| *state) => return Err("node retired".into()),
                result = endpoints.changed() => result?,
            }
        }
    };
    let (endpoint, _lease) = timeout(Duration::from_secs(15), acquire).await??;
    if !caller.live() {
        return Err("local client retired".into());
    }
    let mut host = endpoint
        .attach(json!({"type":"local","name":name,"pid":caller.pid,"uid":uid()}))
        .await?;
    if timeout(Duration::from_secs(5), host.read_u8()).await?? != 1 {
        return Err("service unavailable".into());
    }
    copy_bidirectional(&mut socket, &mut host).await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn route_fails_fast_when_extension_paused() {
        let (_client, server) = UnixStream::pair().unwrap();
        let (_tx, endpoints) = watch::channel(EndpointState::Paused);
        let (wake, mut demand) = mpsc::channel(1);
        let (_retire_tx, retiring) = watch::channel(false);
        let start = Instant::now();
        let err = route_with(server, endpoints, wake, retiring, "open.sock".into())
            .await
            .unwrap_err();
        assert_eq!(err.to_string(), "extension_paused");
        assert!(start.elapsed() < Duration::from_secs(1));
        assert!(demand.try_recv().is_err());

        // Also fail fast when transitioning Absent -> Paused after sending wake.
        let (_client2, server2) = UnixStream::pair().unwrap();
        let (tx, endpoints) = watch::channel(EndpointState::Absent);
        let (wake, mut demand) = mpsc::channel(1);
        let (_retire_tx, retiring) = watch::channel(false);
        let pause_task = tokio::spawn(async move {
            demand.recv().await.unwrap();
            tx.send_replace(EndpointState::Paused);
        });
        let start = Instant::now();
        let err = route_with(server2, endpoints, wake, retiring, "open.sock".into())
            .await
            .unwrap_err();
        pause_task.await.unwrap();
        assert_eq!(err.to_string(), "extension_paused");
        assert!(start.elapsed() < Duration::from_secs(1));
    }

    #[test]
    fn activity_retire_if_unused_blocks_new_leases() {
        let activity = Activity::default();
        let lease = activity.acquire().expect("initial lease");
        assert!(activity.busy());
        assert!(!activity.retire_if_unused());
        drop(lease);
        assert!(!activity.busy());
        assert!(activity.retire_if_unused());
        assert!(activity.acquire().is_none());
        assert!(!activity.retire_if_unused());
    }
}
